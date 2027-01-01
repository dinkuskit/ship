import type { StorageCollection } from "emdash";
import type { Budget } from "./budget.js";
import type { Delivery } from "./delivery.js";
import { errorText, ShipError } from "./errors.js";
import { readPitneyKeys, sha256Hex, type PitneyKeys } from "./keys.js";
import { formAddress, formNumber, formSize, labelAddress, MAX_WEIGHT_OZ, type Address, type Box, type ShipOrderRecord } from "./order.js";
import { LABEL_PDF_WINDOW_MS, newTransactionId, pitney, PitneyError, PURCHASE_LOOKUP_WINDOW_MS, SERVICES, type PbLabel, type PbShipment, type ServiceCode } from "./pitney.js";

/*
 * Ship's orders and labels in EmDash's plugin storage.
 *
 * Plugin storage has no transaction across rows, so every step is one atomic write and is safe
 * to stop after:
 * - An order's row holds the one claim on a label (`labelId`). Nothing is sent to Pitney Bowes
 *   before a guarded write moved that claim to the new label, so an order never buys two at once.
 * - A label's row is its purchase too. Its ID is the transaction ID Pitney Bowes keeps, and the row
 *   is saved before the purchase is sent, so a lost answer can always be looked up.
 * - What Commerce still has to hear is read from the label's own row (`bought` and not `ackedAt`),
 *   so a purchase or a cancel and its news are the same write.
 */

/**
 * buying -> bought | failed | unknown; unknown -> bought | replaced;
 * bought -> cancel_pending | cancelled; cancel_pending -> cancelled | bought.
 * `failed`, `replaced` and `cancelled` are final.
 */
export type LabelStatus = "buying" | "unknown" | "failed" | "replaced" | "bought" | "cancel_pending" | "cancelled";

export interface LabelRow {
  /** Durable command receipt on the purchase itself, retained even after cancellation. */
  commandDigest?: string;
  labelId: string; orderId: string; number: number | null; version: number; test: boolean; practice: boolean; status: LabelStatus;
  service: ServiceCode; box: Box; weightOz: number; createdBy: string; createdAt: string;
  /** The Pitney Bowes account it was sent to; null for a practice label. */
  account: string | null;
  boughtAt: string | null; tracking: string | null; priceCents: number | null; shipmentId: string | null;
  pdfUrl: string | null; pdfExpiresAt: number; reprints: number;
  /** What a practice label's own PDF says. */
  practiceLines: string[] | null;
  cancelledAt: string | null; refund: string | null;
  delivery: Delivery | null;
  /** `delivery.state`, where a query can see it. */
  deliveryState: Delivery["state"] | null;
  /** When to ask Pitney Bowes about it next: whether it was bought, or where it is. Null when there is nothing to ask. */
  dueAt: string | null;
  /** When Commerce settled it; a label for a manual shipment starts settled. */
  ackedAt: string | null;
  /** The replacement a person may confirm for a purchase Pitney Bowes cannot find, and exactly what they were shown. */
  approvalId: string | null; approvalFor: string | null;
}

export interface OrderRow {
  orderId: string; version: number; status: ShipOrderRecord["status"]; address: "ok" | "problem";
  record: ShipOrderRecord;
  /** The newest label, whatever became of it. */
  labelId: string | null;
  /** Whether that label may still be live. Only for counting; `labelId` is what decides. */
  openLabel: "yes" | "no";
  /** A manual shipment's own package size; null for an order from Commerce. */
  parcel: Box | null;
  updatedAt: string;
}
export interface Config { shipFrom: Address | null; boxes: Box[] }

const LIVE: readonly LabelStatus[] = ["bought", "cancel_pending"];
const UNSETTLED: readonly LabelStatus[] = ["buying", "unknown"];
const MAX_BOXES = 50;
/** How long a purchase counts as still in flight; EmDash ends the request that sent it after 30 seconds. */
const IN_FLIGHT_MS = 60_000;
const TRACK_EVERY_MS = 6 * 3_600_000;
/** A parcel nobody scanned for this long is not asked about any more. */
const TRACK_FOR_MS = 45 * 86_400_000;
const PAGE_ROWS = 50;
/** Delivery states that show USPS has the package, so its label can no longer be cancelled. */
const SCANNED: Partial<Record<Delivery["state"], string>> = { in_transit: "in transit", out_for_delivery: "out for delivery", delivered: "delivered" };
const CANCEL_UNCERTAIN = "Ship asked Pitney Bowes to cancel this label but did not get a confirmed answer, so Ship does not know yet whether it is cancelled. Do not mail with it. Press Check cancellation to ask Pitney Bowes again.";
const ORDER_CHANGED = "The order changed since this page opened. Check the updated details and get new prices before buying a label.";

/** A label as the pages show it. */
export type Label = Pick<LabelRow, "labelId" | "orderId" | "number" | "version" | "test" | "practice" | "service" | "box" | "weightOz" | "priceCents" | "refund" | "delivery"> &
  { status: "bought" | "cancel_pending" | "cancelled"; tracking: string; createdAt: string };
export interface ShipOrder extends ShipOrderRecord {
  addressProblem: string | null;
  itemsWeightOz: number;
  /** The live label, or the one whose cancellation is unconfirmed. */
  label: Label | null;
  /** Newest first. */
  labels: Label[];
  /** A purchase Pitney Bowes never confirmed. Nothing else is bought until it is settled. */
  unconfirmed: { boxId: string; weightOz: number; service: ServiceCode } | null;
  /** A manual shipment that never had a label can be deleted. */
  deletable: boolean;
}
export type ShipOrderRow = Pick<ShipOrder, "orderId" | "number" | "test" | "status" | "shipTo" | "addressProblem"> &
  { labelStatus: Label["status"] | "unconfirmed" | null; delivery: Delivery | null };
export interface ShipSettings { shipFrom: boolean; boxes: Box[]; sandbox: boolean }
export interface OrderList { orders: ShipOrderRow[]; next?: string; counts: { toShip: number; fixAddress: number; onTheWay: number }; settings: ShipSettings }
export type Prices = Partial<Record<ServiceCode, number | null>>;
/** Prices, and the exact order, addresses and package they were quoted for. */
export interface Quote { version: number; prices: Prices; fingerprint: string }
export interface LabelRequest {
  version: number; boxId: string; weightOz: number; service?: ServiceCode; practice: boolean; by: string;
  /** What the prices on the page were quoted for. */
  fingerprint?: string;
  /** The replacement being confirmed. */
  approvalId?: string;
}

/** Already authenticated outside the store. No replacement or practice purchase is permitted. */
export interface ApprovedPurchase {
  expectedRevision: string; priceCents: number; shipmentHash: string; expires: number;
  labelId: string; commandDigest: string;
}

/** The signer can independently hash exactly what it displays, without receiving the return address. */
export async function reviewShipment({ from, to, lengthIn, widthIn, heightIn }: PbShipment) {
  const address = (a: PbShipment["to"]) => [a.name, a.company ?? null, a.lines, a.city, a.state, a.zip, "US"];
  const originHash = await sha256Hex(JSON.stringify(address(from)));
  const shipmentHash = await sha256Hex(JSON.stringify([originHash, address(to), lengthIn, widthIn, heightIn]));
  return { originHash, shipmentHash, lengthIn, widthIn, heightIn,
    destination: { name: to.name, company: to.company ?? null, lines: to.lines, city: to.city, state: to.state, zip: to.zip, country: "US" } };
}

const iso = (time = Date.now()) => new Date(time).toISOString();
const randomDigits = (count: number) => Array.from(crypto.getRandomValues(new Uint8Array(count)), byte => byte % 10).join("");
const accountOf = (keys: PitneyKeys) => `${keys.mode}:${keys.shipperId}`;
const isLive = (row: LabelRow) => LIVE.includes(row.status);
const isManual = (orderId: string) => orderId.startsWith("manual:");

function labelView(row: LabelRow): Label {
  const { labelId, orderId, number, version, test, practice, service, box, weightOz, priceCents, refund, delivery } = row;
  return { labelId, orderId, number, version, test, practice, service, box, weightOz, priceCents, refund, delivery,
    status: row.status as Label["status"], tracking: row.tracking!, createdAt: row.boughtAt! };
}

/** What Commerce or the manual form may change on an order. It never touches the claim on a label. */
function orderFields(record: ShipOrderRecord) {
  return { version: record.version, status: record.status, address: labelAddress(record.shipTo).ok ? "ok" as const : "problem" as const, record, updatedAt: iso() };
}
const newOrder = (record: ShipOrderRecord, parcel: Box | null): OrderRow =>
  ({ orderId: record.orderId, ...orderFields(record), labelId: null, openLabel: "no", parcel });

export function shipStore({ ctx, room }: Budget) {
  const orders = ctx.storage.orders as StorageCollection<OrderRow>;
  const labels = ctx.storage.labels as StorageCollection<LabelRow>;
  const configs = ctx.storage.config as StorageCollection<Config>;

  const readConfig = async (): Promise<Config> => await configs.get("shipping") ?? { shipFrom: null, boxes: [] };
  const settingsFor = async (config: Config, parcel: Box | null): Promise<ShipSettings> => ({
    shipFrom: config.shipFrom !== null, boxes: [...(parcel ? [parcel] : []), ...config.boxes], sandbox: (await readPitneyKeys(ctx.settings)).state === "saved",
  });

  async function client(account: string | null = null, cache = true) {
    const saved = await readPitneyKeys(ctx.settings);
    if (saved.state !== "saved") throw new ShipError("NOT_CONNECTED", "Pitney Bowes is not connected. An Administrator adds the store's API keys in Shipping settings.");
    if (account && account !== accountOf(saved.keys)) {
      throw new ShipError("ACCOUNT_CHANGED", "This label was bought with a different Pitney Bowes account. Save that account's keys in Shipping settings again to check or cancel it.");
    }
    return { api: pitney(ctx, saved.keys, cache), account: accountOf(saved.keys) };
  }

  async function versionedOrder(orderId: string) {
    const row = await orders.getVersioned(orderId);
    if (!row) throw new ShipError("NOT_FOUND", "Ship does not have this order.");
    return row;
  }

  const findOrder = async (id: string) => (await versionedOrder(id)).value;

  /** The label is settled, so the order counts as unlabelled again. Safe to lose: `labelId` decides, and opening the order repeats this. */
  const release = (row: Pick<LabelRow, "orderId" | "labelId">) =>
    orders.updateIf(row.orderId, { where: { labelId: row.labelId, openLabel: "yes" }, set: { openLabel: "no" } });

  /** Checks a package against the order and settings as they are now. */
  async function packed(order: OrderRow, config: Config, request: Pick<LabelRequest, "version" | "boxId" | "weightOz">) {
    const { record } = order;
    if (record.version !== request.version) throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
    if (record.status !== "processing") throw new ShipError("ALREADY_COMPLETED", "This order is already Completed in Commerce.");
    const to = labelAddress(record.shipTo);
    if (!to.ok) throw new ShipError("ADDRESS_PROBLEM", to.problem);
    const from = config.shipFrom && labelAddress(config.shipFrom);
    if (!from?.ok) throw new ShipError("NO_SHIP_FROM", "Add your ship-from address in Shipping settings first.");
    const box = [order.parcel, ...config.boxes].find(candidate => candidate?.boxId === request.boxId);
    if (!box) throw new ShipError("INPUT", "Pick one of your box sizes. Box sizes are in Shipping settings.");
    const { lengthIn, widthIn, heightIn } = box, { weightOz } = request;
    const shipment = (service: ServiceCode): PbShipment => ({ from, to, service, weightOz, lengthIn, widthIn, heightIn });
    const fingerprint = (await sha256Hex(JSON.stringify([record.version, shipment("GA")]))).slice(0, 16);
    return { from, to, box, shipment, fingerprint };
  }

  /** Records what Pitney Bowes sold. Repeating it, or losing a race to record it, gives the same one label. */
  async function finish(row: LabelRow, bought: PbLabel | { tracking: string }): Promise<Label> {
    const now = Date.now();
    const saved = await labels.updateIf(row.labelId, {
      where: { status: { in: [...UNSETTLED] } },
      set: { ...bought, status: "bought", boughtAt: iso(now), dueAt: row.practice ? null : iso(now + TRACK_EVERY_MS), approvalId: null, approvalFor: null },
    });
    const current = saved.applied ? saved.data : await labels.get(row.labelId);
    if (!current?.boughtAt) throw new ShipError("ATTEMPT_CHANGED", "This purchase was already replaced. Open the order again to see its labels.");
    return labelView(current);
  }

  /**
   * Settles a purchase nobody confirmed before anything new is bought. Returns the label if Pitney
   * Bowes sold it, or null once a person confirmed a replacement for exactly this order, ship-from
   * address and boxes. Otherwise it refuses, and names the confirmation that would allow one.
   */
  async function settle(order: OrderRow, earlier: LabelRow, config: Config, approvalId?: string): Promise<Label | null> {
    // A practice label asks nobody, so one left half made is simply finished.
    if (earlier.practice) return finish(earlier, { tracking: earlier.tracking! });
    const sentAt = Date.parse(earlier.createdAt);
    if (earlier.status === "buying" && Date.now() - sentAt < IN_FLIGHT_MS) {
      throw new ShipError("LABEL_IN_PROGRESS", "Ship is buying a label for this order right now. Open the order again in a minute.");
    }
    const { api } = await client(earlier.account);
    const found = await api.find(earlier.labelId).catch((error: unknown) => {
      // Once the window has closed, a declined lookup says as little as a miss, and trying again will not change it.
      if (error instanceof PitneyError && error.kind === "refused" && Date.now() - sentAt >= PURCHASE_LOOKUP_WINDOW_MS) return null;
      throw error;
    });
    if (found) return finish(earlier, found);
    // Read after the answer came back, so one that straddles the deadline counts as too late.
    const unverified = Date.now() - sentAt >= PURCHASE_LOOKUP_WINDOW_MS;
    const missed = unverified
      ? `Ship cannot tell whether the last label was bought: Pitney Bowes only answers that for 24 hours, and Ship asked for the label on ${earlier.createdAt.slice(0, 10)}. Look for it in your Pitney Bowes transactions, and buy another only if it is not there.`
      : "Pitney Bowes did not find the last label.";
    if (order.status !== "processing") throw new ShipError("ALREADY_COMPLETED", `${missed} Ship cannot buy a replacement for a completed order.`);
    const approvalFor = JSON.stringify([order.version, order.updatedAt, config, unverified]);
    if (approvalId && approvalId === earlier.approvalId && approvalFor === earlier.approvalFor) return null;
    const offered = newTransactionId();
    await labels.updateIf(earlier.labelId, { where: { status: { in: [...UNSETTLED] } }, set: { status: "unknown", approvalId: offered, approvalFor } });
    throw new ShipError(unverified ? "LAST_LABEL_UNVERIFIED" : "CHECK_PITNEY_BOWES", missed, offered);
  }

  async function opened(orderId: string) {
    const [{ value: order, revision }, config] = await Promise.all([versionedOrder(orderId), readConfig()]);
    const latest = order.labelId ? await labels.get(order.labelId) : null;
    return { order, config, latest, revision };
  }

  /** Saves where a label is. A late or older scan never moves it back. */
  async function track(row: LabelRow, api: ReturnType<typeof pitney>): Promise<Delivery | null> {
    const scan = await api.track(row.tracking!);
    const delivery = scan && !(row.delivery && (row.delivery.state === "delivered" || row.delivery.at > scan.at)) ? scan : row.delivery;
    const done = delivery?.state === "delivered" || Date.now() - Date.parse(row.boughtAt!) > TRACK_FOR_MS;
    await labels.updateIf(row.labelId, { where: { status: "bought" }, set: { delivery, deliveryState: delivery?.state ?? null, dueAt: done ? null : iso(Date.now() + TRACK_EVERY_MS) } });
    return delivery;
  }

  return {
    readConfig,

    /** Applies one change to the ship-from address and boxes, on top of whatever was saved meanwhile. */
    async changeConfig(change: (config: Config) => Config): Promise<Config> {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const saved = await configs.getVersioned("shipping");
        const next = change(saved?.value ?? { shipFrom: null, boxes: [] });
        if (next.boxes.length > MAX_BOXES) throw new ShipError("INPUT", `A store can keep at most ${MAX_BOXES} box sizes.`);
        if ((await configs.compareAndSet("shipping", saved?.revision ?? null, next)).applied) return next;
      }
      throw new ShipError("BUSY", "Someone else is changing these settings. Try again in a moment.");
    },

    /** Keeps these order versions from Commerce. An older one arriving late changes nothing. */
    async receive(records: ShipOrderRecord[], kept: (record: ShipOrderRecord) => void): Promise<void> {
      if (records.length === 0) return;
      const known = await orders.getMany(records.map(record => record.orderId));
      for (const record of records) {
        const saved = known.get(record.orderId);
        const same = saved?.version === record.version && JSON.stringify(saved.record) === JSON.stringify(record);
        if (!same && (saved || !(await orders.compareAndSet(record.orderId, null, newOrder(record, null))).applied)) {
          await orders.updateIf(record.orderId, { where: { version: { lte: record.version } }, set: orderFields(record) });
        }
        kept(record);
      }
    },

    /** A shipment typed in by hand. It is TEST, like every label Ship can buy today. */
    async createManual(fields: Record<string, unknown>): Promise<string> {
      const shipTo = formAddress(fields), size = formSize(fields);
      const weightOz = formNumber(fields, "weightOz", "Package weight (oz)", 0.1, MAX_WEIGHT_OZ);
      const orderId = `manual:${newTransactionId().slice(3, 13)}`;
      const record: ShipOrderRecord = { orderId, number: null, version: 1, status: "processing", test: true, shipTo, lines: [{ name: "Package", quantity: 1, weightOz, options: null }] };
      const parcel: Box = { boxId: "parcel", name: "This package", ...size, weightOz: 0 };
      if (!(await orders.compareAndSet(orderId, null, newOrder(record, parcel))).applied) throw new ShipError("BUSY", "The shipment was not saved. Try again.");
      return orderId;
    },

    async deleteManual(orderId: string): Promise<void> {
      const saved = await orders.getVersioned(orderId);
      if (!saved) return;
      if (!saved.value.parcel || saved.value.labelId || !(await orders.compareAndDelete(orderId, saved.revision)).applied) {
        throw new ShipError("IN_USE", "Only a manual shipment that never had a label can be deleted.");
      }
    },

    async list(cursor: string | undefined): Promise<OrderList> {
      // "processing" sorts after "completed", so newest first puts the orders still to ship on top.
      const query = (from?: string) => orders.query({ orderBy: { status: "desc", updatedAt: "desc" }, limit: PAGE_ROWS, ...(from ? { cursor: from } : {}) });
      const waiting = { status: "processing", openLabel: "no" };
      const [page, config, toShip, fixAddress, bought, delivered] = await Promise.all([
        query(cursor), readConfig(), orders.count({ ...waiting, address: "ok" }), orders.count({ ...waiting, address: "problem" }),
        labels.count({ status: "bought" }), labels.count({ status: "bought", deliveryState: "delivered" }),
      ]);
      const rows = page.items.map(item => item.data);
      const newest = await labels.getMany(rows.flatMap(row => row.labelId ?? []));
      return {
        orders: rows.map(({ record, labelId }) => {
          const label = labelId ? newest.get(labelId) : undefined, address = labelAddress(record.shipTo);
          const { orderId, number, test, status, shipTo } = record;
          return { orderId, number, test, status, shipTo, addressProblem: address.ok ? null : address.problem,
            labelStatus: !label ? null : UNSETTLED.includes(label.status) ? "unconfirmed" : label.boughtAt ? label.status as Label["status"] : null,
            delivery: label?.status === "bought" ? label.delivery : null };
        }),
        ...(page.cursor ? { next: page.cursor } : {}),
        counts: { toShip, fixAddress, onTheWay: bought - delivered }, settings: await settingsFor(config, null),
      };
    },

    async order(orderId: string): Promise<{ order: ShipOrder; settings: ShipSettings }> {
      const [row, config, made] = await Promise.all([findOrder(orderId), readConfig(),
        labels.query({ where: { orderId }, orderBy: { createdAt: "desc" }, limit: 100 })]);
      const { record } = row, address = labelAddress(record.shipTo), rows = made.items.map(item => item.data);
      // A label bought between the two reads is in neither list nor claim yet, so the claim is looked up by itself.
      const latest = row.labelId ? rows.find(label => label.labelId === row.labelId) ?? await labels.get(row.labelId) : null;
      const unsettled = latest && UNSETTLED.includes(latest.status) ? latest : null;
      const live = latest && isLive(latest) ? latest : null;
      if (latest && row.openLabel === "yes" && !unsettled && !live) await release(latest);
      return {
        order: {
          ...record, addressProblem: address.ok ? null : address.problem,
          itemsWeightOz: record.lines.reduce((total, line) => total + (line.weightOz ?? 0) * line.quantity, 0),
          label: live && labelView(live), labels: rows.filter(label => label.boughtAt).map(labelView),
          unconfirmed: unsettled && { boxId: unsettled.box.boxId, weightOz: unsettled.weightOz, service: unsettled.service },
          deletable: isManual(orderId) && row.labelId === null,
        },
        settings: await settingsFor(config, row.parcel),
      };
    },

    async history(cursor: string | null): Promise<{ labels: Label[]; next?: string }> {
      const page = await labels.query({ where: { boughtAt: { gt: "" } }, orderBy: { boughtAt: "desc" }, limit: PAGE_ROWS, ...(cursor ? { cursor } : {}) });
      return { labels: page.items.map(item => labelView(item.data)), ...(page.cursor ? { next: page.cursor } : {}) };
    },

    /** What each USPS service costs for this package. Prices for an order that changed meanwhile are thrown away. */
    async prices(orderId: string, request: LabelRequest, readOnly = false) {
      const [{ value: order, revision }, config] = await Promise.all([versionedOrder(orderId), readConfig()]);
      if (readOnly && order.openLabel === "yes") throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
      if (!order.record.test) throw new ShipError("LIVE_POSTAGE", "Live postage is not available yet, so Ship cannot price a real order.");
      const { shipment, fingerprint } = await packed(order, config, request);
      const { api } = await client(null, !readOnly);
      // One sign-in, shared by the three.
      await api.signIn();
      const services: ServiceCode[] = ["GA", "PM", "EM"];
      const quoted = await Promise.allSettled(services.map(service => api.quote(shipment(service))));
      const prices: Prices = {};
      quoted.forEach((result, index) => {
        if (result.status === "rejected" && !(result.reason instanceof PitneyError && result.reason.kind === "refused")) throw result.reason;
        prices[services[index]!] = result.status === "fulfilled" ? result.value : null;
      });
      const [current, configNow] = await Promise.all([versionedOrder(orderId), readConfig()]);
      if ((readOnly && current.revision !== revision) || (await packed(current.value, configNow, request)).fingerprint !== fingerprint) {
        throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
      }
      return { version: request.version, prices, fingerprint, revision, shipment };
    },

    /** Looks for a purchase nobody confirmed. It never buys anything. */
    async check(orderId: string): Promise<Label> {
      const { order, config, latest } = await opened(orderId);
      if (!latest || !UNSETTLED.includes(latest.status)) throw new ShipError("ATTEMPT_CHANGED", "There is no unconfirmed purchase on this order any more.");
      return (await settle(order, latest, config))!;
    },

    /**
     * Buys one label, or finds the one an earlier press already bought. The order is claimed and the
     * transaction ID saved before Pitney Bowes is asked, so neither a retry nor two presses at once
     * can buy a second label.
     */
    async buy(orderId: string, request: LabelRequest, approved?: ApprovedPurchase): Promise<Label> {
      const { order, config, latest, revision } = await opened(orderId);
      if (approved && (approved.expectedRevision !== revision || request.practice || request.approvalId || order.openLabel === "yes" ||
          (order.labelId && !latest) || (latest && UNSETTLED.includes(latest.status)))) throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
      if (!order.record.test) throw new ShipError("LIVE_POSTAGE", "Live postage is not available yet, and a sandbox label cannot be mailed, so Ship makes no label for a real order.");
      if (latest?.status === "cancel_pending") throw new ShipError("CANCEL_UNCERTAIN", "This order has a label whose cancellation is not confirmed. Press Check cancellation before buying another.");
      if (latest?.status === "bought") throw new ShipError("ALREADY_LABELED", "This order already has a label. Cancel it first to buy another.");
      const earlier = latest && UNSETTLED.includes(latest.status) ? latest : null;
      if (earlier) {
        const found = await settle(order, earlier, config, request.approvalId);
        if (found) return found;
      } else if (request.approvalId) {
        throw new ShipError("ATTEMPT_CHANGED", "This confirmation no longer applies. Check the order's labels before buying another.");
      }
      const { from, to, box, shipment, fingerprint } = await packed(order, config, request);
      // A confirmed replacement was approved for the order, address and boxes as they are; prices bind a first purchase.
      if (!approved && !request.practice && !earlier && request.fingerprint !== fingerprint) throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
      const service = request.service;
      if (!service) throw new ShipError("INPUT", "Pick a USPS service.");
      const pb = request.practice ? null : await client();
      if (approved) {
        const parcel = shipment(service);
        if (!pb || (await reviewShipment(parcel)).shipmentHash !== approved.shipmentHash ||
            await pb.api.quote(parcel) !== approved.priceCents) throw new ShipError("ORDER_CHANGED", ORDER_CHANGED);
        if (Date.now() >= approved.expires * 1000) throw new ShipError("EXPIRED", "Approval expired");
      } else await pb?.api.signIn();
      // Enough left to claim, buy and record it. Stopping here costs nothing.
      if (!room(12)) throw new ShipError("SLOW", "Pitney Bowes is answering slowly. No label was bought. Try again in a minute.");

      const now = Date.now(), labelId = approved?.labelId ?? newTransactionId(), { number, version, test } = order.record;
      const tracking = `TEST${randomDigits(18)}`;
      const row: LabelRow = {
        ...(approved ? { commandDigest: approved.commandDigest } : {}),
        labelId, orderId, number, version, test, practice: request.practice, status: "buying", service, box, weightOz: request.weightOz,
        createdBy: request.by, createdAt: iso(now), account: pb?.account ?? null, boughtAt: null, tracking: pb ? null : tracking, priceCents: null, shipmentId: null,
        pdfUrl: null, pdfExpiresAt: now + LABEL_PDF_WINDOW_MS, reprints: 0,
        practiceLines: pb ? null : [
          `ORDER: ${number === null ? orderId : `#${number}`}   SERVICE: ${SERVICES[service]}`, `TRACKING: ${tracking}`,
          `FROM: ${from.name}, ${from.city} ${from.state} ${from.zip}`, `TO: ${to.name}`, ...to.lines.map(line => `    ${line}`), `    ${to.city} ${to.state} ${to.zip}`,
          `BOX: ${box.name} (${box.lengthIn} x ${box.widthIn} x ${box.heightIn} in)   WEIGHT: ${request.weightOz} oz`,
        ],
        cancelledAt: null, refund: null, delivery: null, deliveryState: null, dueAt: pb ? iso(now + IN_FLIGHT_MS) : null,
        ackedAt: isManual(orderId) ? iso(now) : null, approvalId: null, approvalFor: null,
      };
      if (earlier && !(await labels.updateIf(earlier.labelId, { where: { status: "unknown", approvalId: request.approvalId! }, set: { status: "replaced", dueAt: null } })).applied) {
        throw new ShipError("ATTEMPT_CHANGED", "This confirmation no longer applies. Check the last label again.");
      }
      if (!(await labels.compareAndSet(labelId, null, row)).applied) throw new ShipError("BUSY", "The purchase was not saved, so nothing was bought. Try again.");
      const claimed = approved
        ? await orders.compareAndSet(orderId, approved.expectedRevision, { ...order, labelId, openLabel: "yes" })
        : await orders.updateIf(orderId, { where: { version, updatedAt: order.updatedAt, labelId: order.labelId }, set: { labelId, openLabel: "yes" } });
      if (!claimed.applied) {
        // Never sent: without the claim nothing may be.
        await labels.delete(labelId);
        throw new ShipError("ORDER_CHANGED", "The order changed, or someone else started a label for it, so nothing was bought here. Check the latest details and try again.");
      }
      if (approved && Date.now() >= approved.expires * 1000) {
        await labels.updateIf(labelId, { where: { status: "buying" }, set: { status: "failed", dueAt: null } });
        await release(row);
        throw new ShipError("EXPIRED", "Approval expired");
      }
      if (!pb) return finish(row, { tracking });
      let bought: PbLabel;
      try {
        bought = await pb.api.buy(shipment(service), labelId);
      } catch (error) {
        if (error instanceof PitneyError && error.kind !== "unknown") {
          await labels.updateIf(labelId, { where: { status: "buying" }, set: { status: "failed", dueAt: null } });
          await release(row);
          throw error;
        }
        await labels.updateIf(labelId, { where: { status: "buying" }, set: { status: "unknown" } });
        throw new ShipError("NO_ANSWER", `Pitney Bowes did not confirm the label (${errorText(error)}), so Ship does not know yet whether it was bought. Press Check last label in a minute. Ship never buys a second label without asking.`);
      }
      return finish(row, bought);
    },

    /** Cancels a label, or asks again about a cancel Pitney Bowes never confirmed. True when real postage comes back. */
    async cancel(labelId: string): Promise<boolean> {
      const row = await labels.get(labelId);
      if (!row || !isLive(row)) throw new ShipError("NOT_FOUND", "There is no label to cancel.");
      // A label USPS has scanned is in use. One already waiting on a cancellation still gets its check.
      const scanned = row.status === "bought" && row.deliveryState ? SCANNED[row.deliveryState] : undefined;
      if (scanned) throw new ShipError("LABEL_IN_USE", `USPS already has this package (${scanned}), so its label cannot be cancelled. Tracking continues as before.`);
      let refund: string | null = null;
      if (!row.practice) {
        // Signing in first means a failure here changed nothing anywhere.
        const { api } = await client(row.account);
        await api.signIn();
        // Saved before Pitney Bowes is asked, so Commerce is never told of a label that may be void, whatever stops this request.
        if (row.status === "bought" && !(await labels.updateIf(labelId, { where: { status: "bought", deliveryState: row.deliveryState }, set: { status: "cancel_pending", dueAt: null } })).applied) {
          throw new ShipError("ATTEMPT_CHANGED", "This label changed a moment ago. Open the order again to see where it stands.");
        }
        try {
          refund = await api.void(row.shipmentId!);
        } catch (error) {
          if (error instanceof PitneyError && error.provesLabelValid) {
            await labels.updateIf(labelId, { where: { status: "cancel_pending" }, set: { status: "bought", dueAt: iso() } });
            throw error;
          }
          // Two checks at once: the other one may have had its answer.
          if ((await labels.get(labelId))?.status !== "cancelled") throw new ShipError("CANCEL_UNCERTAIN", CANCEL_UNCERTAIN);
        }
      }
      await labels.updateIf(labelId, { where: { status: row.practice ? "bought" : "cancel_pending" }, set: { status: "cancelled", cancelledAt: iso(), refund, dueAt: null } });
      await release(row);
      return refund !== null && !row.test;
    },

    async checkTracking(labelId: string): Promise<Delivery | null> {
      const row = await labels.get(labelId);
      if (!row || row.status !== "bought" || row.practice) throw new ShipError("NOT_FOUND", "There is no label to track.");
      return track(row, (await client(row.account)).api);
    },

    /** Labels Commerce has not settled, oldest first. One whose cancellation is unconfirmed waits. */
    async unsettled(limit: number) {
      const page = await labels.query({ where: { status: "bought", ackedAt: null }, orderBy: { boughtAt: "asc" }, limit });
      return page.items.map(({ data }) => ({ eventId: data.labelId, orderId: data.orderId, version: data.version, carrier: "USPS", tracking: data.tracking! }));
    },

    /** Commerce settled this label. Repeating it, or an ID Ship never gave out, changes nothing. */
    async acknowledge(eventId: string): Promise<void> {
      await labels.updateIf(eventId, { where: { ackedAt: null }, set: { ackedAt: iso() } });
    },

    /**
     * Asks Pitney Bowes about the labels that are due, longest waiting first, while this request still
     * has calls and time: whether an unconfirmed purchase went through, and where a parcel is.
     */
    async poll(): Promise<void> {
      if (!room(8)) return;
      const saved = await readPitneyKeys(ctx.settings);
      if (saved.state !== "saved") return;
      const api = pitney(ctx, saved.keys);
      const due = await labels.query({ where: { dueAt: { lte: iso() } }, orderBy: { dueAt: "asc" }, limit: 10 });
      for (const { data: row } of due.items) {
        if (!room(6)) return;
        const age = Date.now() - Date.parse(row.createdAt), buying = UNSETTLED.includes(row.status);
        // Waits as long again as it has waited, and stops asking once Pitney Bowes can no longer tell.
        const again = buying && age >= PURCHASE_LOOKUP_WINDOW_MS ? null : iso(Date.now() + (buying ? Math.max(5 * 60_000, age) : TRACK_EVERY_MS));
        try {
          if (row.account === accountOf(saved.keys)) {
            if (!buying) { await track(row, api); continue; }
            const found = await api.find(row.labelId);
            if (found) { await finish(row, found); continue; }
          }
        } catch (error) {
          ctx.log.warn("Pitney Bowes check failed", { labelId: row.labelId, message: errorText(error) });
        }
        await labels.updateIf(row.labelId, { where: { status: row.status }, set: { dueAt: again } });
      }
    },
  };
}
export type ShipStore = ReturnType<typeof shipStore>;
