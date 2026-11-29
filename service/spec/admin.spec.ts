import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { PRINT_LINK_SECONDS } from "../src/admin";

// What the Ship Registry plugin does with a ship:admin store pass: list orders, see
// prices, buy, print through a five-minute link, and cancel. Pitney Bowes's sandbox
// is stood in for, as in owner.spec.ts.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf";
const LABEL_URL_B = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample-b.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
let site: string;
let issuer: string;
let privateKey: CryptoKey;
let sessionKey: string;
let pbCalls: { method: string; path: string; body: any }[];
let pdfGets: number;
let pdfFails: boolean;
let pdfGetUrls: string[];
let pdfGateUrl: string | null;
let pdfGateEntered: (() => void) | null;
let pdfGateWait: Promise<void> | null;

const configured = () => ({
  ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${issuer}/jwks`,
  ACCOUNT_SIGNIN_URL: `${issuer}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`, SHIP_SESSION_SECRET: sessionKey,
}) as unknown as Env;

beforeEach(async () => {
  site = `site-${crypto.randomUUID()}`;
  issuer = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  sessionKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const keys = await generateKeyPair("ES256");
  privateKey = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  pbCalls = [];
  pdfGets = 0;
  pdfFails = false;
  pdfGetUrls = [];
  pdfGateUrl = null;
  pdfGateEntered = null;
  pdfGateWait = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === LABEL_URL || url === LABEL_URL_B) {
      pdfGets++;
      pdfGetUrls.push(url);
      if (pdfFails) return new Response("busy", { status: 503 });
      if (pdfGateUrl === url && pdfGateWait) {
        const entered = pdfGateEntered;
        const wait = pdfGateWait;
        if (entered) entered();
        await wait;
      }
      return new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
    }
    if (!url.startsWith(`${PB}/`)) throw new Error(`unexpected fetch ${url}`);
    const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined;
    const path = new URL(url).pathname, method = init?.method ?? "GET";
    pbCalls.push({ method, path, body });
    if (path === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (path === "/shippingservices/v1/rates") return Response.json({ rates: [{ ...body.rates[0], totalCarrierCharge: PB_PRICES[body.rates[0].serviceId], currencyCode: "USD" }] });
    if (path === "/shippingservices/v1/shipments" && method === "POST") {
      const posted = pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments").length;
      const suffix = posted <= 1 ? "A" : posted === 2 ? "B" : String(posted);
      return Response.json({
        shipmentId: `SANDBOX-SHIPMENT-${suffix}`, parcelTrackingNumber: `SANDBOX-TRACKING-${suffix}`,
        rates: [{ carrier: "USPS", serviceId: body.rates[0].serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[body.rates[0].serviceId], currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: suffix === "B" ? LABEL_URL_B : LABEL_URL }],
      });
    }
    if (method === "DELETE" && path.startsWith("/shippingservices/v1/shipments/")) return Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
    throw new Error(`unexpected Pitney Bowes call ${method} ${path}`);
  });
});
afterEach(() => vi.restoreAllMocks());

const pass = (scope: string, claimSite = site) => new SignJWT({ site_id: claimSite, scope })
  .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
  .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);

async function call(method: string, path: string, options: { body?: unknown; scope?: string; site?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${await pass(options.scope ?? "ship:admin", options.site)}` };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), configured());
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) as any };
}

const shipStore = () => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));

const shipmentPosts = () => pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments");
const pdfGetsFor = (url: string) => pdfGetUrls.filter(got => got === url).length;
const makePdfRetryDue = () => runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0"));
const pdfWorkRows = () => runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n);

async function sendOrder(overrides: Record<string, unknown> = {}) {
  const { status } = await call("POST", "/v1/orders", { scope: "ship:orders", body: {
    schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
    shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "California", postalCode: "90000", country: "US" },
    email: "shopper@example.test", completed: null,
    lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
    ...overrides,
  } });
  expect(status).toBe(200);
}

/** The owner's one-time setup on Ship's own page: a ship-from address and a box. */
async function setUp(): Promise<string> {
  await shipStore().saveShipFrom({ name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" });
  await shipStore().addBox({ name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" });
  const settings = await shipStore().getSettings();
  expect(settings.boxes).toHaveLength(1);
  return settings.boxes[0]!.boxId;
}

test("the admin routes take only a ship:admin pass, and Commerce's routes still take only ship:orders", async () => {
  expect((await call("GET", "/v1/admin/orders", { scope: "ship:orders" })).status).toBe(403);
  expect((await call("GET", "/v1/labels", { scope: "ship:admin" })).status).toBe(403);
  expect((await call("GET", "/v1/admin/orders")).json).toEqual({ orders: [], settings: { shipFrom: false, boxes: [], postageConnected: true, testSandbox: true }, open: null });
  expect((await call("DELETE", "/v1/admin/orders")).status).toBe(405);
  expect((await call("GET", "/v1/admin/orders/nope")).json.error.code).toBe("NOT_FOUND");
  expect((await call("POST", "/v1/admin/labels/nope/print-link")).json.error.code).toBe("NOT_FOUND");
});

test("the plugin sees the order, prices it, buys a sandbox label, prints it through a five-minute link, and cancels it", async () => {
  await sendOrder();
  const before = await call("GET", "/v1/admin/orders");
  expect(before.json.orders).toMatchObject([{ orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
    shipTo: { name: "Demo Shopper", lines: ["1 Example Way"], city: "Testville", region: "California", postalCode: "90000" },
    addressProblem: null, items: "2 × Demo Mug", itemCount: 1, labelStatus: null }]);
  // The list is rows, not whole orders: the items and label history come with the one order.
  expect(Object.keys(before.json.orders[0]).sort()).toEqual(["addressProblem", "delivery", "itemCount", "items", "labelStatus", "number", "orderId", "shipTo", "status", "test", "version"]);
  expect(before.json.settings.shipFrom).toBe(false);
  // Nothing from the owner's PB account crosses to the plugin.
  expect(Object.keys(before.json.settings).sort()).toEqual(["boxes", "postageConnected", "shipFrom", "testSandbox"]);

  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28 };
  const prices = await call("POST", "/v1/admin/orders/order%3Aabc/prices", { body: form });
  expect(prices.status).toBe(200);
  expect(prices.json).toEqual({ prices: { GA: 510, PM: 935, EM: 3120 } });

  expect((await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, service: "PM" } })).json.error.code).toBe("INVALID_INPUT");
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, service: "PM", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  expect(bought.json.label).toMatchObject({ orderId: "order:abc", version: 1, test: true, practice: false, service: "PM", tracking: "SANDBOX-TRACKING-A", status: "bought", priceCents: 935, createdBy: "admin:staff@example.test" });
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toHaveLength(1);
  // Commerce picks the label up exactly as it does from Ship's own page.
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toMatchObject([{ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-A" }]);
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("bought");
  const shown = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(shown.json.order.label.labelId).toBe(bought.json.label.labelId);
  expect((await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, service: "PM", by: "staff@example.test" } })).json.error.code).toBe("ALREADY_LABELED");

  const link = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/print-link`);
  expect(link.status).toBe(200);
  expect(link.json.url).toMatch(new RegExp(`^${ORIGIN}/print/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`));
  expect(Date.parse(link.json.expiresAt) - Date.now()).toBeGreaterThan((PRINT_LINK_SECONDS - 5) * 1000);
  const pdf = await worker.fetch(new Request(link.json.url), configured());
  expect(pdf.status).toBe(200);
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(pdf.headers.get("cache-control")).toBe("private, no-store");
  expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");

  const cancelled = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(cancelled.json).toEqual({ labelId: bought.json.label.labelId, refund: "INITIATED" });
  expect(pbCalls.find(c => c.method === "DELETE")!.path).toBe("/shippingservices/v1/shipments/SANDBOX-SHIPMENT-A");
  const after = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(after.json.order.label).toBeNull();
  expect(after.json.order.labels).toMatchObject([{ status: "cancelled", refund: "INITIATED" }]);
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("cancelled");
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json.error.code).toBe("NOT_FOUND");
});

test("orders, labels and settings stored before item options keep working, and options sent later come through the real routes (commerce#264)", async () => {
  // A store as it stands before this change: an order without options, a bought label, ship-from and a box.
  await sendOrder();
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  // A row exactly as the previous Ship wrote it: the stored record has no options key at all.
  await runInDurableObject(shipStore(), async (_instance, state) => {
    const row = state.storage.sql.exec<{ record: string }>("SELECT record FROM orders WHERE order_id = 'order:abc'").one();
    const record = JSON.parse(row.record);
    expect(record.lines.some((line: Record<string, unknown>) => "options" in line)).toBe(false);
    const old = { ...record, orderId: "order:old", number: 1000, lines: [{ catalogItemId: "item_tee_m", name: "Wrong Turn Tee", quantity: 1, weightOz: 6.5, unitPrice: { currency: "USD", minor: "3400" } }] };
    state.storage.sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:old', 1, ?, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')", JSON.stringify(old));
  });
  const oldOrder = await call("GET", "/v1/admin/orders/order%3Aold");
  expect(oldOrder.status).toBe(200);
  expect(oldOrder.json.order.lines).toEqual([{ name: "Wrong Turn Tee", options: null, quantity: 1, weightOz: 6.5 }]);
  const kept = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(kept.json.order.label).toMatchObject({ labelId: bought.json.label.labelId, status: "bought" });
  expect(kept.json.order.lines).toEqual([{ name: "Demo Mug", options: null, quantity: 2, weightOz: 12.5 }]);
  expect(kept.json.settings).toMatchObject({ shipFrom: true, boxes: [{ boxId }] });
  // Commerce's next version of an order carries the options; they survive storage and reach the plugin.
  await sendOrder({ orderId: "order:tees", number: 1002, lines: [
    { catalogItemId: "item_tee_m", name: "Wrong Turn Tee", quantity: 1, weightOz: 6.5, options: "Size: M" },
    { catalogItemId: "item_tee_l", name: "Wrong Turn Tee", quantity: 1, weightOz: 6.5, options: "Size: L" }] });
  const tees = await call("GET", "/v1/admin/orders/order%3Atees");
  expect(tees.json.order.lines.map((line: { options: string | null }) => line.options)).toEqual(["Size: M", "Size: L"]);
  const list = await call("GET", "/v1/admin/orders");
  expect(list.json.orders.map((row: { orderId: string; labelStatus: string | null }) => [row.orderId, row.labelStatus]).sort())
    .toEqual([["order:abc", "bought"], ["order:old", null], ["order:tees", null]]);
  // The label bought before the change still prints and cancels.
  const link = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/print-link`);
  expect((await worker.fetch(new Request(link.json.url), configured())).status).toBe(200);
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json).toEqual({ labelId: bought.json.label.labelId, refund: "INITIATED" });
});

test("after Commerce completes the order with the label, the Shipping page can still print and cancel it", async () => {
  await sendOrder();
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  // Commerce marks the order Completed at the next version and sends that version to Ship, as it does on every sync.
  await sendOrder({ version: 2, status: "completed", completed: { at: "2026-10-19T23:59:00.000Z", carrier: "USPS", tracking: "SANDBOX-TRACKING-A" } });
  const shown = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(shown.json.order).toMatchObject({ version: 2, status: "completed", label: { labelId: bought.json.label.labelId, version: 1, status: "bought" } });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0]).toMatchObject({ status: "completed", labelStatus: "bought" });
  const link = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/print-link`);
  expect((await worker.fetch(new Request(link.json.url), configured())).status).toBe(200);
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json).toEqual({ labelId: bought.json.label.labelId, refund: "INITIATED" });
  const after = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(after.json.order.label).toBeNull();
  expect(after.json.order.status).toBe("completed");
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("cancelled");
});

test("a print link opens only while it lasts, only for a link Ship made, and only one label", async () => {
  await sendOrder();
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "GA", kind: "practice", by: "staff@example.test" } });
  expect(bought.json.label).toMatchObject({ practice: true, priceCents: null });
  const { url } = (await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/print-link`)).json;
  const open = (href: string, settings = configured()) => worker.fetch(new Request(href), settings);
  expect((await open(url)).status).toBe(200);
  expect((await open(`${url}x`)).status).toBe(410);
  // Not after it expires: the clock moves past five minutes.
  const now = Date.now;
  Date.now = () => now() + (PRINT_LINK_SECONDS + 1) * 1000;
  try { expect((await open(url)).status).toBe(410); } finally { Date.now = now; }
  // Not for a Worker with another session secret.
  expect((await open(url, { ...configured(), SHIP_SESSION_SECRET: `${crypto.randomUUID()}${crypto.randomUUID()}` })).status).toBe(410);
  // A session cookie's payload is not a print link, even when signed with the same secret.
  const [payload] = new URL(url).pathname.slice("/print/".length).split(".");
  expect(JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")))).toMatchObject({ kind: "print", site, labelId: bought.json.label.labelId });
  expect((await worker.fetch(new Request(`${ORIGIN}/print/`), configured())).status).toBe(410);
  // Without the session secret Ship can mint no links.
  const unconfigured = await worker.fetch(new Request(`${ORIGIN}/v1/admin/labels/${bought.json.label.labelId}/print-link`, {
    method: "POST", headers: { authorization: `Bearer ${await pass("ship:admin")}` },
  }), { ...configured(), SHIP_SESSION_SECRET: "" });
  expect(unconfigured.status).toBe(503);
});

test("a pass for another store sees nothing of this one", async () => {
  await sendOrder();
  expect((await call("GET", "/v1/admin/orders", { site: `other-${site}` })).json.orders).toEqual([]);
  expect((await call("GET", "/v1/admin/orders/order%3Aabc", { site: `other-${site}` })).status).toBe(404);
});

test("bad label input is refused before Pitney Bowes hears of it", async () => {
  await sendOrder();
  const boxId = await setUp();
  for (const body of [[], "x", { version: "1\n", boxId, weightOz: 28 }, { version: 1, boxId: { a: 1 }, weightOz: 28 }, { version: 1, boxId, weightOz: "lots" }]) {
    const { status, json } = await call("POST", "/v1/admin/orders/order%3Aabc/prices", { body });
    expect([status, json.error.code]).toEqual([400, "INVALID_INPUT"]);
  }
  expect((await call("POST", "/v1/admin/orders/order%3Aabc/prices", { body: { version: 2, boxId, weightOz: 28 } })).json.error.code).toBe("ORDER_CHANGED");
  expect(pbCalls).toEqual([]);
});

test("the order list stays small however big the orders are: the items come with the one order", async () => {
  const lines = Array.from({ length: 100 }, (_, index) => ({ catalogItemId: `item_${index}`, name: `${index} `.padEnd(200, "x"), quantity: 1, weightOz: 1, unitPrice: { currency: "USD", minor: "100" } }));
  for (let index = 0; index < 20; index++) await sendOrder({ orderId: `order:big-${index}`, number: 2000 + index, lines });
  const { text, json } = await call("GET", "/v1/admin/orders");
  expect(json.orders).toHaveLength(20);
  expect(json.orders[0].items).toMatch(/^1 × 0 x{37}…, 1 × 1 x{37}…, 1 × 2 x{37}…, \+97 more$/);
  expect(json.orders[0].itemCount).toBe(100);
  expect(text.length).toBeLessThan(64 * 1024);
  expect((await call("GET", "/v1/admin/orders/order%3Abig-0")).json.order.lines).toHaveLength(100);
});

// The forward (ship-registry-plugin-001, question 4): the plugin tells Ship where the
// store admin's Shipping page is, and Ship's own order page sends the owner there.

const STORE = "https://shop.example.invalid";
const ADMIN_PAGE = `${STORE}/_emdash/admin/plugins/dinkus-ship-1/shipping`;

/** The store admin whose page load the plugin says a call is, as EmDash spells it. */
const ADMIN = "Owner@Example.test";

/** A ship:admin pass as DinkusKit.com signs it for a store, with the store's origin, plus the headers the plugin sends. */
async function callFrom(adminPage: string | null, siteOrigin: string | null = STORE, path = "/v1/admin/orders", adminUser: string | null = ADMIN) {
  const token = await new SignJWT({ site_id: site, scope: "ship:admin", ...(siteOrigin === null ? {} : { site_origin: siteOrigin }) })
    .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
    .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (adminPage !== null) headers["x-ship-admin-page"] = adminPage;
  if (adminUser !== null) headers["x-ship-admin-user"] = adminUser;
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { headers }), configured());
  return { status: response.status, json: await response.json() as any };
}

test("Ship remembers the store's Shipping page only from a page on the store the pass was signed for", async () => {
  expect(await shipStore().adminPage()).toBeNull();
  // Other origins, other admin paths, query strings and passes without the store's origin are ignored.
  for (const [page, origin] of [
    [`https://elsewhere.example.invalid/_emdash/admin/plugins/dinkus-ship-1/shipping`, STORE],
    [`${STORE}/_emdash/admin/plugins/dinkus-ship-1/shipping?x=1`, STORE],
    [`${STORE}/admin/plugins/dinkus-ship-1/shipping`, STORE],
    [`${STORE}/_emdash/admin/plugins/../shipping`, STORE],
    [ADMIN_PAGE, null],
    [ADMIN_PAGE, "not a url"],
    [ADMIN_PAGE, `${STORE}/path`],
  ] as [string, string | null][]) {
    expect((await callFrom(page, origin)).status).toBe(200);
    expect(await shipStore().adminPage(), `${page} from ${origin}`).toBeNull();
  }
  expect((await callFrom(ADMIN_PAGE)).status).toBe(200);
  expect(await shipStore().adminPage()).toBe(ADMIN_PAGE);
  // A list without a forward waiting carries open: null, and a Commerce call never carries the header's meaning.
  expect((await callFrom(ADMIN_PAGE)).json.open).toBeNull();
});

test("Ship remembers which store admins the plugin acts for, by email, for a week", async () => {
  await callFrom(ADMIN_PAGE);
  expect(await shipStore().adminPageFor("owner@example.test")).toBe(ADMIN_PAGE);
  expect(await shipStore().adminPageFor(" OWNER@example.test ")).toBe(ADMIN_PAGE);
  expect(await shipStore().adminPageFor("stranger@example.test")).toBeNull();
  // A header that is not one email names nobody.
  for (const bad of ["not an email", "two@example.test three@example.test", "@example.test", `${"a".repeat(260)}@example.test`]) {
    expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", bad)).status).toBe(200);
    expect(await shipStore().adminPageFor(bad), bad).toBeNull();
  }
  // Without a fresh Shipping page there is nowhere to forward anyone.
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE store_meta SET value = ? WHERE key = 'admin_page_at'", new Date(Date.now() - 8 * 86_400_000).toISOString()));
  expect(await shipStore().adminPageFor("owner@example.test")).toBeNull();
  // An admin not seen in a week is forgotten too.
  await callFrom(ADMIN_PAGE);
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE store_meta SET value = ? WHERE key = 'admin_users'", JSON.stringify({ "owner@example.test": new Date(Date.now() - 8 * 86_400_000).toISOString() })));
  expect(await shipStore().adminPageFor("owner@example.test")).toBeNull();
});

test("the order Ship forwarded the owner from opens once in the store admin, for that same person, and only while it is fresh", async () => {
  await sendOrder();
  await callFrom(ADMIN_PAGE);
  await shipStore().queueAdminOpen("order:abc", "owner@example.test");
  // Another admin's page load, or a call that names nobody, leaves it waiting for the person it is for.
  expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", "other@example.test")).json.open).toBeNull();
  expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", null)).json.open).toBeNull();
  expect((await callFrom(ADMIN_PAGE)).json.open).toBe("order:abc");
  expect((await callFrom(ADMIN_PAGE)).json.open).toBeNull();
  // Two admins forwarding at once each keep their own order; a second order for the same person while one waits is refused, not swapped in.
  await sendOrder({ orderId: "order:def", number: 1002 });
  expect(await shipStore().queueAdminOpen("order:abc", "owner@example.test")).toBe(true);
  expect(await shipStore().queueAdminOpen("order:def", "other@example.test")).toBe(true);
  expect(await shipStore().queueAdminOpen("order:def", "third@example.test")).toBe(true);
  expect(await shipStore().queueAdminOpen("order:abc", "third@example.test")).toBe(false);
  expect(await shipStore().queueAdminOpen("order:def", "third@example.test")).toBe(true);
  expect((await callFrom(ADMIN_PAGE)).json.open).toBe("order:abc");
  expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", "third@example.test")).json.open).toBe("order:def");
  expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", "Other@example.test")).json.open).toBe("order:def");
  expect((await callFrom(ADMIN_PAGE, STORE, "/v1/admin/orders", "other@example.test")).json.open).toBeNull();
  // An order Ship never saw, or a stale forward, opens nothing.
  await shipStore().queueAdminOpen("order:nope", "owner@example.test");
  expect((await callFrom(ADMIN_PAGE)).json.open).toBeNull();
  vi.useFakeTimers();
  try {
    await shipStore().queueAdminOpen("order:abc", "owner@example.test");
    vi.setSystemTime(Date.now() + 3 * 60_000);
    expect((await callFrom(ADMIN_PAGE)).json.open).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("cancelling a label before Commerce polls retires its unacknowledged label event and re-buy delivers only the live tracking", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" };

  const first = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(first.status).toBe(201);
  expect(first.json.label.tracking).toBe("SANDBOX-TRACKING-A");

  // Cancel before Commerce polls GET /v1/labels: voided tracking must never be delivered.
  const cancelled = await call("POST", `/v1/admin/labels/${first.json.label.labelId}/cancel`);
  expect(cancelled.status).toBe(200);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  // Double-cancel is rejected.
  expect((await call("POST", `/v1/admin/labels/${first.json.label.labelId}/cancel`)).json.error.code).toBe("NOT_FOUND");

  // Re-buying on the same order version delivers only the live replacement label.
  const second = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, kind: "practice" } });
  expect(second.status).toBe(201);
  expect(second.json.label.tracking).not.toBe("SANDBOX-TRACKING-A");
  const pending = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(pending.status).toBe(200);
  expect(pending.json).toHaveLength(1);
  expect(pending.json[0]).toMatchObject({ orderId: "order:abc", version: 1, tracking: second.json.label.tracking });
});

test("label events stored before this change keep working: cancelling retires only the cancelled label's own pending event", async () => {
  await sendOrder();
  await sendOrder({ orderId: "order:def", number: 1002 });
  const boxId = await setUp();
  // Rows as an earlier Ship left them: one event Commerce already took, and one still waiting for another order.
  const ackedAt = "2026-11-01T00:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_legacy-acked', 'order:abc', 1, 'USPS', 'OLD-ACKED', ?, ?)", ackedAt, ackedAt);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_legacy-waiting', 'order:def', 1, 'USPS', 'OTHER-WAITING', ?)", ackedAt);
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json.map((label: { tracking: string }) => label.tracking)).toEqual(["OTHER-WAITING"]);

  const form = { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).status).toBe(200);

  // The other order's waiting event is still delivered, and nothing else changed in the stored rows.
  const pending = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(pending.json).toEqual([expect.objectContaining({ eventId: "lbl_legacy-waiting", orderId: "order:def", tracking: "OTHER-WAITING" })]);
  await runInDurableObject(shipStore(), async (_, state) => {
    const rows = state.storage.sql.exec<{ event_id: string; tracking: string; acked_at: string | null }>(
      "SELECT event_id, tracking, acked_at FROM label_events ORDER BY seq").toArray();
    expect(rows).toEqual([
      { event_id: "lbl_legacy-acked", tracking: "OLD-ACKED", acked_at: ackedAt },
      { event_id: "lbl_legacy-waiting", tracking: "OTHER-WAITING", acked_at: null },
      { event_id: expect.stringMatching(/^lbl_/), tracking: "SANDBOX-TRACKING-A", acked_at: expect.any(String) },
    ]);
  });
});

// A bought label whose first PDF download fails (ship#118): Ship retries the
// original Pitney Bowes link in the background, inside its 24-hour life, so the
// label stays printable after that link expires. Retrying never buys, looks up
// or reprints a label, never runs for a cancelled one, and never calls Pitney
// Bowes after the original link has expired.

async function buySandboxLabel() {
  await sendOrder();
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  return bought.json.label.labelId as string;
}

async function printThroughLink(labelId: string) {
  const link = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(link.status).toBe(200);
  return worker.fetch(new Request(link.json.url), configured());
}

test("a label whose first PDF download fails is retried in the background and prints after the carrier link expires", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);
  // The retry is scheduled without anyone opening Print.
  expect(await pdfWorkRows()).toBe(1);
  expect(await runInDurableObject(shipStore(), async (_, state) => state.storage.getAlarm())).not.toBeNull();

  pdfFails = false;
  await makePdfRetryDue();
  await runDurableObjectAlarm(shipStore());
  expect(pdfGets).toBe(2);
  expect(shipmentPosts()).toHaveLength(1);
  expect(await pdfWorkRows()).toBe(0);

  // Past the original link's 24 hours, the kept copy prints twice with no new carrier calls.
  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const pdf = await printThroughLink(labelId);
      expect(pdf.status).toBe(200);
      expect(pdf.headers.get("content-type")).toBe("application/pdf");
      expect(pdf.headers.get("cache-control")).toBe("private, no-store");
      expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");
    }
  } finally { Date.now = realNow; }
  expect(pdfGets).toBe(2);
  expect(shipmentPosts()).toHaveLength(1);
});

test("a label whose PDF downloads at once prints after expiry with no background retry", async () => {
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  expect(await pdfWorkRows()).toBe(0);
  await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  expect(pdfGets).toBe(1);

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const pdf = await printThroughLink(labelId);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("cache-control")).toBe("private, no-store");
    expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");
  } finally { Date.now = realNow; }
  expect(pdfGets).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);
});

test("a cancelled label never retries its PDF download", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  expect((await call("POST", `/v1/admin/labels/${labelId}/cancel`)).status).toBe(200);
  expect(await pdfWorkRows()).toBe(0);

  pdfFails = false;
  await makePdfRetryDue();
  await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  expect(pdfGets).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);
});

test("cancelling the second due label while the first download is in flight issues no GET for the cancelled label", async () => {
  pdfFails = true;
  await sendOrder();
  await sendOrder({ orderId: "order:def", number: 1002 });
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", by: "staff@example.test" };
  const boughtA = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  const boughtB = await call("POST", "/v1/admin/orders/order%3Adef/labels", { body: form });
  expect(boughtA.status).toBe(201);
  expect(boughtB.status).toBe(201);
  const labelA = boughtA.json.label.labelId as string;
  const labelB = boughtB.json.label.labelId as string;
  expect(labelA).not.toBe(labelB);
  expect(boughtB.json.label.tracking).toBe("SANDBOX-TRACKING-B");
  // Each label's buy-time download failed once, against its own link.
  expect(pdfGetsFor(LABEL_URL)).toBe(1);
  expect(pdfGetsFor(LABEL_URL_B)).toBe(1);
  expect(await pdfWorkRows()).toBe(2);
  expect(shipmentPosts()).toHaveLength(2);

  // Both retries come due, the first label first.
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0 WHERE label_id = ?", labelA);
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 1 WHERE label_id = ?", labelB);
  });
  pdfFails = false;
  let releaseA: () => void = () => {};
  let enteredA: () => void = () => {};
  const aEntered = new Promise<void>(resolve => { enteredA = () => resolve(undefined); });
  const aGate = new Promise<void>(resolve => { releaseA = () => resolve(undefined); });
  pdfGateUrl = LABEL_URL;
  pdfGateEntered = enteredA;
  pdfGateWait = aGate;

  const alarmRun = runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  let cancelRun: ReturnType<typeof call> | null = null;
  try {
    await aEntered;
    // The first label's retry GET is now paused on the network.
    expect(pdfGetsFor(LABEL_URL)).toBe(2);
    expect(pdfGetsFor(LABEL_URL_B)).toBe(1);
    cancelRun = call("POST", `/v1/admin/labels/${labelB}/cancel`);
    const bStatus = () => runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ status: string }>("SELECT status FROM labels WHERE label_id = ?", labelB).toArray()[0]?.status);
    let seenCancelled = false;
    for (let attempt = 0; attempt < 500; attempt++) {
      if (await bStatus() === "cancelled") { seenCancelled = true; break; }
    }
    expect(seenCancelled).toBe(true);
    // The second label is cancelled before the first download finishes, and
    // still no retry GET has been issued for it.
    expect(pdfGetsFor(LABEL_URL_B)).toBe(1);
  } finally {
    releaseA();
  }
  await alarmRun;
  expect(cancelRun).not.toBeNull();
  expect((await cancelRun!).status).toBe(200);
  // The loop re-read the second label after the first finished, saw the cancel,
  // and never issued its GET. Only the first label was downloaded and cached.
  expect(pdfGetsFor(LABEL_URL_B)).toBe(1);
  expect(pdfGetsFor(LABEL_URL)).toBe(2);
  expect(pdfGets).toBe(3);
  expect(await pdfWorkRows()).toBe(0);
  expect(shipmentPosts()).toHaveLength(2);
  const pdf = await printThroughLink(labelA);
  expect(pdf.status).toBe(200);
  expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");
  expect(pdfGetsFor(LABEL_URL)).toBe(2);
  expect(pdfGetsFor(LABEL_URL_B)).toBe(1);
});

test("a PDF retry due after the original link expired never calls the carrier and Print says so", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  pdfFails = false;

  // The retry only becomes due after the original 24 hours have passed.
  await runInDurableObject(shipStore(), async (_, state) => {
    const longAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
    state.storage.sql.exec("UPDATE labels SET created_at = ?, pdf_expires_at = 0 WHERE label_id = ?", longAgo, labelId);
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0, expires_at = 0 WHERE label_id = ?", labelId);
  });
  await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  expect(pdfGets).toBe(1);
  expect(await pdfWorkRows()).toBe(0);

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const page = await printThroughLink(labelId);
    expect(page.status).toBe(410);
    const text = await page.text();
    expect(text).toContain("expired");
    expect(text).toContain("Cancel this label, then buy a new label for the order.");
    expect(text).not.toContain("Try again in a minute");
  } finally { Date.now = realNow; }
  expect(pdfGets).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);
});
