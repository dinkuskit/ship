import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { budgeted } from "./budget.js";
import { errorText, ShipError } from "./errors.js";
import { parseShipOrder, type ShipOrderRecord } from "./order.js";
import { shipStore } from "./store.js";

/**
 * The private `sync` route (docs/contracts/ship-sync-v1.md): the store's own code carries paid orders
 * from Commerce to Ship and bought labels back. Orders are kept by version and labels by event ID, so a
 * repeated, late or out-of-order call changes nothing twice.
 */
/** Orders, acknowledgments and labels per call. */
const SYNC_LIMIT = 8;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,200}$/;

type Fields = Record<string, unknown>;
interface OrderVersion { orderId: string; version: number }
export interface SyncLabel extends OrderVersion { eventId: string; carrier: string; tracking: string }
export interface SyncAnswer {
  /** `ok`: everything asked was done. `unavailable`: Ship could not finish; what is listed is still good, and the rest is sent again. */
  status: "ok" | "unavailable";
  /** Versions Commerce need not offer again: Ship has this version or a newer one, or can never label it. */
  taken: OrderVersion[];
  /** Bought labels Commerce has not acknowledged, oldest first, each for the order version it was bought for. */
  labels: SyncLabel[];
  /** Label events Ship now counts as acknowledged. */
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

const isDigital = (line: unknown) => isFields(line) && line.fulfillment === "digital";
/** Commerce leaves digital lines out itself, so an order with no lines left is one with nothing to mail too. */
const nothingToMail = (order: Fields) => Array.isArray(order.lines) && order.lines.every(isDigital);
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

export async function syncOrders(route: SandboxedRouteContext, host: PluginContext): Promise<SyncAnswer> {
  // Over HTTP, EmDash lets only a signed-in person reach a private route; the store's own code calls with nobody.
  if (route.user) refuse("STORE_ONLY", "Only the store's own code may use this door.", 403);
  if (route.request.method !== "POST") refuse("METHOD_NOT_ALLOWED", "This door takes POST only.", 405);
  const { orders, done, poll } = readRequest(route.input);
  const answer: SyncAnswer = { status: "ok", taken: [], labels: [], done: [] };
  if (orders.length === 0 && done.length === 0 && !poll) return answer;

  const budget = budgeted(host), store = shipStore(budget);
  /** One line for the whole call: a log line is a sandbox call too. Order ids and reasons only, never an address. */
  const notes: string[] = [];
  const taken = ({ orderId, version }: OrderVersion) => { answer.taken.push({ orderId, version }); };
  try {
    // Settled labels first, so they are not listed again.
    for (const eventId of done) {
      await store.acknowledge(eventId);
      answer.done.push(eventId);
    }
    if (orders.length > 0 || poll) answer.labels = await store.unsettled(SYNC_LIMIT);
    const records: ShipOrderRecord[] = [];
    for (const order of orders) {
      // With nothing to mail there is nothing for Ship to know.
      if (nothingToMail(order)) { taken(order); continue; }
      try {
        // Digital lines stay out of the box.
        records.push(parseShipOrder({ ...order, lines: Array.isArray(order.lines) ? order.lines.filter(line => !isDigital(line)) : order.lines }));
      } catch (error) {
        if (!(error instanceof ShipError)) throw error;
        // Ship can never label this version: it waits for the order's next change.
        notes.push(`${order.orderId} v${order.version} ${error.message}`);
        taken(order);
      }
    }
    await store.receive(records, taken);
    if (poll) await store.poll();
  } catch (error) {
    answer.status = "unavailable";
    notes.push(errorText(error));
  }
  if (notes.length > 0) budget.ctx.log.warn("Ship order handoff", { status: answer.status, notes });
  return answer;
}
