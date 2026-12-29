import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import worker from "../src/worker";
import {
  CHECK_BATCH_LIMIT,
  checkDeliveries,
  INBOX_BATCH_LIMIT,
  initializeTrackingSchema,
  RECONCILE_BATCH_LIMIT,
  reconcileStores,
  SCAN_SKEW_MS,
  TRACK_DAYS,
  trackingIndex,
  type TrackingIndex,
} from "../src/tracking";
import type { StoreShipping } from "../src/store";

// Where a live label is (ship-tracking-001): Pitney Bowes's tracking updates at
// /v1/tracking/pitney, and the daily Track a Parcel check, both landing on the label.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const USER = "dinkus-tracking", PASSWORD = "synthetic-tracking-word";

// Keep default fixture dates within TRACK_DAYS (60d) of the current wall clock.
const DAY_MS = 86_400_000;
const isoDay = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10);
const CREATED_DAYS_AGO = 5;
const DEFAULT_CREATED_AT = `${isoDay(CREATED_DAYS_AGO)}T00:00:00.000Z`;
const DEFAULT_CREATED_MS = Date.parse(DEFAULT_CREATED_AT);
const DAY_1 = isoDay(4);
const DAY_2 = isoDay(3);
const DAY_3 = isoDay(2);
const DAY_4 = isoDay(1);

let site: string;
let trackCalls: string[];
let trackAnswer: (tracking: string) => Response;
let prevStoreIds: string | undefined;

const configured = (extra: Record<string, string | undefined> = {}) =>
  ({ ...env, PB_TRACKING_USER: USER, PB_TRACKING_PASSWORD: PASSWORD, SHIP_STORE_IDS: "*", ...extra }) as unknown as Env;
const shipStore = (name = site) => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(name));
const index = () => trackingIndex(env as unknown as Env);

beforeEach(async () => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
  site = `site-${crypto.randomUUID()}`;
  // One index serves every store, so each test starts it empty.
  await runInDurableObject(index(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM tracked");
    sql.exec("DELETE FROM tracking_meta");
    sql.exec("DELETE FROM tracking_suspensions");
    sql.exec("DELETE FROM tracking_conflicts");
    sql.exec("DELETE FROM webhook_receipts");
    sql.exec("DELETE FROM webhook_inbox");
    await state.storage.deleteAlarm();
  });
  trackCalls = [];
  trackAnswer = () => Response.json({ errors: [{ message: "No tracking information" }] }, { status: 404 });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.origin !== PB) throw new Error(`unexpected fetch ${url}`);
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    const found = /^\/shippingservices\/v1\/tracking\/([^/]+)$/.exec(url.pathname);
    if (!found) throw new Error(`unexpected Pitney Bowes call ${url.pathname}`);
    expect(url.searchParams.get("packageIdentifierType")).toBe("TrackingNumber");
    trackCalls.push(decodeURIComponent(found[1]!));
    return trackAnswer(decodeURIComponent(found[1]!));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

/** A bought label in the store, live unless said otherwise, as buying one leaves it. */
async function soldLabel(
  tracking: string,
  options: { test?: boolean; labelId?: string; orderId?: string; storeSite?: string; createdAt?: string; skipIndex?: boolean } = {},
): Promise<string> {
  const targetSite = options.storeSite ?? site;
  const labelId = options.labelId ?? `label_${crypto.randomUUID()}`;
  const orderId = options.orderId ?? "order:abc";
  const createdAt = options.createdAt ?? DEFAULT_CREATED_AT;
  await runInDurableObject(shipStore(targetSite), async (instance: StoreShipping) => {
    const sql = (instance as unknown as { sql: SqlStorage }).sql;
    sql.exec("INSERT OR IGNORE INTO orders (order_id, version, record, first_received_at, updated_at) VALUES (?, 1, ?, ?, ?)", orderId,
      JSON.stringify({ orderId, number: 1001, version: 1, status: "processing", test: options.test ?? false, lines: [], shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" }, email: "shopper@example.test", completed: null }),
      createdAt, createdAt);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES (?, ?, 1, ?, 'PM', '{"boxId":"b","name":"Small","lengthIn":8,"widthIn":6,"heightIn":4,"weightOz":3}', 28, 'USPS', ?, X'00', 'bought', 'owner', ?, 935, ?)`,
      labelId, orderId, options.test ? 1 : 0, tracking, createdAt, `SHIP-${labelId}`);
  });
  if (!options.test && !options.skipIndex) {
    await index().addOwned({ tracking, site: targetSite, labelId, createdAt: Date.parse(createdAt) });
  }
  return labelId;
}

async function labelOf(tracking: string, name = site, orderId = "order:abc") {
  const labels = await runInDurableObject(shipStore(name), async (instance: StoreShipping) =>
    (instance as unknown as { labelsFor(orderId: string): unknown[] }).labelsFor(orderId)) as { labelId: string; tracking: string; delivery: unknown; status: string }[];
  return labels.find(label => label.tracking === tracking)!;
}

const basic = (user = USER, password = PASSWORD) => `Basic ${btoa(`${user}:${password}`)}`;
async function update(
  body: unknown,
  options: { authorization?: string | null; env?: Env; reference?: string; method?: string; drain?: boolean } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-pb-referenceid": options.reference ?? "ref-1" };
  if (options.authorization !== null) headers.authorization = options.authorization ?? basic();
  const response = await worker.fetch(new Request(`${ORIGIN}/v1/tracking/pitney`, {
    method: options.method ?? "POST", headers, ...(options.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }), options.env ?? configured());
  const out = { status: response.status, headers: response.headers, json: await response.json() as any };
  if (options.drain !== false && out.status === 200) {
    while (await runDurableObjectAlarm(index())) { /* drain all due inbox batches */ }
  }
  return out;
}

const event = (trackingNumber: string, packageStatus: string, extra: Record<string, unknown> = {}) =>
  ({ trackingNumber, carrier: "USPS", packageStatus, eventDescription: `${packageStatus} scan`, eventDate: DAY_1, eventTime: "09:15:00", eventTimeOffset: "-04:00", eventCode: "01", ...extra });

test("Pitney Bowes's updates need Ship's username and password, and nothing else gets in", async () => {
  expect((await update({ trackingEvents: [] }, { env: configured({ PB_TRACKING_USER: undefined }) })).status).toBe(503);
  expect((await update({ trackingEvents: [] }, { authorization: null })).status).toBe(401);
  expect((await update({ trackingEvents: [] }, { authorization: basic(USER, "wrong") })).status).toBe(401);
  expect((await update({ trackingEvents: [] }, { authorization: "Bearer nope" })).status).toBe(401);
  const refused = await update({ trackingEvents: [] }, { authorization: basic("someone", PASSWORD) });
  expect(refused.status).toBe(401);
  expect(refused.headers.get("www-authenticate")).toContain("Basic");
  expect((await update({}, { method: "GET" })).status).toBe(405);
  expect((await update("not json")).status).toBe(400);
  expect((await update({ trackingEvents: "x" })).status).toBe(400);
  // A well-signed empty update is fine, and carries PB's reference back.
  const ok = await update({ trackingEvents: [] }, { reference: "ref-42" });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("x-pb-referenceid")).toBe("ref-42");
  expect(ok.json).toEqual({ responses: [] });
});

test("an update lands on the label it names, in the store that sold it, and a delivered label stops being asked about", async () => {
  await soldLabel("9400100000000000000001");
  const other = `site-${crypto.randomUUID()}`;
  const result = await update({ trackingEvents: [
    event("9400100000000000000001", "InTransit", { eventDescription: "Arrived at USPS Regional Facility" }),
    event("9400100000000000000009", "Delivered"),
    { trackingNumber: "bad number!", packageStatus: "Delivered" },
    event("9400100000000000000001", "Manifest"),
  ] });
  expect(result.status).toBe(200);
  expect(result.json.responses.map((r: { statusCode: number }) => r.statusCode)).toEqual([200, 404, 400, 200]);
  expect((await labelOf("9400100000000000000001")).delivery).toEqual({ state: "in_transit", at: `${DAY_1}T13:15:00.000Z`, note: "Arrived at USPS Regional Facility" });
  expect(await index().dueOwned()).toMatchObject([{ tracking: "9400100000000000000001", site }]);
  expect(other).not.toBe(site);

  await update({ trackingEvents: [event("9400100000000000000001", "OutForDelivery", { eventDate: DAY_2, eventTime: "08:00:00" })] });
  expect((await labelOf("9400100000000000000001")).delivery).toMatchObject({ state: "out_for_delivery" });
  await update({ trackingEvents: [event("9400100000000000000001", "Delivered", { eventDate: DAY_2, eventTime: "14:02:00", eventDescription: "Delivered, In/At Mailbox" })] });
  expect((await labelOf("9400100000000000000001")).delivery).toEqual({ state: "delivered", at: `${DAY_2}T18:02:00.000Z`, note: "Delivered, In/At Mailbox" });
  expect(await index().dueOwned()).toEqual([]);
  // Updates can arrive out of order: an older scan after a newer one changes nothing, and delivered stays delivered.
  await update({ trackingEvents: [event("9400100000000000000001", "InTransit", { eventDate: DAY_1 })] });
  expect((await labelOf("9400100000000000000001")).delivery).toMatchObject({ state: "delivered" });
});

test("a problem scan shows its reason, and a sandbox label never gets a delivery", async () => {
  await soldLabel("9400100000000000000002");
  await update({ trackingEvents: [event("9400100000000000000002", "DeliveryAttempt", { eventDescription: "" })] });
  expect((await labelOf("9400100000000000000002")).delivery).toMatchObject({ state: "problem", note: "Delivery attempted" });
  // A scan from the future of an earlier one with a crafted description stays one short line.
  await update({ trackingEvents: [event("9400100000000000000002", "Exception", { eventDate: DAY_3, eventDescription: "Weather\t\ndelay\n<b>x</b>" + "y".repeat(300) })] });
  const problem = (await labelOf("9400100000000000000002")).delivery as { note: string };
  expect(problem.note.startsWith("Weather delay <b>x</b>")).toBe(true);
  expect(problem.note.length).toBe(120);
  // A "delivered" from before that problem changes nothing, and the label is still asked about: only a stored delivered stops that.
  await update({ trackingEvents: [event("9400100000000000000002", "Delivered", { eventDate: DAY_2 })] });
  expect((await labelOf("9400100000000000000002")).delivery).toMatchObject({ state: "problem" });
  expect(await index().dueOwned()).toMatchObject([{ tracking: "9400100000000000000002" }]);
  await update({ trackingEvents: [event("9400100000000000000002", "Delivered", { eventDate: DAY_4 })] });
  expect((await labelOf("9400100000000000000002")).delivery).toMatchObject({ state: "delivered" });
  expect(await index().dueOwned()).toEqual([]);

  const sandbox = await soldLabel("SANDBOXTRACKING000003", { test: true, orderId: "order:abc" });
  expect(sandbox).toMatch(/^label_/);
  // Not indexed, so PB's update finds nothing; and even a direct record is refused.
  expect((await update({ trackingEvents: [event("SANDBOXTRACKING000003", "Delivered")] })).json.responses[0].statusCode).toBe(404);
  expect(await shipStore().recordDelivery(sandbox, { state: "delivered", at: `${DAY_2}T00:00:00.000Z`, note: null })).toBeNull();
  expect((await labelOf("SANDBOXTRACKING000003")).delivery).toBeNull();
});

test("the daily check asks Pitney Bowes about live labels not yet delivered, and takes its word", async () => {
  await soldLabel("9400100000000000000004");
  await soldLabel("9400100000000000000005", { labelId: "label_five" });
  trackAnswer = tracking => tracking === "9400100000000000000004"
    ? Response.json({ trackingNumber: tracking, status: "Delivered", deliveryDate: DAY_2, deliveryTime: "11:30:00", scanDetailsList: [
        { packageStatus: "InTransit", eventDate: DAY_1, eventTime: "09:15:00", scanDescription: "Arrived at USPS Facility" },
        { packageStatus: "Delivered", eventDate: DAY_2, eventTime: "11:30:00", scanDescription: "Delivered, Front Door" },
      ] })
    : Response.json({ trackingNumber: tracking, status: "InTransit", scanDetailsList: [{ packageStatus: "Acceptance", eventDate: DAY_1, eventTime: "07:00:00", scanDescription: "USPS in possession of item" }] });
  expect(await checkDeliveries(env as unknown as Env)).toEqual({ asked: 2, moved: 2, failed: 0 });
  expect(trackCalls.sort()).toEqual(["9400100000000000000004", "9400100000000000000005"]);
  expect((await labelOf("9400100000000000000004")).delivery).toEqual({ state: "delivered", at: `${DAY_2}T11:30:00.000Z`, note: "Delivered, Front Door" });
  expect((await labelOf("9400100000000000000005")).delivery).toEqual({ state: "in_transit", at: `${DAY_1}T07:00:00.000Z`, note: "USPS in possession of item" });
  // Delivered is done; the other is asked again tomorrow; nothing known yet changes nothing.
  trackCalls = [];
  trackAnswer = () => Response.json({ errors: [] }, { status: 404 });
  expect(await checkDeliveries(env as unknown as Env)).toEqual({ asked: 1, moved: 0, failed: 0 });
  expect(trackCalls).toEqual(["9400100000000000000005"]);
  expect((await labelOf("9400100000000000000005")).delivery).toMatchObject({ state: "in_transit" });
  // Pitney Bowes down: nothing recorded, nothing thrown, and the labels it failed on still count as checked,
  // so they go to the back of the line instead of heading every day's batch.
  await soldLabel("9400100000000000000006", { labelId: "label_six" });
  const checkedAt = async () => runInDurableObject(index(), async (_, state) =>
    Object.fromEntries(state.storage.sql.exec<{ tracking: string; checked_at: number }>("SELECT tracking, checked_at FROM tracked").toArray().map(row => [row.tracking, row.checked_at])));
  const before = await checkedAt();
  expect(before["9400100000000000000006"]).toBe(0);
  trackAnswer = () => new Response("down", { status: 503 });
  expect(await checkDeliveries(env as unknown as Env)).toEqual({ asked: 0, moved: 0, failed: 2 });
  const after = await checkedAt();
  expect(after["9400100000000000000005"]).toBeGreaterThan(before["9400100000000000000005"]!);
  expect(after["9400100000000000000006"]).toBeGreaterThan(0);
  expect((await labelOf("9400100000000000000005")).delivery).toMatchObject({ state: "in_transit" });
  // Without the sandbox keys nothing is asked at all.
  expect(await checkDeliveries({ ...env, PB_API_KEY: undefined } as unknown as Env)).toEqual({ asked: 0, moved: 0, failed: 0 });
});

/** The store env with one store whose Durable Object cannot record anything right now. */
function oneStoreDown(broken: string): Env {
  const brokenId = env.SHIP_STORES.idFromName(broken);
  const stores = new Proxy(env.SHIP_STORES, {
    get(target, key) {
      if (key === "get") return (id: DurableObjectId) => id.equals(brokenId)
        ? { recordDelivery: async () => { throw new Error("store busy"); } }
        : target.get(id);
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...configured(), SHIP_STORES: stores } as unknown as Env;
}

test("the daily check records a recovered delivery in the carrier's time zone", async () => {
  const tracking = "FIXTUREDELIVERY001";
  await soldLabel(tracking);
  const earlier = await update({ trackingEvents: [event(tracking, "OutForDelivery", {
    eventDate: DAY_2, eventTime: "10:00:00", eventTimeOffset: "-04:00",
  })] });
  expect(earlier.json.responses[0].statusCode).toBe(200);
  expect((await labelOf(tracking)).delivery).toMatchObject({ state: "out_for_delivery", at: `${DAY_2}T14:00:00.000Z` });

  // The delivery webhook never arrived. The scan is at 15:15Z; Ship uses
  // the delivery summary's timestamp, while the scan supplies the note.
  trackAnswer = () => Response.json({ trackingNumber: tracking, status: "Delivered", deliveryDate: DAY_2,
    deliveryTime: "11:30:00", deliveryTimeOffset: "-04:00", scanDetailsList: [
      { packageStatus: "Delivered", eventDate: DAY_2, eventTime: "10:15:00", eventTimeOffset: "-05:00", scanDescription: "Delivered, Front Door" },
    ],
  });
  await checkDeliveries(env as unknown as Env);
  expect((await labelOf(tracking)).delivery).toEqual({ state: "delivered", at: `${DAY_2}T15:30:00.000Z`, note: "Delivered, Front Door" });
  expect(await index().dueOwned()).toEqual([]);
});

test("webhook admits durably (200) before store dispatch; a failing store retries via inbox alarm while healthy stores land", async () => {
  await soldLabel("9400100000000000000011");
  const broken = `site-${crypto.randomUUID()}`;
  await index().addOwned({ tracking: "9400100000000000000012", site: broken, labelId: "label_broken", createdAt: DEFAULT_CREATED_MS });

  // Swap TrackingIndex's env so alarm drain hits oneStoreDown(broken).
  const realEnv = await runInDurableObject(index(), async (instance: TrackingIndex) => {
    const prev = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = oneStoreDown(broken);
    return prev;
  });
  try {
    // Admission returns 200 before calling StoreShipping.
    const result = await update({
      trackingEvents: [
        event("9400100000000000000012", "InTransit"),
        event("9400100000000000000011", "InTransit", { eventDescription: "Arrived at USPS Regional Facility" }),
      ],
    }, { drain: false });
    expect(result.status).toBe(200);
    expect(result.json.responses.map((r: { statusCode: number }) => r.statusCode)).toEqual([200, 200]);
    expect((await labelOf("9400100000000000000011")).delivery).toBeNull();

    // Alarm drain lands the healthy store and keeps the failing store's inbox row with incremented attempts.
    await runDurableObjectAlarm(index());
    expect((await labelOf("9400100000000000000011")).delivery).toMatchObject({ state: "in_transit" });
    const pendingRows = await runInDurableObject(index(), async (_, state) =>
      state.storage.sql.exec<{ tracking: string; state: string; attempts: number }>(
        "SELECT tracking, state, attempts FROM webhook_inbox",
      ).toArray(),
    );
    expect(pendingRows).toEqual([{ tracking: "9400100000000000000012", state: "pending", attempts: 1 }]);
  } finally {
    await runInDurableObject(index(), async (instance: TrackingIndex) => {
      (instance as unknown as { env: Env }).env = realEnv;
    });
  }
});

test("the daily check counts a store that cannot record as failed and still records the rest", async () => {
  await soldLabel("9400100000000000000013");
  const broken = `site-${crypto.randomUUID()}`;
  await index().addOwned({ tracking: "9400100000000000000014", site: broken, labelId: "label_broken", createdAt: DEFAULT_CREATED_MS });
  trackAnswer = tracking => Response.json({ trackingNumber: tracking, status: "InTransit", scanDetailsList: [{ packageStatus: "Acceptance", eventDate: DAY_1, eventTime: "07:00:00", scanDescription: "USPS in possession of item" }] });
  expect(await checkDeliveries(oneStoreDown(broken))).toEqual({ asked: 2, moved: 1, failed: 1 });
  expect((await labelOf("9400100000000000000013")).delivery).toMatchObject({ state: "in_transit" });
});

test("a status named like a built-in, such as constructor, is an unknown status and changes nothing", async () => {
  await soldLabel("9400100000000000000015");
  const result = await update({ trackingEvents: ["constructor", "toString", "__proto__", "hasOwnProperty"].map(status => event("9400100000000000000015", status)) });
  expect(result.json.responses.map((r: { statusCode: number }) => r.statusCode)).toEqual([200, 200, 200, 200]);
  expect((await labelOf("9400100000000000000015")).delivery).toBeNull();
});

test("handleTrackingWebhook and checkDeliveries fail closed when SHIP_STORE_IDS is unset, empty, or excludes the store", async () => {
  await soldLabel("9400100000000000000016");
  const other = `site-${crypto.randomUUID()}`;
  await index().addOwned({ tracking: "9400100000000000000017", site: other, labelId: "label_other_old", createdAt: DEFAULT_CREATED_MS });
  await index().addOwned({ tracking: "9400100000000000000018", site: other, labelId: "label_other_due", createdAt: DEFAULT_CREATED_MS });

  // Spy on SHIP_STORES.get to verify unserved stores never wake their Durable Object.
  const storeGets: string[] = [];
  const spyStores = new Proxy(env.SHIP_STORES, {
    get(target, key) {
      if (key === "get") return (id: DurableObjectId) => {
        storeGets.push(id.toString());
        return target.get(id);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  // Backdate a >60d row so we can verify checkDeliveries doesn't even run index.dueOwned() mutations when no stores are served.
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec("UPDATE tracked SET created_at = ? WHERE tracking = ?", Date.now() - 61 * DAY_MS, "9400100000000000000017");
  });
  const trackedSnapshot = () => runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ tracking: string; checked_at: number; done: number; state: string }>(
      "SELECT tracking, checked_at, done, state FROM tracked ORDER BY tracking").toArray());
  const before = await trackedSnapshot();

  for (const denied of [undefined, "", "   ", "*, *", "*,site-other-only"]) {
    const deniedEnv = configured({ SHIP_STORE_IDS: denied });
    if (denied === undefined) delete (deniedEnv as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;

    // Both normal scans and Manifest (delivery === null) fail closed with 403 without waking the DO.
    const webhookRes = await update({
      trackingEvents: [
        event("9400100000000000000016", "InTransit"),
        event("9400100000000000000016", "Manifest"),
      ],
    }, { env: { ...deniedEnv, SHIP_STORES: spyStores } as unknown as Env });
    expect(webhookRes.status).toBe(200);
    expect(webhookRes.json.responses.map((r: { statusCode: number }) => r.statusCode)).toEqual([403, 403]);
    expect(storeGets).toEqual([]);

    // checkDeliveries skips PB API calls and leaves excluded rows (including >60d) untouched.
    expect(await checkDeliveries(deniedEnv)).toEqual({ asked: 0, moved: 0, failed: 0 });
    expect(trackCalls).toEqual([]);
    expect(await trackedSnapshot()).toEqual(before);
  }

  // With an allowlist for `site` only, `site` is polled and due `other` is skipped before touchOwned/trackParcel.
  trackAnswer = () => Response.json({
    trackingNumber: "9400100000000000000016", status: "InTransit",
    scanDetailsList: [{ packageStatus: "Acceptance", eventDate: DAY_1, eventTime: "07:00:00", scanDescription: "Accepted" }],
  });
  expect(await checkDeliveries(configured({ SHIP_STORE_IDS: site }))).toEqual({ asked: 1, moved: 1, failed: 0 });
  expect(trackCalls).toEqual(["9400100000000000000016"]);
  const after = await trackedSnapshot();
  expect(after.find(r => r.tracking === "9400100000000000000016")!.checked_at).toBeGreaterThan(0);
  expect(after.find(r => r.tracking === "9400100000000000000018")).toMatchObject({ checked_at: 0, done: 0, state: "active" });
});

test("checkDeliveries does not let >500 earlier excluded-store rows starve admitted stores", async () => {
  const excluded = `site-excluded-${crypto.randomUUID()}`;
  const now = Date.now();
  const expiredAt = now - 61 * DAY_MS;
  const earlierAt = now - 10 * 60_000;

  await soldLabel("9400100000000000000020");
  await runInDurableObject(index(), async (_, state) => {
    for (let i = 0; i < 505; i += 1) {
      state.storage.sql.exec(
        "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active', ?, 0, 0)",
        `9400100000000099${String(i).padStart(6, "0")}`, excluded, `label_excluded_${i}`, earlierAt + i,
      );
    }
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active', ?, 0, 0)",
      "9400100000000088000001", excluded, "label_excluded_expired", expiredAt,
    );
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active', ?, 0, 0)",
      "9400100000000088000002", site, "label_admitted_expired", expiredAt,
    );
  });

  trackAnswer = tracking => Response.json({
    trackingNumber: tracking, status: "InTransit",
    scanDetailsList: [{ packageStatus: "Acceptance", eventDate: DAY_1, eventTime: "07:00:00", scanDescription: "Accepted" }],
  });

  expect(await checkDeliveries(configured({ SHIP_STORE_IDS: site }))).toEqual({ asked: 1, moved: 1, failed: 0 });
  expect(trackCalls).toEqual(["9400100000000000000020"]);

  const stats = await runInDurableObject(index(), async (_, state) => ({
    excludedTouched: state.storage.sql.exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM tracked WHERE site = ? AND (checked_at != 0 OR done != 0)", excluded).one().n,
    admittedExpired: state.storage.sql.exec<{ done: number; state: string }>(
      "SELECT done, state FROM tracked WHERE tracking = ?", "9400100000000088000002").one(),
    admittedLiveChecked: state.storage.sql.exec<{ checked_at: number }>(
      "SELECT checked_at FROM tracked WHERE tracking = ?", "9400100000000000000020").one().checked_at,
  }));
  expect(stats.excludedTouched).toBe(0);
  expect(stats.admittedExpired).toEqual({ done: 1, state: "expired" });
  expect(stats.admittedLiveChecked).toBeGreaterThan(0);
});

// --- Audit #10 Regression Tests ---

test("cross-store conflict quarantine: addOwned(A) -> touchOwned(A) -> addOwned(B) -> addOwned(C) suspends tracking and emits audit", async () => {
  const tracking = "9400CONFLICT0000000001";
  const siteA = `site-a-${crypto.randomUUID()}`;
  const siteB = `site-b-${crypto.randomUUID()}`;
  const siteC = `site-c-${crypto.randomUUID()}`;
  const labelA = await soldLabel(tracking, { storeSite: siteA, labelId: "lbl_a", skipIndex: true });
  const labelB = await soldLabel(tracking, { storeSite: siteB, labelId: "lbl_b", skipIndex: true });
  const labelC = await soldLabel(tracking, { storeSite: siteC, labelId: "lbl_c", skipIndex: true });

  expect(await index().addOwned({ tracking, site: siteA, labelId: labelA, createdAt: DEFAULT_CREATED_MS })).toMatchObject({
    status: "added", site: siteA, labelId: labelA, state: "active",
  });
  expect(await index().touchOwned({ tracking, site: siteA, labelId: labelA })).toBe(true);
  const checkedBefore = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ checked_at: number }>("SELECT checked_at FROM tracked WHERE tracking = ? AND site = ?", tracking, siteA).one().checked_at,
  );
  // Same-owner replay preserves checked_at and returns already_exists.
  expect(await index().addOwned({ tracking, site: siteA, labelId: labelA, createdAt: DEFAULT_CREATED_MS + 99999 })).toMatchObject({
    status: "already_exists", state: "active",
  });
  const checkedAfterReplay = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ checked_at: number }>("SELECT checked_at FROM tracked WHERE tracking = ? AND site = ?", tracking, siteA).one().checked_at,
  );
  expect(checkedAfterReplay).toBe(checkedBefore);

  // Second claimant B quarantines both A and B and creates durable suspension + conflict audit.
  const conflictB = await index().addOwned({ tracking, site: siteB, labelId: labelB, createdAt: DEFAULT_CREATED_MS });
  expect(conflictB).toMatchObject({ status: "conflict", state: "conflict", reason: "competing_active_claimants" });
  expect(await index().findOwned(tracking)).toBeNull();
  expect(await index().dueOwned()).toEqual([]);

  // Third claimant C while suspended stays quarantined and cannot acquire active.
  const conflictC = await index().addOwned({ tracking, site: siteC, labelId: labelC, createdAt: DEFAULT_CREATED_MS });
  expect(conflictC).toMatchObject({ status: "conflict", state: "conflict", reason: "tracking_suspended" });

  // Webhook against quarantined tracking returns 409 and delivers to neither store.
  const hook = await update({ trackingEvents: [event(tracking, "Delivered")] });
  expect(hook.status).toBe(200);
  expect(hook.json.responses[0].statusCode).toBe(409);
  expect((await labelOf(tracking, siteA)).delivery).toBeNull();
  expect((await labelOf(tracking, siteB)).delivery).toBeNull();

  // Removing B during suspension transitions B -> cancelled, but keeps suspension and A in conflict (no auto-promotion).
  expect(await index().removeOwned({ tracking, site: siteB, labelId: labelB })).toEqual({ changed: true, state: "cancelled" });
  expect(await index().findOwned(tracking)).toBeNull();
  expect(await index().touchOwned({ tracking, site: siteA, labelId: labelA })).toBe(false);
  expect(await index().markDoneOwned({ tracking, site: siteA, labelId: labelA })).toBe(false);

  // Operator reconciliation cannot clear while C is still non-terminal; once C is removed, operator promotes A.
  expect(await index().resolveConflictOwned({ tracking, promote: { site: siteA, labelId: labelA }, operator: "ops", reason: "test" }))
    .toEqual({ cleared: false, promoted: false, error: "competing_non_terminal_claims_exist" });
  await index().removeOwned({ tracking, site: siteC, labelId: labelC });
  expect(await index().resolveConflictOwned({ tracking, promote: { site: siteA, labelId: labelA }, operator: "ops", reason: "verified_sole_live" }))
    .toEqual({ cleared: true, promoted: true });
  expect(await index().findOwned(tracking)).toMatchObject({ tracking, site: siteA, labelId: labelA });

  const metrics = await index().metrics();
  expect(metrics.activeSuspensions).toBe(0);
  expect(metrics.conflictRecords).toBeGreaterThanOrEqual(3);
});

test("stale recordDelivery, removeOwned tombstone, markDoneOwned, and touchOwned never mutate another owner", async () => {
  const tracking = "9400STALE0000000000001";
  const siteA = `site-a-${crypto.randomUUID()}`;
  const siteB = `site-b-${crypto.randomUUID()}`;
  const labelA = await soldLabel(tracking, { storeSite: siteA, labelId: "lbl_stale_a", skipIndex: true });
  const labelB = await soldLabel(tracking, { storeSite: siteB, labelId: "lbl_stale_b", skipIndex: true });

  // removeOwned before addOwned creates a cancellation tombstone so delayed addOwned cannot resurrect A.
  expect(await index().removeOwned({ tracking, site: siteA, labelId: labelA })).toEqual({ changed: true, state: "cancelled" });
  expect(await index().addOwned({ tracking, site: siteA, labelId: labelA, createdAt: DEFAULT_CREATED_MS })).toMatchObject({
    status: "already_exists", state: "cancelled",
  });

  // B registers cleanly after A's cancellation tombstone.
  expect(await index().addOwned({ tracking, site: siteB, labelId: labelB, createdAt: DEFAULT_CREATED_MS })).toMatchObject({
    status: "added", state: "active",
  });

  // Stale touchOwned/markDoneOwned/removeOwned for A cannot affect B.
  expect(await index().touchOwned({ tracking, site: siteA, labelId: labelA })).toBe(false);
  expect(await index().markDoneOwned({ tracking, site: siteA, labelId: labelA })).toBe(false);
  expect(await index().removeOwned({ tracking, site: siteA, labelId: labelA })).toEqual({ changed: false, state: "cancelled" });
  expect(await index().dueOwned()).toMatchObject([{ tracking, site: siteB, labelId: labelB }]);

  // StoreShipping.recordDelivery fences on expectedTracking, uncancelled status, and idempotent delivered replay.
  expect(await shipStore(siteB).recordDelivery(labelB, { state: "in_transit", at: `${DAY_1}T00:00:00.000Z`, note: null }, "WRONG_TRACKING")).toBeNull();
  expect((await labelOf(tracking, siteB)).delivery).toBeNull();
  expect(await shipStore(siteB).recordDelivery(labelB, { state: "delivered", at: `${DAY_2}T00:00:00.000Z`, note: null }, tracking)).toBe("delivered");
  // Replay of an older scan or duplicate delivery on an already-delivered label returns "delivered" (never blocks markDoneOwned).
  expect(await shipStore(siteB).recordDelivery(labelB, { state: "in_transit", at: `${DAY_1}T00:00:00.000Z`, note: null }, tracking)).toBe("delivered");
  expect(await index().markDoneOwned({ tracking, site: siteB, labelId: labelB })).toBe(true);
  // Once done, same-owner addOwned cannot reactivate B.
  expect(await index().addOwned({ tracking, site: siteB, labelId: labelB, createdAt: DEFAULT_CREATED_MS })).toMatchObject({
    status: "already_exists", state: "done",
  });
  // Cancelled label refuses recordDelivery even with matching expectedTracking.
  await runInDurableObject(shipStore(siteA), async (_, state) =>
    state.storage.sql.exec("UPDATE labels SET status = 'cancelled' WHERE label_id = ?", labelA),
  );
  expect(await shipStore(siteA).recordDelivery(labelA, { state: "delivered", at: `${DAY_2}T00:00:00.000Z`, note: null }, tracking)).toBeNull();
});

test("legitimate carrier reuse after terminal state keeps historical tombstones, rejects stale scans, and routes fresh scans", async () => {
  const tracking = "9400REUSE0000000000001";
  const site1 = `site-1-${crypto.randomUUID()}`;
  const site2 = `site-2-${crypto.randomUUID()}`;
  const oldCreated = `${isoDay(40)}T00:00:00.000Z`;
  const newCreated = DEFAULT_CREATED_AT;

  const l1 = await soldLabel(tracking, { storeSite: site1, labelId: "lbl_reuse_1", createdAt: oldCreated });
  expect(await shipStore(site1).recordDelivery(l1, { state: "delivered", at: `${isoDay(35)}T12:00:00.000Z`, note: null }, tracking)).toBe("delivered");
  expect(await index().markDoneOwned({ tracking, site: site1, labelId: l1 })).toBe(true);

  // New label L2 reuses the same carrier tracking number cleanly as sole active owner.
  const l2 = await soldLabel(tracking, { storeSite: site2, labelId: "lbl_reuse_2", createdAt: newCreated });
  expect(await index().findOwned(tracking)).toMatchObject({ tracking, site: site2, labelId: l2 });

  // Stale scan from L1's lifetime (older than L2.createdAt - SCAN_SKEW_MS) is rejected and touches neither L1 nor L2.
  const staleRes = await update({
    trackingEvents: [event(tracking, "InTransit", { eventDate: isoDay(36), eventTime: "10:00:00", eventTimeOffset: "+00:00" })],
  });
  expect(staleRes.json.responses[0].statusCode).toBe(422);
  expect((await labelOf(tracking, site2)).delivery).toBeNull();
  expect((await labelOf(tracking, site1)).delivery).toMatchObject({ state: "delivered", at: `${isoDay(35)}T12:00:00.000Z` });

  // Scan within skew window / post-creation routes normally to sole active L2.
  const insideSkewMs = Date.parse(newCreated) - 60_000;
  expect(insideSkewMs).toBeGreaterThan(Date.parse(newCreated) - SCAN_SKEW_MS);
  const freshRes = await update({
    trackingEvents: [event(tracking, "InTransit", { eventDate: DAY_1, eventTime: "10:00:00", eventTimeOffset: "+00:00", eventDescription: "Fresh scan for L2" })],
  });
  expect(freshRes.json.responses[0].statusCode).toBe(200);
  expect((await labelOf(tracking, site2)).delivery).toEqual({
    state: "in_transit", at: `${DAY_1}T10:00:00.000Z`, note: "Fresh scan for L2",
  });

  // Historical terminal row for L1 remains intact in tracked.
  const rows = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ site: string; label_id: string; state: string }>(
      "SELECT site, label_id, state FROM tracked WHERE tracking = ? ORDER BY created_at", tracking,
    ).toArray(),
  );
  expect(rows).toEqual([
    { site: site1, label_id: l1, state: "done" },
    { site: site2, label_id: l2, state: "active" },
  ]);
});

test("StoreShipping finishPurchase atomicity, cancelLabel tracking_rev fence, and single-flight syncTracking", async () => {
  const store = shipStore();
  // 1. Fault before commit (malformed purchase.box) preserves pending purchases row with zero partial label/tracking_work writes.
  await runInDurableObject(store, async (instance: StoreShipping, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:atom', 1, ?, ?, ?)",
      JSON.stringify({ orderId: "order:atom", number: 2001, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo", line1: "1 Way", city: "Test", region: "CA", postalCode: "90000", country: "US" }, email: null, completed: null }),
      DEFAULT_CREATED_AT, DEFAULT_CREATED_AT);
    sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('shp_bad_box_00000000000001', 'order:atom', 1, 0, 'PM', '{bad json', 16, 'pending', 'owner', ?)`, Date.now());
    const badPurchase = sql.exec("SELECT * FROM purchases WHERE transaction_id = 'shp_bad_box_00000000000001'").one();
    await expect(
      (instance as unknown as { finishPurchase(p: unknown, b: unknown): Promise<unknown> }).finishPurchase(
        badPurchase,
        { shipmentId: "SHP-BAD", tracking: "9400ATOM000000000001", priceCents: 900, pdfUrl: null },
      ),
    ).rejects.toThrow();
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM purchases WHERE transaction_id = 'shp_bad_box_00000000000001'").one().n).toBe(1);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM labels").one().n).toBe(0);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_work").one().n).toBe(0);

    // Fix box and finish purchase atomically; verify tracking_rev=1 and purchases deleted.
    sql.exec("UPDATE purchases SET box = ? WHERE transaction_id = 'shp_bad_box_00000000000001'",
      JSON.stringify({ boxId: "b", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 }));
    const goodPurchase = sql.exec("SELECT * FROM purchases WHERE transaction_id = 'shp_bad_box_00000000000001'").one();
    await (instance as unknown as { finishPurchase(p: unknown, b: unknown): Promise<unknown> }).finishPurchase(
      goodPurchase,
      { shipmentId: "SHP-GOOD", tracking: "9400ATOM000000000001", priceCents: 900, pdfUrl: null },
    );
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM purchases").one().n).toBe(0);
    expect(sql.exec<{ tracking_rev: number }>("SELECT tracking_rev FROM labels WHERE shipment_id = 'SHP-GOOD'").one().tracking_rev).toBe(1);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_work").one().n).toBe(0);
  });
  expect(await index().findOwned("9400ATOM000000000001")).toMatchObject({ site });

  // 2. Concurrent cancelLabel while syncTracking() addOwned is in flight must fence completion DELETE with tracking_rev
  // and rerun via the single-flight dirty flag so removeOwned runs afterwards.
  const store2 = shipStore(`site-fence-${crypto.randomUUID()}`);
  const labelIdFence = "label_fence_1";
  const trackingFence = "9400FENCE000000000001";
  await runInDurableObject(store2, async (instance: StoreShipping, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:f', 1, ?, ?, ?)",
      JSON.stringify({ orderId: "order:f", number: 2002, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo", line1: "1 Way", city: "Test", region: "CA", postalCode: "90000", country: "US" }, email: null, completed: null }),
      DEFAULT_CREATED_AT, DEFAULT_CREATED_AT);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, tracking_rev)
      VALUES (?, 'order:f', 1, 0, 'PM', '{"boxId":"b","name":"S","lengthIn":8,"widthIn":6,"heightIn":4,"weightOz":3}', 16, 'USPS', ?, X'00', 'bought', 'owner', ?, 900, 'SHP-F1', 1)`,
      labelIdFence, trackingFence, DEFAULT_CREATED_AT);
    sql.exec("INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at, tracking_rev) VALUES (?, ?, 'add', 0, 0, 0, 1)",
      labelIdFence, trackingFence);

    const prevEnv = (instance as unknown as { env: Env }).env;
    let simulatedConcurrentCancel = false;
    (instance as unknown as { env: Env }).env = {
      ...prevEnv,
      SHIP_TRACKING: {
        idFromName: (name: string) => prevEnv.SHIP_TRACKING.idFromName(name),
        get: (id: DurableObjectId) => {
          const stub = prevEnv.SHIP_TRACKING.get(id);
          return {
            addOwned: async (entry: { tracking: string; site: string; labelId: string; createdAt?: number }) => {
              const res = await stub.addOwned(entry);
              if (!simulatedConcurrentCancel) {
                simulatedConcurrentCancel = true;
                // Simulate concurrent cancelLabel committing rev=2 while addOwned (rev=1) was in flight
                // and triggering syncTracking() (which sets trackingSyncDirty=true on the active single-flight).
                sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ?, tracking_rev = 2 WHERE label_id = ?", DEFAULT_CREATED_AT, labelIdFence);
                sql.exec("UPDATE tracking_work SET action = 'remove', attempts = 0, next_at = 0, tracking_rev = 2 WHERE label_id = ?", labelIdFence);
                void (instance as unknown as { syncTracking(): Promise<void> }).syncTracking();
              }
              return res;
            },
            removeOwned: async (entry: { tracking: string; site: string; labelId: string }) => {
              return await stub.removeOwned(entry);
            },
          };
        },
      } as unknown as Env["SHIP_TRACKING"],
    };
    try {
      await (instance as unknown as { syncTracking(): Promise<void> }).syncTracking();
      expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_work WHERE label_id = ?", labelIdFence).one().n).toBe(0);
    } finally {
      (instance as unknown as { env: Env }).env = prevEnv;
    }
  });

  // Because completion DELETE was fenced on tracking_rev=1, rev 2 remove ran on dirty rerun and left a cancelled tombstone!
  expect(await index().findOwned(trackingFence)).toBeNull();
  const stateRow = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ state: string }>("SELECT state FROM tracked WHERE tracking = ? AND label_id = ?", trackingFence, labelIdFence).one(),
  );
  expect(stateRow.state).toBe("cancelled");

  // 3. Backoff UPDATE fencing on (label_id, action, tracking_rev) + conflict ack completes tracking_work without retries.
  const store3 = shipStore(`site-backoff-${crypto.randomUUID()}`);
  const tConflict = "9400CONFLICT_ACK000001";
  await soldLabel(tConflict, { storeSite: `site-incumbent-${crypto.randomUUID()}`, labelId: "lbl_inc" });
  await runInDurableObject(store3, async (instance: StoreShipping, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:b', 1, ?, ?, ?)",
      JSON.stringify({ orderId: "order:b", number: 2003, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo", line1: "1 Way", city: "Test", region: "CA", postalCode: "90000", country: "US" }, email: null, completed: null }),
      DEFAULT_CREATED_AT, DEFAULT_CREATED_AT);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, tracking_rev)
      VALUES ('lbl_bo', 'order:b', 1, 0, 'PM', '{"boxId":"b","name":"S","lengthIn":8,"widthIn":6,"heightIn":4,"weightOz":3}', 16, 'USPS', '9400BO00000000000001', X'00', 'bought', 'owner', ?, 900, 'SHP-BO', 1)`,
      DEFAULT_CREATED_AT);
    sql.exec("INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at, tracking_rev) VALUES ('lbl_bo', '9400BO00000000000001', 'add', 0, 0, 0, 1)");
    const prevEnv = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = {
      ...prevEnv,
      SHIP_TRACKING: {
        idFromName: () => ({}),
        get: () => ({
          addOwned: async () => {
            sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ?, tracking_rev = 2 WHERE label_id = 'lbl_bo'", DEFAULT_CREATED_AT);
            sql.exec("UPDATE tracking_work SET action = 'remove', attempts = 0, next_at = 0, tracking_rev = 2 WHERE label_id = 'lbl_bo'");
            throw new Error("transient index error");
          },
          removeOwned: async () => ({ changed: true, state: "cancelled" }),
        }),
      } as unknown as Env["SHIP_TRACKING"],
    };
    try {
      await (instance as unknown as { syncTracking(): Promise<void> }).syncTracking();
      // Backoff UPDATE for rev=1 must NOT touch rev=2 remove row (attempts stays 0, next_at stays 0).
      const workRow = sql.exec<{ action: string; attempts: number; next_at: number; tracking_rev: number }>(
        "SELECT action, attempts, next_at, tracking_rev FROM tracking_work WHERE label_id = 'lbl_bo'",
      ).one();
      expect(workRow).toEqual({ action: "remove", attempts: 0, next_at: 0, tracking_rev: 2 });
    } finally {
      (instance as unknown as { env: Env }).env = prevEnv;
    }

    // Conflict acknowledgment records the conflict internally in label_tracking_conflicts
    // (without exposing an unapproved field on public Label API responses) and deletes tracking_work.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, tracking_rev)
      VALUES ('lbl_conf', 'order:b', 1, 0, 'PM', '{"boxId":"b","name":"S","lengthIn":8,"widthIn":6,"heightIn":4,"weightOz":3}', 16, 'USPS', ?, X'00', 'bought', 'owner', ?, 900, 'SHP-CONF', 1)`,
      tConflict, DEFAULT_CREATED_AT);
    sql.exec("INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at, tracking_rev) VALUES ('lbl_conf', ?, 'add', 0, 0, 0, 1)", tConflict);
    await (instance as unknown as { syncTracking(): Promise<void> }).syncTracking();
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_work WHERE label_id = 'lbl_conf'").one().n).toBe(0);
    const conflictRow = sql.exec<{ label_id: string; reason: string }>(
      "SELECT label_id, reason FROM label_tracking_conflicts WHERE label_id = 'lbl_conf'",
    ).one();
    expect(conflictRow).toEqual({ label_id: "lbl_conf", reason: "competing_active_claimants" });
    const conflictLabels = (instance as unknown as { labelsFor(id: string): Record<string, unknown>[] }).labelsFor("order:b");
    const publicConflictLabel = conflictLabels.find(l => l.labelId === "lbl_conf")!;
    expect(Object.hasOwn(publicConflictLabel, "trackingConflict")).toBe(false);
  });
});

test("pre-upgrade legacy SQLite migration and store reconciliation recover false done flags and preserve history", async () => {
  const siteA = `site-mig-a-${crypto.randomUUID()}`;
  const siteB = `site-mig-b-${crypto.randomUUID()}`;
  const tFalseDone = "9400MIG00000000000001";
  const tReused = "9400MIG00000000000002";
  const tOrphan = "9400MIG00000000000003";
  const nowMs = Date.now();
  const recentIso = new Date(nowMs - 2 * DAY_MS).toISOString();
  const expiredIso = new Date(nowMs - (TRACK_DAYS + 5) * DAY_MS).toISOString();

  // Seed store A with a live bought label that legacy index falsely marked done=1, plus a delivered label inside TRACK_DAYS.
  const lblFalseDone = await soldLabel(tFalseDone, { storeSite: siteA, createdAt: recentIso, skipIndex: true });
  const lblDeliveredOld = await soldLabel(tReused, { storeSite: siteA, labelId: "lbl_mig_delivered", orderId: "order:mig1", createdAt: recentIso, skipIndex: true });
  await shipStore(siteA).recordDelivery(lblDeliveredOld, { state: "delivered", at: recentIso, note: null }, tReused);
  // Seed store B with a new live bought label reusing tReused.
  const lblLiveNew = await soldLabel(tReused, { storeSite: siteB, labelId: "lbl_mig_new", orderId: "order:mig2", createdAt: new Date(nowMs - 3_600_000).toISOString(), skipIndex: true });

  // Rebuild legacy single-PK schema in TrackingIndex and run migration twice (idempotency check).
  await runInDurableObject(index(), async (_, state) => {
    const sql = state.storage.sql;
    for (const tbl of ["tracked", "tracking_suspensions", "tracking_conflicts", "webhook_receipts", "webhook_inbox"]) {
      sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    sql.exec(`CREATE TABLE tracked (
      tracking TEXT PRIMARY KEY, site TEXT NOT NULL, label_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0)`);
    sql.exec("CREATE INDEX tracked_open ON tracked (done, checked_at)");
    sql.exec("CREATE INDEX tracked_open_site ON tracked (done, site, checked_at, created_at)");
    sql.exec("INSERT INTO tracked (tracking, site, label_id, created_at, checked_at, done) VALUES (?, ?, ?, ?, 0, 1)", tFalseDone, siteA, lblFalseDone, Date.parse(recentIso));
    sql.exec("INSERT INTO tracked (tracking, site, label_id, created_at, checked_at, done) VALUES (?, ?, ?, ?, 0, 1)", tReused, siteA, lblDeliveredOld, Date.parse(recentIso));
    sql.exec("INSERT INTO tracked (tracking, site, label_id, created_at, checked_at, done) VALUES (?, ?, ?, ?, 0, 0)", tOrphan, siteA, "lbl_orphan_gone", Date.parse(recentIso));

    initializeTrackingSchema(sql, fn => state.storage.transactionSync(fn));
    initializeTrackingSchema(sql, fn => state.storage.transactionSync(fn));

    const states = Object.fromEntries(
      sql.exec<{ tracking: string; state: string }>("SELECT tracking, state FROM tracked").toArray().map(r => [r.tracking, r.state]),
    );
    expect(states[tFalseDone]).toBe("legacy-done");
    expect(states[tReused]).toBe("legacy-done");
    expect(states[tOrphan]).toBe("active-unverified");
  });

  // Unverified row blocks automatic webhook routing before reconciliation.
  expect((await update({ trackingEvents: [event(tOrphan, "InTransit")] }, { drain: false })).json.responses[0].statusCode).toBe(409);

  // Also add an expired undelivered historical label in store A (>60d) to verify non-activating expired history import.
  await soldLabel("9400MIG_EXPIRED000001", { storeSite: siteA, labelId: "lbl_mig_exp", orderId: "order:mig_exp", createdAt: expiredIso, skipIndex: true });

  const rec = await reconcileStores(configured(), [siteA, siteB, "site-unreachable"]);
  expect(rec[siteA]).toMatchObject({ ok: true, promoted: 1, conflicts: 0, terminalRecorded: 2, orphanedCancelled: 1 });
  expect(rec[siteB]).toMatchObject({ ok: true, promoted: 1, conflicts: 0 });
  // False legacy done flag on live label is recovered as active; reused tracking stays done for old and active for new.
  expect(await index().findOwned(tFalseDone)).toMatchObject({ site: siteA, labelId: lblFalseDone });
  expect(await index().findOwned(tReused)).toMatchObject({ site: siteB, labelId: lblLiveNew });
});

test("durable webhook inbox: uncommitted 5xx, receipt replay lock, divergent payload hold, early webhook, and attribution drift", async () => {
  const tracking = "9400INBOX000000000001";
  const earlyTracking = "9400EARLY000000000001";

  // 1. Early webhook before addOwned commits 'unknown' receipt; retrying after addOwned cannot rebind the old event!
  const early1 = await update({ trackingEvents: [event(earlyTracking, "InTransit")] });
  expect(early1.json.responses[0].statusCode).toBe(404);
  const earlyLabel = await soldLabel(earlyTracking);
  const earlyRetry = await update({ trackingEvents: [event(earlyTracking, "InTransit")] });
  expect(earlyRetry.json.responses[0].statusCode).toBe(404);
  expect((await labelOf(earlyTracking)).delivery).toBeNull();
  // Daily check still finishes the label!
  trackAnswer = () => Response.json({
    trackingNumber: earlyTracking, status: "Delivered", deliveryDate: DAY_2, deliveryTime: "12:00:00",
    scanDetailsList: [{ packageStatus: "Delivered", eventDate: DAY_2, eventTime: "12:00:00", scanDescription: "Delivered" }],
  });
  expect(await checkDeliveries(configured())).toEqual({ asked: 1, moved: 1, failed: 0 });
  expect((await labelOf(earlyTracking)).delivery).toMatchObject({ state: "delivered" });
  expect(earlyLabel).toMatch(/^label_/);

  // 2. Same (tracking, status, eventTime) with divergent payload is held as ambiguous (409).
  const lbl = await soldLabel(tracking);
  const firstEvt = event(tracking, "InTransit", { eventDescription: "Scan A" });
  const divergentEvt = event(tracking, "InTransit", { eventDescription: "Scan B" });
  expect((await update({ trackingEvents: [firstEvt] })).json.responses[0].statusCode).toBe(200);
  expect((await update({ trackingEvents: [divergentEvt] })).json.responses[0].statusCode).toBe(409);

  // 3. Attribution change between admission and inbox drain (removeOwned before alarm) holds/closes without calling StoreShipping.
  const evictTracking = "9400DRIFT000000000001";
  const evictLabel = await soldLabel(evictTracking);
  const admitted = await update({ trackingEvents: [event(evictTracking, "Delivered")] }, { drain: false });
  expect(admitted.json.responses[0].statusCode).toBe(200);
  await index().removeOwned({ tracking: evictTracking, site, labelId: evictLabel });
  await runDurableObjectAlarm(index());
  expect((await labelOf(evictTracking)).delivery).toBeNull();

  // 4. Uncommitted admission failure returns HTTP 500 with no receipt persisted.
  const badTracking = "9400FAIL5000000000001";
  await soldLabel(badTracking);
  const failEnv = {
    ...configured(),
    SHIP_TRACKING: {
      idFromName: () => ({}),
      get: () => ({ admitWebhookBatch: async () => { throw new Error("sql disk busy"); } }),
    },
  } as unknown as Env;
  const failedResp = await update({ trackingEvents: [event(badTracking, "InTransit")] }, { env: failEnv, drain: false });
  expect(failedResp.status).toBe(500);
  expect(failedResp.headers.get("x-pb-referenceid")).toBe("ref-1");
  expect(lbl).toMatch(/^label_/);
});

test("two-pass reconciliation avoids false conflict when live L2 precedes terminal or orphaned L1", async () => {
  const siteLive = `site-live-${crypto.randomUUID()}`;
  const siteTerm = `site-term-${crypto.randomUUID()}`;
  const tIntra = "9400REC_INTRA00000001";
  const tCross = "9400REC_CROSS00000001";
  const nowMs = Date.now();
  const oldIso = new Date(nowMs - 5 * DAY_MS).toISOString();
  const newIso = new Date(nowMs - 1 * DAY_MS).toISOString();

  // Intra-store: live label has lexicographically earlier UUID (`lbl_aaa_live`) than terminal (`lbl_zzz_term`).
  const lblIntraLive = await soldLabel(tIntra, { storeSite: siteLive, labelId: "lbl_aaa_live", orderId: "order:intra2", createdAt: newIso, skipIndex: true });
  const lblIntraTerm = await soldLabel(tIntra, { storeSite: siteLive, labelId: "lbl_zzz_term", orderId: "order:intra1", createdAt: oldIso, skipIndex: true });
  await runInDurableObject(shipStore(siteLive), async (_, state) =>
    state.storage.sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ? WHERE label_id = ?", oldIso, lblIntraTerm),
  );
  // Pre-seed old L1 as active-unverified (plus an orphaned active-unverified on tCross) in TrackingIndex.
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0)",
      tIntra, siteLive, lblIntraTerm, Date.parse(oldIso),
    );
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0)",
      tCross, siteTerm, "lbl_zzz_orphan", Date.parse(oldIso),
    );
  });

  // Cross-store: siteLive (reusing tCross) is passed BEFORE siteTerm (holding orphaned active-unverified L1 on tCross).
  const lblCrossLive = await soldLabel(tCross, { storeSite: siteLive, labelId: "lbl_aaa_cross_live", orderId: "order:cross2", createdAt: newIso, skipIndex: true });
  const rec = await reconcileStores(configured(), [siteLive, siteTerm]);
  expect(rec[siteLive]).toMatchObject({ ok: true, promoted: 2, conflicts: 0, terminalRecorded: 1 });
  expect(rec[siteTerm]).toMatchObject({ ok: true, promoted: 0, conflicts: 0, orphanedCancelled: 1 });
  expect(await index().findOwned(tIntra)).toMatchObject({ site: siteLive, labelId: lblIntraLive });
  expect(await index().findOwned(tCross)).toMatchObject({ site: siteLive, labelId: lblCrossLive });
  expect((await index().metrics()).activeSuspensions).toBe(0);
});

test("crash-safe alarm scheduling: webhook retry arms stranded inbox alarm and StoreShipping arms alarms pre-I/O and on sync", async () => {
  const tHook = "9400CRASHHOOK0000001";
  const lblHook = await soldLabel(tHook);
  const evt = event(tHook, "InTransit");

  // 1. Admit batch, then delete alarm to simulate crash after transactionSync commit but before wakeForInbox.
  const first = await update({ trackingEvents: [evt] }, { drain: false });
  expect(first.json.responses[0].statusCode).toBe(200);
  await runInDurableObject(index(), async (_, state) => state.storage.deleteAlarm());
  expect(await runInDurableObject(index(), async (_, state) => state.storage.getAlarm())).toBeNull();

  // Retry of identical webhook hits exact receipts (enqueued=0) yet unconditionally re-arms the alarm.
  const retry = await update({ trackingEvents: [evt] }, { drain: false });
  expect(retry.json.responses[0].statusCode).toBe(200);
  expect(await runInDurableObject(index(), async (_, state) => state.storage.getAlarm())).not.toBeNull();
  while (await runDurableObjectAlarm(index())) { /* drain */ }
  expect((await labelOf(tHook)).delivery).toMatchObject({ state: "in_transit" });
  expect(lblHook).toMatch(/^label_/);

  // 2. StoreShipping arms tracking_work & label_pdf_work alarms before external I/O, and listLabels/receiveOrder recover stranded alarms.
  const store = shipStore();
  await runInDurableObject(store, async (instance: StoreShipping, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT OR IGNORE INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:crash', 1, ?, ?, ?)",
      JSON.stringify({ orderId: "order:crash", number: 4001, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo", line1: "1 Way", city: "Test", region: "CA", postalCode: "90000", country: "US" }, email: null, completed: null }),
      DEFAULT_CREATED_AT, DEFAULT_CREATED_AT);
    sql.exec("INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at) VALUES ('shp_crash_00000000000001', 'order:crash', 1, 0, 'PM', ?, 16, 'pending', 'owner', ?)",
      JSON.stringify({ boxId: "b", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 }), Date.now());

    // Spy on setAlarm and fail index.addOwned to verify wakeForTracking ran BEFORE syncTracking's external RPC.
    let alarmArmedBeforeAdd = false;
    const prevEnv = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = {
      ...prevEnv,
      SHIP_TRACKING: {
        idFromName: () => ({}),
        get: () => ({
          addOwned: async () => {
            alarmArmedBeforeAdd = (await state.storage.getAlarm()) !== null;
            throw new Error("index down");
          },
        }),
      } as unknown as Env["SHIP_TRACKING"],
    };
    try {
      const p = sql.exec("SELECT * FROM purchases WHERE transaction_id = 'shp_crash_00000000000001'").one();
      await (instance as unknown as { finishPurchase(p: unknown, b: unknown): Promise<unknown> }).finishPurchase(
        p,
        { shipmentId: "SHP-CRASH-1", tracking: "9400CRASHSTORE00001", priceCents: 900, pdfUrl: null },
      );
      expect(alarmArmedBeforeAdd).toBe(true);
    } finally {
      (instance as unknown as { env: Env }).env = prevEnv;
    }

    // Delete alarm to simulate an eviction, then call listLabels -> re-arms alarm for stranded tracking_work.
    await state.storage.deleteAlarm();
    expect(await state.storage.getAlarm()).toBeNull();
    await instance.listLabels();
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
});

test("hardening: __proto__ digest preservation, invalid eventDate fallback, and single-flight drainInbox", async () => {
  const tProto = "9400PROTO000000000001";
  const lblProto = await soldLabel(tProto);

  // Two payloads differing only under "__proto__" key must produce different digests (409 held-ambiguous on second).
  const p1 = JSON.parse(`{"trackingNumber":"${tProto}","packageStatus":"InTransit","eventDate":"${DAY_1}","eventTime":"09:00:00","eventTimeOffset":"+00:00","__proto__":{"x":1}}`);
  const p2 = JSON.parse(`{"trackingNumber":"${tProto}","packageStatus":"InTransit","eventDate":"${DAY_1}","eventTime":"09:00:00","eventTimeOffset":"+00:00","__proto__":{"x":2}}`);
  expect((await update({ trackingEvents: [p1] })).json.responses[0].statusCode).toBe(200);
  expect((await update({ trackingEvents: [p2] })).json.responses[0].statusCode).toBe(409);

  // Invalid calendar date (2026-99-99) must not use wall-clock heardAt in receipt key (exact retry matches 200 idempotently).
  const tBadDate = "9400BADDATE0000000001";
  await soldLabel(tBadDate);
  const badDateEvt = { trackingNumber: tBadDate, packageStatus: "InTransit", eventDate: "2026-99-99" };
  expect((await update({ trackingEvents: [badDateEvt] })).json.responses[0].statusCode).toBe(200);
  await new Promise(r => setTimeout(r, 15));
  expect((await update({ trackingEvents: [badDateEvt] })).json.responses[0].statusCode).toBe(200);
  const badDateReceipts = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ event_time: string }>("SELECT event_time FROM webhook_receipts WHERE tracking = ?", tBadDate).toArray(),
  );
  expect(badDateReceipts).toEqual([{ event_time: "none" }]);

  // Concurrent drainInbox calls share single-flight and only dispatch recordDelivery once (no double attempts increment).
  const broken = `site-sf-${crypto.randomUUID()}`;
  await index().addOwned({ tracking: "9400SF000000000000001", site: broken, labelId: "lbl_sf", createdAt: DEFAULT_CREATED_MS });
  await update({ trackingEvents: [event("9400SF000000000000001", "InTransit")] }, { drain: false });
  let storeCalls = 0;
  const realEnv = await runInDurableObject(index(), async (instance: TrackingIndex) => {
    const prev = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = {
      ...prev,
      SHIP_STORES: {
        idFromName: (n: string) => prev.SHIP_STORES.idFromName(n),
        get: () => ({
          recordDelivery: async () => {
            storeCalls += 1;
            await new Promise(r => setTimeout(r, 20));
            throw new Error("busy");
          },
        }),
      } as unknown as Env["SHIP_STORES"],
    };
    return prev;
  });
  try {
    await runInDurableObject(index(), async (instance: TrackingIndex) => {
      await Promise.all([instance.drainInbox(), instance.drainInbox()]);
    });
    expect(storeCalls).toBe(1);
    const attempts = await runInDurableObject(index(), async (_, state) =>
      state.storage.sql.exec<{ attempts: number }>("SELECT attempts FROM webhook_inbox WHERE tracking = '9400SF000000000000001'").one().attempts,
    );
    expect(attempts).toBe(1);
  } finally {
    await runInDurableObject(index(), async (instance: TrackingIndex) => {
      (instance as unknown as { env: Env }).env = realEnv;
    });
  }
  expect(lblProto).toMatch(/^label_/);
});

test("load: 1,000-event webhook batch and 500-label daily cron check stay under 50 subrequests per invocation", async () => {
  const count = 500;
  const trackings = Array.from({ length: count }, (_, i) => `9400LOAD00000000${String(i).padStart(6, "0")}`);
  await runInDurableObject(shipStore(), async (instance: StoreShipping) => {
    const sql = (instance as unknown as { sql: SqlStorage }).sql;
    for (let i = 0; i < count; i += 1) {
      const t = trackings[i]!;
      const labelId = `lbl_load_${i}`;
      const orderId = `order:load_${i}`;
      sql.exec("INSERT OR IGNORE INTO orders (order_id, version, record, first_received_at, updated_at) VALUES (?, 1, ?, ?, ?)", orderId,
        JSON.stringify({ orderId, number: 3000 + i, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" }, email: "shopper@example.test", completed: null }),
        DEFAULT_CREATED_AT, DEFAULT_CREATED_AT);
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
        VALUES (?, ?, 1, 0, 'PM', '{"boxId":"b","name":"Small","lengthIn":8,"widthIn":6,"heightIn":4,"weightOz":3}', 28, 'USPS', ?, X'00', 'bought', 'owner', ?, 935, ?)`,
        labelId, orderId, t, DEFAULT_CREATED_AT, `SHIP-${labelId}`);
    }
  });
  await runInDurableObject(index(), async (_, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < count; i += 1) {
      sql.exec(
        "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done) VALUES (?, ?, ?, 'active', ?, 0, 0)",
        trackings[i]!, site, `lbl_load_${i}`, DEFAULT_CREATED_MS,
      );
    }
  });

  // 1,000 webhook events across the 500 labels (InTransit + OutForDelivery per label).
  // Admission uses 1 DO call; each alarm tick drains <= INBOX_BATCH_LIMIT (20) -> strictly < 50 subrequests per tick.
  const batch = [
    ...trackings.map(t => event(t, "InTransit", { eventDate: DAY_1, eventTime: "08:00:00" })),
    ...trackings.map(t => event(t, "OutForDelivery", { eventDate: DAY_2, eventTime: "08:00:00" })),
  ];
  expect(batch).toHaveLength(1000);
  const hookRes = await update({ trackingEvents: batch }, { drain: false });
  expect(hookRes.status).toBe(200);
  expect(hookRes.json.responses).toHaveLength(1000);
  expect(hookRes.json.responses.every((r: { statusCode: number }) => r.statusCode === 200)).toBe(true);

  let webhookTicks = 0;
  let maxInboxBatchPerTick = 0;
  for (;;) {
    const beforePending = (await index().metrics()).inboxPending;
    const ran = await runDurableObjectAlarm(index());
    if (!ran) break;
    webhookTicks += 1;
    const afterPending = (await index().metrics()).inboxPending;
    maxInboxBatchPerTick = Math.max(maxInboxBatchPerTick, beforePending - afterPending);
  }
  expect(webhookTicks).toBe(1000 / INBOX_BATCH_LIMIT);
  expect(maxInboxBatchPerTick).toBeLessThanOrEqual(INBOX_BATCH_LIMIT);
  expect(maxInboxBatchPerTick).toBeLessThan(50);

  const mAfterHook = await index().metrics();
  expect(mAfterHook.inboxPending).toBe(0);
  expect(mAfterHook.trackedActive).toBe(500);

  // 500-label daily cron check: initial checkDeliveries invocation makes < 50 subrequests,
  // and alarm continuation finishes all 500 with < 50 subrequests per alarm wake.
  trackAnswer = tracking => Response.json({
    trackingNumber: tracking,
    status: "Delivered",
    deliveryDate: DAY_3,
    deliveryTime: "14:00:00",
    scanDetailsList: [{ packageStatus: "Delivered", eventDate: DAY_3, eventTime: "14:00:00", scanDescription: "Delivered" }],
  });

  let cronSubrequests = 0;
  const baseEnv = configured();
  const countProxy = <T extends object>(ns: T): T => new Proxy(ns, {
    get(target, key) {
      if (key === "get") return (id: DurableObjectId) => {
        const stub = (target as unknown as DurableObjectNamespace).get(id);
        return new Proxy(stub, {
          get(sTarget, sKey) {
            if (sKey === "then") return undefined;
            const prop = Reflect.get(sTarget, sKey);
            if (typeof prop !== "function") return prop;
            return (...args: unknown[]) => {
              cronSubrequests += 1;
              return (prop as (...a: unknown[]) => unknown)(...args);
            };
          },
        });
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const callsBeforeCron = trackCalls.length;
  const cronRes = await checkDeliveries({
    ...baseEnv,
    SHIP_STORES: countProxy(baseEnv.SHIP_STORES),
    SHIP_TRACKING: countProxy(baseEnv.SHIP_TRACKING),
  });
  const initialTotalSubrequests = cronSubrequests + (trackCalls.length - callsBeforeCron) + 1; // +1 for OAuth token
  expect(cronRes).toEqual({ asked: CHECK_BATCH_LIMIT, moved: CHECK_BATCH_LIMIT, failed: 0 });
  expect(initialTotalSubrequests).toBeLessThan(50);

  let cronAlarmTicks = 0;
  let maxCronPerAlarm = 0;
  for (;;) {
    const beforeCalls = trackCalls.length;
    const ran = await runDurableObjectAlarm(index());
    if (!ran) break;
    cronAlarmTicks += 1;
    const deltaCalls = trackCalls.length - beforeCalls;
    maxCronPerAlarm = Math.max(maxCronPerAlarm, deltaCalls);
    // Inside DO alarm: <= deltaCalls fetches + <= deltaCalls store.recordDelivery RPCs < 50.
    expect(deltaCalls * 2).toBeLessThan(50);
  }
  expect(cronAlarmTicks).toBeGreaterThan(0);
  expect(maxCronPerAlarm).toBeLessThanOrEqual(CHECK_BATCH_LIMIT);
  expect(trackCalls.length - callsBeforeCron).toBe(500);
  expect(await index().dueOwned()).toEqual([]);
  expect((await index().metrics()).trackedActive).toBe(0);
}, 30_000);

test("end-to-end pre-upgrade data-model compatibility: legacy done=0 row automatically promotes via checkDeliveries/alarm and receives polls + webhooks", async () => {
  const siteCron = `site-e2e-cron-${crypto.randomUUID()}`;
  const siteAlarm = `site-e2e-alarm-${crypto.randomUUID()}`;
  const tCron = "9400UPGCRON0000000001";
  const tAlarm = "9400UPGALRM0000000001";
  const recentIso = DEFAULT_CREATED_AT;

  const lblCron = await soldLabel(tCron, { storeSite: siteCron, labelId: "lbl_upg_cron", createdAt: recentIso, skipIndex: true });
  const lblAlarm = await soldLabel(tAlarm, { storeSite: siteAlarm, labelId: "lbl_upg_alarm", createdAt: recentIso, skipIndex: true });

  // Seed legacy pre-upgrade TrackingIndex schema with done=0 rows, then run upgrade schema initializer.
  await runInDurableObject(index(), async (_, state) => {
    const sql = state.storage.sql;
    for (const tbl of ["tracked", "tracking_meta", "tracking_suspensions", "tracking_conflicts", "webhook_receipts", "webhook_inbox"]) {
      sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    sql.exec(`CREATE TABLE tracked (
      tracking TEXT PRIMARY KEY, site TEXT NOT NULL, label_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0)`);
    sql.exec("CREATE INDEX tracked_open ON tracked (done, checked_at)");
    sql.exec("CREATE INDEX tracked_open_site ON tracked (done, site, checked_at, created_at)");
    sql.exec("INSERT INTO tracked (tracking, site, label_id, created_at, checked_at, done) VALUES (?, ?, ?, ?, 0, 0)", tCron, siteCron, lblCron, Date.parse(recentIso));
    sql.exec("INSERT INTO tracked (tracking, site, label_id, created_at, checked_at, done) VALUES (?, ?, ?, ?, 0, 0)", tAlarm, siteAlarm, lblAlarm, Date.parse(recentIso));
    initializeTrackingSchema(sql, fn => state.storage.transactionSync(fn));
  });

  // Immediately after upgrade, both rows are active-unverified (not yet active).
  expect((await index().metrics()).trackedUnverified).toBe(2);
  expect(await index().findOwned(tCron)).toBeNull();

  // Path 1: production checkDeliveries (scoped to siteCron) automatically reconciles siteCron,
  // promotes tCron to active, and polls Pitney Bowes in the same production lifecycle (no test helpers),
  // while leaving siteAlarm untouched as active-unverified.
  trackAnswer = tracking => Response.json({
    trackingNumber: tracking,
    status: "InTransit",
    scanDetailsList: [{ packageStatus: "InTransit", eventDate: DAY_1, eventTime: "10:00:00", scanDescription: "Polled after auto-upgrade" }],
  });
  expect(await checkDeliveries(configured({ SHIP_STORE_IDS: siteCron }))).toEqual({ asked: 1, moved: 1, failed: 0 });
  expect(await index().findOwned(tCron)).toMatchObject({ tracking: tCron, site: siteCron, labelId: lblCron });
  expect(await index().findOwned(tAlarm)).toBeNull();
  expect((await labelOf(tCron, siteCron)).delivery).toEqual({
    state: "in_transit",
    at: `${DAY_1}T10:00:00.000Z`,
    note: "Polled after auto-upgrade",
  });

  // Path 2: siteAlarm is still active-unverified; an incoming webhook returns 409 and arms TrackingIndex.alarm(),
  // which automatically reconciles siteAlarm and promotes tAlarm to active.
  await runInDurableObject(index(), async (_, state) => state.storage.deleteAlarm());
  const preHook = await update({
    trackingEvents: [event(tAlarm, "InTransit", { eventDate: DAY_1, eventTime: "08:00:00", eventTimeOffset: "+00:00" })],
  }, { drain: false });
  expect(preHook.json.responses[0].statusCode).toBe(409);
  expect(await runInDurableObject(index(), async (_, state) => state.storage.getAlarm())).not.toBeNull();
  while (await runDurableObjectAlarm(index())) { /* drain auto-reconcile */ }
  expect(await index().findOwned(tAlarm)).toMatchObject({ tracking: tAlarm, site: siteAlarm, labelId: lblAlarm });

  // Subsequent webhooks for both auto-promoted labels land cleanly via production webhook + alarm lifecycle.
  const hooks = await update({
    trackingEvents: [
      event(tCron, "Delivered", { eventDate: DAY_2, eventTime: "15:00:00", eventTimeOffset: "+00:00", eventDescription: "Delivered after auto-upgrade" }),
      event(tAlarm, "OutForDelivery", { eventDate: DAY_2, eventTime: "09:00:00", eventTimeOffset: "+00:00", eventDescription: "Out for delivery after alarm promote" }),
    ],
  });
  expect(hooks.status).toBe(200);
  expect(hooks.json.responses.map((r: { statusCode: number }) => r.statusCode)).toEqual([200, 200]);
  expect((await labelOf(tCron, siteCron)).delivery).toEqual({
    state: "delivered",
    at: `${DAY_2}T15:00:00.000Z`,
    note: "Delivered after auto-upgrade",
  });
  expect((await labelOf(tAlarm, siteAlarm)).delivery).toEqual({
    state: "out_for_delivery",
    at: `${DAY_2}T09:00:00.000Z`,
    note: "Out for delivery after alarm promote",
  });
  expect((await index().metrics()).trackedUnverified).toBe(0);
});

test("addOwned promotes matching active-unverified triple cleanly and multi-batch auto-reconcile stays bounded under 50 subrequests", async () => {
  // 1. addOwned on matching (tracking, site, label_id) in active-unverified promotes to active without conflict.
  const tPromote = "9400PROMOTE0000000001";
  const lblPromote = await soldLabel(tPromote, { labelId: "lbl_promote_unv", skipIndex: true });
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 12345, 0, 'migrated_v1')",
      tPromote, site, lblPromote, DEFAULT_CREATED_MS,
    );
  });
  expect(await index().addOwned({ tracking: tPromote, site, labelId: lblPromote, createdAt: DEFAULT_CREATED_MS })).toEqual({
    status: "added",
    tracking: tPromote,
    site,
    labelId: lblPromote,
    state: "active",
  });
  expect(await index().findOwned(tPromote)).toMatchObject({ tracking: tPromote, site, labelId: lblPromote });
  const preservedCheckedAt = await runInDurableObject(index(), async (_, state) =>
    state.storage.sql.exec<{ checked_at: number }>("SELECT checked_at FROM tracked WHERE tracking = ? AND label_id = ?", tPromote, lblPromote).one().checked_at,
  );
  expect(preservedCheckedAt).toBe(12345);

  // If the tracking number is suspended, addOwned on active-unverified must NOT promote (fails closed to conflict).
  const tSusp = "9400PROMOTESUSP000001";
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tSusp, site, "lbl_susp_unv", DEFAULT_CREATED_MS,
    );
    state.storage.sql.exec(
      "INSERT INTO tracking_suspensions (tracking, reason, claimants_json, suspended_at) VALUES (?, 'manual_hold', '[]', ?)",
      tSusp, Date.now(),
    );
  });
  expect(await index().addOwned({ tracking: tSusp, site, labelId: "lbl_susp_unv", createdAt: DEFAULT_CREATED_MS })).toMatchObject({
    status: "conflict",
    state: "conflict",
    reason: "tracking_suspended",
  });
  expect(await index().findOwned(tSusp)).toBeNull();

  // 2. Multi-batch bounded auto-reconcile across > RECONCILE_BATCH_LIMIT sites with cross-batch reuse.
  const totalSites = RECONCILE_BATCH_LIMIT + 3;
  const sites = Array.from({ length: totalSites }, (_, i) => `site-batch-${String(i).padStart(2, "0")}-${crypto.randomUUID()}`);
  const reusedTracking = "9400MULTIREUSE0000001";
  // Site 00 has a live label reusing `reusedTracking`; Site 17 (last batch!) holds an orphaned active-unverified row on `reusedTracking`.
  const liveReuseLbl = await soldLabel(reusedTracking, { storeSite: sites[0]!, labelId: "lbl_reuse_live_00", orderId: "order:r0", skipIndex: true });
  for (let i = 0; i < totalSites; i += 1) {
    const s = sites[i]!;
    const t = `9400BATCH000000000${String(i).padStart(3, "0")}`;
    const lbl = await soldLabel(t, { storeSite: s, labelId: `lbl_b_${i}`, orderId: `order:b_${i}`, skipIndex: true });
    await runInDurableObject(index(), async (_, state) => {
      state.storage.sql.exec(
        "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
        t, s, lbl, DEFAULT_CREATED_MS,
      );
    });
  }
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      reusedTracking, sites[totalSites - 1]!, "lbl_orphan_last", DEFAULT_CREATED_MS - DAY_MS,
    );
  });

  // Trigger production checkDeliveries (reconciles Pass 1 batch 1), then drain alarms until complete.
  await checkDeliveries(configured({ PB_API_KEY: undefined }));
  let alarmTicks = 0;
  while (await runDurableObjectAlarm(index())) {
    alarmTicks += 1;
    expect(alarmTicks).toBeLessThan(10);
  }
  expect(alarmTicks).toBeGreaterThanOrEqual(2);
  expect((await index().metrics()).trackedUnverified).toBe(0);
  // Because Pass 1 finished across ALL batches before Pass 2 ran, site 00's reusedTracking promoted cleanly with zero conflict!
  expect(await index().findOwned(reusedTracking)).toMatchObject({ tracking: reusedTracking, site: sites[0]!, labelId: liveReuseLbl });
  expect((await index().metrics()).activeSuspensions).toBe(1); // only tSusp from step 1
});

test("recovered purchase preserves original purchase start time so scans before recovery are accepted on webhook and poll", async () => {
  const store = shipStore();
  const tracking = "9400RECOVERTIME000001";
  const nowMs = Date.now();
  // Simulate: purchased at 09:00 (2h ago), scanned at 09:20 (1h40m ago), recovered at 10:00 (1h ago -> now).
  const purchasedAtMs = nowMs - 60 * 60_000; // 09:00 relative to 10:00 recovery
  const scanAtMs = purchasedAtMs + 20 * 60_000; // 09:20 (40m before recovery, well before 09:55 skew cutoff!)
  const staleBeforePurchaseMs = purchasedAtMs - SCAN_SKEW_MS - 10 * 60_000; // 08:45 (predates original 09:00 purchase)

  await runInDurableObject(store, async (instance: StoreShipping, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:abc', 1, ?, ?, ?)",
      JSON.stringify({ orderId: "order:abc", number: 5001, version: 1, status: "processing", test: false, lines: [], shipTo: { name: "Demo", line1: "1 Way", city: "Test", region: "CA", postalCode: "90000", country: "US" }, email: null, completed: null }),
      new Date(purchasedAtMs).toISOString(), new Date(purchasedAtMs).toISOString());
    sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('shp_rec_time_0000000001', 'order:abc', 1, 0, 'PM', ?, 16, 'unknown', 'owner', ?)`,
      JSON.stringify({ boxId: "b", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 }), purchasedAtMs);
    const pending = sql.exec("SELECT * FROM purchases WHERE transaction_id = 'shp_rec_time_0000000001'").one();
    await (instance as unknown as { finishPurchase(p: unknown, b: unknown): Promise<unknown> }).finishPurchase(
      pending,
      { shipmentId: "SHP-REC-TIME", tracking, priceCents: 935, pdfUrl: null },
    );
  });

  // Ownership createdAt in TrackingIndex is anchored to original 09:00 purchase start, not 10:00 recovery.
  const owned = await index().findOwned(tracking);
  expect(owned).not.toBeNull();
  expect(owned!.createdAt).toBe(purchasedAtMs);

  const scanIso = new Date(scanAtMs).toISOString();
  const scanDate = scanIso.slice(0, 10);
  const scanTimeStr = scanIso.slice(11, 19);

  // 1. Scan at 09:20 is ACCEPTED on webhook (not rejected as 422 stale by 09:55 cutoff).
  const hookRes = await update({
    trackingEvents: [event(tracking, "InTransit", {
      eventDate: scanDate,
      eventTime: scanTimeStr,
      eventTimeOffset: "+00:00",
      eventDescription: "Accepted 09:20 scan",
    })],
  });
  expect(hookRes.json.responses[0].statusCode).toBe(200);
  expect((await labelOf(tracking)).delivery).toMatchObject({ state: "in_transit", note: "Accepted 09:20 scan" });

  // 2. Truly stale scan predating original 09:00 purchase (- SCAN_SKEW_MS) is still rejected (422).
  const staleIso = new Date(staleBeforePurchaseMs).toISOString();
  const staleRes = await update({
    trackingEvents: [event(tracking, "InTransit", {
      eventDate: staleIso.slice(0, 10),
      eventTime: staleIso.slice(11, 19),
      eventTimeOffset: "+00:00",
      eventDescription: "Stale pre-purchase scan",
    })],
  });
  expect(staleRes.json.responses[0].statusCode).toBe(422);

  // 3. Scan at 09:25 (still well before 09:55 recovery cutoff) is ACCEPTED on poll via checkDeliveries!
  const pollScanIso = new Date(scanAtMs + 5 * 60_000).toISOString();
  trackAnswer = t => Response.json({
    trackingNumber: t,
    status: "OutForDelivery",
    scanDetailsList: [{
      packageStatus: "OutForDelivery",
      eventDate: pollScanIso.slice(0, 10),
      eventTime: pollScanIso.slice(11, 19),
      eventTimeOffset: "+00:00",
      scanDescription: "Polled 09:25 scan",
    }],
  });
  expect(await checkDeliveries(configured())).toEqual({ asked: 1, moved: 1, failed: 0 });
  expect((await labelOf(tracking)).delivery).toMatchObject({ state: "out_for_delivery", note: "Polled 09:25 scan" });
});

test("transient RPC failure during reconciliation defers live promotion against competing active-unverified without conflict (single-batch, multi-batch, runtime addOwned, and true dual-live)", async () => {
  // --- 1. Single-batch transient RPC failure on Store A ---
  const siteA = `site-defer-a-${crypto.randomUUID()}`;
  const siteB = `site-defer-b-${crypto.randomUUID()}`;
  const tShared = "9400DEFERSINGLE000001";
  const tOtherB = "9400DEFEROTHERB000001";
  const oldIso = new Date(Date.now() - 4 * DAY_MS).toISOString();
  const newIso = DEFAULT_CREATED_AT;

  // Store A has a cancelled label for tShared whose legacy row migrated as active-unverified.
  const lblA = await soldLabel(tShared, { storeSite: siteA, labelId: "lbl_def_a", orderId: "order:da1", createdAt: oldIso, skipIndex: true });
  await runInDurableObject(shipStore(siteA), async (_, state) =>
    state.storage.sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ? WHERE label_id = ?", oldIso, lblA),
  );
  // Store B has another provisional row (tOtherB) plus a valid live replacement label reusing tShared.
  const lblBOther = await soldLabel(tOtherB, { storeSite: siteB, labelId: "lbl_def_b_other", orderId: "order:db0", createdAt: newIso, skipIndex: true });
  const lblBLive = await soldLabel(tShared, { storeSite: siteB, labelId: "lbl_def_b_live", orderId: "order:db1", createdAt: newIso, skipIndex: true });

  await runInDurableObject(index(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tShared, siteA, lblA, Date.parse(oldIso),
    );
    sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tOtherB, siteB, lblBOther, Date.parse(newIso),
    );
  });

  // Fail Store A's trackingReconciliationClaims RPC once on Tick 1, and count RPCs to Store B.
  let failSiteA = true;
  let siteBRpcs = 0;
  const siteAIdStr = env.SHIP_STORES.idFromName(siteA).toString();
  const siteBIdStr = env.SHIP_STORES.idFromName(siteB).toString();
  const origEnvSingle = await runInDurableObject(index(), async (instance: TrackingIndex) => {
    const prev = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = {
      ...prev,
      SHIP_STORES: {
        idFromName: (name: string) => prev.SHIP_STORES.idFromName(name),
        get: (id: DurableObjectId) => {
          const stub = prev.SHIP_STORES.get(id);
          if (id.toString() === siteAIdStr) {
            return new Proxy(stub, {
              get(target, key) {
                if (key === "then") return undefined;
                if (key === "trackingReconciliationClaims") {
                  return async () => {
                    if (failSiteA) {
                      failSiteA = false;
                      throw new Error("transient Store A RPC outage");
                    }
                    return await target.trackingReconciliationClaims();
                  };
                }
                const val = Reflect.get(target, key);
                return typeof val === "function" ? (...args: unknown[]) => (val as (...a: unknown[]) => unknown)(...args) : val;
              },
            });
          }
          if (id.toString() === siteBIdStr) {
            return new Proxy(stub, {
              get(target, key) {
                if (key === "then") return undefined;
                if (key === "trackingReconciliationClaims") {
                  return async () => {
                    siteBRpcs += 1;
                    return await target.trackingReconciliationClaims();
                  };
                }
                const val = Reflect.get(target, key);
                return typeof val === "function" ? (...args: unknown[]) => (val as (...a: unknown[]) => unknown)(...args) : val;
              },
            });
          }
          return stub;
        },
      } as unknown as Env["SHIP_STORES"],
    };
    return prev;
  });

  try {
    // Tick 1: A fails transiently, B reconciles tOtherB and DEFERS tShared without conflict/suspension.
    const tick1 = await index().reconcileUnverifiedBatch([siteA, siteB]);
    expect(tick1.conflicts).toBe(0);
    expect(tick1.promoted).toBe(1); // tOtherB promoted
    expect(await index().findOwned(tOtherB)).toMatchObject({ site: siteB, labelId: lblBOther });
    expect(await index().findOwned(tShared)).toBeNull();
    expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0, trackedUnverified: 1 });
    expect(await runInDurableObject(index(), async (_, state) => state.storage.getAlarm())).not.toBeNull();

    // While A is still in backoff, another reconcile invocation must NOT spin-loop RPCs to B.
    const bCallsAfterTick1 = siteBRpcs;
    const midTick = await index().reconcileUnverifiedBatch([siteA, siteB]);
    expect(midTick.subrequestsUsed).toBe(0);
    expect(siteBRpcs).toBe(bCallsAfterTick1);

    // Tick 2: A's backoff elapses and A recovers -> A's orphan cancels, B's live label promotes cleanly!
    const tick2 = await index().reconcileUnverifiedBatch([siteA, siteB], RECONCILE_BATCH_LIMIT, true);
    expect(tick2.conflicts).toBe(0);
    expect(tick2.promoted).toBe(1);
    expect(tick2.terminalRecorded).toBeGreaterThanOrEqual(1);
    expect(await index().findOwned(tShared)).toMatchObject({ tracking: tShared, site: siteB, labelId: lblBLive });
    expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0, trackedUnverified: 0 });
    const rowAState = await runInDurableObject(index(), async (_, state) =>
      state.storage.sql.exec<{ state: string }>("SELECT state FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?", tShared, siteA, lblA).one().state,
    );
    expect(rowAState).toBe("cancelled");

    // Webhook delivers cleanly to B (and not to A).
    const hookSingle = await update({
      trackingEvents: [event(tShared, "Delivered", { eventDate: DAY_2, eventTime: "12:00:00", eventDescription: "Delivered to B after A recovery" })],
    });
    expect(hookSingle.status).toBe(200);
    expect(hookSingle.json.responses[0].statusCode).toBe(200);
    expect((await labelOf(tShared, siteB, "order:db1")).delivery).toMatchObject({ state: "delivered", note: "Delivered to B after A recovery" });
    expect((await labelOf(tShared, siteA, "order:da1")).delivery).toBeNull();
  } finally {
    await runInDurableObject(index(), async (instance: TrackingIndex) => {
      (instance as unknown as { env: Env }).env = origEnvSingle;
    });
  }

  // --- 2. Multi-batch (> RECONCILE_BATCH_LIMIT) transient RPC failure variant ---
  const totalSites = RECONCILE_BATCH_LIMIT + 3;
  const multiSites = Array.from({ length: totalSites }, (_, i) => `site-mb-def-${String(i).padStart(2, "0")}-${crypto.randomUUID()}`);
  const tMulti = "9400DEFERMULTI0000001";
  const siteFirst = multiSites[0]!;
  const siteLast = multiSites[totalSites - 1]!;

  // siteLast (batch 2) holds an active-unverified row for tMulti that is actually cancelled.
  const lblLastCancelled = await soldLabel(tMulti, { storeSite: siteLast, labelId: "lbl_mb_last_cancel", orderId: "order:mb_c", createdAt: oldIso, skipIndex: true });
  await runInDurableObject(shipStore(siteLast), async (_, state) =>
    state.storage.sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ? WHERE label_id = ?", oldIso, lblLastCancelled),
  );
  // siteFirst (batch 1) holds a valid live replacement label for tMulti.
  const lblFirstLive = await soldLabel(tMulti, { storeSite: siteFirst, labelId: "lbl_mb_first_live", orderId: "order:mb_l", createdAt: newIso, skipIndex: true });

  for (let i = 0; i < totalSites; i += 1) {
    const s = multiSites[i]!;
    const t = `9400MBDEF000000000${String(i).padStart(3, "0")}`;
    const lbl = await soldLabel(t, { storeSite: s, labelId: `lbl_mbd_${i}`, orderId: `order:mbd_${i}`, skipIndex: true });
    await runInDurableObject(index(), async (_, state) => {
      state.storage.sql.exec(
        "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
        t, s, lbl, DEFAULT_CREATED_MS,
      );
    });
  }
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tMulti, siteLast, lblLastCancelled, Date.parse(oldIso),
    );
  });

  let failLastOnce = true;
  const siteLastIdStr = env.SHIP_STORES.idFromName(siteLast).toString();
  const origEnvMulti = await runInDurableObject(index(), async (instance: TrackingIndex) => {
    const prev = (instance as unknown as { env: Env }).env;
    (instance as unknown as { env: Env }).env = {
      ...prev,
      SHIP_STORES: {
        idFromName: (name: string) => prev.SHIP_STORES.idFromName(name),
        get: (id: DurableObjectId) => {
          const stub = prev.SHIP_STORES.get(id);
          if (id.toString() === siteLastIdStr) {
            return new Proxy(stub, {
              get(target, key) {
                if (key === "then") return undefined;
                if (key === "trackingReconciliationClaims") {
                  return async () => {
                    if (failLastOnce) {
                      failLastOnce = false;
                      throw new Error("transient batch-2 RPC failure");
                    }
                    return await target.trackingReconciliationClaims();
                  };
                }
                const val = Reflect.get(target, key);
                return typeof val === "function" ? (...args: unknown[]) => (val as (...a: unknown[]) => unknown)(...args) : val;
              },
            });
          }
          return stub;
        },
      } as unknown as Env["SHIP_STORES"],
    };
    return prev;
  });

  try {
    // Run Pass 1 batch 1, Pass 1 batch 2 (siteLast fails!), Pass 2 batch 1 (siteFirst defers tMulti), Pass 2 batch 2.
    await index().reconcileUnverifiedBatch(multiSites, RECONCILE_BATCH_LIMIT, true);
    for (let tick = 0; tick < 5; tick += 1) {
      const sweepStillOpen = await runInDurableObject(index(), async (_, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_meta WHERE key = 'reconcile_unverified_state'").one().n > 0,
      );
      if (!sweepStillOpen) break;
      await runDurableObjectAlarm(index());
    }
    // After the first multi-batch sweep finishes: siteLast failed once so tMulti is deferred (NOT conflicted!).
    expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0, trackedUnverified: 2 });
    expect(await index().findOwned(tMulti)).toBeNull();

    // Expire siteLast backoff and drain remaining alarms -> siteLast cancels its orphan and siteFirst promotes tMulti!
    await runInDurableObject(index(), async (_, state) => {
      state.storage.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_backoff'");
    });
    let recoveryTicks = 0;
    while (await runDurableObjectAlarm(index())) {
      recoveryTicks += 1;
      expect(recoveryTicks).toBeLessThan(6);
    }
    expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0, trackedUnverified: 0 });
    expect(await index().findOwned(tMulti)).toMatchObject({ tracking: tMulti, site: siteFirst, labelId: lblFirstLive });
    const hookMulti = await update({
      trackingEvents: [event(tMulti, "InTransit", { eventDate: DAY_1, eventTime: "11:00:00", eventDescription: "Multi-batch deferred delivery" })],
    });
    expect(hookMulti.json.responses[0].statusCode).toBe(200);
    expect((await labelOf(tMulti, siteFirst, "order:mb_l")).delivery).toMatchObject({ state: "in_transit", note: "Multi-batch deferred delivery" });
  } finally {
    await runInDurableObject(index(), async (instance: TrackingIndex) => {
      (instance as unknown as { env: Env }).env = origEnvMulti;
    });
  }

  // --- 3. Runtime addOwned against competing active-unverified defers cleanly, while true dual-live still conflicts ---
  const siteRunA = `site-run-a-${crypto.randomUUID()}`;
  const siteRunB = `site-run-b-${crypto.randomUUID()}`;
  const tRuntime = "9400DEFERRUNTIME00001";
  const lblRunACancel = await soldLabel(tRuntime, { storeSite: siteRunA, labelId: "lbl_ra_c", orderId: "order:ra", createdAt: oldIso, skipIndex: true });
  await runInDurableObject(shipStore(siteRunA), async (_, state) =>
    state.storage.sql.exec("UPDATE labels SET status = 'cancelled', cancelled_at = ? WHERE label_id = ?", oldIso, lblRunACancel),
  );
  const lblRunBLive = await soldLabel(tRuntime, { storeSite: siteRunB, labelId: "lbl_rb_l", orderId: "order:rb", createdAt: newIso, skipIndex: true });
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tRuntime, siteRunA, lblRunACancel, Date.parse(oldIso),
    );
  });

  // Runtime addOwned from B defers (0 conflicts/suspensions) and arms alarm; draining alarms resolves A and promotes B.
  expect(await index().addOwned({ tracking: tRuntime, site: siteRunB, labelId: lblRunBLive, createdAt: Date.parse(newIso) })).toMatchObject({
    status: "deferred",
    state: "active-unverified",
  });
  expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0 });
  while (await runDurableObjectAlarm(index())) { /* drain reconciliation */ }
  expect(await index().findOwned(tRuntime)).toMatchObject({ tracking: tRuntime, site: siteRunB, labelId: lblRunBLive });
  expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0, trackedUnverified: 0 });

  // True dual-live: A's active-unverified IS actually live -> deferred while A is unverified, then quarantined once A is confirmed live!
  const siteLiveA = `site-dual-a-${crypto.randomUUID()}`;
  const siteLiveB = `site-dual-b-${crypto.randomUUID()}`;
  const tDual = "9400DEFERDUALLIVE0001";
  const lblDualA = await soldLabel(tDual, { storeSite: siteLiveA, labelId: "lbl_dual_a", orderId: "order:da", createdAt: newIso, skipIndex: true });
  const lblDualB = await soldLabel(tDual, { storeSite: siteLiveB, labelId: "lbl_dual_b", orderId: "order:db", createdAt: newIso, skipIndex: true });
  await runInDurableObject(index(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, state_reason) VALUES (?, ?, ?, 'active-unverified', ?, 0, 0, 'migrated_v1')",
      tDual, siteLiveA, lblDualA, Date.parse(newIso),
    );
  });
  expect(await index().addOwned({ tracking: tDual, site: siteLiveB, labelId: lblDualB, createdAt: Date.parse(newIso) })).toMatchObject({
    status: "deferred",
  });
  expect(await index().metrics()).toMatchObject({ activeSuspensions: 0, conflictRecords: 0 });
  while (await runDurableObjectAlarm(index())) { /* drain reconciliation */ }
  expect(await index().findOwned(tDual)).toBeNull();
  expect(await index().metrics()).toMatchObject({ activeSuspensions: 1, trackedUnverified: 0 });
  expect((await index().metrics()).conflictRecords).toBeGreaterThanOrEqual(1);
});
