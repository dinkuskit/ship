import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { initializeStoreSchema } from "../src/store";

// Pre-upgrade storage initialization (ship#121): this revision's schema
// initializer must run against storage that was created by the earlier Ship
// revision (v0.3.1) and leave everything it holds intact. The two revisions
// differ by the labels.pdf_expires_at column and the label_pdf_work table,
// so this test recreates v0.3.1 storage exactly (its own CREATE TABLE
// statements and column additions, without this revision's additions), seeds
// real store settings and legacy label rows there, and then runs this
// revision's real initializeStoreSchema against it. The assertions compare
// before and after: the schema diff is exactly the two additions, every
// seeded row survives unchanged, settings answer identically, a kept PDF
// still reprints, a pending PDF still retries through the store alarm
// without buying a new label, and an expired link stays expired.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/upgrade.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
const CACHED_PDF = "%PDF-1.4 upgrade label";
let site: string;
let issuer: string;
let privateKey: CryptoKey;
let sessionKey: string;
let pbCalls: { method: string; path: string; body: unknown }[];
let pdfGets: number;
let pdfFails: boolean;

let prevStoreIds: string | undefined;

const configured = () => ({
  ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${issuer}/jwks`,
  ACCOUNT_SIGNIN_URL: `${issuer}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`, SHIP_SESSION_SECRET: sessionKey,
  SHIP_STORE_IDS: "*",
}) as unknown as Env;

beforeEach(async () => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
  site = `site-${crypto.randomUUID()}`;
  issuer = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  sessionKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const keys = await generateKeyPair("ES256");
  privateKey = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  pbCalls = [];
  pdfGets = 0;
  pdfFails = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === LABEL_URL) {
      pdfGets++;
      if (pdfFails) return new Response("busy", { status: 503 });
      return new Response(CACHED_PDF, { headers: { "content-type": "application/pdf" } });
    }
    if (!url.startsWith(`${PB}/`)) throw new Error(`unexpected fetch ${url}`);
    const rawBody = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) as unknown : undefined;
    const parsed = rawBody as { rates?: { serviceId: string }[] } | undefined;
    const path = new URL(url).pathname, method = init?.method ?? "GET";
    pbCalls.push({ method, path, body: rawBody });
    if (path === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (path === "/shippingservices/v1/rates") return Response.json({ rates: [{ ...parsed?.rates?.[0], totalCarrierCharge: PB_PRICES[parsed?.rates?.[0]?.serviceId ?? "PM"], currencyCode: "USD" }] });
    if (path === "/shippingservices/v1/shipments" && method === "POST") {
      const posted = pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments").length;
      return Response.json({
        shipmentId: `SANDBOX-SHIPMENT-${posted}`, parcelTrackingNumber: `SANDBOX-TRACKING-${posted}`,
        rates: [{ carrier: "USPS", serviceId: parsed?.rates?.[0]?.serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[parsed?.rates?.[0]?.serviceId ?? "PM"], currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
      });
    }
    if (method === "DELETE" && path.startsWith("/shippingservices/v1/shipments/")) return Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
    if (method === "GET" && path.startsWith("/shippingservices/v1/shipments/")) return Response.json({ errors: [{ message: "Shipment not found" }] }, { status: 404 });
    throw new Error(`unexpected Pitney Bowes call ${method} ${path}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

const pass = (scope: string) => new SignJWT({ site_id: site, scope })
  .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
  .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);

interface CallResult { status: number; text: string; json: Record<string, unknown> }

async function call(method: string, path: string, options: { body?: unknown; scope?: string } = {}): Promise<CallResult> {
  const headers: Record<string, string> = { authorization: `Bearer ${await pass(options.scope ?? "ship:admin")}` };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), configured());
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text) as unknown;
    json = (Array.isArray(parsed) ? { rows: parsed } : parsed) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, text, json };
}

const shipStore = () => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));

async function printThroughLink(labelId: string): Promise<Response> {
  const link = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(link.status).toBe(200);
  const url = link.json.url as string;
  return worker.fetch(new Request(url), configured());
}

const pdfText = (pdf: ArrayBuffer | Uint8Array) => new TextDecoder().decode(new Uint8Array(pdf));

/**
 * The earlier revision's storage, statement for statement: its own table
 * creations plus the columns it added to labels and purchases. This revision's
 * additions (labels.pdf_expires_at and the label_pdf_work table) are absent.
 */
function createV031Schema(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT NOT NULL,
    first_received_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS label_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL,
    version INTEGER NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    created_at TEXT NOT NULL, acked_at TEXT)`);
  sql.exec("CREATE INDEX IF NOT EXISTS label_events_waiting ON label_events (acked_at, seq)");
  sql.exec("CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS boxes (
    box_id TEXT PRIMARY KEY, name TEXT NOT NULL, length_in REAL NOT NULL, width_in REAL NOT NULL,
    height_in REAL NOT NULL, weight_oz REAL NOT NULL, created_at TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS labels (
    label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
    service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
  for (const [column, type] of Object.entries({ price_cents: "INTEGER", shipment_id: "TEXT", pdf_url: "TEXT", refund: "TEXT", delivery_state: "TEXT", delivery_at: "TEXT", delivery_note: "TEXT" })) {
    sql.exec(`ALTER TABLE labels ADD COLUMN ${column} ${type}`);
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS purchases (
    transaction_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, service TEXT NOT NULL, box TEXT NOT NULL,
    weight_oz REAL NOT NULL, state TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  sql.exec("ALTER TABLE purchases ADD COLUMN test INTEGER NOT NULL DEFAULT 0");
  sql.exec("CREATE INDEX IF NOT EXISTS labels_by_order ON labels (order_id, created_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS shipped_emails (
    order_id TEXT NOT NULL, completed_at TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, PRIMARY KEY (order_id, completed_at))`);
  sql.exec("CREATE INDEX IF NOT EXISTS shipped_emails_due ON shipped_emails (state, next_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS tracking_work (
    label_id TEXT PRIMARY KEY, tracking TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY, uid TEXT NOT NULL, email TEXT NOT NULL, refresh_token TEXT NOT NULL,
    checked_at INTEGER NOT NULL, refreshing_until INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
}

const V031_LABEL_COLUMNS = ["label_id", "order_id", "version", "test", "service", "box", "weight_oz", "carrier", "tracking", "pdf", "status", "created_by", "created_at", "cancelled_at", "price_cents", "shipment_id", "pdf_url", "refund", "delivery_state", "delivery_at", "delivery_note"];
// ALTER TABLE appends, so the upgrade's new columns land after the earlier revision's columns.
const CURRENT_LABEL_COLUMNS = [...V031_LABEL_COLUMNS, "pdf_expires_at", "pdf_reprint_attempts", "transaction_id", "tracking_rev", "purchased_at"];
const V031_PURCHASE_COLUMNS = ["transaction_id", "order_id", "version", "service", "box", "weight_oz", "state", "created_by", "created_at", "test"];
const CURRENT_PURCHASE_COLUMNS = [...V031_PURCHASE_COLUMNS, "retry_id", "retry_version", "retry_ship_from", "shipper_id", "carrier_origin", "retry_unverified", "lookup_attempts", "next_lookup_at"];
const V031_LABEL_EVENT_COLUMNS = ["seq", "event_id", "order_id", "version", "carrier", "tracking", "created_at", "acked_at"];
const CURRENT_LABEL_EVENT_COLUMNS = [...V031_LABEL_EVENT_COLUMNS, "label_id", "retired", "polled_at", "held"];

const tableInfo = (sql: SqlStorage, table: string) =>
  sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).toArray().map(row => row.name);

const seedOrder = (orderId: string, number: number) => JSON.stringify({
  schema: "dinkuskit.commerce.ship-order/v1", orderId, number, version: 1, status: "processing", test: true,
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "California", postalCode: "90000", country: "US" },
  email: "shopper@example.test", completed: null,
  lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
});

interface LabelSeed { labelId: string; orderId: string; number: number; tracking: string; shipmentId: string; createdAt: string; pdf: Uint8Array }

const LEGACY_BOX = JSON.stringify({ boxId: "box_legacy", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });

function seedV031Storage(sql: SqlStorage, labels: LabelSeed[], now: string): void {
  sql.exec("INSERT INTO store_meta (key, value) VALUES ('ship_from', ?), ('store_name', ?), ('reply_to', ?), ('connected_at', ?), ('pb_account', ?)",
    JSON.stringify({ name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" }),
    "Demo Store", "owner@example.test", now,
    JSON.stringify({ shipperId: "SHIPPER-1", company: "Demo Store", email: "owner@example.test", accountEnding: "1234", connectedBy: "admin:staff@example.test", connectedAt: now }));
  sql.exec("INSERT INTO boxes (box_id, name, length_in, width_in, height_in, weight_oz, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "box_legacy", "Small", 8, 6, 4, 3, now);
  for (const label of labels) {
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      label.orderId, 1, seedOrder(label.orderId, label.number), now, now);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, ?, 'bought', 'admin:staff@example.test', ?, 935, ?, ?)`,
      label.labelId, label.orderId, LEGACY_BOX, label.tracking, label.pdf, label.createdAt, label.shipmentId, LABEL_URL);
  }
  sql.exec("INSERT INTO purchases (transaction_id, order_id, version, service, box, weight_oz, state, created_by, created_at, test) VALUES (?, ?, 1, 'PM', ?, 28, 'pending', 'admin:staff@example.test', ?, 1)",
    "txn_legacy", labels[0]!.orderId, LEGACY_BOX, Date.parse(now));
}

test("current initialization runs against v0.3.1 storage with settings and labels intact, then retries and expires", async () => {
  const store = shipStore();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const minus = (ms: number) => new Date(nowMs - ms).toISOString();
  const cached: LabelSeed = { labelId: "label_upgrade-cached", orderId: "order:upgrade-cached", number: 1201, tracking: "UPGRADE-CACHED", shipmentId: "SANDBOX-SHIPMENT-UPGRADE-CACHED", createdAt: now, pdf: new TextEncoder().encode(CACHED_PDF) };
  const pending: LabelSeed = { labelId: "label_upgrade-pending", orderId: "order:upgrade-pending", number: 1202, tracking: "UPGRADE-PENDING", shipmentId: "SANDBOX-SHIPMENT-UPGRADE-PENDING", createdAt: minus(30 * 60_000), pdf: new Uint8Array() };
  const soonExpired: LabelSeed = { labelId: "label_upgrade-soon-expired", orderId: "order:upgrade-soon-expired", number: 1203, tracking: "UPGRADE-SOON-EXPIRED", shipmentId: "SANDBOX-SHIPMENT-SOON-EXPIRED", createdAt: minus(23 * 3_600_000 + 30 * 60_000), pdf: new Uint8Array() };
  const expired: LabelSeed = { labelId: "label_upgrade-expired", orderId: "order:upgrade-expired", number: 1204, tracking: "UPGRADE-EXPIRED", shipmentId: "SANDBOX-SHIPMENT-UPGRADE-EXPIRED", createdAt: minus(30 * 3_600_000), pdf: new Uint8Array() };
  const labels = [cached, pending, soonExpired, expired];

  // Storage is created only with the earlier revision's shapes: the current
  // constructor has run on this fresh Durable Object, so drop everything it
  // made and rebuild exactly what the earlier revision wrote.
  await runInDurableObject(store, async (_, state) => {
    const sql = state.storage.sql;
    for (const table of [
      "labels", "purchases", "orders", "label_events", "store_meta", "boxes",
      "shipped_emails", "tracking_work", "label_pdf_work", "sessions",
      "bound_label_events", "unbound_acked_events", "pending_unbound_events",
      "retired_unbound_events", "track_labels", "track_cancelled_spans",
      "ver_cancelled_spans", "order_event_index", "replaced_purchases",
      "label_transactions", "label_tracking_conflicts",
    ]) {
      sql.exec(`DROP TABLE IF EXISTS ${table}`);
    }
    createV031Schema(sql);
    expect(tableInfo(sql, "labels")).toEqual(V031_LABEL_COLUMNS);
    expect(tableInfo(sql, "purchases")).toEqual(V031_PURCHASE_COLUMNS);
    expect(tableInfo(sql, "label_events")).toEqual(V031_LABEL_EVENT_COLUMNS);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'label_pdf_work'").one().n).toBe(0);
    seedV031Storage(sql, labels, now);
  });

  // Before the upgrade, the store's own reads work on the earlier shapes.
  const settingsBefore = await store.getSettings();
  const historyBefore = await call("GET", "/v1/admin/labels");
  expect(historyBefore.status).toBe(200);
  const snapshotBefore = await runInDurableObject(store, async (_, state) => {
    const sql = state.storage.sql;
    const rows = sql.exec<{ label_id: string; order_id: string; tracking: string; pdf: ArrayBuffer; status: string }>(
      "SELECT label_id, order_id, tracking, pdf, status FROM labels ORDER BY label_id").toArray();
    return {
      labels: rows.map(row => ({ labelId: row.label_id, orderId: row.order_id, tracking: row.tracking, status: row.status, pdf: pdfText(row.pdf) })),
      orders: sql.exec<{ order_id: string }>("SELECT order_id FROM orders ORDER BY order_id").toArray().map(row => row.order_id),
      meta: sql.exec<{ key: string; value: string }>("SELECT key, value FROM store_meta ORDER BY key").toArray(),
      boxes: sql.exec<{ box_id: string }>("SELECT box_id FROM boxes ORDER BY box_id").toArray().map(row => row.box_id),
      purchases: sql.exec<{ transaction_id: string; test: number }>("SELECT transaction_id, test FROM purchases ORDER BY transaction_id").toArray(),
      pdfWork: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'label_pdf_work'").one().n,
    };
  });

  // The upgrade itself: this revision's real initializer, run twice, on the
  // earlier storage. It must add only the new schema pieces and change no row.
  await runInDurableObject(store, async (_, state) => {
    const sql = state.storage.sql;
    initializeStoreSchema(sql);
    expect(tableInfo(sql, "labels")).toEqual(CURRENT_LABEL_COLUMNS);
    expect(tableInfo(sql, "purchases")).toEqual(CURRENT_PURCHASE_COLUMNS);
    expect(tableInfo(sql, "label_events")).toEqual(CURRENT_LABEL_EVENT_COLUMNS);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'label_pdf_work'").one().n).toBe(1);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM labels WHERE pdf_expires_at IS NOT NULL OR pdf_reprint_attempts IS NOT NULL").one().n).toBe(0);
    initializeStoreSchema(sql);
    expect(tableInfo(sql, "labels")).toEqual(CURRENT_LABEL_COLUMNS);
    expect(tableInfo(sql, "purchases")).toEqual(CURRENT_PURCHASE_COLUMNS);
    expect(tableInfo(sql, "label_events")).toEqual(CURRENT_LABEL_EVENT_COLUMNS);
  });

  // Every seeded row survived: same label bytes, same settings rows, same
  // purchase, same orders. The settings the owner's page reads are unchanged.
  expect(await store.getSettings()).toEqual(settingsBefore);
  const snapshotAfter = await runInDurableObject(store, async (_, state) => {
    const sql = state.storage.sql;
    const rows = sql.exec<{ label_id: string; order_id: string; tracking: string; pdf: ArrayBuffer; status: string }>(
      "SELECT label_id, order_id, tracking, pdf, status FROM labels ORDER BY label_id").toArray();
    return {
      labels: rows.map(row => ({ labelId: row.label_id, orderId: row.order_id, tracking: row.tracking, status: row.status, pdf: pdfText(row.pdf) })),
      orders: sql.exec<{ order_id: string }>("SELECT order_id FROM orders ORDER BY order_id").toArray().map(row => row.order_id),
      meta: sql.exec<{ key: string; value: string }>("SELECT key, value FROM store_meta ORDER BY key").toArray(),
      boxes: sql.exec<{ box_id: string }>("SELECT box_id FROM boxes ORDER BY box_id").toArray().map(row => row.box_id),
      purchases: sql.exec<{ transaction_id: string; test: number }>("SELECT transaction_id, test FROM purchases ORDER BY transaction_id").toArray(),
      pdfWork: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'label_pdf_work'").one().n,
    };
  });
  expect(snapshotAfter.labels).toEqual(snapshotBefore.labels);
  expect(snapshotAfter.orders).toEqual(snapshotBefore.orders);
  expect(snapshotAfter.meta).toEqual(snapshotBefore.meta);
  expect(snapshotAfter.boxes).toEqual(snapshotBefore.boxes);
  expect(snapshotAfter.purchases).toEqual(snapshotBefore.purchases);
  expect(snapshotBefore.pdfWork).toBe(0);
  expect(snapshotAfter.pdfWork).toBe(1);
  const historyAfter = await call("GET", "/v1/admin/labels");
  expect(historyAfter.status).toBe(200);
  const historyIds = (page: CallResult) => ((page.json.labels as { labelId: string; status: string; tracking: string }[] | undefined) ?? []).map(row => `${row.labelId}:${row.status}:${row.tracking}`).sort();
  expect(historyIds(historyAfter)).toEqual(historyIds(historyBefore));

  // The kept label still reprints with identical bytes and no carrier fetch.
  expect(pdfGets).toBe(0);
  const reprint = await printThroughLink(cached.labelId);
  expect(reprint.status).toBe(200);
  expect(await reprint.text()).toBe(CACHED_PDF);
  expect(pdfGets).toBe(0);

  // The pending label migrates with the creation-anchored deadline, retries
  // from the store alarm (a download of the same original link only: no buy),
  // and recovers its PDF when the download succeeds again.
  pdfFails = true;
  expect(await store.labelPdf(pending.labelId)).toBe("not_ready");
  expect(pdfGets).toBe(1);
  const queued = await runInDurableObject(store, async (_, state) =>
    state.storage.sql.exec<{ attempts: number; next_at: number; expires_at: number }>(
      "SELECT attempts, next_at, expires_at FROM label_pdf_work WHERE label_id = ?", pending.labelId).toArray()[0]);
  expect(queued).toEqual({ attempts: 0, next_at: expect.any(Number), expires_at: Date.parse(pending.createdAt) + 24 * 3_600_000 });
  pdfFails = false;
  await runInDurableObject(store, async (_, state) => state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0"));
  await runDurableObjectAlarm(store);
  expect(pdfGets).toBe(2);
  expect(await runInDurableObject(store, async (_, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work WHERE label_id = ?", pending.labelId).one().n)).toBe(0);
  const recoveredPdf = await store.labelPdf(pending.labelId);
  expect(typeof recoveredPdf === "string" || recoveredPdf === null).toBe(false);
  expect(pdfText(recoveredPdf as ArrayBuffer)).toBe(CACHED_PDF);
  const recovered = await printThroughLink(pending.labelId);
  expect(recovered.status).toBe(200);
  expect(await recovered.text()).toBe(CACHED_PDF);
  expect(pdfGets).toBe(2);
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toEqual([]);

  // A retry that falls due after its link expires is dropped without fetching,
  // and Print then says the label's PDF is expired.
  pdfFails = true;
  expect(await store.labelPdf(soonExpired.labelId)).toBe("not_ready");
  expect(pdfGets).toBe(3);
  pdfFails = false;
  const realNow = Date.now;
  Date.now = () => realNow() + 3_600_000;
  try {
    await runDurableObjectAlarm(store);
    expect(pdfGets).toBe(3);
    expect(await runInDurableObject(store, async (_, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work WHERE label_id = ?", soonExpired.labelId).one().n)).toBe(0);
    expect(await store.labelPdf(soonExpired.labelId)).toBe("expired");
  } finally {
    Date.now = realNow;
  }
  expect(pdfGets).toBe(3);

  // A label whose link expired before the upgrade tries Reprint Shipment once,
  // falls back cleanly to 410 when Pitney Bowes refuses, and never calls PB again on repeat Print.
  expect(await store.labelPdf(expired.labelId)).toBe("expired");
  const reprintsAfterFirst = pbCalls.filter(c => c.method === "GET" && c.path === `/shippingservices/v1/shipments/${expired.shipmentId}`).length;
  expect(reprintsAfterFirst).toBe(1);
  const expiredPrint = await printThroughLink(expired.labelId);
  expect(expiredPrint.status).toBe(410);
  expect(await expiredPrint.text()).toContain("expired");
  expect(pbCalls.filter(c => c.method === "GET" && c.path === `/shippingservices/v1/shipments/${expired.shipmentId}`)).toHaveLength(1);
  expect(pdfGets).toBe(3);

  // Nothing in this whole upgrade path ever bought a label.
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toEqual([]);
});
