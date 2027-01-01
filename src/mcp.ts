import type { StorageCollection } from "emdash";
import type { PluginContext, RouteEntry } from "emdash/plugin";
import { budgeted, type Budget } from "./budget.js";
import { ShipError } from "./errors.js";
import { sha256Hex } from "./keys.js";
import { MAX_WEIGHT_OZ } from "./order.js";
import { isServiceCode } from "./pages.js";
import { reviewShipment, shipStore, type LabelRow, type OrderRow } from "./store.js";

type Fields = Record<string, unknown>;
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const hex = (value: unknown, length: number): value is string => typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
const bytes = (value: string) => Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
const orders = (ctx: PluginContext) => ctx.storage.orders as StorageCollection<OrderRow>;
const labels = (ctx: PluginContext) => ctx.storage.labels as StorageCollection<LabelRow>;

class Refusal extends Error {
  constructor(readonly code: string, readonly status: number, message: string) {
    super(`${code}: ${message}`);
    this.name = "PluginRouteError";
  }
}
function deny(message = "Not authorized"): never { throw new Refusal("FORBIDDEN", 403, message); }
function invalid(): never { throw new Refusal("INVALID_INPUT", 400, "Invalid shipment request"); }
function conflict(): never { throw new Refusal("COMMAND_CONFLICT", 409, "Check the shipment and review a new preview before approving."); }
const expired = () => deny("Approval expired; review and reapprove.");

// Allowlist codes, never error.message: even a ShipError can contain carrier text or customer data.
// PITNEY_BOWES, NO_ANSWER and unknown failures fall through to the sanitized 503 below.
function refuseKnown(code: string): void {
  switch (code) {
    case "EXPIRED": return expired();
    case "ORDER_CHANGED":
    case "BUSY": return conflict();
    case "NOT_FOUND": throw new Refusal(code, 404, "Shipment not found.");
    case "LIVE_POSTAGE": throw new Refusal(code, 422, "Live postage is unavailable. Use a TEST order or a manual shipment for sandbox rates and labels.");
    case "NO_SHIP_FROM": throw new Refusal(code, 409, "Ask an Administrator to save a valid U.S. ship-from address in Shipping settings.");
    case "NOT_CONNECTED": throw new Refusal(code, 409, "Ask an Administrator to connect Pitney Bowes in Shipping settings.");
    case "ACCOUNT_CHANGED": throw new Refusal(code, 409, "Ask an Administrator to reconnect the original Pitney Bowes account in Shipping settings.");
    case "INPUT": throw new Refusal(code, 422, "Choose an available box from ship_shipment_show and check the package details.");
    case "ADDRESS_PROBLEM": throw new Refusal(code, 422, "Check the destination in Shipments. A supported U.S. address is required.");
    case "INVALID_ORDER": throw new Refusal(code, 422, "Check the order details in Commerce before sending the order to Ship.");
    case "ALREADY_COMPLETED": throw new Refusal(code, 409, "This order is already completed. Choose a processing shipment.");
    case "ALREADY_LABELED": throw new Refusal(code, 409, "This shipment already has a label. Review it in Shipments.");
    case "LABEL_IN_PROGRESS": throw new Refusal(code, 409, "A purchase is in progress. Check the label in Shipments in a minute.");
    case "ATTEMPT_CHANGED": throw new Refusal(code, 409, "The purchase changed. Check the latest label in Shipments.");
    case "CANCEL_UNCERTAIN": throw new Refusal(code, 409, "Use Check cancellation in Shipments before mailing or buying another label.");
    case "CHECK_PITNEY_BOWES":
    case "LAST_LABEL_UNVERIFIED": throw new Refusal(code, 409, "Verify the last purchase in Pitney Bowes transactions before considering a replacement.");
    case "IN_USE": throw new Refusal(code, 409, "Only manual shipments that never had a label can be deleted.");
    case "LABEL_IN_USE": throw new Refusal(code, 409, "USPS has scanned the label. Check tracking in Shipments instead of cancelling.");
    case "SLOW": throw new Refusal(code, 503, "The carrier is responding slowly. Check Shipments before retrying in a minute.");
  }
}

// The private JSON routes can also be reached directly. Check host-attested roles and validate the
// entire request here, not just in MCP discovery. Never forward carrier, storage or validation text.
function route(run: (input: Fields, budget: Budget, actor: string) => Promise<unknown>, admin = false): RouteEntry {
  return { public: false, permission: admin ? "plugins:manage" : "content:edit_any", methods: ["POST"],
    async handler({ user, input }, host) {
      if (typeof user?.id !== "string" || !user.id.trim() || (user.role !== 50 && (admin || user.role !== 40))) deny();
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        if (admin) deny();
        invalid();
      }
      try {
        return await run(input as Fields, budgeted(host), user.id);
      } catch (error) {
        if (error instanceof Refusal) {
          if (admin && error.status === 400) deny();
          throw error;
        }
        if (error instanceof ShipError) refuseKnown(error.code);
        throw new Refusal("UNAVAILABLE", 503, admin ? "Check label status in Shipments before retrying." : "Check shipment and shipping settings.");
      }
    } };
}

// Don't open the admin page: that can repair a stale order claim. Never return tracking numbers,
// scan notes, customer data, box names, print URLs or any of the provider's identifiers.
function summary(row: OrderRow, label?: LabelRow) {
  const { orderId, status, version } = row;
  return { orderId, status, version, test: row.record.test, labelStatus: label?.status ?? null,
    trackingStatus: label?.status === "bought" ? label.deliveryState : null };
}

export const shipmentsList = route(async ({ cursor, ...other }, { ctx }) => {
  if (Object.keys(other).length || (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 2048))) invalid();
  const page = await orders(ctx).query({ orderBy: { status: "desc", updatedAt: "desc" }, limit: 50, ...(cursor ? { cursor } : {}) });
  // EmDash's opaque cursor also encodes the boundary ID. Don't expose a non-identifier there either.
  if (page.cursor && !id(page.items.at(-1)?.id)) invalid();
  const rows = page.items.map(item => item.data).filter(row => id(row.orderId));
  const latest = await labels(ctx).getMany(rows.flatMap(row => row.labelId ?? []));
  return { shipments: rows.map(row => summary(row, row.labelId ? latest.get(row.labelId) : undefined)), nextCursor: page.cursor ?? null };
});

export const shipmentShow = route(async ({ orderId, ...other }, budget) => {
  if (!id(orderId) || Object.keys(other).length) invalid();
  const row = await orders(budget.ctx).get(orderId);
  if (!row) throw new ShipError("NOT_FOUND", "");
  const latest = row.labelId ? await labels(budget.ctx).get(row.labelId) : null;
  const { boxes } = await shipStore(budget).readConfig();
  return { ...summary(row, latest ?? undefined), boxes: [...(row.parcel ? [row.parcel] : []), ...boxes]
    .map(({ boxId, lengthIn, widthIn, heightIn }) => ({ boxId, lengthIn, widthIn, heightIn })) };
});

function parcel({ orderId, version, boxId, weightOz }: Fields) {
  if (!id(orderId) || !positive(version) || typeof boxId !== "string" || !/^[A-Za-z0-9_-]{1,60}$/.test(boxId) ||
      typeof weightOz !== "number" || weightOz < 0.1 || weightOz > MAX_WEIGHT_OZ || !Number.isInteger(weightOz * 10)) invalid();
  return { orderId, version, boxId, weightOz };
}
function serviceCode({ service }: Fields) {
  if (typeof service !== "string" || !isServiceCode(service)) invalid();
  return service;
}
const carrier = { carrier: "USPS", currency: "USD" };

function quote(preview: boolean) {
  return route(async (input, budget, by) => {
    if (Object.keys(input).length !== (preview ? 5 : 4)) invalid();
    const request = parcel(input), service = preview ? serviceCode(input) : null;
    const { prices, revision, shipment } = await shipStore(budget).prices(request.orderId, { ...request, by, practice: false }, true);
    if (!service) return { rates: Object.entries(prices).flatMap(([service, priceCents]) => positive(priceCents) ? [{ ...carrier, service, priceCents }] : []) };
    const priceCents = prices[service];
    if (!positive(priceCents)) conflict();
    const { shipmentHash, ...details } = await reviewShipment(shipment(service));
    return { approved: false, proposal: { ...request, ...carrier, service, priceCents, expectedRevision: revision, shipmentHash }, ...details };
  });
}
export const quoteRates = quote(false);
export const preparePreview = quote(true);

// Only the public verification key is provisioned in Ship. The human's signer is outside MCP.
async function verify(ctx: PluginContext, message: string, signature: string) {
  try {
    const key = await ctx.settings.get("label_approval_key");
    if (!hex(key, 130) || !key.startsWith("04")) return false;
    const verifier = await crypto.subtle.importKey("raw", bytes(key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, bytes(signature), new TextEncoder().encode(message));
  } catch { return false; }
}

export const buyLabel = route(async (input, budget, by) => {
  const { ctx } = budget, site = ctx.site?.url;
  const { expectedRevision, priceCents, shipmentHash, issuedAt, expires, idempotencyKey, approval } = input;
  if (!site || !hex(approval, 128) || !positive(issuedAt) || !positive(expires) || !hex(idempotencyKey, 32) ||
      !positive(priceCents) || !hex(shipmentHash, 64) || typeof expectedRevision !== "string" || !expectedRevision.trim() || expectedRevision.length > 200 ||
      input.carrier !== "USPS" || input.currency !== "USD" || Object.keys(input).length !== 14) deny();
  const { orderId, version, boxId, weightOz } = parcel(input), service = serviceCode(input);
  const message = JSON.stringify(["ship_buy_label", site, by, orderId, version, expectedRevision, "USPS", service, "USD", priceCents,
    boxId, weightOz, shipmentHash, issuedAt, expires, idempotencyKey]);
  if (!await verify(ctx, message, approval)) deny();
  const now = Math.floor(Date.now() / 1000);
  if (issuedAt > now || expires <= issuedAt || expires - issuedAt > 300) deny();
  if (now >= expires) expired();

  // Reserve one provider transaction per idempotency key with the existing label insert CAS.
  // A replay must match the complete signed command; never resend even after a lost reply or void.
  const commandDigest = await sha256Hex(message);
  const labelId = `shp${(await sha256Hex(`ship_buy_label:${idempotencyKey}`)).slice(0, 22)}`;
  const result = (amount: number | null) => ({ orderId, labelId, ...carrier, service, priceCents: amount, status: "bought" });
  const receipt = async () => {
    const row = await labels(ctx).get(labelId);
    if (!row) return null;
    if (row.commandDigest !== commandDigest) conflict();
    if (!row.boughtAt) throw new Refusal("COMMAND_CONFLICT", 409, "Check the last label in Shipments before approving another purchase.");
    return result(row.priceCents);
  };
  const saved = await receipt();
  if (saved) return saved;
  try {
    const label = await shipStore(budget).buy(orderId, { version, boxId, weightOz, service, by, practice: false },
      { expectedRevision, priceCents, shipmentHash, expires, labelId, commandDigest });
    return result(label.priceCents);
  } catch (error) {
    if (error instanceof ShipError && ["ORDER_CHANGED", "BUSY"].includes(error.code)) return await receipt() ?? conflict();
    throw error;
  }
}, true);
