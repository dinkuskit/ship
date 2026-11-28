import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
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
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
let site: string;
let issuer: string;
let privateKey: CryptoKey;
let sessionKey: string;
let pbCalls: { method: string; path: string; body: any }[];
let shipmentAnswer: ((method: string) => Promise<Response> | Response | undefined) | undefined;
let unavailable: string | undefined;
let beforeRate: ((service: string) => Promise<void>) | undefined;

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
  shipmentAnswer = undefined;
  unavailable = undefined;
  beforeRate = undefined;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === LABEL_URL) return new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
    if (!url.startsWith(`${PB}/`)) throw new Error(`unexpected fetch ${url}`);
    const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined;
    const path = new URL(url).pathname, method = init?.method ?? "GET";
    pbCalls.push({ method, path, body });
    if (path === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (path === "/shippingservices/v1/rates") {
      const service = body.rates[0].serviceId;
      await beforeRate?.(service);
      return unavailable === service ? new Response(null, { status: 400 })
        : Response.json({ rates: [{ ...body.rates[0], totalCarrierCharge: PB_PRICES[service], currencyCode: "USD" }] });
    }
    if (path === "/shippingservices/v1/shipments") {
      const override = shipmentAnswer?.(method);
      if (override) return override;
    }
    if (path === "/shippingservices/v1/shipments" && method === "POST") return Response.json({
      shipmentId: "SANDBOX-SHIPMENT-A", parcelTrackingNumber: "SANDBOX-TRACKING-A",
      rates: [{ carrier: "USPS", serviceId: body.rates[0].serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[body.rates[0].serviceId], currencyCode: "USD" }],
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
    });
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
  expect(prices.json).toEqual({ prices: { GA: 510, PM: 935, EM: 3120 }, quoteId: expect.stringMatching(/^[0-9a-f-]{36}$/) });

  expect((await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, service: "PM" } })).json.error.code).toBe("INVALID_INPUT");
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, service: "PM", quoteId: prices.json.quoteId, by: "staff@example.test" } });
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

test("a quote only applies to its eligible services, package and expiry", async () => {
  await sendOrder();
  const boxId = await setUp();
  const path = "/v1/admin/orders/order%3Aabc";
  const form = { version: 1, boxId, weightOz: 28 };
  unavailable = "EM";
  const { quoteId } = (await call("POST", `${path}/prices`, { body: form })).json;
  const buy = (extra: Record<string, unknown> = {}) => call("POST", `${path}/labels`, {
    body: { ...form, service: "GA", quoteId, by: "staff@example.test", ...extra },
  });
  for (const change of [{ service: "EM" }, { weightOz: 29 }, { quoteId: null }, { quoteId: crypto.randomUUID() }]) {
    const result = await buy(change);
    expect(result).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  }
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_quotes SET expires_at = 0"));
  expect((await buy()).json.error.code).toBe("QUOTE_CHANGED");
  expect(pbCalls.filter(c => c.path === "/shippingservices/v1/shipments")).toHaveLength(0);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  const fresh = (await call("POST", `${path}/prices`, { body: form })).json.quoteId;
  expect((await buy({ quoteId: fresh })).status).toBe(201);
});

const labelPath = "/v1/admin/orders/order%3Aabc";
const pendingLabelAttempt = async () => (await call("GET", labelPath)).json.order.labelAttemptId as string;
const carrierShipments = () => pbCalls.filter(c => c.path === "/shippingservices/v1/shipments");
const labelEvents = async () => (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
const saveOrigin = (postalCode: string, city = "Shiptown", region = "NY") => call("POST", "/v1/admin/settings/ship-from", {
  body: { name: "Demo Store", line1: "2 Warehouse Rd", city, region, postalCode },
});

async function quotedPackage() {
  await sendOrder();
  const form = { version: 1, boxId: await setUp(), weightOz: 28 };
  const prices = () => call("POST", `${labelPath}/prices`, { body: form });
  const buy = (quoteId: string, buyAgain?: boolean, extra: Record<string, unknown> = {}) => call("POST", `${labelPath}/labels`, {
    body: { ...form, service: "PM", quoteId, buyAgain, by: "staff@example.test", ...extra },
  });
  return { prices, buy, form };
}

test("changing the ship-from address invalidates a receipt, including after reverting the address", async () => {
  const { prices, buy } = await quotedPackage();
  const { quoteId } = (await prices()).json;
  expect((await saveOrigin("78701", "Austin", "TX")).status).toBe(200);
  expect(await buy(quoteId)).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  expect((await saveOrigin("10001")).status).toBe(200);
  expect((await buy(quoteId)).json.error.code).toBe("QUOTE_CHANGED");
  expect(carrierShipments()).toEqual([]);
  expect(await labelEvents()).toEqual([]);
  const fresh = (await prices()).json.quoteId;
  // An identical, normalized save has no effect on the route or quote.
  expect((await saveOrigin("10001", "Shiptown", "ny")).status).toBe(200);
  expect((await buy(fresh)).status).toBe(201);
  expect(carrierShipments().map(c => c.body.fromAddress.postalCode)).toEqual(["10001"]);
  expect(await labelEvents()).toHaveLength(1);
});

test("a quote cannot buy after an older Worker changes the ship-from without rotating its revision", async () => {
  const { prices, buy } = await quotedPackage();
  const { quoteId } = (await prices()).json;
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE store_meta SET value = json_set(value, '$.postalCode', '78701') WHERE key = 'ship_from'");
  });
  expect(await buy(quoteId)).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  expect(carrierShipments()).toEqual([]);
  expect((await buy((await prices()).json.quoteId)).status).toBe(201);
  expect(carrierShipments()[0]?.body.fromAddress.postalCode).toBe("78701");
});

test("an in-flight rates response cannot issue a receipt for a changed ship-from address", async () => {
  const { prices } = await quotedPackage();
  beforeRate = async service => {
    if (service === "PM") expect((await saveOrigin("78701", "Austin", "TX")).status).toBe(200);
  };
  expect(await prices()).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT quote_id FROM label_quotes").toArray()).toEqual([]);
  });
});

test("an expired receipt can recover the existing label without another shipment POST", async () => {
  const { prices, buy } = await quotedPackage();
  const { quoteId } = (await prices()).json;
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : Response.json({
    shipmentId: "SANDBOX-RECOVERED", parcelTrackingNumber: "SANDBOX-RECOVERED-TRACKING",
    rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  });
  expect((await buy(quoteId)).status).toBe(502);
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_quotes SET expires_at = 0"));
  expect(await buy(quoteId)).toMatchObject({ status: 201, json: { label: { test: true, tracking: "SANDBOX-RECOVERED-TRACKING" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET"]);
  expect(await labelEvents()).toMatchObject([{ version: 1, tracking: "SANDBOX-RECOVERED-TRACKING" }]);
});

test("reviewed postage requires a receipt and reports recovering the original package separately from a new purchase", async () => {
  const { prices, form } = await quotedPackage();
  const path = `${labelPath}/labels/reviewed`;
  const buy = (extra = {}) => call("POST", path, { body: { ...form, service: "PM", by: "staff@example.test", ...extra } });
  const { quoteId } = (await prices()).json;
  expect(await buy()).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  expect(await buy({ quoteId, kind: "practice" })).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  expect(carrierShipments()).toEqual([]);
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : Response.json({
    shipmentId: "SANDBOX-RECOVERED", parcelTrackingNumber: "SANDBOX-RECOVERED-TRACKING",
    rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  });
  expect((await buy({ quoteId })).status).toBe(502);
  const replacement = { ...form, weightOz: 42 };
  const rates = await call("POST", `${labelPath}/prices`, { body: replacement });
  const labelAttemptId = await pendingLabelAttempt();
  expect(await buy({ ...replacement, quoteId: rates.json.quoteId, buyAgain: true }))
    .toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  const recovered = await buy({ ...replacement, quoteId: rates.json.quoteId, buyAgain: true, labelAttemptId });
  expect(recovered).toMatchObject({ status: 200, json: { disposition: "recovered", label: { version: 1, weightOz: 28, service: "PM" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET"]);
  expect(await labelEvents()).toMatchObject([{ version: 1, tracking: "SANDBOX-RECOVERED-TRACKING" }]);
  expect((await call("POST", `/v1/admin/labels/${recovered.json.label.labelId}/cancel`)).status).toBe(200);
  shipmentAnswer = undefined;
  expect(await buy({ ...replacement, quoteId: rates.json.quoteId })).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  const freshRates = await call("POST", `${labelPath}/prices`, { body: replacement });
  const created = await buy({ ...replacement, quoteId: freshRates.json.quoteId });
  expect(created).toMatchObject({ status: 201, json: { disposition: "created", label: { version: 1, weightOz: 42 } } });
  expect(created.json.label.labelId).not.toBe(recovered.json.label.labelId);
  const calls = carrierShipments().length;
  expect(await call("POST", `${labelPath}/labels/check`, { body: { version: 1 } }))
    .toMatchObject({ status: 409, json: { error: { code: "ALREADY_LABELED" } } });
  expect(carrierShipments()).toHaveLength(calls);
});

test("stale check and reviewed replacement cannot act on a later attempt on the same order version", async () => {
  const { prices, form } = await quotedPackage();
  const buy = (extra: Record<string, unknown>) => call("POST", `${labelPath}/labels/reviewed`, {
    body: { ...form, service: "PM", by: "staff@example.test", ...extra },
  });
  const check = (labelAttemptId: string) => call("POST", `${labelPath}/labels/check`, { body: { version: 1, labelAttemptId } });
  const currentAttempt = async () => (await call("GET", labelPath)).json.order.labelAttemptId;
  const getRates = async () => (await prices()).json.quoteId;
  const lookupResult = (suffix: string) => Response.json({
    shipmentId: `SANDBOX-${suffix}`, parcelTrackingNumber: `SANDBOX-TRACKING-${suffix}`,
    rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  });
  const start = async () => {
    shipmentAnswer = () => new Response(null, { status: 504 });
    expect((await buy({ quoteId: await getRates() })).status).toBe(502);
    return currentAttempt();
  };
  const first = await start();
  const firstReview = { quoteId: await getRates(), labelAttemptId: first, buyAgain: true };
  shipmentAnswer = method => method === "GET" ? lookupResult("A") : undefined;
  const recovered = await check(first);
  expect(recovered).toMatchObject({ status: 200, json: { label: { tracking: "SANDBOX-TRACKING-A" } } });
  expect((await call("POST", `/v1/admin/labels/${recovered.json.label.labelId}/cancel`)).status).toBe(200);

  const none = await buy(firstReview);
  expect(none).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  const second = await start();
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).not.toBe(first);
  shipmentAnswer = method => method === "GET" ? lookupResult("B") : undefined;
  const calls = carrierShipments().length;
  expect(await check(first)).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  expect(await buy(firstReview)).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  expect(carrierShipments()).toHaveLength(calls);
  expect(await check(second)).toMatchObject({ status: 200, json: { label: { tracking: "SANDBOX-TRACKING-B" } } });
  expect(carrierShipments().map(call => call.method)).toEqual(["POST", "GET", "POST", "GET"]);
});

test("a reviewed replacement can buy only with the current attempt and a quote issued for it", async () => {
  const { prices, form } = await quotedPackage();
  const buy = (extra: Record<string, unknown>) => call("POST", `${labelPath}/labels/reviewed`, {
    body: { ...form, service: "PM", by: "staff@example.test", ...extra },
  });
  const { quoteId: original } = (await prices()).json;
  shipmentAnswer = () => new Response(null, { status: 504 });
  expect((await buy({ quoteId: original })).status).toBe(502);
  const labelAttemptId = await pendingLabelAttempt();
  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  expect(await buy({ quoteId: original, buyAgain: true, labelAttemptId }))
    .toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  const { quoteId } = (await prices()).json;
  expect(await buy({ quoteId, buyAgain: true, labelAttemptId })).toMatchObject({ status: 201, json: { disposition: "created" } });
  expect(carrierShipments().map(call => call.method)).toEqual(["POST", "GET", "GET", "POST"]);
});

test("check-only recovery never starts postage and can record a prior purchase without its quote or box", async () => {
  const { prices, buy } = await quotedPackage();
  let labelAttemptId: string | undefined;
  const check = (scope?: string, version = 1) => call("POST", `${labelPath}/labels/check`, { body: { version, labelAttemptId }, scope });
  expect((await check("ship:orders")).status).toBe(403);
  expect(await check()).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  expect(carrierShipments()).toEqual([]);
  const { quoteId } = (await prices()).json;
  shipmentAnswer = method => new Response(null, { status: method === "POST" ? 504 : 404 });
  expect((await buy(quoteId)).status).toBe(502);
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE label_quotes SET expires_at = 0");
    state.storage.sql.exec("DELETE FROM boxes");
  });
  labelAttemptId = await pendingLabelAttempt();
  const rates = pbCalls.filter(call => call.path.endsWith("/rates")).length;
  expect((await check(undefined, 2)).json.error.code).toBe("ORDER_CHANGED");
  expect((await check()).json.error.code).toBe("CHECK_PITNEY_BOWES");
  expect(await labelEvents()).toEqual([]);
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-RECOVERED", parcelTrackingNumber: "SANDBOX-RECOVERED-TRACKING", rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : new Response(null, { status: 500 });
  const recovered = await check();
  expect(recovered).toMatchObject({ status: 200, json: { label: { test: true, tracking: "SANDBOX-RECOVERED-TRACKING" } } });
  expect(await check()).toMatchObject({ status: 409, json: { error: { code: "ALREADY_LABELED" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET", "GET"]);
  expect(pbCalls.filter(call => call.path.endsWith("/rates"))).toHaveLength(rates);
  expect(await labelEvents()).toHaveLength(1);
});

test.each(["processing", "completed"])("reopening a %s order can recover an earlier revision without buying again", async status => {
  const { prices, buy } = await quotedPackage();
  const show = () => call("GET", labelPath);
  let labelAttemptId: string;
  const check = (version: number) => call("POST", `${labelPath}/labels/check`, { body: { version, labelAttemptId } });
  expect((await show()).json.order).not.toHaveProperty("labelCheckRequired");
  const { quoteId } = (await prices()).json;
  shipmentAnswer = method => new Response(null, { status: method === "POST" ? 504 : 404 });
  expect((await buy(quoteId)).status).toBe(502);
  labelAttemptId = await pendingLabelAttempt();
  expect((await show()).json.order).toMatchObject({ labelCheckRequired: true, labelAttemptId, label: null });
  await sendOrder({ version: 2, status, ...(status === "completed" ? { completed: { at: "2026-10-19T23:59:00.000Z", carrier: null, tracking: null } } : {}) });
  expect((await show()).json.order).toMatchObject({ version: 2, status, labelCheckRequired: true, label: null });
  expect(await check(1)).toMatchObject({ status: 409, json: { error: { code: "ORDER_CHANGED" } } });
  expect(await check(2)).toMatchObject({ status: 409, json: { error: { code: status === "completed" ? "NO_LABEL_FOUND" : "CHECK_PITNEY_BOWES" } } });
  expect((await show()).json.order.labelCheckRequired).toBe(true);
  if (status === "completed") expect(await buy(quoteId, true, { version: 2 })).toMatchObject({ status: 409, json: { error: { code: "ALREADY_COMPLETED" } } });
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-RECOVERED", parcelTrackingNumber: "SANDBOX-RECOVERED-TRACKING",
    rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : new Response(null, { status: 500 });
  const recovered = await check(2);
  expect(recovered).toMatchObject({ status: 200, json: { label: { version: 1, tracking: "SANDBOX-RECOVERED-TRACKING" } } });
  expect(await check(2)).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  const final = (await show()).json.order;
  expect(final).not.toHaveProperty("labelCheckRequired");
  expect(final.labels).toEqual([recovered.json.label]);
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET", "GET"]);
  expect(await labelEvents()).toMatchObject([{ version: 1, tracking: "SANDBOX-RECOVERED-TRACKING" }]);
});

test("rechecking a cancelled recovery never returns a different historical label", async () => {
  const { prices, buy } = await quotedPackage();
  const unrelated = await buy((await prices()).json.quoteId);
  expect(unrelated.status).toBe(201);
  await sendOrder({ version: 2 });
  const form = { version: 2, boxId: unrelated.json.label.box.boxId, weightOz: 28 };
  const quote = await call("POST", `${labelPath}/prices`, { body: form });
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : Response.json({
    shipmentId: "SANDBOX-RECOVERED", parcelTrackingNumber: "SANDBOX-RECOVERED-TRACKING",
    rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  });
  expect((await buy(quote.json.quoteId, false, form)).status).toBe(502);
  await sendOrder({ version: 3 });
  const labelAttemptId = await pendingLabelAttempt();
  const check = () => call("POST", `${labelPath}/labels/check`, { body: { version: 3, labelAttemptId } });
  const recovered = await check();
  expect(recovered).toMatchObject({ status: 200, json: { label: { version: 2, tracking: "SANDBOX-RECOVERED-TRACKING" } } });
  expect((await call("POST", `/v1/admin/labels/${recovered.json.label.labelId}/cancel`)).status).toBe(200);
  expect(await check()).toMatchObject({ status: 409, json: { error: { code: "LABEL_ATTEMPT_CHANGED" } } });
  expect((await call("GET", labelPath)).json.order.labels).toMatchObject([
    { labelId: unrelated.json.label.labelId, status: "bought" }, { labelId: recovered.json.label.labelId, status: "cancelled" },
  ]);
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "POST", "GET"]);
});

test("an expired retry receipt cannot replace an unconfirmed purchase, even with approval", async () => {
  const { prices, buy } = await quotedPackage();
  const { quoteId } = (await prices()).json;
  shipmentAnswer = method => new Response(null, { status: method === "POST" ? 504 : 404 });
  expect((await buy(quoteId)).status).toBe(502);
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_quotes SET expires_at = 0"));
  expect(await buy(quoteId, true)).toMatchObject({ status: 409, json: { error: { code: "QUOTE_CHANGED" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET"]);
  expect(await labelEvents()).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM purchases").toArray()).toEqual([{ state: "unknown" }]);
  });
  const fresh = (await prices()).json.quoteId;
  expect((await buy(fresh)).json.error.code).toBe("CHECK_PITNEY_BOWES");
  expect(await labelEvents()).toEqual([]);
  expect(carrierShipments().filter(c => c.method === "POST")).toHaveLength(1);
  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  expect((await buy(fresh, true)).status).toBe(201);
  expect(carrierShipments().filter(c => c.method === "POST")).toHaveLength(2);
  expect(await labelEvents()).toHaveLength(1);
});

test("removing the reviewed box during carrier lookup keeps the unresolved purchase and buys nothing new", async () => {
  await sendOrder();
  const boxId = await setUp();
  const path = "/v1/admin/orders/order%3Aabc";
  const form = { version: 1, boxId, weightOz: 28 };
  const { quoteId } = (await call("POST", `${path}/prices`, { body: form })).json;
  const buy = (buyAgain?: boolean) => call("POST", `${path}/labels`, { body: { ...form, service: "GA", quoteId, buyAgain, by: "staff@example.test" } });
  shipmentAnswer = () => new Response(null, { status: 504 });
  expect((await buy()).status).toBe(502);
  let markEntered!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  shipmentAnswer = async method => {
    if (method !== "GET") return new Response(null, { status: 400 });
    markEntered();
    await paused;
    return new Response(null, { status: 404 });
  };
  const replacement = buy(true);
  await entered;
  try { expect((await call("POST", `/v1/admin/settings/boxes/${boxId}/remove`)).status).toBe(200); }
  finally { release(); }
  expect((await replacement).json.error.code).toBe("QUOTE_CHANGED");
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toHaveLength(1);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM purchases").toArray()).toEqual([{ state: "unknown" }]);
  });
});

async function fixturePostageAccount(shipperId: string) {
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("INSERT OR REPLACE INTO store_meta (key, value) VALUES ('pb_account', ?)", JSON.stringify({ shipperId }));
  });
}

test("a replacement cannot use a postage account that changed during the lookup", async () => {
  // A live-marked order tests intent handling; the fetch mock allows only the simulated sandbox carrier.
  await sendOrder({ test: false });
  await fixturePostageAccount("fixture-reviewed-account");
  const form = { version: 1, boxId: await setUp(), weightOz: 28 };
  const { quoteId } = (await call("POST", `${labelPath}/prices`, { body: form })).json;
  const buy = (buyAgain?: boolean) => call("POST", `${labelPath}/labels`, {
    body: { ...form, service: "PM", quoteId, buyAgain, by: "staff@example.test" },
  });
  shipmentAnswer = () => new Response(null, { status: 504 });
  expect((await buy()).status).toBe(502);
  shipmentAnswer = method => method === "GET"
    ? fixturePostageAccount("fixture-other-account").then(() => new Response(null, { status: 404 }))
    : undefined;
  expect(await buy(true)).toMatchObject({ status: 409, json: { error: { code: "LABEL_ACCOUNT_CHANGED" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET"]);
  expect(await labelEvents()).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT state FROM purchases").toArray()).toEqual([{ state: "unknown" }]);
  });
});

test("a quote on another account cannot replace an unresolved purchase", async () => {
  // No live carrier is involved; the admin fixture rejects network outside its sandbox double.
  await sendOrder({ test: false });
  await fixturePostageAccount("fixture-original-account");
  const form = { version: 1, boxId: await setUp(), weightOz: 28 };
  const price = async () => (await call("POST", `${labelPath}/prices`, { body: form })).json.quoteId;
  const buy = (quoteId: string, buyAgain = false) => call("POST", `${labelPath}/labels`, {
    body: { ...form, service: "PM", quoteId, buyAgain, by: "staff@example.test" },
  });
  shipmentAnswer = () => new Response(null, { status: 504 });
  expect((await buy(await price())).status).toBe(502);
  const labelAttemptId = await pendingLabelAttempt();
  const check = () => call("POST", `${labelPath}/labels/check`, { body: { version: 1, labelAttemptId } });
  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  expect(carrierShipments()[0]?.body.shipmentOptions).toContainEqual({ name: "SHIPPER_ID", value: "fixture-original-account" });
  await fixturePostageAccount("fixture-other-account");
  const freshQuote = await price();
  expect(freshQuote).toBeTruthy();
  const checked = await check();
  const tried = await buy(freshQuote, true);
  expect([checked.status, checked.json.error?.code, tried.status, tried.json.error?.code, carrierShipments().map(c => c.method), (await labelEvents()).length])
    .toEqual([409, "LABEL_ACCOUNT_CHANGED", 409, "LABEL_ACCOUNT_CHANGED", ["POST"], 0]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT shipper_id, carrier_origin, state FROM purchases").one())
      .toEqual({ shipper_id: "fixture-original-account", carrier_origin: PB, state: "unknown" });
  });

  await fixturePostageAccount("fixture-original-account");
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-ORIGINAL", parcelTrackingNumber: "SANDBOX-ORIGINAL-TRACKING", rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : undefined;
  expect(await check()).toMatchObject({ status: 200, json: { label: { tracking: "SANDBOX-ORIGINAL-TRACKING" } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["POST", "GET"]);
  expect(await labelEvents()).toHaveLength(1);
});

test("a legacy unresolved purchase permits recovery but not replacement", async () => {
  await sendOrder();
  const form = { version: 1, boxId: await setUp(), weightOz: 28 };
  const { quoteId } = (await call("POST", `${labelPath}/prices`, { body: form })).json;
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('shp-legacy', 'order:abc', 1, 1, 'PM', '{}', 28, 'unknown', 'synthetic', 0)`);
  });
  const labelAttemptId = await pendingLabelAttempt();
  const check = () => call("POST", `${labelPath}/labels/check`, { body: { version: 1, labelAttemptId } });
  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  const checked = await check();
  const tried = await call("POST", `${labelPath}/labels`, { body: { ...form, service: "PM", quoteId, buyAgain: true, by: "staff@example.test" } });
  expect([checked.status, checked.json.error?.code, tried.status, tried.json.error?.code, carrierShipments().map(c => c.method), (await labelEvents()).length])
    .toEqual([409, "LABEL_ACCOUNT_UNVERIFIED", 409, "LABEL_ACCOUNT_UNVERIFIED", ["GET", "GET"], 0]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec("SELECT transaction_id, state FROM purchases").one()).toEqual({ transaction_id: "shp-legacy", state: "unknown" });
  });
  await sendOrder({ version: 2, status: "completed", completed: { at: "2026-10-19T23:59:00.000Z", carrier: null, tracking: null } });
  const checkCompleted = () => call("POST", `${labelPath}/labels/check`, { body: { version: 2, labelAttemptId } });
  expect(await checkCompleted()).toMatchObject({ status: 409, json: { error: { code: "LABEL_ACCOUNT_UNVERIFIED" } } });
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-LEGACY", parcelTrackingNumber: "SANDBOX-LEGACY-TRACKING", rates: [{ totalCarrierCharge: 9.35 }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : undefined;
  expect(await checkCompleted()).toMatchObject({ status: 200, json: { label: { version: 1, tracking: "SANDBOX-LEGACY-TRACKING", test: true } } });
  expect(carrierShipments().map(c => c.method)).toEqual(["GET", "GET", "GET", "GET"]);
  expect(await labelEvents()).toHaveLength(1);
});

test("an explicit practice request never buys postage for a live-marked order", async () => {
  await sendOrder({ test: false });
  await fixturePostageAccount("fixture-reviewed-account");
  const result = await call("POST", `${labelPath}/labels`, {
    body: { version: 1, boxId: await setUp(), weightOz: 28, service: "GA", kind: "practice", by: "staff@example.test" },
  });
  expect(result).toMatchObject({ status: 409, json: { error: { code: "TEST_ORDER" } } });
  expect(carrierShipments()).toEqual([]);
  expect(await labelEvents()).toEqual([]);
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
