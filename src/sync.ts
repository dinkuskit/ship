import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { savedConnection } from "./connect.js";
import { hostedShip, ORDERS_SCOPE, ShipError, shipOrigin, type HostedCall } from "./ship.js";

/**
 * The private `sync` route (docs/contracts/ship-sync-v1.md): the store's own code carries paid orders
 * from Commerce to hosted Ship and bought labels back. Ship uses its own store key, so neither Commerce
 * nor checkout ever calls ship.dinkuskit.com. Nothing is kept here: hosted Ship decides by order version
 * and label event id, so a repeated, late or out-of-order call changes nothing twice.
 */
/** Orders, acknowledgments and labels per call: at most 28 of the sandbox's 30 calls. */
export const SYNC_LIMIT = 8;
/** Hosted Ship gets this long per call, inside the sandbox's 30 seconds, so a stalled Ship still gets the store a plain answer. */
export const SYNC_DEADLINE_MS = 20_000;
/** The record hosted Ship reads (service/src/order.ts). */
const ORDER_SCHEMA = "dinkuskit.commerce.ship-order/v1";
/** As hosted Ship checks them (service/src/store.ts). */
const EVENT_ID = /^[A-Za-z0-9._:-]{1,200}$/;

type Fields = Record<string, unknown>;
interface OrderVersion { orderId: string; version: number }
export interface SyncLabel extends OrderVersion { eventId: string; carrier: string; tracking: string }
export interface SyncAnswer {
  /**
   * `ok`: everything asked was done. `not_connected` / `reconnect`: an Administrator presses Connect.
   * `unavailable`: Ship or DinkusKit.com could not finish; what is listed is still good, and the rest is sent again.
   */
  status: "ok" | "not_connected" | "reconnect" | "unavailable";
  /** Versions Commerce need not offer again: Ship has this version or a newer one, or can never label it. */
  taken: OrderVersion[];
  /** Bought labels Commerce has not acknowledged, oldest first, each for the order version it was bought for. */
  labels: SyncLabel[];
  /** Label events hosted Ship now counts as acknowledged. */
  done: string[];
}

/** EmDash reads `code` and `status` from this name; the sandbox passes only the message, so it starts with the code. */
function refuse(code: string, words: string, status: number): never {
  const error = new Error(`${code}: ${words}`);
  error.name = "PluginRouteError";
  throw Object.assign(error, { code, status });
}
const bad = (words: string): never => refuse("BAD_SYNC_REQUEST", words, 400);

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 200;
const isVersion = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

function list(value: unknown, name: string): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) && value.length <= SYNC_LIMIT ? value : bad(`${name} must be a list of at most ${SYNC_LIMIT}.`);
}

const ORDER_FIELDS = ["orderId", "number", "version", "status", "test", "storeName"];
const ADDRESS_FIELDS = ["name", "line1", "line2", "city", "region", "postalCode", "country"];
const COMPLETED_FIELDS = ["at", "carrier", "tracking"];
const LINE_FIELDS = ["catalogItemId", "name", "quantity", "weightOz", "options", "unitPrice"];
/** Only the named fields; anything that is not a record goes as it is, for Ship to refuse. */
const pick = (value: unknown, names: string[]): unknown => isFields(value) ? Object.fromEntries(names.map(name => [name, value[name]])) : value;

const isDigital = (line: unknown) => isFields(line) && line.fulfillment === "digital";
/** Commerce leaves digital lines out itself, so an order with no lines left is one with nothing to mail too. */
const nothingToMail = (order: Fields) => Array.isArray(order.lines) && order.lines.every(isDigital);
/** Only what a label needs. Digital lines stay out of the box, and no email leaves the store: Store emails sends the one shipping email. */
function shipRecord(order: Fields): Fields {
  return {
    schema: ORDER_SCHEMA, ...pick(order, ORDER_FIELDS) as Fields, email: null,
    shipTo: pick(order.shipTo, ADDRESS_FIELDS), completed: pick(order.completed, COMPLETED_FIELDS),
    lines: Array.isArray(order.lines) ? order.lines.filter(line => !isDigital(line)).map(line => pick(line, LINE_FIELDS)) : order.lines,
  };
}

function readRequest(input: unknown): { orders: (Fields & OrderVersion)[]; done: string[]; poll: boolean } {
  if (!isFields(input) || Object.keys(input).some(key => !["orders", "done", "poll"].includes(key))) bad("Send { orders, done, poll }.");
  const { orders, done, poll } = input as Fields;
  if (poll !== undefined && typeof poll !== "boolean") bad("poll must be true or false.");
  return {
    orders: list(orders, "orders").map(order => isFields(order) && isId(order.orderId) && isVersion(order.version)
      ? order as Fields & OrderVersion : bad("Each order needs its orderId and version.")),
    done: [...new Set(list(done, "done").map(id => typeof id === "string" && EVENT_ID.test(id) ? id : bad("done lists label event ids.")))],
    poll: poll === true,
  };
}

const isLabelText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;
/** A label this plugin cannot read is left with Ship and never holds up the others. */
function readLabels(answer: unknown): SyncLabel[] {
  if (!Array.isArray(answer)) throw new ShipError("ANSWER", "Ship sent labels this plugin cannot read.");
  return answer.flatMap((label: unknown): SyncLabel[] =>
    isFields(label) && typeof label.eventId === "string" && EVENT_ID.test(label.eventId) && isId(label.orderId) && isVersion(label.version) &&
      isLabelText(label.carrier) && isLabelText(label.tracking)
      ? [{ eventId: label.eventId, orderId: label.orderId, version: label.version, carrier: label.carrier, tracking: label.tracking }] : []).slice(0, SYNC_LIMIT);
}

/**
 * Hosted Ship's own refusals of one order version for good (not a US address, say): it waits for the order's
 * next change. Told by Ship's code, never by status alone, since DinkusKit.com or a proxy may answer 422 too.
 */
const NEVER_LABELED = ["INVALID_ORDER", "NOT_SERVED", "BODY_TOO_LARGE"];

export async function syncOrders(route: SandboxedRouteContext, ctx: PluginContext): Promise<SyncAnswer> {
  // Over HTTP, EmDash lets only a signed-in person reach a private route; the store's own code calls with nobody.
  if (route.user) refuse("STORE_ONLY", "Only the store's own code may use this door.", 403);
  if (route.request.method !== "POST") refuse("METHOD_NOT_ALLOWED", "This door takes POST only.", 405);
  const { orders, done, poll } = readRequest(route.input);
  const answer: SyncAnswer = { status: "ok", taken: [], labels: [], done: [] };
  if (orders.length === 0 && done.length === 0 && !poll) return answer;

  let expire: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    expire = setTimeout(() => reject(new ShipError("NETWORK", "Ship took too long to answer.")), SYNC_DEADLINE_MS);
  });
  late.catch(() => {});
  /** One line for the whole call: a log line is a sandbox call too. Order ids and codes only, never an address or Ship's words. */
  const notes: string[] = [];
  try {
    const connection = await Promise.race([savedConnection(ctx), late]);
    if (!connection) return { ...answer, status: "not_connected" };
    const origin = await Promise.race([shipOrigin(ctx), late]);
    const hosted = hostedShip(ctx, origin, connection.siteId, connection.key, ORDERS_SCOPE);
    const call: HostedCall = (method, path, body) => Promise.race([hosted(method, path, body), late]);

    // Settled labels first, so they are not listed again; then the labels, so an order Ship fails on never holds one back.
    for (const eventId of done) {
      const acked = await call("POST", "/v1/labels/ack", { eventId });
      if (!isFields(acked) || acked.eventId !== eventId) throw new ShipError("ANSWER", "Ship did not confirm the label.");
      answer.done.push(eventId);
    }
    if (orders.length > 0 || poll) {
      const listed = await call("GET", `/v1/labels?limit=${SYNC_LIMIT}`);
      answer.labels = readLabels(listed);
      if (answer.labels.length < Math.min((listed as unknown[]).length, SYNC_LIMIT)) notes.push("unreadable label");
    }
    for (const order of orders) {
      const { orderId, version } = order;
      try {
        // With nothing to mail there is nothing for Ship to know.
        const kept = nothingToMail(order) ? { orderId, version } : await call("POST", "/v1/orders", shipRecord(order));
        if (!isFields(kept) || kept.orderId !== orderId || !isVersion(kept.version) || kept.version < version) {
          throw new ShipError("ANSWER", "Ship did not confirm the order.");
        }
      } catch (error) {
        if (!(error instanceof ShipError)) throw error;
        if (error.code === "INTERNAL") {
          // Ship failed on this order alone: the others still go, and this one is offered again.
          answer.status = "unavailable";
          notes.push(`${orderId} v${version} ${error.code}`);
          continue;
        }
        if (!NEVER_LABELED.includes(error.code)) throw error;
        notes.push(`${orderId} v${version} ${error.code}`);
      }
      answer.taken.push({ orderId, version });
    }
  } catch (error) {
    answer.status = error instanceof ShipError && error.code === "RECONNECT" ? "reconnect" : "unavailable";
    notes.push(error instanceof ShipError ? `${error.code} ${error.status}` : "unexpected error");
  } finally {
    clearTimeout(expire);
  }
  if (notes.length > 0) ctx.log.warn("Ship order handoff", { status: answer.status, notes });
  return answer;
}
