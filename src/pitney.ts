import type { PluginContext } from "emdash/plugin";
import { BudgetError } from "./budget.js";
import { deliveryFromScan, oneLineNote, scanTime, type Delivery } from "./delivery.js";
import { ShipError } from "./errors.js";
import { keyBinding, sha256Hex, type PitneyKeys, type PitneyMode } from "./keys.js";
import { NOT_ONE_LINE } from "./order.js";

/**
 * Pitney Bowes Shipping API calls for USPS labels (PB Expedited, carrier "USPS"), made with the
 * store's own keys. Only the sandbox is here: live postage also needs its hosts in
 * `emdash-plugin.jsonc` and its own approval (docs/CHARTER.md).
 */
const HOSTS: Record<PitneyMode, { api: string; labels: string }> = {
  sandbox: { api: "https://shipping-api-sandbox.pitneybowes.com", labels: "stg-labels-cls.gcs.pitneybowes.com" },
};
/** PB's service ids for the three services Ship offers (PB carrier reference, PB Expedited). */
const PB_SERVICE_IDS = { GA: "UGA", PM: "PM", EM: "EM" } as const;
export type ServiceCode = keyof typeof PB_SERVICE_IDS;
export const SERVICES: Record<ServiceCode, string> = { GA: "USPS Ground Advantage", PM: "USPS Priority Mail", EM: "USPS Priority Mail Express" };

const MAX_JSON_BYTES = 1_000_000;
const MAX_PDF_BYTES = 1_500_000;
/** How long Pitney Bowes keeps a label's PDF link. */
export const LABEL_PDF_WINDOW_MS = 24 * 3_600_000;
/**
 * How long PB can find a purchase by its transaction id. A "not found" after that says
 * nothing about whether the label was bought.
 */
export const PURCHASE_LOOKUP_WINDOW_MS = 24 * 3_600_000;
/** Pitney Bowes allows at most three reprint calls per bought shipment. */
export const MAX_PDF_REPRINTS = 3;

interface PbAddress { name: string; company?: string; lines: string[]; city: string; state: string; zip: string }
export interface PbShipment {
  from: PbAddress; to: PbAddress; service: ServiceCode;
  weightOz: number; lengthIn: number; widthIn: number; heightIn: number;
}
/** `pdfUrl` is null when PB gave no link Ship may open; the label was still paid for. */
export interface PbLabel { shipmentId: string; tracking: string; priceCents: number; pdfUrl: string | null }

/**
 * Why a call failed.
 * - `refused`: PB answered and said no (bad address, too heavy, no postage balance). Nothing was bought.
 * - `not_started`: the request never left the store, or PB rejected the sign-in before reading it.
 * - `unknown`: a purchase, a cancel or a reprint was sent and PB gave no usable answer, so a label
 *   may exist, or a label may already be voided.
 */
export class PitneyError extends ShipError {
  constructor(
    readonly kind: "refused" | "not_started" | "unknown",
    message: string,
    /**
     * True only for a cancel refusal where Pitney Bowes showed this shipment is still
     * a live label (the void window has passed). Auth failures and other refusals
     * leave this false: they do not show whether an earlier cancel went through.
     */
    readonly provesLabelValid = false,
  ) {
    super("PITNEY_BOWES", message);
    this.name = "PitneyError";
  }
}

/** Reads a body of at most `max` bytes, and stops at the limit whatever Content-Length said (or if it is absent). */
async function readBytes(source: Response, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = source.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await readBytes(response, MAX_JSON_BYTES)));
  } catch {
    return undefined;
  }
}

/** PB's own words for a refusal, kept to one short line; they go only to the store's owner. */
function refusalText(body: unknown): string {
  const errors = (body as { errors?: unknown })?.errors;
  const first = Array.isArray(errors) ? errors[0] as Record<string, unknown> | undefined : undefined;
  const text = [first?.message, first?.errorDescription, first?.additionalInfo].find(value => typeof value === "string" && value.trim());
  const clean = oneLineNote(text, 200);
  return clean ? `Pitney Bowes said: ${clean}` : "Pitney Bowes refused the label.";
}

function address(value: PbAddress) {
  return {
    name: value.name, ...(value.company ? { company: value.company } : {}), addressLines: value.lines,
    cityTown: value.city, stateProvince: value.state, postalCode: value.zip, countryCode: "US",
  };
}

function shipmentBody(shipperId: string, shipment: PbShipment, withLabel: boolean) {
  return {
    fromAddress: address(shipment.from), toAddress: address(shipment.to),
    parcel: {
      weight: { unitOfMeasurement: "OZ", weight: shipment.weightOz },
      dimension: { unitOfMeasurement: "IN", length: shipment.lengthIn, width: shipment.widthIn, height: shipment.heightIn },
    },
    rates: [{
      carrier: "USPS", serviceId: PB_SERVICE_IDS[shipment.service], parcelType: "PKG",
      // PB refuses a package that is not trackable (error 1022026). Ground Advantage and Priority Mail
      // are trackable only with Delivery Confirmation, which PB adds at no charge; Express is tracked already.
      ...(shipment.service === "GA" || shipment.service === "PM" ? { specialServices: [{ specialServiceId: "DelCon" }] } : {}),
    }],
    // The store's own PB postage account pays for the label.
    shipmentOptions: [{ name: "SHIPPER_ID", value: shipperId }],
    ...(withLabel ? {
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", size: "DOC_8X11", fileFormat: "PDF", printDialogOption: "NO_PRINT_DIALOG" }],
    } : {}),
  };
}

function cents(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value * 100) : null;
}


/** Whether this is a link to a label PDF on this mode's Pitney Bowes host. Nothing else is ever opened. */
function isLabelUrl(value: unknown, mode: PitneyMode): value is string {
  if (typeof value !== "string" || value.length > 4096 || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === HOSTS[mode].labels && url.port === "" && !url.username && !url.password;
}

/**
 * Why PB's shipment answer is not a label, in plain words the page can show
 * and a log can name: the status, or the first field Ship could not read. Never a
 * link, a token or PB's text.
 */
function whyNotLabel(status: number, body: unknown): string {
  if (status < 200 || status >= 300) return `it answered ${status}`;
  const value = body as Record<string, unknown> | undefined;
  if (!value || typeof value !== "object") return "its answer was not JSON";
  if (typeof value.shipmentId !== "string" || !value.shipmentId || value.shipmentId.length > 100) return "it gave no shipment id";
  const tracking = value.parcelTrackingNumber;
  if (typeof tracking !== "string" || !tracking || tracking.length > 64 || NOT_ONE_LINE.test(tracking)) return "it gave no tracking number";
  const rate = Array.isArray(value.rates) ? (value.rates as Record<string, unknown>[])[0] : undefined;
  if (cents(rate?.totalCarrierCharge) === null) return "it gave no price";
  return "its answer could not be read";
}

/**
 * A bought label from PB's answer, or null when the answer is not one. The shipment id,
 * tracking number and price make it a paid label. Its PDF link does not: a label whose
 * link is missing or on a host Ship does not open was still paid for, and can be reprinted.
 */
function readLabel(body: unknown, mode: PitneyMode): PbLabel | null {
  const value = body as Record<string, unknown> | undefined;
  const rate = Array.isArray(value?.rates) ? (value.rates as Record<string, unknown>[])[0] : undefined;
  const tracking = value?.parcelTrackingNumber;
  const shipmentId = value?.shipmentId;
  const priceCents = cents(rate?.totalCarrierCharge);
  if (typeof shipmentId !== "string" || !shipmentId || shipmentId.length > 100 ||
      typeof tracking !== "string" || !tracking.trim() || tracking.length > 64 || NOT_ONE_LINE.test(tracking) || priceCents === null) {
    return null;
  }
  const links = (Array.isArray(value?.documents) ? value.documents as Record<string, unknown>[] : [])
    .filter(item => item?.contentType === "URL" && item.fileFormat === "PDF").map(item => item.contents);
  return { shipmentId, tracking: tracking.trim(), priceCents, pdfUrl: links.find(link => isLabelUrl(link, mode)) as string | undefined ?? null };
}

/**
 * The price of the one rate PB quoted, in cents, or null when the answer is not a
 * price for the service and carrier Ship asked about. A rate for another service
 * must never stand in for the one the merchant will buy.
 */
function quotedPrice(body: unknown, service: ServiceCode): number | null {
  const rates = typeof body === "object" && body !== null ? (body as { rates?: unknown }).rates : undefined;
  const rate: unknown = Array.isArray(rates) ? rates[0] : undefined;
  if (typeof rate !== "object" || rate === null || Array.isArray(rate)) return null;
  const { serviceId, carrier, totalCarrierCharge } = rate as Record<string, unknown>;
  if (serviceId !== undefined && serviceId !== PB_SERVICE_IDS[service]) return null;
  if (carrier !== undefined && (typeof carrier !== "string" || carrier.toUpperCase() !== "USPS")) return null;
  return cents(totalCarrierCharge);
}

/** A 25-character id PB keeps with the purchase, so Ship can look it up after a lost answer. */
export function newTransactionId(): string {
  return `shp${Array.from(crypto.getRandomValues(new Uint8Array(22)), byte => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("")}`;
}

/** PB cancel-shipment codes that name a shipment already cancelled or voided. */
const ALREADY_CANCELLED_CODES = new Set(["1070003", "1070026", "1090011"]);
/**
 * PB's code for a shipment it found and would not void because the void window
 * has passed: the label is still live. A later check does not get this code once
 * a cancel has gone through; that answer is "already initiated".
 */
const STILL_VALID_CODE = "1070001";
/** Status/refundStatus strings that confirm a cancellation or refund at Pitney Bowes. */
const CANCELLED_STATUSES = new Set(["CANCELLED", "CANCELED", "VOIDED", "INITIATED", "APPROVED"]);

const KNOWN_TEXT_FIELDS = ["message", "errorDescription", "additionalInfo", "moreInformation", "error"] as const;
const KNOWN_ERROR_FIELDS = [...KNOWN_TEXT_FIELDS, "errorCode"] as const;

type CancelStatusKind = "cancelled" | "none" | "conflict";

/** Classifies status and refundStatus fields on a root or error record; any unexpected value is a conflict. */
function readCancelStatus(record: Record<string, unknown>, httpStatus?: number): CancelStatusKind {
  let sawCancelled = false;
  const status = record.status;
  if (status !== undefined && status !== null) {
    if (typeof status === "number" && httpStatus !== undefined && status === httpStatus) {
      // Numeric HTTP status mirror (e.g. { status: 400 }) carries no shipment cancel status.
    } else if (typeof status === "string" && CANCELLED_STATUSES.has(status)) {
      sawCancelled = true;
    } else {
      return "conflict";
    }
  }
  const refundStatus = record.refundStatus;
  if (refundStatus !== undefined && refundStatus !== null) {
    if (typeof refundStatus === "string" && CANCELLED_STATUSES.has(refundStatus)) {
      sawCancelled = true;
    } else {
      return "conflict";
    }
  }
  return sawCancelled ? "cancelled" : "none";
}

function validateErrorRecord(record: Record<string, unknown>, httpStatus?: number, nested = false): boolean {
  if (nested && "errors" in record && record.errors !== undefined) return false;
  for (const field of KNOWN_ERROR_FIELDS) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== "string") return false;
  }
  if (readCancelStatus(record, httpStatus) === "conflict") return false;
  return true;
}

function hasAnyRootErrorField(record: Record<string, unknown>): boolean {
  return KNOWN_ERROR_FIELDS.some(field => {
    const value = record[field];
    if (value === undefined || value === null) return false;
    if (typeof value === "string" && value.trim().length === 0) return false;
    return true;
  });
}

function pitneyErrors(body: unknown, httpStatus?: number): { records: Record<string, unknown>[]; sawCancelledStatus: boolean } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { records: [], sawCancelledStatus: false };
  const root = body as Record<string, unknown>;
  const rootStatus = readCancelStatus(root, httpStatus);
  if (rootStatus === "conflict") return null;
  let sawCancelledStatus = rootStatus === "cancelled";
  const parsed: Record<string, unknown>[] = [];
  if ("errors" in root && root.errors !== undefined) {
    if (!Array.isArray(root.errors)) return null;
    for (const error of root.errors as unknown[]) {
      if (typeof error === "string" && error.trim().length > 0) {
        parsed.push({ message: error });
      } else if (typeof error === "object" && error !== null && !Array.isArray(error)) {
        const record = error as Record<string, unknown>;
        if (!validateErrorRecord(record, httpStatus, true)) return null;
        if (readCancelStatus(record, httpStatus) === "cancelled") sawCancelledStatus = true;
        parsed.push(record);
      } else {
        return null;
      }
    }
  }
  if (hasAnyRootErrorField(root)) {
    if (!validateErrorRecord(root, httpStatus, false)) return null;
    parsed.push(root);
  }
  return { records: parsed, sawCancelledStatus };
}

function pitneyCode(record: Record<string, unknown>): string | null {
  const code = record.errorCode;
  if (typeof code === "string" && /^[0-9]{7}$/.test(code)) return code;
  return null;
}

/** True when a 2xx body also carries any errors array/value or error code/message field. */
function hasErrorPayload(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  if ("errors" in record && record.errors !== undefined && record.errors !== null) {
    if (!Array.isArray(record.errors) || record.errors.length > 0) return true;
  }
  for (const key of KNOWN_ERROR_FIELDS) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim().length === 0) continue;
    return true;
  }
  return false;
}

/** All carrier error text fields on a record; EVERY non-empty field must agree with the outcome. */
function pitneyAllWords(record: Record<string, unknown>): string[] {
  return KNOWN_TEXT_FIELDS.map(field => record[field])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

/** Normalizes a carrier error string for anchored classification. */
function normalizeCarrierText(text: string): string {
  return text.trim().replace(/[.!]+$/, "").replace(/\s+/g, " ");
}

function hasErrorCode(record: Record<string, unknown>): boolean {
  const code = record.errorCode;
  return code !== undefined && code !== null && code !== "";
}

/**
 * Anchored full-message carrier wording showing the shipment was already voided/cancelled.
 * Every non-empty text field across the error payload must match this predicate (no
 * unrecognized or contradictory supplementary text may pass).
 */
const ALREADY_CANCELLED_TEXT = /^(?:(?:the\s+|this\s+)?(?:shipment|label|parcel|transaction)\s+(?:has\s+|is\s+|was\s+)?already\s+(?:been\s+)?(?:cancell?ed|voided)|(?:the\s+|this\s+)?(?:cancell?ation|void|refund)(?:\s+for\s+(?:this\s+|the\s+)?(?:shipment|label|transaction))?\s+(?:has\s+|is\s+|was\s+)?already\s+(?:been\s+)?(?:initiated|posted|processed|completed|approved))$/i;

/**
 * Anchored full-message carrier wording showing Pitney Bowes found the shipment and its
 * cancel/void window has passed (so the label is still live). Every non-empty text field
 * across the error payload must match this predicate.
 */
const STILL_VALID_TEXT = /^(?:(?:the\s+|this\s+)?(?:cancel\s*shipment|void(?:\s+shipment)?)\s+(?:time\s+limit|window)\s+has\s+(?:passed|expired))$/i;

/** PB's words or error code name a label that is already cancelled or voided: a retry after a lost reply. */
function alreadyCancelled(body: unknown, httpStatus?: number, allowStatusOnly = false): boolean {
  const parsed = pitneyErrors(body, httpStatus);
  if (!parsed || parsed.records.length === 0) return false;
  let hasProof = allowStatusOnly;
  for (const record of parsed.records) {
    const code = pitneyCode(record);
    const words = pitneyAllWords(record);
    const allTextMatches = words.length > 0 && words.every(text => ALREADY_CANCELLED_TEXT.test(normalizeCarrierText(text)));
    const provesCancelled = (code !== null && ALREADY_CANCELLED_CODES.has(code) && (words.length === 0 || allTextMatches))
      || (!hasErrorCode(record) && allTextMatches);
    if (provesCancelled) {
      hasProof = true;
      continue;
    }
    const affirmativeStatusOnly = !hasErrorCode(record) && words.length === 0 && readCancelStatus(record, httpStatus) === "cancelled";
    if (!affirmativeStatusOnly) return false;
  }
  return hasProof;
}

/** Explicit refund status from a confirmed cancel reply, defaulting to INITIATED when only voided/cancelled is stated. */
function confirmedRefundStatus(body: unknown): string {
  if (typeof body === "object" && body !== null && !Array.isArray(body)) {
    const root = body as Record<string, unknown>;
    if (root.refundStatus === "APPROVED" || root.refundStatus === "INITIATED") return root.refundStatus;
    const entries = Array.isArray(root.errors)
      ? (root.errors as unknown[]).filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null && !Array.isArray(e))
      : [];
    for (const entry of entries) {
      if (entry.refundStatus === "APPROVED" || entry.refundStatus === "INITIATED") return entry.refundStatus;
    }
    if (root.status === "APPROVED" || root.status === "INITIATED") return root.status;
    for (const entry of entries) {
      if (entry.status === "APPROVED" || entry.status === "INITIATED") return entry.status;
    }
  }
  return "INITIATED";
}

/**
 * PB found this shipment and showed it is still a live label: the void window
 * has passed. Every non-empty text field across the payload must match; any
 * unrecognized, uncertain, contradictory, or voided-status field fails closed.
 */
function labelStillValid(body: unknown, httpStatus?: number): boolean {
  const parsed = pitneyErrors(body, httpStatus);
  if (!parsed || parsed.records.length === 0 || parsed.sawCancelledStatus) return false;
  return parsed.records.every(record => {
    const code = pitneyCode(record);
    const words = pitneyAllWords(record);
    const allTextMatches = words.length > 0 && words.every(text => STILL_VALID_TEXT.test(normalizeCarrierText(text)));
    if (code === STILL_VALID_CODE) {
      return words.length === 0 || allTextMatches;
    }
    return !hasErrorCode(record) && allTextMatches;
  });
}

const isPdf = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-";

/** Downloads a label PDF PB made. Its link lasts about a day. */
export async function downloadPdf(ctx: PluginContext, mode: PitneyMode, url: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    if (!isLabelUrl(url, mode)) throw new Error("not a label link");
    const response = await ctx.http!.fetch(url, { redirect: "manual" });
    const bytes = response.ok ? await readBytes(response, MAX_PDF_BYTES) : new Uint8Array();
    if (!isPdf(bytes)) throw new Error("not a PDF");
    return bytes;
  } catch {
    throw new PitneyError("not_started", "Ship could not download the label PDF yet. Try again in a minute.");
  }
}

const MAX_PDF_BASE64_CHARS = Math.ceil(MAX_PDF_BYTES * 4 / 3) + 4;

function decodePdfBase64(raw: string): Uint8Array<ArrayBuffer> | null {
  const compact = raw.replace(/\s+/g, "");
  if (!compact || compact.length > MAX_PDF_BASE64_CHARS || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = atob(compact);
  } catch {
    return null;
  }
  if (decoded.length < 5 || decoded.length > MAX_PDF_BYTES) return null;
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
  return isPdf(bytes) ? bytes : null;
}

/** A printable label PDF returned by Pitney Bowes's Reprint Shipment endpoint. */
export type PbReprint = { url: string } | { bytes: Uint8Array<ArrayBuffer> };

function readReprint(body: unknown, mode: PitneyMode, shipmentId: string): PbReprint | null {
  if (typeof body !== "object" || body === null || Array.isArray(body) || hasErrorPayload(body)) return null;
  const value = body as Record<string, unknown>;
  if (value.shipmentId !== undefined && value.shipmentId !== null && value.shipmentId !== shipmentId) return null;
  const documents = (Array.isArray(value.documents) ? value.documents as unknown[] : []).filter((item): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && "fileFormat" in item && item.fileFormat === "PDF" && (!("type" in item) || item.type === "SHIPPING_LABEL"));
  const linked = documents.find(item => item.contentType === "URL" && isLabelUrl(item.contents, mode));
  if (linked) return { url: linked.contents as string };
  for (const item of documents) {
    if (item.contentType !== "BASE64") continue;
    const page = Array.isArray(item.pages) && item.pages.length === 1 ? item.pages[0] as { contents?: unknown } | null : null;
    for (const contents of [item.contents, page?.contents]) {
      const bytes = typeof contents === "string" ? decodePdfBase64(contents) : null;
      if (bytes) return { bytes };
    }
  }
  return null;
}

/** A sign-in kept between requests. It can buy postage, so it is encrypted under the API secret. */
interface KeptToken { iv: number[]; sealed: number[]; expiresAt: number }
const tokenKey = async (keys: PitneyKeys) => `cache:pitney-token:${(await sha256Hex(`token\n${await keyBinding(keys)}`)).slice(0, 32)}`;
const sealingKey = async ({ apiSecret }: PitneyKeys) => crypto.subtle.importKey("raw",
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ship-token\n${apiSecret}`)), "AES-GCM", false, ["encrypt", "decrypt"]);

const SIGN_IN_REJECTED = "Ship could not sign in to Pitney Bowes. Try again in a minute.";
const UNREACHABLE = "Ship could not reach Pitney Bowes. Try again in a minute.";
const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** Pitney Bowes with this store's keys, for one request. Every method signs in first, and a failure there is always `not_started`. */
export function pitney(ctx: PluginContext, keys: PitneyKeys, cache = true) {
  const { api } = HOSTS[keys.mode];
  let pass: Promise<string> | undefined;

  async function newToken(): Promise<string> {
    let response: Response;
    try {
      response = await ctx.http!.fetch(`${api}/oauth/token`, {
        method: "POST", redirect: "manual", body: "grant_type=client_credentials",
        headers: { authorization: `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${keys.apiKey}:${keys.apiSecret}`)))}`, "content-type": "application/x-www-form-urlencoded" },
      });
    } catch {
      throw new PitneyError("not_started", UNREACHABLE);
    }
    if ([400, 401, 403].includes(response.status)) {
      throw new PitneyError("not_started", "Pitney Bowes did not accept the API key and secret. An Administrator can check them in Shipping settings.");
    }
    const body = await readJson(response) as Record<string, unknown> | undefined;
    const token = body?.access_token, lasts = Number(body?.expiresIn ?? body?.expires_in);
    if (!response.ok || typeof token !== "string" || !token || !Number.isFinite(lasts) || lasts <= 0) throw new PitneyError("not_started", SIGN_IN_REJECTED);
    if (!cache) return token;
    try {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(keys), new TextEncoder().encode(token)));
      await ctx.kv.set(await tokenKey(keys), { iv: [...iv], sealed: [...sealed], expiresAt: Date.now() + lasts * 1000 } satisfies KeptToken);
    } catch { /* the next request signs in again */ }
    return token;
  }

  async function keptToken(): Promise<string> {
    try {
      const kept = await ctx.kv.get<KeptToken>(await tokenKey(keys));
      if (kept && kept.expiresAt > Date.now() + 60_000) {
        return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(kept.iv) }, await sealingKey(keys), new Uint8Array(kept.sealed)));
      }
    } catch { /* unreadable: sign in again */ }
    return newToken();
  }

  const signIn = () => pass ??= cache ? keptToken() : newToken();

  /** Only `fetch` can fail after the sign-in, so a PitneyError from here always means the request never left the store. */
  async function call(method: string, path: string, options: { body?: unknown; transactionId?: string } = {}): Promise<Response> {
    const token = await signIn();
    let response: Response;
    try {
      response = await ctx.http!.fetch(`${api}/shippingservices${path}`, {
        method, redirect: "manual",
        headers: {
          authorization: `Bearer ${token}`, "content-type": "application/json", "x-pb-unifiederrorstructure": "true",
          ...(options.transactionId ? { "x-pb-transactionid": options.transactionId } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch (error) {
      if (error instanceof BudgetError) throw new PitneyError("not_started", UNREACHABLE);
      throw error;
    }
    // PB rejected this pass: forget it, so the next request signs in again instead of reusing a dead one.
    if (cache && response.status === 401) await ctx.kv.delete(await tokenKey(keys)).catch(() => false);
    return response;
  }

  return {
    signIn,
    /** Signs in with the keys themselves, whatever pass was kept: this is what proves new keys. */
    check: async () => { pass = newToken(); await pass; },
    forget: async () => { await ctx.kv.delete(await tokenKey(keys)); },

    /** What one service would cost, in cents. */
    async quote(shipment: PbShipment): Promise<number> {
      let response: Response;
      try {
        response = await call("POST", "/v1/rates", { body: shipmentBody(keys.shipperId, shipment, false) });
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("not_started", UNREACHABLE);
      }
      const body = await readJson(response);
      // A rejected sign-in, a timeout or a throttle says nothing about this package. Calling
      // it a refusal would show the service as unavailable and steer the merchant to another one.
      if (response.status === 401 || response.status === 403) throw new PitneyError("not_started", SIGN_IN_REJECTED);
      if (response.status === 408 || response.status === 429) throw new PitneyError("not_started", "Pitney Bowes is busy. Try again in a minute.");
      if (isRefusal(response.status)) throw new PitneyError("refused", refusalText(body));
      const price = response.ok ? quotedPrice(body, shipment.service) : null;
      if (price === null) throw new PitneyError("not_started", "Pitney Bowes did not return a price. Try again in a minute.");
      return price;
    },

    /** Buys the label. The store's Pitney Bowes account is charged once PB answers with a label. */
    async buy(shipment: PbShipment, transactionId: string): Promise<PbLabel> {
      let response: Response;
      try {
        response = await call("POST", "/v1/shipments?includeDeliveryCommitment=false", { body: shipmentBody(keys.shipperId, shipment, true), transactionId });
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("unknown", "no answer came back");
      }
      // PB rejected the pass before reading the purchase: nothing was bought.
      if (response.status === 401) throw new PitneyError("not_started", SIGN_IN_REJECTED);
      const answer = await readJson(response);
      // A 4xx is PB refusing the request; a 5xx or a garbled answer may still have bought a label.
      if (isRefusal(response.status)) throw new PitneyError("refused", refusalText(answer));
      const label = response.ok ? readLabel(answer, keys.mode) : null;
      if (!label) throw new PitneyError("unknown", whyNotLabel(response.status, answer));
      return label;
    },

    /**
     * The label PB made for a purchase whose answer was lost, or null if PB finds none.
     * Null means "not bought" only within PURCHASE_LOOKUP_WINDOW_MS of the purchase. A
     * `refused` error is PB declining the lookup itself; `not_started` is worth trying again.
     */
    async find(transactionId: string): Promise<PbLabel | null> {
      let response: Response;
      try {
        response = await call("GET", `/v1/shipments?originalTransactionId=${encodeURIComponent(transactionId)}&carrier=USPS`);
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("not_started", "Ship could not reach Pitney Bowes to check the last label. Try again in a minute.");
      }
      if (response.status === 404) return null;
      const label = response.ok ? readLabel(await readJson(response), keys.mode) : null;
      if (!label) {
        const declined = isRefusal(response.status) && response.status !== 401 && response.status !== 403;
        throw new PitneyError(declined ? "refused" : "not_started", "Pitney Bowes could not say whether the last label was bought. Try again in a minute.");
      }
      return label;
    },

    /**
     * Voids an unused label and returns PB's refund state. After the DELETE is sent:
     * - a confirmed cancel, or an answer that the shipment is already cancelled, is cancelled;
     * - an answer that shows the label is still live (`provesLabelValid`) is `refused`;
     * - HTTP 401 and 403, and a 4xx that does not show the label is still live, are `refused`
     *   with `provesLabelValid` false: they do not show what an earlier lost cancel did;
     * - a 5xx, a 408, a 429, a timeout or a garbled answer is `unknown`: PB may have voided
     *   the label, so Ship must never call it uncancelled.
     */
    async void(shipmentId: string): Promise<string> {
      let response: Response;
      try {
        response = await call("DELETE", `/v1/shipments/${encodeURIComponent(shipmentId)}?carrier=USPS&cancelInitiator=SHIPPER`, { transactionId: newTransactionId() });
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("unknown", "Pitney Bowes did not answer the cancel.");
      }
      const answer = await readJson(response) as Record<string, unknown> | undefined;
      // An auth failure does not describe the shipment, even if the body happens to carry a cancel code.
      if (response.status === 401 || response.status === 403) throw new PitneyError("refused", refusalText(answer));
      if (isRefusal(response.status)) {
        const cancelled = alreadyCancelled(answer, response.status, false);
        const stillValid = labelStillValid(answer, response.status);
        if (cancelled && !stillValid) return confirmedRefundStatus(answer);
        throw new PitneyError("refused", refusalText(answer), stillValid && !cancelled);
      }
      if (response.ok) {
        const status = answer && typeof answer === "object" && !Array.isArray(answer) ? readCancelStatus(answer, response.status) : "conflict";
        if (status !== "conflict") {
          if (!hasErrorPayload(answer)) {
            if (status === "cancelled") return confirmedRefundStatus(answer);
          } else {
            const cancelled = alreadyCancelled(answer, response.status, status === "cancelled");
            const stillValid = labelStillValid(answer, response.status);
            if (cancelled && !stillValid) return confirmedRefundStatus(answer);
            if (stillValid && !cancelled) throw new PitneyError("refused", refusalText(answer), true);
          }
        }
      }
      throw new PitneyError("unknown", "Pitney Bowes did not confirm the cancel.");
    },

    /**
     * Asks PB for an existing shipment's PDF again. PB counts at most three of these per shipment; none buys postage.
     * - `not_started`: PB rejected the sign-in, so nothing was counted.
     * - `refused`: PB said no (not found, voided, or all three used).
     * - `unknown`: it was sent and gave no usable PDF; PB may have counted it.
     */
    async reprint(shipmentId: string): Promise<PbReprint> {
      let response: Response;
      try {
        response = await call("GET", `/v1/shipments/${encodeURIComponent(shipmentId)}?carrier=USPS`);
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("unknown", "Pitney Bowes did not answer the reprint.");
      }
      if (response.status === 401) throw new PitneyError("not_started", SIGN_IN_REJECTED);
      const answer = await readJson(response);
      if (isRefusal(response.status)) throw new PitneyError("refused", refusalText(answer));
      const found = response.ok ? readReprint(answer, keys.mode, shipmentId) : null;
      if (!found) throw new PitneyError("unknown", "Pitney Bowes did not return a printable label PDF.");
      return found;
    },

    /** Where one label is now, as the carrier's latest scan says, or null when PB has nothing for it. */
    async track(tracking: string): Promise<Delivery | null> {
      let response: Response;
      try {
        response = await call("GET", `/v1/tracking/${encodeURIComponent(tracking)}?packageIdentifierType=TrackingNumber`);
      } catch (error) {
        throw error instanceof PitneyError ? error : new PitneyError("not_started", UNREACHABLE);
      }
      if (response.status === 404 || response.status === 400) return null;
      const body = await readJson(response) as Record<string, unknown> | undefined;
      if (!response.ok || !body) throw new PitneyError("not_started", "Pitney Bowes could not say where this label is. Try again in a minute.");
      const scans = Array.isArray(body.scanDetailsList) ? body.scanDetailsList as Record<string, unknown>[] : [];
      const latest = scans.map(scan => ({ scan, at: scanTime(scan.eventDate, scan.eventTime, scan.eventTimeOffset) })).sort((a, b) => (a.at < b.at ? 1 : -1))[0];
      // PB names the package's current status beside the scans; a Delivered status with its delivery time wins over any scan.
      const status = typeof body.status === "string" ? body.status : typeof body.currentStatus === "string" ? body.currentStatus : null;
      if (status === "Delivered") return deliveryFromScan("Delivered", latest?.scan.scanDescription, scanTime(body.deliveryDate, body.deliveryTime, body.deliveryTimeOffset, latest ? new Date(latest.at) : undefined));
      if (!latest) return status ? deliveryFromScan(status, null, new Date().toISOString()) : null;
      return deliveryFromScan(latest.scan.packageStatus ?? status, latest.scan.scanDescription, latest.at);
    },
  };
}
