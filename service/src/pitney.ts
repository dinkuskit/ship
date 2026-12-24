import { NOT_ONE_LINE } from "./order.js";
import { deliveryFromScan, scanTime, type Delivery } from "./delivery.js";

/**
 * Pitney Bowes Shipping API calls for USPS labels (PB Expedited, carrier "USPS").
 * Only the sandbox for now: live postage waits for Ronald's word and DinkusKit's
 * PB merchant sign-up link. Ported from the plugin's src/pb-sandbox.js.
 */
export const PB_SANDBOX_ORIGIN = "https://shipping-api-sandbox.pitneybowes.com";
/** Pitney Bowes's production API; nothing calls it until live postage is turned on. */
export const PB_PRODUCTION_ORIGIN = "https://shipping-api.pitneybowes.com";
/**
 * Pitney Bowes's sandbox Merchant Portal, where a store owner signs up for their own PB
 * postage account under DinkusKit's developer account (production is www.pbshippingmerchant.pitneybowes.com).
 */
export const PB_SANDBOX_SIGNUP_ORIGIN = "https://developer.pbshippingmerchant.pitneybowes.com";
/** Where the sandbox serves label PDFs; nothing else is downloaded. */
export const PB_SANDBOX_LABEL_HOST = "stg-labels-cls.gcs.pitneybowes.com";
/** PB's service ids for the three services Ship offers (PB carrier reference, PB Expedited). */
export const PB_SERVICE_IDS = { GA: "UGA", PM: "PM", EM: "EM" } as const;
export type PbService = keyof typeof PB_SERVICE_IDS;

const TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 1_000_000;
/** A Durable Object SQLite row holds at most 2 MB; a letter-size label is far smaller. */
const MAX_PDF_BYTES = 1_500_000;

export interface PbConfig { apiKey: string; apiSecret: string; shipperId: string; origin: string }
export interface PbAddress { name: string; company?: string; lines: string[]; city: string; state: string; zip: string }
export interface PbShipment {
  from: PbAddress; to: PbAddress; service: PbService;
  weightOz: number; lengthIn: number; widthIn: number; heightIn: number;
}
export interface PbLabel { shipmentId: string; tracking: string; priceCents: number;
  /** PB's link to the label PDF as given, or null when it gave none. Only `downloadPdf` decides whether Ship may open it. */
  pdfUrl: string | null }
/** A printable label PDF returned by Pitney Bowes's Reprint Shipment endpoint. */
export type PbReprintDocument = { kind: "url"; url: string } | { kind: "bytes"; bytes: Uint8Array };
/** A store owner's own PB postage account, as PB describes it once they connect it. */
export interface PbMerchant { shipperId: string; company: string | null; email: string | null; accountNumber: string | null }
/** What Ship already knows about the owner, filled into PB's sign-up form. */
export interface SignupPrefill {
  email?: string; name?: string; company?: string;
  line1?: string; line2?: string; city?: string; state?: string; postalCode?: string;
}

/**
 * Why a call failed.
 * - `refused`: PB answered and said no (bad address, too heavy, no postage balance). Nothing was bought.
 * - `not_started`: the purchase was never sent, or PB could not be reached for a lookup.
 * - `unknown`: a purchase or a cancel was sent and PB gave no usable answer, so a label
 *   may exist, or a label may already be voided.
 */
export class PitneyError extends Error {
  /** For an "unknown" purchase, plain words on why PB's answer was not a label, for the owner's page. */
  constructor(
    readonly kind: "refused" | "not_started" | "unknown",
    message: string,
    readonly detail: string | null = null,
    /**
     * True only for a cancel refusal where Pitney Bowes showed this shipment is still
     * a live label (the void window has passed). Auth failures and other refusals
     * leave this false: they do not show whether an earlier cancel went through.
     */
    readonly provesLabelValid = false,
  ) {
    super(message);
    this.name = "PitneyError";
  }
}

/** The sandbox keys, or null while Ronald has not set them. */
export function pitneyConfig(env: Env): PbConfig | null {
  if (env.PB_ENVIRONMENT !== "sandbox") return null;
  const { PB_API_KEY: apiKey, PB_API_SECRET: apiSecret, PB_SHIPPER_ID: shipperId } = env;
  return apiKey && apiSecret && shipperId ? { apiKey, apiSecret, shipperId, origin: PB_SANDBOX_ORIGIN } : null;
}

/** Reads a body of at most `max` bytes, and stops at the limit whatever Content-Length said (or if it is absent). */
export async function readBytes(source: Request | Response, max: number, tooLarge = () => new Error("response too large")): Promise<Uint8Array> {
  const reader = source.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooLarge();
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
  const clean = typeof text === "string" ? text.replace(new RegExp(NOT_ONE_LINE.source, "g"), " ").replace(/ {2,}/g, " ").trim().slice(0, 200) : "";
  return clean ? `Pitney Bowes said: ${clean}` : "Pitney Bowes refused the label.";
}

let cachedToken: { key: string; token: string; expiresAt: number } | undefined;

async function accessToken(config: PbConfig): Promise<string> {
  if (cachedToken?.key === config.apiKey && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  let response: Response;
  try {
    response = await fetch(`${config.origin}/oauth/token`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${config.apiKey}:${config.apiSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new PitneyError("not_started", "Ship could not reach Pitney Bowes. Try again in a minute.");
  }
  const body = await readJson(response) as Record<string, unknown> | undefined;
  const token = body?.access_token;
  const expiresIn = Number(body?.expiresIn ?? body?.expires_in);
  if (!response.ok || typeof token !== "string" || !token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new PitneyError("not_started", "Ship could not sign in to Pitney Bowes. DinkusKit has been told; try again later.");
  }
  cachedToken = { key: config.apiKey, token, expiresAt: Date.now() + expiresIn * 1000 };
  return token;
}

function address(value: PbAddress) {
  return {
    name: value.name, ...(value.company ? { company: value.company } : {}), addressLines: value.lines,
    cityTown: value.city, stateProvince: value.state, postalCode: value.zip, countryCode: "US",
  };
}

function shipmentBody(config: PbConfig, shipment: PbShipment, withLabel: boolean) {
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
    shipmentOptions: [{ name: "SHIPPER_ID", value: config.shipperId }],
    ...(withLabel ? {
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", size: "DOC_8X11", fileFormat: "PDF", printDialogOption: "NO_PRINT_DIALOG" }],
    } : {}),
  };
}

function cents(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value * 100) : null;
}

export function isLabelUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === PB_SANDBOX_LABEL_HOST && url.port === "" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * Why PB's shipment answer is not a label, in plain words the owner's page can show
 * and a journey can name: the status, or the first field Ship could not read. Never a
 * link, a token or PB's text.
 */
export function whyNotLabel(status: number, body: unknown): string {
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

/** PB's PDF link: one Ship can open when there is one, else the first secure link given, else null. */
function labelLink(documents: unknown): string | null {
  const links = (Array.isArray(documents) ? documents as Record<string, unknown>[] : [])
    .filter(item => typeof item === "object" && item !== null && item.contentType === "URL" && item.fileFormat === "PDF")
    .map(item => item.contents);
  return links.find(isLabelUrl) ?? links.find((link): link is string => typeof link === "string" && link.length <= 4096 && /^https:\/\//i.test(link) && URL.canParse(link)) ?? null;
}

/**
 * A bought label from PB's answer, or null when the answer is not one. The shipment id,
 * tracking number and price make it a paid label. Its PDF link does not: a label whose
 * link is missing or on a host Ship does not open yet was still paid for.
 */
function readLabel(body: unknown): PbLabel | null {
  const value = body as Record<string, unknown> | undefined;
  const rate = Array.isArray(value?.rates) ? (value.rates as Record<string, unknown>[])[0] : undefined;
  const tracking = value?.parcelTrackingNumber;
  const shipmentId = value?.shipmentId;
  const priceCents = cents(rate?.totalCarrierCharge);
  if (typeof shipmentId !== "string" || !shipmentId || shipmentId.length > 100 ||
      typeof tracking !== "string" || !tracking || tracking.length > 64 || NOT_ONE_LINE.test(tracking) || priceCents === null) {
    return null;
  }
  return { shipmentId, tracking, priceCents, pdfUrl: labelLink(value?.documents) };
}

/**
 * Signs in (a failure there is a PitneyError, thrown before anything is sent) and sends
 * one request. Only `fetch` can fail after that, so a PitneyError from here always
 * means the request never left Ship.
 */
async function call(config: PbConfig, method: string, path: string, options: { body?: unknown; transactionId?: string } = {}): Promise<Response> {
  const token = await accessToken(config);
  const response = await fetch(`${config.origin}/shippingservices${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", "x-pb-unifiederrorstructure": "true",
      ...(options.transactionId ? { "x-pb-transactionid": options.transactionId } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // PB rejected this pass: forget it, so the next call signs in again instead of
  // reusing a dead pass for every purchase, quote and cancel until it expires.
  if (response.status === 401 && cachedToken?.key === config.apiKey && cachedToken.token === token) cachedToken = undefined;
  return response;
}

const SIGN_IN_REJECTED = "Ship could not sign in to Pitney Bowes. Try again in a minute.";

/**
 * The price of the one rate PB quoted, in cents, or null when the answer is not a
 * price for the service and carrier Ship asked about. A rate for another service
 * must never stand in for the one the owner will buy.
 */
function quotedPrice(body: unknown, service: PbService): number | null {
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

/** What one service would cost, in cents. */
export async function quote(config: PbConfig, shipment: PbShipment): Promise<number> {
  let response: Response;
  try {
    response = await call(config, "POST", "/v1/rates", { body: shipmentBody(config, shipment, false) });
  } catch (error) {
    if (error instanceof PitneyError) throw error;
    throw new PitneyError("not_started", "Ship could not reach Pitney Bowes. Try again in a minute.");
  }
  const body = await readJson(response);
  // A rejected sign-in, a timeout or a throttle says nothing about this package. Calling
  // it a refusal would show the service as "not available" in the rate shop and steer the
  // owner to another service; failing the quote asks them to try again instead.
  if (response.status === 401 || response.status === 403) throw new PitneyError("not_started", SIGN_IN_REJECTED);
  if (response.status === 408 || response.status === 429) throw new PitneyError("not_started", "Pitney Bowes is busy. Try again in a minute.");
  if (response.status >= 400 && response.status < 500) throw new PitneyError("refused", refusalText(body));
  const price = response.ok ? quotedPrice(body, shipment.service) : null;
  if (price === null) throw new PitneyError("not_started", "Pitney Bowes did not return a price. Try again in a minute.");
  return price;
}

/** Buys the label. The store's PB postage account is charged once PB answers with a label. */
export async function buy(config: PbConfig, shipment: PbShipment, transactionId: string): Promise<PbLabel> {
  const body = shipmentBody(config, shipment, true);
  // Before this point nothing was sent, so a failure means nothing was bought.
  await accessToken(config);
  let response: Response;
  try {
    response = await call(config, "POST", "/v1/shipments?includeDeliveryCommitment=false", { body, transactionId });
  } catch (error) {
    // The sign-in inside `call` failed (the cached pass lapsed or was dropped since the
    // check above): the POST was never sent, so nothing was bought.
    if (error instanceof PitneyError) throw error;
    throw new PitneyError("unknown", "Pitney Bowes did not answer.", "no answer came back");
  }
  // PB rejected the pass before reading the purchase: nothing was bought, and the
  // pass is already forgotten, so trying again signs in afresh.
  if (response.status === 401) throw new PitneyError("not_started", SIGN_IN_REJECTED);
  const answer = await readJson(response);
  // A 4xx is PB refusing the request; a 5xx or a garbled answer may still have bought a label.
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    throw new PitneyError("refused", refusalText(answer));
  }
  const label = response.ok ? readLabel(answer) : null;
  if (!label) {
    const detail = whyNotLabel(response.status, answer);
    console.error("ship pitney shipments unconfirmed", JSON.stringify({ status: response.status, detail }));
    throw new PitneyError("unknown", "Pitney Bowes did not confirm the label.", detail);
  }
  return label;
}

/**
 * How long PB can find a purchase by its transaction id. A "not found" after that says
 * nothing about whether the label was bought.
 */
export const PURCHASE_LOOKUP_WINDOW_MS = 24 * 3_600_000;

/**
 * The label PB made for a purchase whose answer was lost, or null if PB finds none.
 * Null means "not bought" only within PURCHASE_LOOKUP_WINDOW_MS of the purchase. A
 * `refused` error is PB declining the lookup itself; `not_started` is worth trying again.
 */
export async function findPurchase(config: PbConfig, transactionId: string): Promise<PbLabel | null> {
  let response: Response;
  try {
    response = await call(config, "GET", `/v1/shipments?originalTransactionId=${encodeURIComponent(transactionId)}&carrier=USPS`);
  } catch {
    throw new PitneyError("not_started", "Ship could not reach Pitney Bowes to check the last label. Try again in a minute.");
  }
  const answer = await readJson(response);
  if (response.status === 404) return null;
  const label = response.ok ? readLabel(answer) : null;
  if (!label) {
    const declined = response.status >= 400 && response.status < 500 && ![401, 403, 408, 429].includes(response.status);
    throw new PitneyError(declined ? "refused" : "not_started", "Pitney Bowes could not say whether the last label was bought. Try again in a minute.");
  }
  return label;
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

/**
 * Voids an unused label; USPS refunds it to the store's postage account, which can take up to
 * 14 days. After the DELETE is sent:
 * - a confirmed cancel, or an answer that the shipment is already cancelled, is cancelled;
 * - an answer that shows the label is still live (`provesLabelValid`) is `refused`;
 * - HTTP 401 and 403, and a 4xx that does not show the label is still live, are `refused`
 *   with `provesLabelValid` false: they do not show what an earlier lost cancel did;
 * - a 5xx, a 408, a 429, a timeout or a garbled answer is `unknown`: PB may have voided
 *   the label, so Ship must never call it uncancelled.
 * Signing in to PB is the only step before the cancel is sent, so failing there stays `not_started`.
 */
export async function voidLabel(config: PbConfig, shipmentId: string): Promise<string> {
  let response: Response;
  try {
    response = await call(config, "DELETE", `/v1/shipments/${encodeURIComponent(shipmentId)}?carrier=USPS&cancelInitiator=SHIPPER`, { transactionId: newTransactionId() });
  } catch (error) {
    if (error instanceof PitneyError) throw error;
    throw new PitneyError("unknown", "Ship asked Pitney Bowes to cancel this label but got no answer, so Ship does not know yet whether it is cancelled.");
  }
  const answer = await readJson(response) as Record<string, unknown> | undefined;
  // An auth failure on the DELETE does not describe the shipment, even if the body
  // happens to carry a cancel code. It neither voids the label nor shows it is live.
  if (response.status === 401 || response.status === 403) {
    throw new PitneyError("refused", refusalText(answer));
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    const cancelled = alreadyCancelled(answer, response.status, false);
    const stillValid = labelStillValid(answer, response.status);
    if (cancelled && !stillValid) return confirmedRefundStatus(answer);
    throw new PitneyError("refused", refusalText(answer), null, stillValid && !cancelled);
  }
  if (response.ok) {
    const rootCancelStatus = answer && typeof answer === "object" && !Array.isArray(answer)
      ? readCancelStatus(answer, response.status)
      : "conflict";
    const topAffirmative = rootCancelStatus === "cancelled";
    const hasErrors = hasErrorPayload(answer);
    if (rootCancelStatus !== "conflict") {
      if (topAffirmative && !hasErrors) return confirmedRefundStatus(answer);
      if (hasErrors) {
        const cancelled = alreadyCancelled(answer, response.status, topAffirmative);
        const stillValid = labelStillValid(answer, response.status);
        if (cancelled && !stillValid) return confirmedRefundStatus(answer);
        if (stillValid && !cancelled) throw new PitneyError("refused", refusalText(answer), null, true);
      }
    }
  }
  console.error("ship pitney cancel unconfirmed", JSON.stringify({ status: response.status }));
  throw new PitneyError("unknown", "Pitney Bowes did not confirm the cancel, so Ship does not know yet whether this label is cancelled.");
}

/** Downloads the label PDF PB made; its link only lasts about a day, so Ship keeps a copy. */
export async function downloadPdf(url: string): Promise<Uint8Array> {
  if (!isLabelUrl(url)) {
    // The host alone, so whoever runs Ship can see which one PB used; never the link, which can carry a token.
    const host = URL.canParse(url) ? new URL(url).hostname.replace(/[^A-Za-z0-9.-]/g, "").slice(0, 80) : "";
    console.error("ship pitney label link not opened", JSON.stringify({ host }));
    throw new PitneyError("not_started", "The label link is not a Pitney Bowes label.");
  }
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`status ${response.status}`);
    const bytes = await readBytes(response, MAX_PDF_BYTES);
    if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") throw new Error("not a PDF");
    return bytes;
  } catch {
    throw new PitneyError("not_started", "Ship could not download the label PDF yet. Try again in a minute.");
  }
}

const MAX_PDF_BASE64_CHARS = Math.ceil(MAX_PDF_BYTES * 4 / 3) + 4;

function decodePdfBase64(raw: string): Uint8Array | null {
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
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") return null;
  return bytes;
}

function readReprintDocument(body: unknown, expectedShipmentId: string): PbReprintDocument | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  if (hasErrorPayload(body)) return null;
  const value = body as Record<string, unknown>;
  if (value.shipmentId !== undefined && value.shipmentId !== null) {
    if (typeof value.shipmentId !== "string" || value.shipmentId !== expectedShipmentId) return null;
  }
  const documents = Array.isArray(value.documents) ? value.documents : [];
  const shippingDocs = documents.filter((item): item is Record<string, unknown> =>
    typeof item === "object" && item !== null && !Array.isArray(item)
    && item.fileFormat === "PDF"
    && (item.type === undefined || item.type === "SHIPPING_LABEL"),
  );
  const urlDoc = shippingDocs.find(item => item.contentType === "URL" && isLabelUrl(item.contents));
  if (urlDoc) return { kind: "url", url: urlDoc.contents as string };
  for (const item of shippingDocs) {
    if (item.contentType !== "BASE64") continue;
    if (typeof item.contents === "string") {
      const bytes = decodePdfBase64(item.contents);
      if (bytes) return { kind: "bytes", bytes };
    }
    if (Array.isArray(item.pages) && item.pages.length === 1) {
      const page = item.pages[0] as Record<string, unknown> | null | undefined;
      if (page && typeof page === "object" && typeof page.contents === "string") {
        const bytes = decodePdfBase64(page.contents);
        if (bytes) return { kind: "bytes", bytes };
      }
    }
  }
  return null;
}

/**
 * Reprints an existing bought shipment's label PDF (GET /v1/shipments/{shipmentId}).
 * Pitney Bowes allows at most three reprint calls per shipment and never buys new postage.
 * - `not_started`: OAuth failed or PB rejected our token (401) before processing the reprint.
 * - `refused`: PB answered 4xx (e.g. 404 not found, 400/403/422 cap reached or voided).
 * - `unknown`: the GET was sent and failed transiently (network, timeout, 408, 429, 5xx) or
 *   returned no usable PDF document; PB may have counted one of the three reprint attempts.
 */
export async function reprintShipment(config: PbConfig, shipmentId: string, carrier = "USPS"): Promise<PbReprintDocument> {
  const normalizedCarrier = carrier.trim().toUpperCase() || "USPS";
  // Sign in before sending the GET so an auth outage never counts as a reprint attempt.
  await accessToken(config);
  let response: Response;
  try {
    response = await call(config, "GET", `/v1/shipments/${encodeURIComponent(shipmentId)}?carrier=${encodeURIComponent(normalizedCarrier)}`);
  } catch (error) {
    if (error instanceof PitneyError) throw error;
    throw new PitneyError("unknown", "Ship asked Pitney Bowes to reprint this label but got no answer.");
  }
  // `call` has already forgotten the rejected pass.
  if (response.status === 401) throw new PitneyError("not_started", SIGN_IN_REJECTED);
  const answer = await readJson(response);
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    throw new PitneyError("refused", refusalText(answer));
  }
  if (response.ok) {
    const doc = readReprintDocument(answer, shipmentId);
    if (doc) return doc;
  }
  console.error("ship pitney reprint unconfirmed", JSON.stringify({ status: response.status }));
  throw new PitneyError("unknown", "Pitney Bowes did not return a printable label PDF.");
}

/**
 * PB's sign-up page for a new postage account under DinkusKit's developer account,
 * with what Ship knows filled in. PB has no way back to Ship afterwards; the owner
 * returns and connects the account.
 */
export function signupUrl(developerId: string, prefill: SignupPrefill): string {
  const [first, ...rest] = (prefill.name ?? "").trim().split(/\s+/);
  const params: Record<string, string | undefined> = {
    developerID: developerId, fName: first || undefined, lName: rest.join(" ") || undefined, email: prefill.email,
    companyName: prefill.company, addressLine1: prefill.line1, addressLine2: prefill.line2,
    city: prefill.city, state: prefill.state, postalCode: prefill.postalCode,
  };
  const query = Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
  return `${PB_SANDBOX_SIGNUP_ORIGIN}/create/accountInfo?${query}`;
}

function oneLine(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.length <= max && !NOT_ONE_LINE.test(value) ? value.trim() : null;
}

/**
 * Finds the owner's PB postage account from the username and password they signed up
 * with, and returns its Shipper ID. PB sees the password; Ship passes it on once and
 * never keeps it.
 */
export async function authorizeMerchant(config: PbConfig, developerId: string, username: string, password: string): Promise<PbMerchant> {
  let response: Response;
  try {
    response = await call(config, "POST", `/v1/developers/${encodeURIComponent(developerId)}/merchants/credentials`, { body: { username, password } });
  } catch (error) {
    if (error instanceof PitneyError) throw error;
    throw new PitneyError("not_started", "Ship could not reach Pitney Bowes. Try again in a minute.");
  }
  const answer = await readJson(response) as Record<string, unknown> | undefined;
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    throw new PitneyError("refused", "Pitney Bowes did not accept that username and password. Use the account you made from Ship's sign-up link.");
  }
  if (response.status >= 400 && response.status < 500) throw new PitneyError("refused", refusalText(answer));
  const shipperId = oneLine(answer?.postalReportingNumber, 100);
  if (!response.ok || !shipperId) throw new PitneyError("not_started", "Pitney Bowes did not return your account. Try again in a minute.");
  if (answer?.merchantStatus !== "ACTIVE") throw new PitneyError("refused", "Pitney Bowes says this account is not active yet. Finish signing up with Pitney Bowes, then connect it again.");
  if (answer?.paymentServicesAccountIdActive !== true) {
    throw new PitneyError("refused", "This Pitney Bowes account has no working way to pay for postage yet. Add a card in Pitney Bowes, then connect it again.");
  }
  return {
    shipperId, company: oneLine(answer?.company, 200), email: oneLine(answer?.email, 254),
    accountNumber: oneLine(answer?.paymentAccountNumber, 100),
  };
}

/**
 * Track a Parcel: where one label is now, as the carrier's latest scan says, or null
 * when PB has nothing (a label not yet scanned, or one its sandbox never tracks).
 * Throws a PitneyError when PB cannot be asked, so the daily check tries again tomorrow.
 */
export async function trackParcel(config: PbConfig, tracking: string): Promise<Delivery | null> {
  let response: Response;
  try {
    response = await call(config, "GET", `/v1/tracking/${encodeURIComponent(tracking)}?packageIdentifierType=TrackingNumber`);
  } catch {
    throw new PitneyError("not_started", "Ship could not reach Pitney Bowes.");
  }
  if (response.status === 404 || response.status === 400) return null;
  const body = await readJson(response) as Record<string, unknown> | undefined;
  if (!response.ok || !body) throw new PitneyError("not_started", `Pitney Bowes answered ${response.status}.`);
  const scans = Array.isArray(body.scanDetailsList) ? body.scanDetailsList as Record<string, unknown>[] : [];
  const latest = scans.map(scan => ({ scan, at: scanTime(scan.eventDate, scan.eventTime, scan.eventTimeOffset) })).sort((a, b) => (a.at < b.at ? 1 : -1))[0];
  // PB names the package's current status beside the scans; a Delivered status with its delivery time wins over any scan.
  const status = typeof body.status === "string" ? body.status : typeof body.currentStatus === "string" ? body.currentStatus : null;
  if (status === "Delivered") return deliveryFromScan("Delivered", latest?.scan.scanDescription, scanTime(body.deliveryDate, body.deliveryTime, body.deliveryTimeOffset, latest ? new Date(latest.at) : undefined));
  if (!latest) return status ? deliveryFromScan(status, null, new Date().toISOString()) : null;
  return deliveryFromScan(latest.scan.packageStatus ?? status, latest.scan.scanDescription, latest.at);
}
