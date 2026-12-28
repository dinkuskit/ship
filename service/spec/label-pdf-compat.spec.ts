import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";

// Pre-change data-model compatibility (ship#118): labels kept by the earlier
// Ship schema still list, print, cancel and retry after upgrade. The earlier
// schema has no pdf_expires_at column and no label_pdf_work table. Rows kept
// under it carry pdf_expires_at NULL and no retry row, and the upgraded code
// must load them without throwing.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/legacy.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
const CACHED_PDF = "%PDF-1.4 sandbox label";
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
      const suffix = posted <= 1 ? "A" : String(posted);
      return Response.json({
        shipmentId: `SANDBOX-SHIPMENT-${suffix}`, parcelTrackingNumber: `SANDBOX-TRACKING-${suffix}`,
        rates: [{ carrier: "USPS", serviceId: parsed?.rates?.[0]?.serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[parsed?.rates?.[0]?.serviceId ?? "PM"], currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
      });
    }
    if (method === "DELETE" && path.startsWith("/shippingservices/v1/shipments/")) return Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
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

async function sendOrder(orderId: string, number: number): Promise<void> {
  const { status } = await call("POST", "/v1/orders", { scope: "ship:orders", body: {
    schema: "dinkuskit.commerce.ship-order/v1", orderId, number, version: 1, status: "processing", test: true,
    shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "California", postalCode: "90000", country: "US" },
    email: "shopper@example.test", completed: null,
    lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
  } });
  expect(status).toBe(200);
}

async function setUp(): Promise<string> {
  await shipStore().saveShipFrom({ name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" });
  await shipStore().addBox({ name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" });
  const settings = await shipStore().getSettings();
  expect(settings.boxes).toHaveLength(1);
  return settings.boxes[0]!.boxId;
}

async function printThroughLink(labelId: string): Promise<Response> {
  const link = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(link.status).toBe(200);
  const url = link.json.url as string;
  return worker.fetch(new Request(url), configured());
}

type LegacyRow = { labelId: string; orderId: string; tracking: string; shipmentId: string };
const LEGACY_BOX = JSON.stringify({ boxId: "box_legacy", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });

test("labels stored before the PDF-retry change still list, print, cancel and retry after upgrade", async () => {
  await sendOrder("order:legacy-cached", 1101);
  await sendOrder("order:legacy-uncached", 1102);
  await sendOrder("order:legacy-cancelled", 1103);
  await setUp();
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const cached: LegacyRow = { labelId: "label_legacy-cached", orderId: "order:legacy-cached", tracking: "LEGACY-CACHED", shipmentId: "SANDBOX-SHIPMENT-LEGACY-CACHED" };
  const uncached: LegacyRow = { labelId: "label_legacy-uncached", orderId: "order:legacy-uncached", tracking: "LEGACY-UNCACHED", shipmentId: "SANDBOX-SHIPMENT-LEGACY-UNCACHED" };
  const cancelled: LegacyRow = { labelId: "label_legacy-cancelled", orderId: "order:legacy-cancelled", tracking: "LEGACY-CANCELLED", shipmentId: "SANDBOX-SHIPMENT-LEGACY-CANCELLED" };
  const cachedPdf = new TextEncoder().encode(CACHED_PDF);
  const emptyPdf = new Uint8Array();
  // Rows exactly as the earlier Ship wrote them: the earlier INSERT list only,
  // so pdf_expires_at stays NULL and no label_pdf_work row exists.
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // The upgraded schema is present: the new column and the new table.
    const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('labels')").toArray().map(row => row.name);
    expect(columns).toContain("pdf_expires_at");
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n).toBe(0);
    const cancelledAt = new Date(nowMs).toISOString();
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, ?, 'bought', 'admin:staff@example.test', ?, 935, ?, ?)`,
      cached.labelId, cached.orderId, LEGACY_BOX, cached.tracking, cachedPdf, now, cached.shipmentId, LABEL_URL);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, ?, 'bought', 'admin:staff@example.test', ?, 935, ?, ?)`,
      uncached.labelId, uncached.orderId, LEGACY_BOX, uncached.tracking, emptyPdf, now, uncached.shipmentId, LABEL_URL);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id, pdf_url, refund)
      VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, ?, 'cancelled', 'admin:staff@example.test', ?, ?, 935, ?, ?, 'INITIATED')`,
      cancelled.labelId, cancelled.orderId, LEGACY_BOX, cancelled.tracking, emptyPdf, now, cancelledAt, cancelled.shipmentId, LABEL_URL);
    const rows = sql.exec<{ label_id: string; pdf_expires_at: number | null; status: string }>(
      "SELECT label_id, pdf_expires_at, status FROM labels WHERE label_id IN (?, ?, ?) ORDER BY label_id", cached.labelId, uncached.labelId, cancelled.labelId).toArray();
    expect(rows.map(row => row.pdf_expires_at)).toEqual([null, null, null]);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n).toBe(0);
  });
  // List handlers load pre-change rows without throwing.
  const orders = await call("GET", "/v1/admin/orders");
  expect(orders.status).toBe(200);
  const listed = orders.json.orders as { orderId: string; labelStatus: string | null }[] | undefined;
  expect(listed).toBeDefined();
  const byId = new Map((listed ?? []).map(row => [row.orderId, row.labelStatus]));
  expect(byId.get("order:legacy-cancelled")).toBe("cancelled");
  const history = await call("GET", "/v1/admin/labels");
  expect(history.status).toBe(200);
  const historyLabels = history.json.labels as { labelId: string; status: string; tracking: string }[] | undefined;
  expect(historyLabels).toBeDefined();
  const historyIds = new Set((historyLabels ?? []).map(row => row.labelId));
  expect(historyIds.has(cached.labelId)).toBe(true);
  expect(historyIds.has(uncached.labelId)).toBe(true);
  expect(historyIds.has(cancelled.labelId)).toBe(true);
  expect(history.text).not.toContain("pdf_url");
  for (const tracked of [cached, uncached, cancelled]) {
    const detail = await call("GET", `/v1/admin/orders/${encodeURIComponent(tracked.orderId)}`);
    expect(detail.status).toBe(200);
    const order = detail.json.order as { labels?: { labelId: string }[] } | undefined;
    expect(order?.labels?.some(row => row.labelId === tracked.labelId)).toBe(true);
  }
  // Print: the cached copy opens at once with no carrier fetch.
  expect(pdfGets).toBe(0);
  const cachedPdfResponse = await printThroughLink(cached.labelId);
  expect(cachedPdfResponse.status).toBe(200);
  expect(cachedPdfResponse.headers.get("content-type")).toBe("application/pdf");
  expect(await cachedPdfResponse.text()).toBe(CACHED_PDF);
  expect(pdfGets).toBe(0);
  // A cancelled pre-change label never downloads its link again or serves a PDF.
  expect(await shipStore().labelPdf(cancelled.labelId)).toBe("cancelled");
  expect(pdfGets).toBe(0);
  // The uncached pre-change label retries through the upgraded path: a failed
  // Print queues background work, and the alarm then downloads and caches it.
  pdfFails = true;
  expect(await shipStore().labelPdf(uncached.labelId)).toBe("not_ready");
  expect(pdfGets).toBe(1);
  expect(await runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n)).toBe(1);
  pdfFails = false;
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0"));
  await runDurableObjectAlarm(shipStore());
  expect(pdfGets).toBe(2);
  expect(await runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n)).toBe(0);
  const retried = await printThroughLink(uncached.labelId);
  expect(retried.status).toBe(200);
  expect(await retried.text()).toBe(CACHED_PDF);
  expect(pdfGets).toBe(2);
  // The retry tick with nothing due is a no-op and issues no fetch.
  await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  expect(pdfGets).toBe(2);
  // A kept copy of a live label prints at every age; ageing the clock past 24 hours proves it.
  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const aged = await printThroughLink(cached.labelId);
    expect(aged.status).toBe(200);
    expect(await aged.text()).toBe(CACHED_PDF);
    const agedRetried = await printThroughLink(uncached.labelId);
    expect(agedRetried.status).toBe(200);
    expect(await agedRetried.text()).toBe(CACHED_PDF);
    expect(pdfGets).toBe(2);
  } finally {
    Date.now = realNow;
  }
  // Cancel still voids a pre-change bought label, and once cancelled its PDF is never served.
  const cancelledStored = await call("POST", `/v1/admin/labels/${cached.labelId}/cancel`);
  expect(cancelledStored.status).toBe(200);
  expect(cancelledStored.json.labelId).toBe(cached.labelId);
  expect(pbCalls.some(c => c.method === "DELETE" && c.path === `/shippingservices/v1/shipments/${cached.shipmentId}`)).toBe(true);
  const afterCancel = await call("GET", `/v1/admin/orders/${encodeURIComponent(cached.orderId)}`);
  expect(afterCancel.status).toBe(200);
  expect(await shipStore().labelPdf(cached.labelId)).toBe("cancelled");
  expect((await call("POST", `/v1/admin/labels/${cached.labelId}/print-link`)).status).toBe(409);
  expect(pdfGets).toBe(2);
});
