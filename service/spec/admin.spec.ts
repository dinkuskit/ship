import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { PRINT_LINK_SECONDS } from "../src/admin";
import { StoreShipping } from "../src/store";
import { trackingIndex } from "../src/tracking";

// What the Ship Registry plugin does with a ship:admin store pass: list orders, see
// prices, buy, print through a five-minute link, and cancel. Pitney Bowes's sandbox
// is stood in for, as in owner.spec.ts.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf";
const LABEL_URL_B = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample-b.pdf";
const REPRINT_LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/reprint.pdf";
const REPRINT_LABEL_URL_B = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/reprint-b.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
let site: string;
let issuer: string;
let privateKey: CryptoKey;
let sessionKey: string;
let shipmentAnswer: (method: string) => Response | Promise<Response> | undefined;
let pbCalls: { method: string; path: string; body: unknown }[];
/** A test's answer to Pitney Bowes's cancel (DELETE), or null for the usual INITIATED. */
let pbCancel: (() => Response | Promise<Response>) | null;
/** A test's answer to Pitney Bowes's reprint (GET /v1/shipments/{shipmentId}), or null for the usual URL PDF. */
let pbReprint: ((shipmentId: string, url: URL) => Response | Promise<Response>) | null;
/** A test's answer to Pitney Bowes's OAuth sign-in (POST /oauth/token), or null for the usual token. */
let pbOauth: (() => Response | Promise<Response>) | null;
/** The shipmentId, tracking, and PDF URL returned by POST /v1/shipments (override per test). */
let pbShipmentId: string;
let pbTracking: string;
let pbPdfUrl: string;
let pdfGets: number;
let pdfFails: boolean;
let pdfGetUrls: string[];
let pdfGateUrl: string | null;
let pdfGateEntered: (() => void) | null;
let pdfGateWait: Promise<void> | null;

let prevStoreIds: string | undefined;

const configured = () => ({
  SHIP_STORE_IDS: "*",
  ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${issuer}/jwks`,
  ACCOUNT_SIGNIN_URL: `${issuer}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`, SHIP_SESSION_SECRET: sessionKey,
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
  shipmentAnswer = () => undefined;
  pbCancel = null;
  pbReprint = null;
  pbOauth = null;
  pbShipmentId = "SANDBOX-SHIPMENT-A";
  pbTracking = "SANDBOX-TRACKING-A";
  pbPdfUrl = LABEL_URL;
  pdfGets = 0;
  pdfFails = false;
  pdfGetUrls = [];
  pdfGateUrl = null;
  pdfGateEntered = null;
  pdfGateWait = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === LABEL_URL || url === LABEL_URL_B || url === REPRINT_LABEL_URL || url === REPRINT_LABEL_URL_B) {
      pdfGets++;
      pdfGetUrls.push(url);
      if (pdfGateUrl === url && pdfGateWait) {
        const entered = pdfGateEntered;
        const wait = pdfGateWait;
        if (entered) entered();
        await wait;
      }
      if (pdfFails) return new Response("busy", { status: 503 });
      const content = url === REPRINT_LABEL_URL_B
        ? "%PDF-1.4 second reprinted sandbox label"
        : url === REPRINT_LABEL_URL
          ? "%PDF-1.4 reprinted sandbox label"
          : "%PDF-1.4 sandbox label";
      return new Response(content, { headers: { "content-type": "application/pdf" } });
    }
    if (!url.startsWith(`${PB}/`)) throw new Error(`unexpected fetch ${url}`);
    const body = typeof init?.body === "string" && init.body.startsWith("{")
      ? JSON.parse(init.body) as { rates?: { serviceId: string }[] }
      : undefined;
    const path = new URL(url).pathname, method = init?.method ?? "GET";
    pbCalls.push({ method, path, body });
    if (path === "/oauth/token") return pbOauth ? pbOauth() : Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (path === "/shippingservices/v1/shipments") {
      const answer = shipmentAnswer(method);
      if (answer) return answer;
    }
    if (path === "/shippingservices/v1/rates") {
      const rate = body?.rates?.[0];
      if (!rate) throw new Error("missing rate");
      return Response.json({ rates: [{ ...rate, totalCarrierCharge: PB_PRICES[rate.serviceId], currencyCode: "USD" }] });
    }
    if (path === "/shippingservices/v1/shipments" && method === "POST") {
      const rate = body?.rates?.[0];
      if (!rate) throw new Error("missing rate");
      return Response.json({
        shipmentId: pbShipmentId, parcelTrackingNumber: pbTracking,
        rates: [{ carrier: "USPS", serviceId: rate.serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[rate.serviceId], currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: pbPdfUrl }],
      });
    }
    if (method === "DELETE" && path.startsWith("/shippingservices/v1/shipments/")) return pbCancel ? pbCancel() : Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
    if (method === "GET" && path.startsWith("/shippingservices/v1/shipments/")) {
      const shipmentId = decodeURIComponent(path.slice("/shippingservices/v1/shipments/".length));
      if (pbReprint) return pbReprint(shipmentId, new URL(url));
      return Response.json({
        shipmentId, parcelTrackingNumber: pbTracking,
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: REPRINT_LABEL_URL }],
      });
    }
    throw new Error(`unexpected Pitney Bowes call ${method} ${path}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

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
const shipmentReprints = () => pbCalls.filter(c => c.method === "GET" && c.path.startsWith("/shippingservices/v1/shipments/"));
const pdfGetsFor = (url: string) => pdfGetUrls.filter(got => got === url).length;
const makePdfRetryDue = () => runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0"));
const pdfWorkRows = () => runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n);

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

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

test("an explicit sandbox purchase on a real order never reaches the carrier", async () => {
  await sendOrder({ test: false });
  const boxId = await setUp();
  const refused = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: {
    version: 1, boxId, weightOz: 28, service: "PM", kind: "sandbox", intent: "buy", by: "staff@example.test",
  } });
  expect(refused).toMatchObject({ status: 409, json: { error: { code: "TEST_ORDER" } } });
  expect(pbCalls).toEqual([]);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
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
  const form = { version: 1, boxId, weightOz: 28, intent: "buy" };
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

test("a throttled rate makes the plugin try prices again instead of showing that service as not available", async () => {
  await sendOrder();
  const boxId = await setUp();
  const standIn = vi.mocked(globalThis.fetch).getMockImplementation()!;
  let throttle: string | null = "EM";
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (throttle && url === `${PB}/shippingservices/v1/rates` && typeof init?.body === "string" &&
        (JSON.parse(init.body) as { rates: { serviceId: string }[] }).rates[0]!.serviceId === throttle) {
      return Response.json({ errors: [{ message: "Too many requests" }] }, { status: 429 });
    }
    return standIn(input, init);
  });
  const form = { version: 1, boxId, weightOz: 28 };
  const busy = await call("POST", "/v1/admin/orders/order%3Aabc/prices", { body: form });
  expect(busy).toMatchObject({ status: 503, json: { error: { code: "PITNEY_BOWES_UNAVAILABLE" } } });
  throttle = null;
  expect((await call("POST", "/v1/admin/orders/order%3Aabc/prices", { body: form })).json).toEqual({ prices: { GA: 510, PM: 935, EM: 3120 } });
});

test("a purchase Pitney Bowes rejects with 401 buys nothing, leaves no open attempt, and the next purchase signs in afresh", async () => {
  await sendOrder();
  const boxId = await setUp();
  const signIns = () => pbCalls.filter(c => c.path === "/oauth/token").length;
  const buy = () => call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
  let rejected = false;
  shipmentAnswer = method => {
    if (method !== "POST" || rejected) return undefined;
    rejected = true;
    return Response.json({ errors: [{ errorCode: "1000032", message: "Authentication error occurred." }] }, { status: 401 });
  };
  const first = await buy();
  expect(first).toMatchObject({ status: 503, json: { error: { code: "PITNEY_BOWES_UNAVAILABLE" } } });
  expect(await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM purchases").one().n)).toBe(0);
  const before = signIns();
  const second = await buy();
  expect(second).toMatchObject({ status: 201, json: { label: { tracking: "SANDBOX-TRACKING-A", priceCents: 935 } } });
  expect(signIns()).toBe(before + 1);
  // No lookup and no confirmation step: the rejected POST was never a purchase.
  expect(pbCalls.filter(c => c.path === "/shippingservices/v1/shipments").map(c => c.method)).toEqual(["POST", "POST"]);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toHaveLength(1);
});

test("the confirmed retry does not buy for a superseded address while the carrier lookup is in flight", async () => {
  await sendOrder();
  const boxId = await setUp();
  const buy = (version: number, buyAgain?: string) => call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version, boxId, weightOz: 28, service: "GA", ...(buyAgain ? { buyAgain } : { intent: "buy" }), by: "staff@example.test" },
  });
  const creates = () => pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments");
  const events = () => call("GET", "/v1/labels", { scope: "ship:orders" });
  let started!: () => void;
  const looking = new Promise<void>(resolve => { started = resolve; });
  let reply!: (response: Response) => void;
  const lookup = new Promise<Response>(resolve => { reply = resolve; });
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : undefined;
  expect((await buy(1)).json.error.code).toBe("PITNEY_BOWES_NO_ANSWER");
  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  const first = (await buy(1)).json.error;
  expect(first).toMatchObject({ code: "CHECK_PITNEY_BOWES", retryTransactionId: expect.stringMatching(/^shp[a-z0-9]{22}$/) });
  shipmentAnswer = method => {
    if (method !== "GET") return;
    started();
    return lookup;
  };
  const retry = buy(1, first.retryTransactionId);
  await looking;
  try {
    await sendOrder({ version: 2, shipTo: {
      name: "Demo Shopper", line1: "2 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US",
    } });
  } finally {
    reply(new Response(null, { status: 404 }));
  }
  const stale = await retry;
  expect(stale.status).toBe(409);
  expect(stale.json.error.code).toBe("ORDER_CHANGED");
  expect(creates()).toHaveLength(1);
  expect((await events()).json).toEqual([]);
  expect((await call("GET", "/v1/admin/orders/order%3Aabc")).json.order.labels).toEqual([]);

  shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
  // Refreshing the version in the old form must not refresh its approval.
  expect((await buy(2, first.retryTransactionId)).json.error.code).toBe("LABEL_ATTEMPT_CHANGED");
  const second = (await buy(2)).json.error;
  expect(second).toMatchObject({ code: "CHECK_PITNEY_BOWES", retryTransactionId: expect.stringMatching(/^shp[a-z0-9]{22}$/) });
  expect(second.retryTransactionId).not.toBe(first.retryTransactionId);
  expect((await buy(2, first.retryTransactionId)).json.error.code).toBe("LABEL_ATTEMPT_CHANGED");
  expect(creates()).toHaveLength(1);
  expect((await buy(2, second.retryTransactionId)).status).toBe(201);
  expect(creates()).toHaveLength(2);
  expect(creates()[1]!.body).toMatchObject({ toAddress: { addressLines: ["2 Example Way"] } });
  expect((await events()).json).toMatchObject([{ orderId: "order:abc", version: 2, tracking: "SANDBOX-TRACKING-A" }]);
});

test.each([[400, false], [400, true], [504, false], [504, true]] as const)(
  "overlapping retries use one lookup and start one replacement (carrier HTTP %i, second checked: %s)", async (status, checked) => {
  await sendOrder();
  const boxId = await setUp();
  const buy = (extra: { intent?: string; buyAgain?: string | boolean; retryTransactionId?: string } = {}) => call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "GA", by: "staff@example.test", ...extra },
  });
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : new Response(null, { status: 404 });
  expect((await buy({ intent: "buy" })).json.error.code).toBe("PITNEY_BOWES_NO_ANSWER");
  const prompt = (await buy()).json.error; // An old unchecked submission can still look up the current attempt.
  expect(prompt.code).toBe("CHECK_PITNEY_BOWES");
  const retryTransactionId: string = prompt.retryTransactionId;

  const entered = barrier(), reply = barrier();
  let lookups = 0;
  shipmentAnswer = async method => {
    if (method === "POST") return new Response(null, { status });
    lookups++;
    entered.resolve();
    await reply.promise;
    return new Response(null, { status: 404 });
  };
  const first = buy({ buyAgain: retryTransactionId });
  await entered.promise;
  try {
    const duplicate = await buy(checked ? { buyAgain: retryTransactionId } : { retryTransactionId });
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.error).toMatchObject({ code: "LABEL_IN_PROGRESS", message: expect.stringContaining("already checking") });
    expect(duplicate.json.error.retryTransactionId).toBeUndefined();
  } finally { reply.resolve(); }
  const attempted = await first;
  expect(attempted.status).toBe(status === 400 ? 422 : 502);
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toHaveLength(2);
  // Another copy of the original confirmation only reaches Ship after the replacement ended.
  for (const stale of [{ buyAgain: retryTransactionId }, { retryTransactionId }, { buyAgain: true }]) {
    expect((await buy(stale)).json.error.code).toBe("LABEL_ATTEMPT_CHANGED");
  }
  expect(lookups).toBe(1);
  const creates = () => pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments");
  expect(creates()).toHaveLength(2);
  if (status === 504) {
    shipmentAnswer = method => method === "GET" ? new Response(null, { status: 404 }) : undefined;
    const fresh = (await buy()).json.error;
    expect(fresh).toMatchObject({ code: "CHECK_PITNEY_BOWES", retryTransactionId: expect.stringMatching(/^shp[a-z0-9]{22}$/) });
    expect(fresh.retryTransactionId).not.toBe(retryTransactionId);
    expect((await buy({ buyAgain: fresh.retryTransactionId })).status).toBe(201);
    expect(creates()).toHaveLength(3);
  } else {
    // Actual old JSON: no buyAgain property, no retry ID. A refused replacement
    // left no purchase or label to distinguish this from a brand-new form.
    const legacy = await buy();
    expect(legacy).toMatchObject({ status: 409, json: { error: { code: "LABEL_FORM_EXPIRED" } } });
    expect(creates()).toHaveLength(2);
    expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  }
});

test("a pending carrier lookup that finds the original prevents a concurrent replacement", async () => {
  await sendOrder();
  const boxId = await setUp();
  const buy = (extra: Record<string, string> = {}) => call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "GA", by: "staff@example.test", ...extra },
  });
  shipmentAnswer = method => method === "POST" ? new Response(null, { status: 504 }) : new Response(null, { status: 404 });
  expect((await buy({ intent: "buy" })).status).toBe(502);
  const { retryTransactionId } = (await buy()).json.error;
  const entered = barrier(), release = barrier();
  let lookups = 0;
  shipmentAnswer = async method => {
    if (method !== "GET") return new Response(null, { status: 400 });
    if (++lookups > 1) return new Response(null, { status: 404 });
    entered.resolve();
    await release.promise;
    return Response.json({ shipmentId: "ORIGINAL", parcelTrackingNumber: "ORIGINAL-TRACKING",
      rates: [{ carrier: "USPS", serviceId: "UGA", parcelType: "PKG", totalCarrierCharge: 5.1 }],
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }] });
  };
  const checking = buy({ retryTransactionId });
  await entered.promise;
  try {
    expect((await buy({ buyAgain: retryTransactionId })).json.error.code).toBe("LABEL_IN_PROGRESS");
  } finally { release.resolve(); }
  const first = await checking;
  expect(first).toMatchObject({ status: 201, json: { label: { tracking: "ORIGINAL-TRACKING" } } });
  expect(lookups).toBe(1);
  expect(pbCalls.filter(c => c.method === "POST" && c.path === "/shippingservices/v1/shipments")).toHaveLength(1);
  const events = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(events.json).toMatchObject([{ tracking: "ORIGINAL-TRACKING" }]);
  expect(events.json).toHaveLength(1);
});

test("an open carrier purchase is not looked up while its handler is still running, even after the recovery window", async () => {
  await sendOrder();
  const boxId = await setUp();
  const buy = (extra: Record<string, string> = {}) => call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "GA", by: "staff@example.test", ...extra },
  });
  const entered = barrier(), release = barrier();
  shipmentAnswer = async method => {
    if (method === "GET") return new Response(null, { status: 404 });
    entered.resolve();
    await release.promise;
    return new Response(null, { status: 504 });
  };
  const pending = buy({ intent: "buy" });
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("expected a carrier purchase"); })]);
    // Age the record without advancing timers or stopping the live handler.
    await runInDurableObject(shipStore(), (_store, state) => {
      state.storage.sql.exec("UPDATE purchases SET created_at = ?", Date.now() - 61_000);
    });
    expect(await buy()).toMatchObject({ status: 409, json: { error: { code: "LABEL_IN_PROGRESS" } } });
    expect(pbCalls.filter(c => c.path === "/shippingservices/v1/shipments").map(c => c.method)).toEqual(["POST"]);
  } finally { release.resolve(); await pending; }
  // As soon as the handler releases its attempt, normal recovery is possible.
  expect((await buy()).json.error.code).toBe("CHECK_PITNEY_BOWES");
  expect(pbCalls.filter(c => c.path === "/shippingservices/v1/shipments").map(c => c.method)).toEqual(["POST", "GET"]);
});

test("an explicitly invalid or unbound retry never becomes a fresh label purchase", async () => {
  await sendOrder();
  const boxId = await setUp();
  const buy = (extra: Record<string, unknown>) => call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "GA", by: "staff@example.test", ...extra },
  });
  for (const retryTransactionId of ["", "not a purchase", null, false, 123]) {
    const refused = await buy({ retryTransactionId });
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe("INVALID_INPUT");
  }
  expect((await buy({ buyAgain: false })).json.error.code).toBe("LABEL_ATTEMPT_CHANGED");
  expect((await buy({ kind: "practice", retryTransactionId: `shp${"a".repeat(22)}` })).json.error.code).toBe("LABEL_ATTEMPT_CHANGED");
  expect(pbCalls).toHaveLength(0);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  expect((await buy({ intent: "buy" })).status).toBe(201);
});

test("orders, labels and settings stored before item options keep working, and options sent later come through the real routes (commerce#264)", async () => {
  // A store as it stands before this change: an order without options, a bought label, ship-from and a box.
  await sendOrder();
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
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
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  // Commerce marks the order Completed at the next version and sends that version to Ship, as it does on every sync.
  await sendOrder({ version: 2, status: "completed", completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-A" } });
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
  return { status: response.status, json: await response.json() as { open: string | null } };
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
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };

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

test("a proving Pitney Bowes refusal (void window passed) returns the label to bought and its tracking still reaches Commerce", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);

  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  const refused = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(refused.status).toBe(422);
  expect(refused.json.error.code).toBe("PITNEY_BOWES_REFUSED");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "bought" });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("bought");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([expect.objectContaining({ tracking: "SANDBOX-TRACKING-A" })]);
});

test("while a cancel DELETE is in flight, cancel_pending is already persisted so concurrent Commerce polls and print links withhold tracking and PDF", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);
  const labelId = bought.json.label.labelId as string;

  let enteredDelete: () => void = () => {};
  let releaseDelete: () => void = () => {};
  const deleteStarted = new Promise<void>(resolve => { enteredDelete = resolve; });
  const deleteGate = new Promise<void>(resolve => { releaseDelete = resolve; });
  pbCancel = async () => {
    enteredDelete();
    await deleteGate;
    return Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
  };

  const cancelPromise = call("POST", `/v1/admin/labels/${labelId}/cancel`);
  await deleteStarted;

  // Mid-DELETE (even before PB answers, or if the Worker restarts right here):
  // SQLite already holds cancel_pending, Commerce gets nothing, print-link refuses, and re-buy is blocked.
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  const printRefused = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(printRefused.status).toBe(503);
  expect(printRefused.json.error.code).toBe("CANCEL_UNCERTAIN");
  const rebuyRefused = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(rebuyRefused.status).toBe(409);
  expect(rebuyRefused.json.error.code).toBe("CANCEL_UNCERTAIN");

  releaseDelete();
  const completed = await cancelPromise;
  expect(completed.status).toBe(200);
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled", refund: "INITIATED" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
});

test("a lost cancel reply (503) holds the label as cancel_pending, suppresses its tracking from Commerce, and a retry that confirms the cancel retires it for good", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);

  // Pitney Bowes may have voided the label, but Ship got no confirmed answer.
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  const uncertain = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(uncertain.status).toBe(503);
  expect(uncertain.json.error.code).toBe("CANCEL_UNCERTAIN");
  expect(uncertain.json.error.message).not.toMatch(/not cancelled/);
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("cancel_pending");
  expect((await call("GET", "/v1/admin/orders/order%3Aabc")).json.order.label.status).toBe("cancel_pending");
  // Commerce never receives the possibly voided tracking while the cancel is unresolved.
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  // And the merchant cannot buy a replacement until the cancel is resolved.
  const blocked = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(blocked.status).toBe(409);
  expect(blocked.json.error.code).toBe("CANCEL_UNCERTAIN");

  // A second lost reply stays unresolved, still suppressed.
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  // The merchant retries; Pitney Bowes now confirms the cancel.
  pbCancel = null;
  const retried = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(retried.json).toEqual({ labelId: bought.json.label.labelId, refund: "INITIATED" });
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled", refund: "INITIATED" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  // A replacement label is the only tracking Commerce ever sees.
  const second = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { ...form, kind: "practice" } });
  expect(second.status).toBe(201);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ tracking: second.json.label.tracking }),
  ]);
});

test("a cancel_pending check that Pitney Bowes refuses without showing the label is still live stays pending and keeps tracking suppressed", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);

  pbCancel = () => { throw new TypeError("fetch failed"); };
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  // "Can no longer be voided" does not show the shipment is still live, so the lost cancel may have succeeded.
  pbCancel = () => Response.json({ errors: [{ message: "This label can no longer be voided." }] }, { status: 422 });
  const refused = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(refused.status).toBe(503);
  expect(refused.json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("cancel_pending");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
});

test("HTTP 401, HTTP 403, and ambiguous 400 replies keep the label cancel_pending and its tracking suppressed", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);
  const labelId = bought.json.label.labelId as string;

  // Once cancel_pending is persisted before calling Pitney Bowes, HTTP 401/403 and ambiguous 400
  // messages (including already-used and generic request time limit errors) never prove the label
  // is still valid and never classify it as cancelled; cancel_pending and tracking suppression stay put.
  for (const [label, reply] of [
    ["401 auth", () => Response.json({ errors: [{ errorCode: "1000032", message: "Authentication error occurred." }] }, { status: 401 })],
    ["403 auth", () => Response.json({ errors: [{ errorCode: "1000033", message: "Unauthorized API Access for given credentials." }] }, { status: 403 })],
    ["400 already used", () => Response.json({ errors: [{ message: "Cannot void a shipment already used" }] }, { status: 400 })],
    ["400 request time limit", () => Response.json({ errors: [{ message: "Request time limit has passed" }] }, { status: 400 })],
    ["422 generic", () => Response.json({ errors: [{ message: "This label can no longer be voided." }] }, { status: 422 })],
  ] as const) {
    pbCancel = reply;
    const checked = await call("POST", `/v1/admin/labels/${labelId}/cancel`);
    expect(checked.status, label).toBe(503);
    expect(checked.json.error.code, label).toBe("CANCEL_UNCERTAIN");
    expect((await shipStore().orderSummary("order:abc"))!.labels[0], label).toMatchObject({ status: "cancel_pending" });
    expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus, label).toBe("cancel_pending");
    expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json, label).toEqual([]);
  }
});

test("an order advancing from v1 to v2 keeps an unresolved v1 bought or cancel_pending label visible in admin and blocks a second buy until cancelled", async () => {
  await sendOrder({ version: 1 });
  const boxId = await setUp();
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(bought.status).toBe(201);
  const v1LabelId = bought.json.label.labelId as string;

  // Commerce advances the still-processing order to v2 (e.g. updated item weight or address edit).
  await sendOrder({ version: 2, status: "processing" });

  // The v1 bought label MUST still surface on the v2 admin order view and list, and block buying a v2 label.
  const shownBought = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(shownBought.json.order).toMatchObject({ version: 2, status: "processing", label: { labelId: v1LabelId, version: 1, status: "bought" } });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0]).toMatchObject({ version: 2, labelStatus: "bought" });
  const v2BuyWhileBought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 2, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(v2BuyWhileBought.status).toBe(409);
  expect(v2BuyWhileBought.json.error.code).toBe("ALREADY_LABELED");
  const v2QuoteWhileBought = await call("POST", "/v1/admin/orders/order%3Aabc/prices", {
    body: { version: 2, boxId, weightOz: 28 },
  });
  expect(v2QuoteWhileBought.status).toBe(409);
  expect(v2QuoteWhileBought.json.error.code).toBe("ALREADY_LABELED");

  // Cancelling the v1 label with a lost PB reply puts it into cancel_pending; v2 MUST still surface it and block a second buy.
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", `/v1/admin/labels/${v1LabelId}/cancel`)).json.error.code).toBe("CANCEL_UNCERTAIN");
  const shownPending = await call("GET", "/v1/admin/orders/order%3Aabc");
  expect(shownPending.json.order).toMatchObject({ version: 2, status: "processing", label: { labelId: v1LabelId, version: 1, status: "cancel_pending" } });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0]).toMatchObject({ version: 2, labelStatus: "cancel_pending" });
  const v2BuyWhilePending = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 2, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(v2BuyWhilePending.status).toBe(409);
  expect(v2BuyWhilePending.json.error.code).toBe("CANCEL_UNCERTAIN");

  // Once the v1 cancellation is confirmed, v2 clears and allows buying a fresh label.
  pbCancel = null;
  expect((await call("POST", `/v1/admin/labels/${v1LabelId}/cancel`)).status).toBe(200);
  expect((await call("GET", "/v1/admin/orders/order%3Aabc")).json.order).toMatchObject({ version: 2, label: null });
  const v2BuyAfterCancel = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 2, boxId, weightOz: 28, service: "GA", kind: "practice", by: "staff@example.test" },
  });
  expect(v2BuyAfterCancel.status).toBe(201);
  expect(v2BuyAfterCancel.json.label).toMatchObject({ version: 2, status: "bought" });
});

test("cancelling and repurchasing with the same tracking delivers the real replacement, while synthetic replays of cancelled or cancel_pending tracking stay suppressed across versions", async () => {
  await sendOrder({ version: 1 });
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };

  const first = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(first.status).toBe(201);
  expect(first.json.label.tracking).toBe("SANDBOX-TRACKING-A");
  // Cancelling first suppresses any synthetic recordLabel replay of that voided tracking (same version or v2),
  // stores post-cancel replays already retired (zero unacked backlog), and does NOT retire another carrier's tracking.
  await shipStore().recordLabel({ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-A" });
  const upsOtherCarrier = await shipStore().recordLabel({ orderId: "order:abc", version: 2, carrier: "UPS", tracking: "SANDBOX-TRACKING-A" });
  expect((await call("POST", `/v1/admin/labels/${first.json.label.labelId}/cancel`)).status).toBe(200);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: upsOtherCarrier.eventId, carrier: "UPS", tracking: "SANDBOX-TRACKING-A" }),
  ]);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: upsOtherCarrier.eventId } })).status).toBe(200);
  const postCancelReplay = await shipStore().recordLabel({ orderId: "order:abc", version: 2, carrier: "USPS ", tracking: "SANDBOX-TRACKING-A" });
  expect(postCancelReplay.carrier).toBe("USPS");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    const row = state.storage.sql.exec<{ acked_at: string | null; retired: number }>(
      "SELECT acked_at, retired FROM label_events WHERE event_id = ?", postCancelReplay.eventId).one();
    expect(row.acked_at).toBe("retired");
    expect(row.retired).toBe(1);
    // Even a raw untrimmed "USPS " row inserted directly stays suppressed by normalized carrier/tracking.
    state.storage.sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_raw_untrimmed', 'order:abc', 2, 'USPS ', 'SANDBOX-TRACKING-A', '2026-10-19T22:00:00.000Z', 'record_raw_1')");
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  // A synthetic recordLabel for an unrelated fresh tracking number is still delivered.
  const unrelated = await shipStore().recordLabel({ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "FRESH-INDEPENDENT-1" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: unrelated.eventId, tracking: "FRESH-INDEPENDENT-1" }),
  ]);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: unrelated.eventId } })).status).toBe(200);

  // A real replacement buy on the same version with a new shipmentId delivers ONLY its own bound event (not revived replays).
  pbShipmentId = "SANDBOX-SHIPMENT-B";
  const second = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(second.status).toBe(201);
  expect(second.json.label.tracking).toBe("SANDBOX-TRACKING-A");
  expect(second.json.label.labelId).not.toBe(first.json.label.labelId);
  const events = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ orderId: "order:abc", version: 1, tracking: "SANDBOX-TRACKING-A" });

  // R14-7: after cancelled v1 first is replaced by v2 second, a late v1 recordLabel replay is auto-retired and suppressed!
  await sendOrder({ version: 2, status: "processing" });
  expect((await call("POST", `/v1/admin/labels/${second.json.label.labelId}/cancel`)).status).toBe(200);
  pbShipmentId = "SANDBOX-SHIPMENT-C";
  const thirdV2 = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 2, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(thirdV2.status).toBe(201);
  const thirdEvents = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(thirdEvents).toHaveLength(1);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: thirdEvents[0].eventId } })).status).toBe(200);
  const lateV1Replay = await shipStore().recordLabel({ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-A" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = ?", lateV1Replay.eventId).one().retired).toBe(1);
  });

  // R14-1, R14-2, R15-2, R15-4: unbound v2 replacement B (cancel_pending, reusing cancelled v1 A's tracking) keeps its v2 recordLabel
  // unretired (and even un-retires a previously retired polled-unacked record_* event when 1070001 restores B to bought!),
  // confirming v1 A while v2 B is cancel_pending never retires v2 B's events, AND completing the order after ACKing B's record_*
  // event attributes B as the primary label!
  await sendOrder({ orderId: "order:unbound-pend", number: 1031, version: 2 });
  const boxJson = JSON.stringify({ boxId, name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_up_v1', 'order:unbound-pend', 1, 1, 'PM', ?, 28, 'USPS', 'REUSED-UP', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-UP-1')`, boxJson);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_up_v2', 'order:unbound-pend', 2, 1, 'PM', ?, 28, 'USPS', 'REUSED-UP', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-UP-2')`, boxJson);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired, polled_at) VALUES ('lbl_up_v2_pre_ret', 'order:unbound-pend', 2, 'USPS', 'REUSED-UP', '2026-10-19T22:06:00.000Z', NULL, 'record_up_pre', 1, '2026-10-19T22:06:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired, polled_at) VALUES ('lbl_up_v2_late_ack', 'order:unbound-pend', 2, 'USPS', 'REUSED-UP', '2026-10-19T22:06:00.000Z', NULL, 'record_up_late', 1, '2026-10-19T22:06:00.000Z')");
  });
  // Confirm v1 A while v2 B is cancel_pending, then add a fresh v2 recordLabel strictly after v1's cancel ms.
  pbCancel = null;
  expect((await call("POST", "/v1/admin/labels/label_up_v1/cancel")).status).toBe(200);
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE labels SET cancelled_at = '2026-10-19T22:07:00.000Z' WHERE label_id = 'label_up_v1'");
  });
  const freshV2WhilePend = await shipStore().recordLabel({ orderId: "order:unbound-pend", version: 2, carrier: "USPS", tracking: "REUSED-UP" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  // R17-6: late ACK for a polled, retired record_* writes acked_at (because retirement left acked_at NULL),
  // so 1070001 restore NEVER clears acked_at or re-delivers that already-acknowledged event ID!
  // (Created at 22:06:00 <= v1 cancel at `now`, so it only suppresses itself, leaving the other unacked IDs deliverable.)
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_up_v2_late_ack" } })).status).toBe(200);
  // 1070001 restores v2 B to bought: the pre-retired polled-unacked record_* event and the fresh v2 event
  // become deliverable, while the late-ACKed event stays acknowledged and is NEVER re-delivered!
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_up_v2/cancel")).status).toBe(422);
  const restoredUp = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(restoredUp.some((e: { eventId: string }) => e.eventId === "lbl_up_v2_pre_ret")).toBe(true);
  expect(restoredUp.some((e: { eventId: string }) => e.eventId === freshV2WhilePend.eventId)).toBe(true);
  expect(restoredUp.some((e: { eventId: string }) => e.eventId === "lbl_up_v2_late_ack")).toBe(false);
  await runInDurableObject(shipStore(), async (_, state) => {
    const lateRow = state.storage.sql.exec<{ acked_at: string | null; retired: number }>(
      "SELECT acked_at, retired FROM label_events WHERE event_id = 'lbl_up_v2_late_ack'").one();
    expect(typeof lateRow.acked_at).toBe("string");
    expect(lateRow.retired).toBe(1);
  });
  for (const ev of restoredUp) {
    expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: ev.eventId } })).status).toBe(200);
  }
  await sendOrder({
    orderId: "order:unbound-pend", number: 1031, version: 3, status: "completed",
    completed: { at: new Date(Date.now() + 5000).toISOString(), carrier: "USPS", tracking: "REUSED-UP" },
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aunbound-pend")).json.order.label).toMatchObject({ labelId: "label_up_v2", status: "bought" });
  // R12-2: a v2 recordLabel arriving while v1 is ONLY cancel_pending (never cancelled) stays unretired,
  // is held back while cancel_pending, and IS delivered once 1070001 restores v1 to bought.
  await sendOrder({ orderId: "order:pending-rec", number: 1024, version: 1 });
  pbShipmentId = "SANDBOX-SHIPMENT-PENDREC";
  const pendBuy = await call("POST", "/v1/admin/orders/order%3Apending-rec/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(pendBuy.status).toBe(201);
  // Acknowledge pendBuy's own event so only the v2 recordLabel remains unacked.
  const pendInitial = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(pendInitial).toHaveLength(1);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: pendInitial[0].eventId } })).status).toBe(200);
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", `/v1/admin/labels/${pendBuy.json.label.labelId}/cancel`)).status).toBe(503);
  const v2WhilePending = await shipStore().recordLabel({ orderId: "order:pending-rec", version: 2, carrier: "USPS", tracking: pendBuy.json.label.tracking });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", `/v1/admin/labels/${pendBuy.json.label.labelId}/cancel`)).status).toBe(422);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: v2WhilePending.eventId, orderId: "order:pending-rec", version: 2 }),
  ]);
});

test("legacy NULL-id label events fail closed on cancel_pending or cancelled tracking while unrelated NULL-id events and bound replacements remain pollable", async () => {
  await sendOrder({ version: 1 });
  await sendOrder({ orderId: "order:def", number: 1002, version: 1 });
  const boxId = await setUp();
  const box = JSON.stringify({ boxId, name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const t1 = "2026-10-19T22:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // Two identical-timestamp unacked NULL-id events on the same (order_id, tracking) as a legacy label.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_legacy_dup', 'order:abc', 1, 1, 'PM', ?, 28, 'USPS', 'SANDBOX-TRACKING-A', x'', 'bought', 'staff@example.test', ?, 935, 'SHIP-LEG-1')`, box, t1);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_leg_1', 'order:abc', 1, 'USPS', 'SANDBOX-TRACKING-A', ?)", t1);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_leg_2', 'order:abc', 1, 'USPS', 'SANDBOX-TRACKING-A', ?)", t1);
    // Unrelated NULL-id event on another order stays pollable.
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_leg_other', 'order:def', 1, 'USPS', 'OTHER-TRACKING', ?)", t1);
  });

  // While cancel_pending, ALL NULL-id rows on ('order:abc', 'SANDBOX-TRACKING-A') are suppressed fail-closed.
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", "/v1/admin/labels/label_legacy_dup/cancel")).status).toBe(503);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: "lbl_leg_other", orderId: "order:def", tracking: "OTHER-TRACKING" }),
  ]);

  // Once cancelled, both NULL-id rows on the voided tracking are retired; only the unrelated event remains.
  pbCancel = null;
  expect((await call("POST", "/v1/admin/labels/label_legacy_dup/cancel")).status).toBe(200);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: "lbl_leg_other", orderId: "order:def", tracking: "OTHER-TRACKING" }),
  ]);

  // Buying a replacement reusing SANDBOX-TRACKING-A delivers ONLY its own bound event.
  pbShipmentId = "SANDBOX-SHIPMENT-REUSE";
  const replacement = await call("POST", "/v1/admin/orders/order%3Aabc/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(replacement.status).toBe(201);
  const pollable = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(pollable).toHaveLength(2);
  expect(pollable.filter((e: { orderId: string }) => e.orderId === "order:abc")).toEqual([
    expect.objectContaining({ orderId: "order:abc", tracking: "SANDBOX-TRACKING-A" }),
  ]);

  // Verify zero new indexes are added to origin/main's label_events or labels tables (only
  // label_events_waiting and labels_by_order exist on them), all sidecar tables use index seeks,
  // and listOrders skips delivery-history queries on processing orders.
  await runInDurableObject(shipStore(), async (_, state) => {
    const eventIndexes = state.storage.sql.exec<{ name: string }>("PRAGMA index_list('label_events')").toArray().map(row => row.name);
    expect(eventIndexes.filter(name => !name.startsWith("sqlite_autoindex_"))).toEqual(["label_events_waiting"]);
    const labelIndexes = state.storage.sql.exec<{ name: string }>("PRAGMA index_list('labels')").toArray().map(row => row.name);
    expect(labelIndexes.filter(name => !name.startsWith("sqlite_autoindex_"))).toEqual(["labels_by_order"]);
    const deliverablePlan = state.storage.sql.exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT seq, event_id FROM label_events INDEXED BY label_events_waiting WHERE acked_at IS NULL ORDER BY seq").toArray().map(r => r.detail).join(" | ");
    expect(deliverablePlan).toContain("USING INDEX label_events_waiting");
    const backfillPlan = state.storage.sql.exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT seq, event_id FROM label_events INDEXED BY label_events_waiting WHERE acked_at IS NULL AND seq > 0 AND seq <= 100 ORDER BY seq ASC LIMIT 51").toArray().map(r => r.detail).join(" | ");
    expect(backfillPlan).toContain("USING INDEX label_events_waiting");
    const orderEventPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT e.label_id FROM order_event_index idx JOIN label_events e ON e.seq = idx.seq
        WHERE idx.order_id = 'order:abc' ORDER BY idx.seq ASC`).toArray().map(r => r.detail).join(" | ");
    expect(orderEventPlan).toContain("USING COVERING INDEX sqlite_autoindex_order_event_index_1");
    const boundPlan = state.storage.sql.exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT event_id, acked FROM bound_label_events WHERE label_id = 'lbl_1' LIMIT 1").toArray().map(r => r.detail).join(" | ");
    expect(boundPlan).toContain("USING INDEX sqlite_autoindex_bound_label_events_1");
    const ackedPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT 1 AS n FROM unbound_acked_events
        WHERE order_id = 'order:abc' AND version = 1 AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'
          AND created_at >= '2026-10-19T22:00:00.000Z' LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(ackedPlan).toContain("USING COVERING INDEX unbound_acked_events_lookup");
    const pendingUnboundPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT 1 AS n FROM pending_unbound_events
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'
          AND version = 1 AND is_null = 1 AND created_at >= '2026-10-19T22:00:00.000Z' LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(pendingUnboundPlan).toContain("USING COVERING INDEX pending_unbound_by_track");
    const trackLabelPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT label_id, created_at FROM track_labels
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'
          AND status = 'bought' AND version = 1 ORDER BY created_at ASC LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(trackLabelPlan).toContain("USING INDEX track_labels_lookup");
    const cancelEndPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT 1 AS n FROM track_labels INDEXED BY track_labels_cancelled_end
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'
          AND status = 'cancelled' AND cancelled_at >= '2026-10-19T22:00:00.000Z' AND created_at <= '2026-10-19T22:00:00.000Z' LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(cancelEndPlan).toContain("USING COVERING INDEX track_labels_cancelled_end");
    const verCancelEndPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT 1 AS n FROM track_labels INDEXED BY track_labels_ver_cancelled_end
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'
          AND status = 'cancelled' AND version = 1 AND cancelled_at >= '2026-10-19T22:00:00.000Z' AND created_at <= '2026-10-19T22:00:00.000Z' LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(verCancelEndPlan).toContain("USING COVERING INDEX track_labels_ver_cancelled_end");
    const trackSpanPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT end_at FROM track_cancelled_spans
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A' AND start_at <= '2026-10-19T22:00:00.000Z'
        ORDER BY start_at DESC LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(trackSpanPlan).toContain("USING PRIMARY KEY");
    expect(trackSpanPlan).not.toContain("TEMP B-TREE");
    const verSpanPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT end_at FROM ver_cancelled_spans
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A' AND version = 1 AND start_at <= '2026-10-19T22:00:00.000Z'
        ORDER BY start_at DESC LIMIT 1`).toArray().map(r => r.detail).join(" | ");
    expect(verSpanPlan).toContain("USING PRIMARY KEY");
    expect(verSpanPlan).not.toContain("TEMP B-TREE");
    const retiredUnboundPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT r.event_id FROM retired_unbound_events r
        WHERE r.order_id = 'order:abc' AND r.version = 1 AND r.carrier = 'USPS' AND r.tracking = 'SANDBOX-TRACKING-A' ORDER BY r.seq ASC`).toArray().map(r => r.detail).join(" | ");
    expect(retiredUnboundPlan).toContain("USING INDEX retired_unbound_by_track");
    const boundDeliverablePlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT e.event_id FROM bound_label_events b INDEXED BY bound_label_events_deliverable
        JOIN label_events e ON e.event_id = b.event_id
        WHERE b.deliverable = 1 ORDER BY b.seq ASC LIMIT 100`).toArray().map(r => r.detail).join(" | ");
    expect(boundDeliverablePlan).toContain("USING INDEX bound_label_events_deliverable");
    expect(boundDeliverablePlan).not.toContain("TEMP B-TREE");
    const holdLookupPlan = state.storage.sql.exec<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT seq FROM pending_unbound_events
        WHERE order_id = 'order:abc' AND carrier = 'USPS' AND tracking = 'SANDBOX-TRACKING-A'`).toArray().map(r => r.detail).join(" | ");
    expect(holdLookupPlan).toContain("USING COVERING INDEX pending_unbound_by_track");
    const holdUpdatePlan = state.storage.sql.exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN UPDATE label_events SET held = 1, acked_at = 'held' WHERE seq = 1 AND retired = 0 AND acked_at IS NULL").toArray().map(r => r.detail).join(" | ");
    expect(holdUpdatePlan).toContain("INTEGER PRIMARY KEY");
    expect(holdUpdatePlan).not.toContain("label_events_waiting");
    const releaseUpdatePlan = state.storage.sql.exec<{ detail: string }>(
      "EXPLAIN QUERY PLAN UPDATE label_events SET held = 0, acked_at = NULL WHERE seq = 1 AND retired = 0 AND acked_at = 'held'").toArray().map(r => r.detail).join(" | ");
    expect(releaseUpdatePlan).toContain("INTEGER PRIMARY KEY");
    expect(releaseUpdatePlan).not.toContain("label_events_waiting");
  });
  const summaries = await shipStore().listOrders();
  expect(summaries.every(s => s.order.status === "processing" && s.labelDeliveredAt === undefined)).toBe(true);

  // R9-3, R9-4, R10-1, R11-2: genuine pre-upgrade v2 replacement (label_id IS NULL) delivers ONCE (a second NULL-id replay is suppressed);
  // bogus NULL-id v2 or post-cancel same-version replays WITHOUT a live unbound bought label stay suppressed;
  // retired = 1 unacked rows are never returned or marked polled.
  await sendOrder({ orderId: "order:v2leg", number: 1015, version: 2 });
  await sendOrder({ orderId: "order:v2replay", number: 1018, version: 2 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_v1_cancelled', 'order:v2leg', 1, 1, 'PM', ?, 28, 'USPS', 'REUSED-V2', x'', 'cancelled', 'staff@example.test', '2026-10-19T21:58:00.000Z', '2026-10-19T21:59:00.000Z', 935, 'SHIP-V1C')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_v2_bought', 'order:v2leg', 2, 1, 'PM', ?, 28, 'USPS', 'REUSED-V2', x'', 'bought', 'staff@example.test', ?, 935, 'SHIP-V2B')`, box, t1);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_v2_leg', 'order:v2leg', 2, 'USPS', 'REUSED-V2', ?)", t1);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_v2_leg_dup', 'order:v2leg', 2, 'USPS', 'REUSED-V2', '2026-10-19T22:01:00.000Z')");
    // Cancelled v1 label with NO live v2 label: neither a v2 NULL-id replay nor a post-cancel v1 NULL-id replay may leak.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_v1_only_cancelled', 'order:v2replay', 1, 1, 'PM', ?, 28, 'USPS', 'VOIDED-REPLAY', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-V1R')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_null_v2_replay', 'order:v2replay', 2, 'USPS', 'VOIDED-REPLAY', '2026-10-19T22:02:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_null_v1_postcancel', 'order:v2replay', 1, 'USPS', 'VOIDED-REPLAY', '2026-10-19T22:02:00.000Z')");
    // R13-4: Unicode NBSP whitespace ("USPS\u00A0") on a legacy NULL-ID event must still match cancelled "USPS" and stay suppressed!
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_null_nbsp', 'order:v2replay', 1, 'USPS\u00A0', 'VOIDED-REPLAY', '2026-10-19T22:02:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, retired) VALUES ('lbl_retired_unacked', 'order:def', 1, 'USPS', 'RETIRED-UNACKED', ?, 1)", t1);
  });
  const withLegacyV2 = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_v2_leg")).toBe(true);
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_v2_leg_dup")).toBe(false);
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_null_v2_replay")).toBe(false);
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_null_v1_postcancel")).toBe(false);
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_null_nbsp")).toBe(false);
  expect(withLegacyV2.some((e: { eventId: string }) => e.eventId === "lbl_retired_unacked")).toBe(false);
  await runInDurableObject(shipStore(), async (_, state) => {
    const suppressed = state.storage.sql.exec<{ event_id: string; polled_at: string | null; retired: number; acked_at: string | null }>(
      "SELECT event_id, polled_at, retired, acked_at FROM label_events WHERE event_id IN ('lbl_retired_unacked', 'lbl_v2_leg_dup', 'lbl_null_v2_replay', 'lbl_null_v1_postcancel', 'lbl_null_nbsp') ORDER BY event_id").toArray();
    expect(suppressed.every(r => r.polled_at === null && r.retired === 1 && r.acked_at === "retired")).toBe(true);
  });

  // R12-5, R13-2, R14-3, R17-1:
  // 1) Same-ms unbound replacement with earlier polled+acked replay at c.cancelled_at STILL delivers B's genuine event (same-version, v1->v2 with ACK at T+1ms, AND two ACKed replays at T!).
  // 2) Pre-upgrade ACK of B strictly after c.cancelled_at (created_at > cancelled_at) suppresses later duplicates and synthetic replays.
  await sendOrder({ orderId: "order:samems", number: 1025, version: 1 });
  await sendOrder({ orderId: "order:samems-v2", number: 1032, version: 2 });
  await sendOrder({ orderId: "order:samems-two-replays", number: 1033, version: 2 });
  await sendOrder({ orderId: "order:preupg-ack", number: 1029, version: 1 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_sm_a', 'order:samems', 1, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-TRK', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, acked_at) VALUES ('lbl_sm_old_acked', 'order:samems', 1, 'USPS', 'SAME-MS-TRK', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_sm_b', 'order:samems', 1, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-TRK', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_sm_b_real', 'order:samems', 1, 'USPS', 'SAME-MS-TRK', '2026-10-19T22:01:00.001Z')");

    // R15-1 & R17-1: v1 A cancelled at T, v2 B bought at T, A's v2 replay created & polled at T and ACKed at T+1 ms ->
    // v2 B's genuine event at T+1 ms STILL delivers (never retired by A's T-created replay!),
    // AND completing order:samems-v2 fails closed (null) because v2 replay polled at T also credits v1 A!
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_sm2_a', 'order:samems-v2', 1, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-V2', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM2-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_sm2_a_ack', 'order:samems-v2', 1, 'USPS', 'SAME-MS-V2', '2026-10-19T22:00:00.000Z', '2026-10-19T22:00:30.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, acked_at) VALUES ('lbl_sm2_old', 'order:samems-v2', 2, 'USPS', 'SAME-MS-V2', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.001Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_sm2_b', 'order:samems-v2', 2, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-V2', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM2-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_sm2_b_real', 'order:samems-v2', 2, 'USPS', 'SAME-MS-V2', '2026-10-19T22:01:00.001Z')");

    // R17-1b: Two ACKed replays of A created at T still NEVER retire B's genuine event at T+1 ms!
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_sm2r_a', 'order:samems-two-replays', 1, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-2R', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM2R-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_sm2r_old1', 'order:samems-two-replays', 2, 'USPS', 'SAME-MS-2R', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_sm2r_old2', 'order:samems-two-replays', 2, 'USPS', 'SAME-MS-2R', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_sm2r_b', 'order:samems-two-replays', 2, 1, 'PM', ?, 28, 'USPS', 'SAME-MS-2R', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SM2R-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_sm2r_b_real', 'order:samems-two-replays', 2, 'USPS', 'SAME-MS-2R', '2026-10-19T22:01:00.001Z')");

    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_pa_a', 'order:preupg-ack', 1, 1, 'PM', ?, 28, 'USPS', 'PREUPG-ACK-TRK', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-PA-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_pa_b', 'order:preupg-ack', 1, 1, 'PM', ?, 28, 'USPS', 'PREUPG-ACK-TRK', x'', 'bought', 'staff@example.test', '2026-10-19T22:02:00.000Z', 935, 'SHIP-PA-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_pa_b_acked', 'order:preupg-ack', 1, 'USPS', 'PREUPG-ACK-TRK', '2026-10-19T22:02:00.000Z', '2026-10-19T22:03:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_pa_b_dup', 'order:preupg-ack', 1, 'USPS', 'PREUPG-ACK-TRK', '2026-10-19T22:04:00.000Z')");
  });
  // R15-5: late recordLabel replay for preupg-ack (already ACKed via legacy NULL-id event) is immediately retired!
  const lateSynthAfterLegacyAck = await shipStore().recordLabel({ orderId: "order:preupg-ack", version: 1, carrier: "USPS", tracking: "PREUPG-ACK-TRK" });
  const withSameMs = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(withSameMs.some((e: { eventId: string }) => e.eventId === "lbl_sm_b_real")).toBe(true);
  expect(withSameMs.some((e: { eventId: string }) => e.eventId === "lbl_sm2_b_real")).toBe(true);
  expect(withSameMs.some((e: { eventId: string }) => e.eventId === "lbl_sm2r_b_real")).toBe(true);
  expect(withSameMs.some((e: { eventId: string }) => e.eventId === "lbl_pa_b_dup")).toBe(false);
  expect(withSameMs.some((e: { eventId: string }) => e.eventId === lateSynthAfterLegacyAck.eventId)).toBe(false);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = ?", lateSynthAfterLegacyAck.eventId).one().retired).toBe(1);
  });

  // R14-5 & R15-3: in both lbl_sm_old_acked (same-version) and lbl_sm2_old (v2 replay of v1 A polled at T),
  // completing the order MUST fail closed (label: null), NOT pick B!
  await sendOrder({
    orderId: "order:samems", number: 1025, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "SAME-MS-TRK" },
  });
  await sendOrder({
    orderId: "order:samems-v2", number: 1032, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "SAME-MS-V2" },
  });
  expect((await call("GET", "/v1/admin/orders/order%3Asamems")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Asamems-v2")).json.order.label).toBeNull();

  // Retrying GET /v1/labels before ACK preserves polled_at on all delivered events and issues 0 UPDATEs (dead duplicates were already retired lazily).
  const firstPolled = await runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ event_id: string; polled_at: string | null }>(
      "SELECT event_id, polled_at FROM label_events WHERE acked_at IS NULL AND retired = 0 ORDER BY seq").toArray());
  expect(firstPolled.every(r => typeof r.polled_at === "string")).toBe(true);
  let retryUpdates = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const origExec = state.storage.sql.exec.bind(state.storage.sql);
    state.storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("UPDATE LABEL_EVENTS")) retryUpdates++;
      return origExec(query, ...bindings);
    }) as typeof state.storage.sql.exec;
    try {
      await instance.listLabels();
    } finally {
      state.storage.sql.exec = origExec;
    }
  });
  expect(retryUpdates).toBe(0);
});

test("a completed order enforces completed.at (with or without tracking), fails closed on ambiguous or post-completion polls, matches last-label labelStatus, and ignores legacy cancel retirements", async () => {
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });

  // Case 1: sole matching label has createdAt > completed.at -> must return null (with AND without tracking).
  await sendOrder({ orderId: "order:post", number: 1009, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-SOLE-LATE" } });
  await sendOrder({ orderId: "order:post-notrack", number: 1011, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_sole_late', 'order:post', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-SOLE-LATE', x'', 'bought', 'staff@example.test', '2026-10-19T23:05:00.000Z', 935, 'SHIP-LATE')`, box);
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_notrack_late', 'order:post-notrack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-NOTRACK-LATE', x'', 'bought', 'staff@example.test', '2026-10-19T23:05:00.000Z', 935, 'SHIP-LATE-2')`, box);
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apost")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Apost-notrack")).json.order.label).toBeNull();

  // Case 2: Commerce polls A, A is cancelled, and B reuses tracking BEFORE completed.at -> must select polled A (null), not B!
  await sendOrder({ orderId: "order:polled", number: 1010, version: 1, status: "processing" });
  const boxId = await setUp();
  const labelA = await call("POST", "/v1/admin/orders/order%3Apolled/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(labelA.status).toBe(201);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toHaveLength(1);
  expect((await call("POST", `/v1/admin/labels/${labelA.json.label.labelId}/cancel`)).status).toBe(200);
  pbShipmentId = "SANDBOX-SHIPMENT-B2";
  const labelB = await call("POST", "/v1/admin/orders/order%3Apolled/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(labelB.status).toBe(201);
  await sendOrder({
    orderId: "order:polled", number: 1010, version: 2, status: "completed",
    completed: { at: new Date(Date.now() + 5000).toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-A" },
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apolled")).json.order.label).toBeNull();

  // Case 2b (R7/R8 ambiguous double-poll + last-label labelStatus): Commerce polls BOTH cancelled A and same-tracking replacement B before completing -> label: null AND Row.labelStatus: null (not "cancelled", since newest label B is bought)!
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toHaveLength(1);
  await sendOrder({
    orderId: "order:polled", number: 1010, version: 3, status: "completed",
    completed: { at: new Date(Date.now() + 10_000).toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-A" },
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apolled")).json.order.label).toBeNull();
  const polledRow = (await call("GET", "/v1/admin/orders")).json.orders.find((r: { orderId: string }) => r.orderId === "order:polled");
  expect(polledRow).toMatchObject({ status: "completed", labelStatus: null });

  // Case 2c (R8 post-completion poll): cancelled A + bought B both predate completed.at, neither observed before completed.at; polling B AFTER completed.at must NOT flip primary label from null to B!
  await sendOrder({
    orderId: "order:post-poll", number: 1013, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-POST-POLL" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_pp_a', 'order:post-poll', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-POST-POLL', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-PP-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_pp_b', 'order:post-poll', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-POST-POLL', x'', 'bought', 'staff@example.test', '2026-10-19T22:55:00.000Z', 935, 'SHIP-PP-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_pp_b', 'order:post-poll', 1, 'USPS', 'TRACK-POST-POLL', '2026-10-19T22:55:00.000Z', 'label_pp_b', '2026-10-19T23:05:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apost-poll")).json.order.label).toBeNull();
  const postPollRow = (await call("GET", "/v1/admin/orders")).json.orders.find((r: { orderId: string }) => r.orderId === "order:post-poll");
  expect(postPollRow).toMatchObject({ status: "completed", labelStatus: null });

  // Case 3 (R13-5): explicit retired = 1 (unpolled cancel) selects live B, whereas a pre-upgrade
  // acked_at = cancelled_at with retired = 0 (indistinguishable from same-ms Commerce ACK) fails closed (null) when B is also observed!
  await sendOrder({
    orderId: "order:leg-retire", number: 1012, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-LEG-REUSE" },
  });
  await sendOrder({
    orderId: "order:same-ms-ack", number: 1030, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-SAME-MS-ACK" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_leg_retired', 'order:leg-retire', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-LEG-REUSE', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-LR-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired) VALUES ('lbl_lr_1', 'order:leg-retire', 1, 'USPS', 'TRACK-LEG-REUSE', '2026-10-19T22:00:00.000Z', NULL, 'label_leg_retired', 1)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_leg_live_b', 'order:leg-retire', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-LEG-REUSE', x'', 'bought', 'staff@example.test', '2026-10-19T22:55:00.000Z', 935, 'SHIP-LR-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id) VALUES ('lbl_lr_2', 'order:leg-retire', 1, 'USPS', 'TRACK-LEG-REUSE', '2026-10-19T22:55:00.000Z', '2026-10-19T22:59:55.000Z', 'label_leg_live_b')");

    // Pre-upgrade ambiguous ACK at cancelled_at (retired = 0, polled_at = NULL) + polled replacement B -> fail closed (null)!
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_sma_a', 'order:same-ms-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-SAME-MS-ACK', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-SMA-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired) VALUES ('lbl_sma_1', 'order:same-ms-ack', 1, 'USPS', 'TRACK-SAME-MS-ACK', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 0)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_sma_b', 'order:same-ms-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-SAME-MS-ACK', x'', 'bought', 'staff@example.test', '2026-10-19T22:55:00.000Z', 935, 'SHIP-SMA-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, label_id) VALUES ('lbl_sma_2', 'order:same-ms-ack', 1, 'USPS', 'TRACK-SAME-MS-ACK', '2026-10-19T22:55:00.000Z', '2026-10-19T22:59:55.000Z', 'label_sma_b')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aleg-retire")).json.order.label).toMatchObject({ labelId: "label_leg_live_b", status: "bought" });
  expect((await call("GET", "/v1/admin/orders/order%3Asame-ms-ack")).json.order.label).toBeNull();

  // Case 3c (R19-1): Commerce polled A on origin/main (polled_at = NULL, label_id = NULL), this head
  // cancelled A and retired its event (retired = 1, acked_at = NULL), then a late Commerce ACK wrote
  // acked_at. When replacement B reuses tracking and is polled before completion, completion MUST
  // fail closed (null), NOT expose B as sole observed label!
  await sendOrder({
    orderId: "order:r19-late-ack-retired", number: 1039, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R19-LATE" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r19_la', 'order:r19-late-ack-retired', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R19-LATE', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-R19-LA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r19_la', 'order:r19-late-ack-retired', 1, 'USPS', 'TRACK-R19-LATE', '2026-10-19T22:00:00.000Z', '2026-10-19T22:02:00.000Z', 1, NULL)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r19_lb', 'order:r19-late-ack-retired', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R19-LATE', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R19-LB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_r19_lb', 'order:r19-late-ack-retired', 1, 'USPS', 'TRACK-R19-LATE', '2026-10-19T22:05:00.000Z', 'label_r19_lb', '2026-10-19T22:06:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar19-late-ack-retired")).json.order.label).toBeNull();

  // Case 3d (R20-1): Even when that late ACK on a retired pre-upgrade poll (retired = 1, polled_at = NULL)
  // arrives AFTER completed.at, observation uses created_at so completed.at does NOT exclude A and expose B!
  await sendOrder({
    orderId: "order:r20-postcomp-late-ack", number: 1050, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R20-LATE" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r20_la', 'order:r20-postcomp-late-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R20-LATE', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-R20-LA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r20_la', 'order:r20-postcomp-late-ack', 1, 'USPS', 'TRACK-R20-LATE', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 1, NULL)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r20_lb', 'order:r20-postcomp-late-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R20-LATE', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R20-LB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_r20_lb', 'order:r20-postcomp-late-ack', 1, 'USPS', 'TRACK-R20-LATE', '2026-10-19T22:05:00.000Z', 'label_r20_lb', '2026-10-19T22:06:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar20-postcomp-late-ack")).json.order.label).toBeNull();

  // Case 3f (R21-1): Same-tracking v1 A (cancelled) and v2 B (bought) both polled before completion
  // (polled_at = NULL); B's ACK arrives before completed.at, A's late ACK arrives AFTER completed.at
  // while A's cancel is in flight (leaving retired = 0) -> completion MUST fail closed (null)!
  await sendOrder({
    orderId: "order:r21-late-ack-unretired", number: 1054, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R21-LATE" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r21_la', 'order:r21-late-ack-unretired', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R21-LATE', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T23:06:00.000Z', 935, 'SHIP-R21-LA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r21_la', 'order:r21-late-ack-unretired', 1, 'USPS', 'TRACK-R21-LATE', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 0, NULL)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r21_lb', 'order:r21-late-ack-unretired', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-R21-LATE', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R21-LB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r21_lb', 'order:r21-late-ack-unretired', 2, 'USPS', 'TRACK-R21-LATE', '2026-10-19T22:05:00.000Z', '2026-10-19T22:50:00.000Z', 0, NULL)");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar21-late-ack-unretired")).json.order.label).toBeNull();

  // Case 3g (R22-1a & R22-1b):
  // (a) While v1 A is cancel_pending after a late ACK arriving AFTER completed.at, completion fails closed (null).
  // (b) When a post-upgrade repeat poll stamps polled_at AFTER completed.at on a legacy NULL-ID row of A,
  //     completion still fails closed using created_at instead of exposing replacement B!
  await sendOrder({
    orderId: "order:r22-pend-late-ack", number: 1056, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R22-PA" },
  });
  await sendOrder({
    orderId: "order:r22-repoll-null", number: 1057, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R22-RP" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r22_pa', 'order:r22-pend-late-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R22-PA', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R22-PA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r22_pa', 'order:r22-pend-late-ack', 1, 'USPS', 'TRACK-R22-PA', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 0, NULL)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r22_pb', 'order:r22-pend-late-ack', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-R22-PA', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R22-PB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_r22_pb', 'order:r22-pend-late-ack', 2, 'USPS', 'TRACK-R22-PA', '2026-10-19T22:05:00.000Z', '2026-10-19T22:50:00.000Z', 0, NULL)");

    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r22_rpa', 'order:r22-repoll-null', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R22-RP', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T23:06:00.000Z', 935, 'SHIP-R22-RPA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, retired) VALUES ('lbl_r22_rpa', 'order:r22-repoll-null', 1, 'USPS', 'TRACK-R22-RP', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 1)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r22_rpb', 'order:r22-repoll-null', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-R22-RP', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R22-RPB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_r22_rpb', 'order:r22-repoll-null', 2, 'USPS', 'TRACK-R22-RP', '2026-10-19T22:05:00.000Z', 'label_r22_rpb', '2026-10-19T22:50:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar22-pend-late-ack")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Ar22-repoll-null")).json.order.label).toBeNull();

  // Case 3h (R23-1, R23-2, R23-3):
  // (1) Two pre-upgrade NULL-ID bought labels sharing tracking (v1 A re-polled AFTER completed.at,
  //     v2 B acked BEFORE completed.at): A's pre-upgrade NULL-ID row vetoes B while A is bought AND
  //     after A transitions bought -> cancel_pending -> 1070001 bought!
  // (2) Pre-upgrade NULL-ID A retired on cancel with lost ACK (retired = 1, polled_at = NULL,
  //     acked_at = NULL) + polled replacement B sharing tracking -> A vetoes B (order.label = null)!
  // (3) Pre-upgrade NULL-ID label created before manual tracking-less completion, first polled AFTER
  //     completed.at, then moved to cancel_pending -> NOT promoted to order.label (stays null), while
  //     remaining visible in order.labels and labelStatus = "cancel_pending"!
  await sendOrder({
    orderId: "order:r23-repoll-bought", number: 1059, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R23-RB" },
  });
  await sendOrder({
    orderId: "order:r23-lost-ack-retire", number: 1060, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R23-LA" },
  });
  await sendOrder({
    orderId: "order:r23-manual-postpoll-pend", number: 1061, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r23_rb_a', 'order:r23-repoll-bought', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R23-RB', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R23-RBA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, retired) VALUES ('lbl_r23_rb_a', 'order:r23-repoll-bought', 1, 'USPS', 'TRACK-R23-RB', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 0)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r23_rb_b', 'order:r23-repoll-bought', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-R23-RB', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R23-RBB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired) VALUES ('lbl_r23_rb_b', 'order:r23-repoll-bought', 2, 'USPS', 'TRACK-R23-RB', '2026-10-19T22:05:00.000Z', '2026-10-19T22:50:00.000Z', 0)");

    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r23_la_a', 'order:r23-lost-ack-retire', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R23-LA', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-R23-LAA')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, retired, polled_at, acked_at) VALUES ('lbl_r23_la_a', 'order:r23-lost-ack-retire', 1, 'USPS', 'TRACK-R23-LA', '2026-10-19T22:00:00.000Z', 1, NULL, NULL)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r23_la_b', 'order:r23-lost-ack-retire', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-R23-LA', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R23-LAB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_r23_la_b', 'order:r23-lost-ack-retire', 2, 'USPS', 'TRACK-R23-LA', '2026-10-19T22:05:00.000Z', 'label_r23_la_b', '2026-10-19T22:50:00.000Z')");

    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r23_mp', 'order:r23-manual-postpoll-pend', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R23-MP', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R23-MP')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, retired) VALUES ('lbl_r23_mp', 'order:r23-manual-postpoll-pend', 1, 'USPS', 'TRACK-R23-MP', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z', 0)");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar23-repoll-bought")).json.order.label).toBeNull();
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", "/v1/admin/labels/label_r23_rb_a/cancel")).status).toBe(503);
  expect((await call("GET", "/v1/admin/orders/order%3Ar23-repoll-bought")).json.order.label).toBeNull();
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_r23_rb_a/cancel")).status).toBe(422);
  pbCancel = null;
  expect((await call("GET", "/v1/admin/orders/order%3Ar23-repoll-bought")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Ar23-lost-ack-retire")).json.order.label).toBeNull();
  const r23MpDetail = (await call("GET", "/v1/admin/orders/order%3Ar23-manual-postpoll-pend")).json.order;
  expect(r23MpDetail.label).toBeNull();
  expect(r23MpDetail.labels).toEqual([expect.objectContaining({ labelId: "label_r23_mp", status: "cancel_pending" })]);
  const r23MpRow = (await call("GET", "/v1/admin/orders")).json.orders.find((r: { orderId: string }) => r.orderId === "order:r23-manual-postpoll-pend");
  expect(r23MpRow).toMatchObject({ status: "completed", labelStatus: "cancel_pending" });

  // Case 3i (R24-1): Legacy cancelled A stored with trailing whitespace ("TRACK-R24-TRIM ") polled before
  // completion + bought replacement B with trimmed "TRACK-R24-TRIM" before completion: completed order
  // carrying trimmed "TRACK-R24-TRIM" MUST match both A and B (trimmed) and fail closed (null), NOT expose B!
  await sendOrder({
    orderId: "order:r24-trim-comp", number: 1062, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-R24-TRIM" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r24_a', 'order:r24-trim-comp', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R24-TRIM ', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R24-A')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, retired) VALUES ('lbl_r24_a', 'order:r24-trim-comp', 1, 'USPS', 'TRACK-R24-TRIM ', '2026-10-19T22:00:00.000Z', '2026-10-19T22:02:00.000Z', 1)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r24_b', 'order:r24-trim-comp', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R24-TRIM', x'', 'bought', 'staff@example.test', '2026-10-19T22:10:00.000Z', 935, 'SHIP-R24-B')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_r24_b', 'order:r24-trim-comp', 1, 'USPS', 'TRACK-R24-TRIM', '2026-10-19T22:10:00.000Z', 'label_r24_b')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Ar24-trim-comp")).json.order.label).toBeNull();

  // Case 3e (R20-6): Manual tracking-less completion while an unpolled label is cancel_pending keeps
  // order.label = null on detail, retains the pending label in order.labels, and reports labelStatus = "cancel_pending" on the list!
  await sendOrder({
    orderId: "order:r20-manual-pend", number: 1051, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r20_mp', 'order:r20-manual-pend', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-R20-MP', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R20-MP')`, box);
  });
  const mpDetail = (await call("GET", "/v1/admin/orders/order%3Ar20-manual-pend")).json.order;
  expect(mpDetail.label).toBeNull();
  expect(mpDetail.labels).toEqual([expect.objectContaining({ labelId: "label_r20_mp", status: "cancel_pending" })]);
  const mpRow = (await call("GET", "/v1/admin/orders")).json.orders.find((r: { orderId: string }) => r.orderId === "order:r20-manual-pend");
  expect(mpRow).toMatchObject({ status: "completed", labelStatus: "cancel_pending" });

  // Case 4 (R9-2 legacy NULL-id polled A + bound polled B): pre-upgrade label A polled after upgrade, cancelled, same-tracking B polled before completion -> both observed -> fail closed (null)!
  await sendOrder({
    orderId: "order:leg-poll-both", number: 1014, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-LEG-BOTH" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_lp_a', 'order:leg-poll-both', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-LEG-BOTH', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:05:00.000Z', 935, 'SHIP-LP-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired, polled_at) VALUES ('lbl_lp_a', 'order:leg-poll-both', 1, 'USPS', 'TRACK-LEG-BOTH', '2026-10-19T22:00:00.000Z', '2026-10-19T22:05:00.000Z', 1, '2026-10-19T22:02:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_lp_b', 'order:leg-poll-both', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-LEG-BOTH', x'', 'bought', 'staff@example.test', '2026-10-19T22:10:00.000Z', 935, 'SHIP-LP-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_lp_b', 'order:leg-poll-both', 1, 'USPS', 'TRACK-LEG-BOTH', '2026-10-19T22:10:00.000Z', 'label_lp_b', '2026-10-19T22:12:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aleg-poll-both")).json.order.label).toBeNull();

  // Case 5 (R9-6 tracking-less manual completion): must NOT adopt an unpolled earlier label, and MUST attribute a label that was polled <= completed.at.
  await sendOrder({ orderId: "order:manual-unpolled", number: 1016, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await sendOrder({ orderId: "order:manual-polled", number: 1017, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_unpolled_earlier', 'order:manual-unpolled', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-UNPOLLED', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-MU-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_mu_1', 'order:manual-unpolled', 1, 'USPS', 'TRACK-UNPOLLED', '2026-10-19T22:00:00.000Z', 'label_unpolled_earlier')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_polled_earlier', 'order:manual-polled', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-POLLED', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-MP-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_mp_1', 'order:manual-polled', 1, 'USPS', 'TRACK-POLLED', '2026-10-19T22:00:00.000Z', 'label_polled_earlier', '2026-10-19T22:30:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Amanual-unpolled")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Amanual-polled")).json.order.label).toMatchObject({ labelId: "label_polled_earlier", status: "bought" });

  // Case 6 (R10-2): pre-upgrade cancelled A (acked_at = cancelled_at, polled_at = NULL, label_id = NULL) must NOT credit its cancel timestamp to later unbound B on the same (version, tracking)!
  await sendOrder({ orderId: "order:leg-cancel-bleed", number: 1019, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_cb_a', 'order:leg-cancel-bleed', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-CB', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-CB-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired) VALUES ('lbl_cb_a', 'order:leg-cancel-bleed', 1, 'USPS', 'TRACK-CB', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 0)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_cb_b', 'order:leg-cancel-bleed', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-CB', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-CB-2')`, box);
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aleg-cancel-bleed")).json.order.label).toBeNull();

  // Case 7 (R10-6): tracking-less completion where BOTH cancelled A and bought B were polled <= completed.at -> fail closed (null)!
  await sendOrder({ orderId: "order:manual-both", number: 1020, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_mb_a', 'order:manual-both', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-MB-A', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:05:00.000Z', 935, 'SHIP-MB-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at, retired) VALUES ('lbl_mb_a', 'order:manual-both', 1, 'USPS', 'TRACK-MB-A', '2026-10-19T22:00:00.000Z', 'label_mb_a', '2026-10-19T22:02:00.000Z', 1)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_mb_b', 'order:manual-both', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-MB-B', x'', 'bought', 'staff@example.test', '2026-10-19T22:10:00.000Z', 935, 'SHIP-MB-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_mb_b', 'order:manual-both', 1, 'USPS', 'TRACK-MB-B', '2026-10-19T22:10:00.000Z', 'label_mb_b', '2026-10-19T22:12:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Amanual-both")).json.order.label).toBeNull();

  // Case 8 (R10-7): out-of-order duplicate ACKs keep the minimum observation timestamp (earlier ACK on newer seq is not masked by later ACK on older seq).
  await sendOrder({ orderId: "order:ooo-ack", number: 1021, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_ooo', 'order:ooo-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-OOO', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-OOO')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_ooo_1', 'order:ooo-ack', 1, 'USPS', 'TRACK-OOO', '2026-10-19T22:00:00.000Z', '2026-10-19T23:05:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_ooo_2', 'order:ooo-ack', 1, 'USPS', 'TRACK-OOO', '2026-10-19T22:01:00.000Z', '2026-10-19T22:50:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aooo-ack")).json.order.label).toMatchObject({ labelId: "label_ooo", status: "bought" });

  // Case 9 (R11-3): unbound cancelled A + unbound bought B sharing (version, carrier, tracking), ONLY B polled after A's cancel -> selects B (does NOT credit cancelled A)!
  await sendOrder({
    orderId: "order:unbound-b-only", number: 1022, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-UNBOUND-B" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_ub_a', 'order:unbound-b-only', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-UNBOUND-B', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:05:00.000Z', 935, 'SHIP-UB-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_ub_b', 'order:unbound-b-only', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-UNBOUND-B', x'', 'bought', 'staff@example.test', '2026-10-19T22:06:00.000Z', 935, 'SHIP-UB-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at) VALUES ('lbl_ub_b', 'order:unbound-b-only', 1, 'USPS', 'TRACK-UNBOUND-B', '2026-10-19T22:06:00.000Z', '2026-10-19T22:07:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aunbound-b-only")).json.order.label).toMatchObject({ labelId: "label_ub_b", status: "bought" });

  // Case 10 (R11-6): completed order explicitly naming another carrier (UPS) must NOT select a bought USPS label sharing tracking text!
  await sendOrder({
    orderId: "order:wrong-carrier", number: 1023, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "UPS", tracking: "TRACK-CARRIER-MISMATCH" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_usps_only', 'order:wrong-carrier', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-CARRIER-MISMATCH', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-WC-1')`, box);
  });
  expect((await call("GET", "/v1/admin/orders/order%3Awrong-carrier")).json.order.label).toBeNull();

  // Case 11 (R12-4): tracking-less completion explicitly naming UPS must NOT adopt a sole polled USPS label!
  await sendOrder({
    orderId: "order:notrack-ups", number: 1026, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "UPS" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_usps_polled', 'order:notrack-ups', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-NT-USPS', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-NTU-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_ntu_1', 'order:notrack-ups', 1, 'USPS', 'TRACK-NT-USPS', '2026-10-19T22:00:00.000Z', 'label_usps_polled', '2026-10-19T22:05:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Anotrack-ups")).json.order.label).toBeNull();

  // Case 12 (R12-3): pre-label NULL-ID event (created/acked before first matching label existed) is NOT credited;
  // tied createdAt group credits ONLY labels not already cancelled before the event's created_at.
  await sendOrder({ orderId: "order:pre-label-ev", number: 1027, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z" } });
  await sendOrder({ orderId: "order:tied-created", number: 1028, version: 2, status: "completed", completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-TIED" } });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_pre_lbl', 'order:pre-label-ev', 1, 'USPS', 'TRACK-PRE', '2026-10-19T21:50:00.000Z', '2026-10-19T21:55:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_after_ev', 'order:pre-label-ev', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-PRE', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-PL-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_tied_a', 'order:tied-created', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-TIED', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-TC-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_tied_b', 'order:tied-created', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-TIED', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-TC-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at) VALUES ('lbl_tied_b', 'order:tied-created', 1, 'USPS', 'TRACK-TIED', '2026-10-19T22:02:00.000Z', '2026-10-19T22:03:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apre-label-ev")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Atied-created")).json.order.label).toMatchObject({ labelId: "label_tied_b", status: "bought" });
  // R17-2: GET /v1/labels MUST deliver lbl_tied_b (not retire it before Commerce ACKs it!).
  const tiedPolled = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(tiedPolled.some((e: { eventId: string }) => e.eventId === "lbl_tied_b")).toBe(true);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = 'lbl_tied_b'").one().retired).toBe(0);
  });

  // Case 14 (R17-3 & R18-2): legacy v2 replay with acked_at = T and polled_at = NULL when v1 A was cancelled at T
  // and unbound v2 B was bought at T must credit v1 A (NOT B), failing closed on completion — EVEN when v1 A has
  // an unpolled bound event AND v2 B was also polled before completion!
  await sendOrder({
    orderId: "order:v2-nullpoll-ack", number: 1035, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-V2-NP" },
  });
  await sendOrder({
    orderId: "order:v2-nullpoll-bound-a", number: 1037, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-V2-NPB" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_v2np_a', 'order:v2-nullpoll-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-V2-NP', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-V2NP-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_v2np_b', 'order:v2-nullpoll-ack', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-V2-NP', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-V2NP-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired) VALUES ('lbl_v2np_replay', 'order:v2-nullpoll-ack', 2, 'USPS', 'TRACK-V2-NP', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z', 0)");

    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_v2npb_a', 'order:v2-nullpoll-bound-a', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-V2-NPB', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-V2NPB-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, retired) VALUES ('lbl_v2npb_a_bound', 'order:v2-nullpoll-bound-a', 1, 'USPS', 'TRACK-V2-NPB', '2026-10-19T22:00:00.000Z', 'label_v2npb_a', 1)");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, retired) VALUES ('lbl_v2npb_replay', 'order:v2-nullpoll-bound-a', 2, 'USPS', 'TRACK-V2-NPB', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z', 0)");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_v2npb_b', 'order:v2-nullpoll-bound-a', 2, 1, 'PM', ?, 28, 'USPS', 'TRACK-V2-NPB', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-V2NPB-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at) VALUES ('lbl_v2npb_b', 'order:v2-nullpoll-bound-a', 2, 'USPS', 'TRACK-V2-NPB', '2026-10-19T22:02:00.000Z', 'label_v2npb_b', '2026-10-19T22:03:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Av2-nullpoll-ack")).json.order.label).toBeNull();
  expect((await call("GET", "/v1/admin/orders/order%3Av2-nullpoll-bound-a")).json.order.label).toBeNull();

  // Case 16 (R18-3): B bought at 22:00, A bought at 22:00:01 & cancelled at 22:01, B's NULL-ID event created
  // & polled at 22:02 -> tracking-less completion attributes B (not dropped by A's expired 22:00:01 group!).
  await sendOrder({
    orderId: "order:earlier-b-expired-a", number: 1038, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_ebe_b', 'order:earlier-b-expired-a', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-EBE', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-EBE-B')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_ebe_a', 'order:earlier-b-expired-a', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-EBE', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:01.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-EBE-A')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at) VALUES ('lbl_ebe_b', 'order:earlier-b-expired-a', 1, 'USPS', 'TRACK-EBE', '2026-10-19T22:02:00.000Z', '2026-10-19T22:02:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Aearlier-b-expired-a")).json.order.label).toMatchObject({ labelId: "label_ebe_b", status: "bought" });

  // Case 15 (R17-4): cross-version v2 record_* observation for a restored v1 label (Commerce's sole
  // observation) preserves that v1 label on a tracking-less completion!
  await sendOrder({
    orderId: "order:v2-rec-sole", number: 1036, version: 3, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_v1_sole', 'order:v2-rec-sole', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-V1-SOLE', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-V1S-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_v1_unpolled', 'order:v2-rec-sole', 1, 'USPS', 'TRACK-V1-SOLE', '2026-10-19T22:00:00.000Z', 'label_v1_sole')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id, polled_at, acked_at) VALUES ('lbl_v2_sole_rec', 'order:v2-rec-sole', 2, 'USPS', 'TRACK-V1-SOLE', '2026-10-19T22:05:00.000Z', 'record_v2_sole', '2026-10-19T22:06:00.000Z', '2026-10-19T22:07:00.000Z')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Av2-rec-sole")).json.order.label).toMatchObject({ labelId: "label_v1_sole", status: "bought" });

  // Case 13 (R14-6): a pre-label NULL-ID event created BEFORE A existed with acked_at === A.cancelledAt
  // MUST NOT falsely credit A and hide polled replacement B!
  await sendOrder({
    orderId: "order:pre-label-cancel-ack", number: 1034, version: 2, status: "completed",
    completed: { at: "2026-10-19T23:00:00.000Z", carrier: "USPS", tracking: "TRACK-PLC" },
  });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_plc_pre', 'order:pre-label-cancel-ack', 1, 'USPS', 'TRACK-PLC', '2026-10-19T21:50:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_plc_a', 'order:pre-label-cancel-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-PLC', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-PLC-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_plc_b', 'order:pre-label-cancel-ack', 1, 1, 'PM', ?, 28, 'USPS', 'TRACK-PLC', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-PLC-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at, label_id) VALUES ('lbl_plc_b', 'order:pre-label-cancel-ack', 1, 'USPS', 'TRACK-PLC', '2026-10-19T22:05:00.000Z', '2026-10-19T22:06:00.000Z', 'label_plc_b')");
  });
  expect((await call("GET", "/v1/admin/orders/order%3Apre-label-cancel-ack")).json.order.label).toMatchObject({ labelId: "label_plc_b", status: "bought" });
});

test("admin order list returns delivery: null once a scanned label transitions to cancel_pending", async () => {
  await sendOrder({ test: false });
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const at = "2026-10-19T22:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, delivery_state, delivery_at, delivery_note)
      VALUES ('label_scanned', 'order:abc', 1, 0, 'PM', ?, 28, 'USPS', '9400100000000000000099', x'', 'bought', 'staff@example.test', ?, 935, 'SHIP-SCANNED', 'in_transit', ?, 'Arrived at hub')`,
      box, at, at);
  });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0]).toMatchObject({
    labelStatus: "bought",
    delivery: { state: "in_transit", at, note: "Arrived at hub" },
  });

  // The cancel was sent before USPS scanned the package, and is still unconfirmed.
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE labels SET status = 'cancel_pending' WHERE label_id = 'label_scanned'"));
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", "/v1/admin/labels/label_scanned/cancel")).status).toBe(503);
  expect((await call("GET", "/v1/admin/orders")).json.orders[0]).toMatchObject({
    labelStatus: "cancel_pending",
    delivery: null,
  });
});

for (const [state, words] of [["in_transit", "in transit"], ["out_for_delivery", "out for delivery"], ["delivered", "delivered"]] as const) {
  test(`a label USPS shows as ${words} cannot be cancelled: no Pitney Bowes call, and its tracking stays as it was`, async () => {
    await sendOrder({ test: false });
    const tracking = `9400-${site}`, labelId = `label_${state}`, at = "2026-10-19T22:00:00.000Z";
    await runInDurableObject(shipStore(), async (_, { storage: { sql } }) => {
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
        VALUES (?, 'order:abc', 1, 0, 'PM', ?, 28, 'USPS', ?, x'', 'bought', 'staff@example.test', ?, 935, 'SHIP-SCANNED')`,
        labelId, JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 }), tracking, at);
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES (?, 'order:abc', 1, 'USPS', ?, ?, ?)", `lbl_${state}`, tracking, at, labelId);
    });
    const index = trackingIndex(env as unknown as Env);
    await index.add({ tracking, site, labelId });
    await shipStore().recordDelivery(labelId, { state, at, note: "Scanned" });
    const kept = () => runInDurableObject(shipStore(), async (_, { storage: { sql } }) => ({
      label: sql.exec("SELECT status, cancelled_at, refund, delivery_state, delivery_at, delivery_note FROM labels").toArray(),
      events: sql.exec("SELECT event_id, tracking, acked_at, retired, held FROM label_events").toArray(),
      work: sql.exec("SELECT * FROM tracking_work").toArray(),
    }));
    const before = await kept();
    expect(before.label).toMatchObject([{ status: "bought", delivery_state: state }]);

    const refused = await call("POST", `/v1/admin/labels/${labelId}/cancel`);
    expect(refused).toMatchObject({ status: 409, json: { error: { code: "LABEL_IN_USE" } } });
    expect(refused.json.error.message).toContain(words);
    expect(pbCalls).toEqual([]);
    expect(await kept()).toEqual(before);
    expect(await index.find(tracking)).toEqual({ tracking, site, labelId });
    expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toMatchObject([{ orderId: "order:abc", tracking }]);

    // A cancel sent before the scan can still be checked.
    await runInDurableObject(shipStore(), async (_, { storage: { sql } }) => sql.exec("UPDATE labels SET status = 'cancel_pending'"));
    expect((await call("POST", `/v1/admin/labels/${labelId}/cancel`)).status).toBe(200);
    expect(pbCalls.filter(c => c.method === "DELETE")).toHaveLength(1);
  });
}

test("a label USPS reports a problem with, or has not scanned, can still be cancelled", async () => {
  await sendOrder({ test: false });
  for (const state of [null, "problem"]) {
    const labelId = `label_${state}`;
    await runInDurableObject(shipStore(), async (_, { storage: { sql } }) => sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, delivery_state)
      VALUES (?, 'order:abc', 1, 0, 'PM', '{}', 28, 'USPS', ?, x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, ?, ?)`, labelId, `TRACK-${labelId}`, `SHIP-${labelId}`, state));
    expect((await call("POST", `/v1/admin/labels/${labelId}/cancel`)).status).toBe(200);
  }
});

test("the plugin gets its own code, not CHECK_PITNEY_BOWES, once Pitney Bowes can no longer say whether a label was bought", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  shipmentAnswer = method => method === "POST" ? new Response("busy", { status: 503 }) : new Response("{}", { status: 404 });
  expect((await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form })).json.error.code).toBe("PITNEY_BOWES_NO_ANSWER");
  expect((await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form })).json.error).toMatchObject({ code: "CHECK_PITNEY_BOWES", message: "Pitney Bowes did not find the last label." });
  await runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec("UPDATE purchases SET created_at = created_at - 86400000"));
  const late = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(late).toMatchObject({ status: 409, json: { error: { code: "LAST_LABEL_UNVERIFIED", retryTransactionId: expect.stringMatching(/^shp[a-z0-9]{22}$/) } } });
  expect(late.json.error.message).toContain("Look for it in your Pitney Bowes transactions.");
  expect(late.json.error.message).not.toContain("did not find");
  expect(shipmentPosts()).toHaveLength(1);
});

test("unavailable Pitney Bowes cancel pre-flight keeps a bought label bought (POSTAGE_NOT_CONNECTED) but keeps a cancel_pending label CANCEL_UNCERTAIN", async () => {
  await sendOrder({ test: false });
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const at = "2026-10-19T22:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_no_pb_bought', 'order:abc', 1, 0, 'PM', ?, 28, 'USPS', 'TRACK-NO-PB-1', x'', 'bought', 'staff@example.test', ?, 935, NULL)`, box, at);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_no_pb_pending', 'order:abc', 1, 0, 'PM', ?, 28, 'USPS', 'TRACK-NO-PB-2', x'', 'cancel_pending', 'staff@example.test', ?, 935, NULL)`, box, at);
  });

  // Before PB was ever contacted, pre-flight failure refuses POSTAGE_NOT_CONNECTED without moving to cancel_pending.
  const preflight = await call("POST", "/v1/admin/labels/label_no_pb_bought/cancel");
  expect(preflight.status).toBe(503);
  expect(preflight.json.error.code).toBe("POSTAGE_NOT_CONNECTED");
  expect((await shipStore().orderSummary("order:abc"))!.labels.find(l => l.labelId === "label_no_pb_bought")).toMatchObject({ status: "bought" });

  // Once cancel_pending, pre-flight unavailability still reports CANCEL_UNCERTAIN (never "not cancelled") and never contacts PB.
  const pendingPreflight = await call("POST", "/v1/admin/labels/label_no_pb_pending/cancel");
  expect(pendingPreflight.status).toBe(503);
  expect(pendingPreflight.json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await shipStore().orderSummary("order:abc"))!.labels.find(l => l.labelId === "label_no_pb_pending")).toMatchObject({ status: "cancel_pending" });
  expect(pbCalls.filter(c => c.method === "DELETE")).toHaveLength(0);
});

test("a cancel_pending check that shows the void window has passed makes the label bought again and releases its tracking once", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);

  pbCancel = () => { throw new TypeError("fetch failed"); };
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  const proved = await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`);
  expect(proved.status).toBe(422);
  expect(proved.json.error.code).toBe("PITNEY_BOWES_REFUSED");
  expect(proved.json.error.message).toContain("time limit has passed");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "bought" });
  expect((await call("GET", "/v1/admin/orders")).json.orders[0].labelStatus).toBe("bought");
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([expect.objectContaining({ tracking: "SANDBOX-TRACKING-A" })]);
});

test("a retry that finds the label already cancelled at Pitney Bowes completes the cancel, and a label Commerce already acked is left as it was", async () => {
  await sendOrder();
  const boxId = await setUp();
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);

  // Commerce picks the label up before the cancel is attempted.
  const pending = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(pending).toHaveLength(1);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: pending[0].eventId } })).status).toBe(200);
  const acked = await runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ acked_at: string | null }>("SELECT acked_at FROM label_events").toArray()[0]!.acked_at);
  expect(typeof acked).toBe("string");

  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).json.error.code).toBe("CANCEL_UNCERTAIN");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });

  // The retry learns the first cancel did reach Pitney Bowes.
  pbCancel = () => Response.json({ errors: [{ message: "Shipment has already been cancelled." }] }, { status: 400 });
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).status).toBe(200);
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled" });
  // The already-acknowledged event was never rewritten.
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ acked_at: string | null }>("SELECT acked_at FROM label_events").toArray()).toEqual([{ acked_at: acked }]);
  });
});

test("labels stored before this check keep their standing: bought and cancelled rows stay put, and a stored cancel_pending row survives an HTTP 401 check", async () => {
  await sendOrder();
  await sendOrder({ orderId: "order:def", number: 1002 });
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const at = "2026-10-01T00:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // Rows as Ship stored them before cancel_pending existed: status text bought or cancelled, no extra column.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_legacy_bought', 'order:def', 1, 1, 'PM', ?, 28, 'USPS', 'LEGACY-BOUGHT', x'', 'bought', 'staff@example.test', ?, 935, 'SANDBOX-SHIPMENT-LEGACY', ?)`, box, at, "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_legacy_bought', 'order:def', 1, 'USPS', 'LEGACY-BOUGHT', ?)", at);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_legacy_cancelled', 'order:abc', 1, 1, 'PM', ?, 28, 'USPS', 'LEGACY-CANCELLED', x'', 'cancelled', 'staff@example.test', ?, ?, 935, 'SANDBOX-SHIPMENT-OLD', ?)`, box, at, at, "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_legacy_cancelled', 'order:abc', 1, 'USPS', 'LEGACY-CANCELLED', ?, ?)", at, at);
    // A cancel_pending row from the first cut of this change: the same labels table, status text only.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_pending', 'order:abc', 1, 1, 'GA', ?, 28, 'USPS', 'PENDING-HELD', x'', 'cancel_pending', 'staff@example.test', ?, 510, 'SANDBOX-SHIPMENT-PENDING', ?)`, box, at, "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_pending', 'order:abc', 1, 'USPS', 'PENDING-HELD', ?)", at);
  });

  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: "lbl_legacy_bought", orderId: "order:def", tracking: "LEGACY-BOUGHT" }),
  ]);
  expect((await call("POST", "/v1/admin/labels/label_legacy_cancelled/cancel")).json.error.code).toBe("NOT_FOUND");

  pbCancel = () => Response.json({}, { status: 401 });
  const checked = await call("POST", "/v1/admin/labels/label_pending/cancel");
  expect(checked.status).toBe(503);
  expect(checked.json.error.code).toBe("CANCEL_UNCERTAIN");
  const abc = (await shipStore().orderSummary("order:abc"))!.labels;
  expect(abc.find(label => label.labelId === "label_pending")).toMatchObject({ status: "cancel_pending", tracking: "PENDING-HELD" });
  expect(abc.find(label => label.labelId === "label_legacy_cancelled")).toMatchObject({ status: "cancelled", tracking: "LEGACY-CANCELLED" });
  expect((await shipStore().orderSummary("order:def"))!.labels[0]).toMatchObject({ status: "bought", tracking: "LEGACY-BOUGHT" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ tracking: "LEGACY-BOUGHT" }),
  ]);

  // The stored bought row still cancels, and the pending event stays held back.
  pbCancel = null;
  expect((await call("POST", "/v1/admin/labels/label_legacy_bought/cancel")).status).toBe(200);
  expect((await shipStore().orderSummary("order:def"))!.labels[0]).toMatchObject({ status: "cancelled" });
  expect((await shipStore().orderSummary("order:abc"))!.labels.find(label => label.labelId === "label_pending")).toMatchObject({ status: "cancel_pending" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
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

  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  expect(bought.status).toBe(201);
  expect((await call("POST", `/v1/admin/labels/${bought.json.label.labelId}/cancel`)).status).toBe(200);

  // The other order's waiting event is still delivered, and nothing else changed in the stored rows.
  const pending = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(pending.json).toEqual([expect.objectContaining({ eventId: "lbl_legacy-waiting", orderId: "order:def", tracking: "OTHER-WAITING" })]);
  await runInDurableObject(shipStore(), async (_, state) => {
    const rows = state.storage.sql.exec<{ event_id: string; tracking: string; acked_at: string | null; retired: number }>(
      "SELECT event_id, tracking, acked_at, retired FROM label_events ORDER BY seq").toArray();
    expect(rows).toEqual([
      { event_id: "lbl_legacy-acked", tracking: "OLD-ACKED", acked_at: ackedAt, retired: 0 },
      { event_id: "lbl_legacy-waiting", tracking: "OTHER-WAITING", acked_at: null, retired: 0 },
      { event_id: expect.stringMatching(/^lbl_/), tracking: "SANDBOX-TRACKING-A", acked_at: "retired", retired: 1 },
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
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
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
  const form = { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" };
  const boughtA = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: form });
  pbShipmentId = "SANDBOX-SHIPMENT-B";
  pbTracking = "SANDBOX-TRACKING-B";
  pbPdfUrl = LABEL_URL_B;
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

test("a cancel that fails auth with not_started after an alarm clears label_pdf_work restores PDF retry work", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  expect(await pdfWorkRows()).toBe(1);

  // Advance past the cached Pitney Bowes OAuth token TTL (10h) while staying well inside the 24h PDF link window.
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 3_600_000;
  const authEntered = barrier();
  const authRelease = barrier();
  pbOauth = async () => {
    authEntered.resolve();
    await authRelease.promise;
    return new Response("auth unavailable", { status: 503 });
  };

  let cancelRun: ReturnType<typeof call> | null = null;
  try {
    try {
      cancelRun = call("POST", `/v1/admin/labels/${labelId}/cancel`);
      await authEntered.promise;
      // cancelOnce has persisted cancel_pending before awaiting provider auth; a due alarm sees status !== 'bought' and deletes label_pdf_work.
      expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
      await makePdfRetryDue();
      await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
      expect(await pdfWorkRows()).toBe(0);
      expect(pdfGets).toBe(1);
    } finally {
      authRelease.resolve();
    }

    const cancelled = await cancelRun!;
    expect(cancelled.status).toBe(503);
    expect(cancelled.json.error.code).toBe("PITNEY_BOWES_UNAVAILABLE");
    // not_started restored status = 'bought' and re-queued label_pdf_work so the PDF is not stranded.
    expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "bought" });
    expect(await pdfWorkRows()).toBe(1);
    expect(await runInDurableObject(shipStore(), async (_, state) => state.storage.getAlarm())).not.toBeNull();

    // A subsequent alarm downloads and caches the PDF cleanly.
    pdfFails = false;
    await makePdfRetryDue();
    await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
    expect(pdfGets).toBe(2);
    expect(await pdfWorkRows()).toBe(0);

    const pdf = await printThroughLink(labelId);
    expect(pdf.status).toBe(200);
    expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");
    expect(pdfGets).toBe(2);
  } finally {
    Date.now = realNow;
  }
});

test("an expired PDF on a completed order does not ask staff to cancel and replace it when reprint is refused", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  pdfFails = false;
  pbReprint = () => Response.json({ errors: [{ message: "Shipment not found" }] }, { status: 404 });

  // The retry only becomes due after the original 24 hours have passed.
  await runInDurableObject(shipStore(), async (_, state) => {
    const longAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
    state.storage.sql.exec("UPDATE labels SET created_at = ?, pdf_expires_at = 0 WHERE label_id = ?", longAgo, labelId);
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0, expires_at = 0 WHERE label_id = ?", labelId);
  });
  await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  expect(pdfGets).toBe(1);
  expect(shipmentReprints()).toHaveLength(0);
  expect(await pdfWorkRows()).toBe(0);

  const [event] = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(event.tracking).toBe("SANDBOX-TRACKING-A");
  await sendOrder({ version: 2, status: "completed", completed: { at: new Date().toISOString(), carrier: "USPS", tracking: event.tracking } });
  const page = await printThroughLink(labelId);
  expect(page.status).toBe(410);
  const text = await page.text();
  const order = (await call("GET", "/v1/admin/orders/order%3Aabc")).json.order;
  expect(order).toMatchObject({ status: "completed", version: 2 });
  const boxId = (await shipStore().getSettings()).boxes[0]!.boxId;
  const replacement = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: {
    version: 2, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test",
  } });
  expect(replacement).toMatchObject({ status: 409, json: { error: { code: "ALREADY_COMPLETED" } } });
  expect(await shipStore().orderSummary("order:abc")).toMatchObject({
    order: { completed: { tracking: event.tracking } },
    labels: [{ status: "bought", tracking: event.tracking }],
  });
  expect(pdfGets).toBe(1);
  expect(shipmentReprints()).toHaveLength(1);
  expect(shipmentPosts()).toHaveLength(1);
  expect(text).toContain("Label PDF link expired");
  expect(text).toContain("could not reprint");
  expect(text).toContain("Ship cannot buy a replacement for a completed order.");
  expect(text).toContain("Only consider cancelling if the order is still processing and the parcel has not been mailed.");
  expect(text).not.toContain("Cancel this label, then buy a new label for the order.");
  expect(text).not.toContain("Try again in a minute");
});

test("finishPurchase queues the Commerce label event synchronously before awaiting setAlarm for PDF retry", async () => {
  await sendOrder();
  const boxId = await setUp();
  pdfFails = true;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const origSetAlarm = state.storage.setAlarm.bind(state.storage);
    state.storage.setAlarm = async () => { throw new Error("alarm unavailable"); };
    try {
      const outcome = await instance.buyLabel({ orderId: "order:abc", fields: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy" }, uid: "staff@example.test" });
      expect(outcome.ok).toBe(false);
    } finally {
      state.storage.setAlarm = origSetAlarm;
    }
    const labels = state.storage.sql.exec<{ label_id: string; tracking: string }>("SELECT label_id, tracking FROM labels").toArray();
    expect(labels).toHaveLength(1);
    const events = state.storage.sql.exec<{ label_id: string | null; tracking: string; acked_at: string | null }>(
      "SELECT label_id, tracking, acked_at FROM label_events").toArray();
    expect(events).toEqual([{ label_id: labels[0]!.label_id, tracking: "SANDBOX-TRACKING-A", acked_at: null }]);
  });
  const queued = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(queued.status).toBe(200);
  expect(queued.json).toHaveLength(1);
  expect(queued.json[0].tracking).toBe("SANDBOX-TRACKING-A");
});

test("duplicate-recovery finishPurchase never overwrites or re-queues a cancelled label or a bought label that already has a PDF", async () => {
  await sendOrder();
  const boxId = await setUp();
  const box = JSON.stringify({ boxId, name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const lookupBody = { version: 1, boxId, weightOz: 28, service: "PM", intent: "lookup", by: "staff@example.test" };

  // Case A: kept label is already cancelled with empty PDF; recovery with good PDF must not overwrite pdf,
  // and recovery with failed PDF must not queue label_pdf_work.
  await runInDurableObject(shipStore(), async (_, state) => {
    const nowIso = new Date().toISOString();
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_cancelled_dup', 'order:abc', 1, 1, 'PM', ?, 28, 'USPS', 'SANDBOX-TRACKING-A', x'', 'cancelled', 'staff@example.test', ?, ?, 935, 'SANDBOX-SHIPMENT-A', ?)`,
      box, nowIso, nowIso, LABEL_URL);
    state.storage.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('txn_dup_cancel_ok', 'order:abc', 1, 1, 'PM', ?, 28, 'unknown', 'staff@example.test', ?)`,
      box, Date.now());
  });
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-SHIPMENT-A", parcelTrackingNumber: "SANDBOX-TRACKING-A",
    rates: [{ carrier: "USPS", serviceId: "PM", parcelType: "PKG", totalCarrierCharge: 9.35, currencyCode: "USD" }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : undefined;
  const recOk = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: lookupBody });
  expect(recOk.status).toBe(201);
  expect(recOk.json.label.labelId).toBe("label_cancelled_dup");
  expect(pdfGets).toBe(0);
  await runInDurableObject(shipStore(), async (_, state) => {
    const row = state.storage.sql.exec<{ status: string; pdf_len: number }>(
      "SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = 'label_cancelled_dup'").one();
    expect(row).toEqual({ status: "cancelled", pdf_len: 0 });
    expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM purchases").one().n).toBe(0);
    expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_pdf_work").one().n).toBe(0);
    // Re-seed an unknown purchase for the same cancelled shipment with failing PDF download.
    state.storage.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('txn_dup_cancel_fail', 'order:abc', 1, 1, 'PM', ?, 28, 'unknown', 'staff@example.test', ?)`,
      box, Date.now());
  });
  pdfFails = true;
  const recFail = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: lookupBody });
  expect(recFail.status).toBe(201);
  expect(recFail.json.label.labelId).toBe("label_cancelled_dup");
  expect(pdfGets).toBe(0);
  expect(await pdfWorkRows()).toBe(0);

  // Case B: another page records the bought label WITH a PDF while purchase lookup is in flight and PDF downloads later fail;
  // duplicate recovery must keep that PDF and not queue label_pdf_work.
  await sendOrder({ orderId: "order:kept-pdf", number: 1099 });
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('txn_dup_bought_fail', 'order:kept-pdf', 1, 1, 'PM', ?, 28, 'unknown', 'staff@example.test', ?)`,
      box, Date.now());
  });
  const entered = barrier();
  const gate = barrier();
  pdfFails = false;
  shipmentAnswer = method => {
    if (method !== "GET") return undefined;
    return (async () => {
      entered.resolve();
      await gate.promise;
      return Response.json({
        shipmentId: "SANDBOX-SHIPMENT-B", parcelTrackingNumber: "SANDBOX-TRACKING-B",
        rates: [{ carrier: "USPS", serviceId: "PM", parcelType: "PKG", totalCarrierCharge: 9.35, currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL_B }],
      });
    })();
  };
  // Simulate a failing download after the other page saves the label with its PDF.
  const recBoughtPromise = call("POST", "/v1/admin/orders/order%3Akept-pdf/labels", { body: lookupBody });
  try {
    await entered.promise;
    await runInDurableObject(shipStore(), async (_, state) => {
      const nowIso = new Date().toISOString();
      state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
        VALUES ('label_kept_pdf', 'order:kept-pdf', 1, 1, 'PM', ?, 28, 'USPS', 'SANDBOX-TRACKING-B', ?, 'bought', 'staff@example.test', ?, 935, 'SANDBOX-SHIPMENT-B', ?)`,
        box, new TextEncoder().encode("%PDF-1.4 kept"), nowIso, LABEL_URL_B);
    });
    pdfFails = true;
  } finally {
    gate.resolve();
  }
  const recBought = await recBoughtPromise;
  expect(recBought.status).toBe(201);
  expect(recBought.json.label.labelId).toBe("label_kept_pdf");
  expect(await pdfWorkRows()).toBe(0);
  const keptPdf = await shipStore().labelPdf("label_kept_pdf");
  expect(typeof keptPdf === "string" || keptPdf === null).toBe(false);
  expect(new TextDecoder().decode(new Uint8Array(keptPdf as ArrayBuffer))).toBe("%PDF-1.4 kept");
});

test("finishPurchase skips initial PDF download and retry queue when recovering a purchase past its 24h window", async () => {
  await sendOrder();
  const boxId = await setUp();
  const box = JSON.stringify({ boxId, name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const expiredCreatedAt = Date.now() - 24 * 3_600_000;
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at)
      VALUES ('txn_old_expired', 'order:abc', 1, 1, 'PM', ?, 28, 'unknown', 'staff@example.test', ?)`,
      box, expiredCreatedAt);
  });
  shipmentAnswer = method => method === "GET" ? Response.json({
    shipmentId: "SANDBOX-SHIPMENT-OLD", parcelTrackingNumber: "SANDBOX-TRACKING-OLD",
    rates: [{ carrier: "USPS", serviceId: "PM", parcelType: "PKG", totalCarrierCharge: 9.35, currencyCode: "USD" }],
    documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
  }) : undefined;
  const recovered = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "lookup", by: "staff@example.test" } });
  expect(recovered.status).toBe(201);
  expect(pdfGets).toBe(0);
  expect(await pdfWorkRows()).toBe(0);
  pbReprint = () => Response.json({ errors: [{ message: "Shipment not found" }] }, { status: 404 });
  const labelId = recovered.json.label.labelId as string;
  expect(await shipStore().labelPdf(labelId)).toBe("expired");
  expect(pdfGets).toBe(0);
  expect(shipmentReprints()).toHaveLength(1);
});

test("syncLabelPdfs and labelPdf never fetch at exact expiresAt and never store PDF bytes after concurrent cancel", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGets).toBe(1);
  const expiresAt = await runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ pdf_expires_at: number }>("SELECT pdf_expires_at FROM labels WHERE label_id = ?", labelId).one().pdf_expires_at);

  // At exact boundary Date.now() === expiresAt, alarm drops work without fetching or reprinting,
  // and labelPdf skips the original URL and falls back cleanly to Reprint Shipment (410 if PB refuses).
  pdfFails = false;
  pbReprint = () => Response.json({ errors: [{ message: "Shipment not found" }] }, { status: 404 });
  const realNow = Date.now;
  Date.now = () => expiresAt;
  try {
    await runInDurableObject(shipStore(), async (_, state) => {
      state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0 WHERE label_id = ?", labelId);
    });
    await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
    expect(pdfGets).toBe(1);
    expect(shipmentReprints()).toHaveLength(0);
    expect(await pdfWorkRows()).toBe(0);
    expect(await shipStore().labelPdf(labelId)).toBe("expired");
    expect(pdfGets).toBe(1);
    expect(shipmentReprints()).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }

  // Concurrent cancel while syncLabelPdfs is awaiting downloadPdf: bytes are never stored and work row is cleared.
  await sendOrder({ orderId: "order:race-cancel", number: 1098 });
  const boxId = (await shipStore().getSettings()).boxes[0]!.boxId;
  pbShipmentId = "SANDBOX-SHIPMENT-RACE";
  pbTracking = "SANDBOX-TRACKING-RACE";
  pbPdfUrl = LABEL_URL_B;
  pdfFails = true;
  const raceBought = await call("POST", "/v1/admin/orders/order%3Arace-cancel/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
  expect(raceBought.status).toBe(201);
  const raceId = raceBought.json.label.labelId as string;
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0 WHERE label_id = ?", raceId);
  });
  pdfFails = false;
  const entered = barrier();
  const gate = barrier();
  pdfGateUrl = LABEL_URL_B;
  pdfGateEntered = entered.resolve;
  pdfGateWait = gate.promise;
  const alarmRun = runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
  try {
    await entered.promise;
    const cancelled = await call("POST", `/v1/admin/labels/${raceId}/cancel`);
    expect(cancelled.status).toBe(200);
  } finally {
    gate.resolve();
  }
  await alarmRun;
  await runInDurableObject(shipStore(), async (_, state) => {
    const row = state.storage.sql.exec<{ status: string; pdf_len: number }>(
      "SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", raceId).one();
    expect(row).toEqual({ status: "cancelled", pdf_len: 0 });
  });
  expect(await pdfWorkRows()).toBe(0);
  expect(await shipStore().labelPdf(raceId)).toBe("cancelled");
});

test("expired pdf_url with valid shipment_id recovers PDF via Reprint Shipment, caches in SQLite, and serves subsequent prints with zero carrier calls", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGetsFor(LABEL_URL)).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);
  pdfFails = false;

  const seenReprintUrls: string[] = [];
  pbReprint = (shipmentId, url) => {
    seenReprintUrls.push(url.toString());
    return Response.json({
      shipmentId, parcelTrackingNumber: pbTracking,
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: REPRINT_LABEL_URL }],
    });
  };

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    // Background alarm drops expired work and never burns Pitney Bowes reprint attempts.
    await makePdfRetryDue();
    await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
    expect(await pdfWorkRows()).toBe(0);
    expect(shipmentReprints()).toHaveLength(0);

    // First Print after 24h expiry triggers GET /v1/shipments/{shipmentId}?carrier=USPS, downloads & caches PDF.
    const first = await printThroughLink(labelId);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("application/pdf");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.text()).toBe("%PDF-1.4 reprinted sandbox label");
    expect(seenReprintUrls).toEqual([`${PB}/shippingservices/v1/shipments/SANDBOX-SHIPMENT-A?carrier=USPS`]);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(1);
    expect(pdfGetsFor(LABEL_URL)).toBe(1);
    expect(shipmentPosts()).toHaveLength(1);

    // Subsequent prints serve directly from SQLite with 0 Pitney Bowes calls and 0 PDF downloads.
    for (let index = 0; index < 2; index++) {
      const cached = await printThroughLink(labelId);
      expect(cached.status).toBe(200);
      expect(cached.headers.get("content-type")).toBe("application/pdf");
      expect(await cached.text()).toBe("%PDF-1.4 reprinted sandbox label");
    }
    expect(shipmentReprints()).toHaveLength(1);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(1);
    expect(shipmentPosts()).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

test("reprint fallback handles BASE64 PDF response and caches bytes directly in SQLite", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  pdfFails = false;
  pbReprint = shipmentId => Response.json({
    shipmentId,
    documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", pages: [{ contents: btoa("%PDF-1.4 base64 reprinted label") }] }],
  });

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const first = await printThroughLink(labelId);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("%PDF-1.4 base64 reprinted label");
    expect(shipmentReprints()).toHaveLength(1);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(0);
    expect(shipmentPosts()).toHaveLength(1);

    const second = await printThroughLink(labelId);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe("%PDF-1.4 base64 reprinted label");
    expect(shipmentReprints()).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

test("concurrent cancel during reprint fetch or reprint PDF download never stores or serves bytes and returns 409/503", async () => {
  // Case 1: confirmed cancel while GET /v1/shipments/{shipmentId} is in flight -> 409, nothing stored.
  pdfFails = true;
  const labelId = await buySandboxLabel();
  pdfFails = false;
  const reprintEntered = barrier();
  const reprintGate = barrier();
  pbReprint = async shipmentId => {
    reprintEntered.resolve();
    await reprintGate.promise;
    return Response.json({
      shipmentId,
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: REPRINT_LABEL_URL }],
    });
  };

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const printPromise = (async () => {
      const response = await printThroughLink(labelId);
      return { status: response.status, body: await response.text() };
    })();
    try {
      await reprintEntered.promise;
      const cancelled = await call("POST", `/v1/admin/labels/${labelId}/cancel`);
      expect(cancelled.status).toBe(200);
    } finally {
      reprintGate.resolve();
    }
    const result = await printPromise;
    expect(result.status).toBe(409);
    expect(result.body).toContain("Label cancelled");
    expect(result.body).not.toContain("%PDF-");
    // Re-read after reprint stopped before even downloading REPRINT_LABEL_URL.
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(0);
    const stored = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ status: string; pdf_len: number }>("SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", labelId).one());
    expect(stored).toEqual({ status: "cancelled", pdf_len: 0 });
  } finally {
    Date.now = realNow;
  }

  // Case 2: uncertain cancel (cancel_pending) while downloadPdf(REPRINT_LABEL_URL) is in flight -> 503, nothing stored.
  await sendOrder({ orderId: "order:reprint-race-2", number: 1102 });
  const boxId = (await shipStore().getSettings()).boxes[0]!.boxId;
  pbShipmentId = "SANDBOX-SHIPMENT-B";
  pbTracking = "SANDBOX-TRACKING-B";
  pbPdfUrl = LABEL_URL_B;
  pdfFails = true;
  const boughtB = await call("POST", "/v1/admin/orders/order%3Areprint-race-2/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
  expect(boughtB.status).toBe(201);
  const labelB = boughtB.json.label.labelId as string;
  pdfFails = false;
  pbReprint = null;
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  const downloadEntered = barrier();
  const downloadGate = barrier();
  pdfGateUrl = REPRINT_LABEL_URL;
  pdfGateEntered = downloadEntered.resolve;
  pdfGateWait = downloadGate.promise;

  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const printPromise = (async () => {
      const response = await printThroughLink(labelB);
      return { status: response.status, body: await response.text() };
    })();
    try {
      await downloadEntered.promise;
      const cancelPending = await call("POST", `/v1/admin/labels/${labelB}/cancel`);
      expect(cancelPending.status).toBe(503);
      expect(cancelPending.json.error.code).toBe("CANCEL_UNCERTAIN");
    } finally {
      downloadGate.resolve();
    }
    const result = await printPromise;
    expect(result.status).toBe(503);
    expect(result.body).toContain("Cancellation not confirmed");
    expect(result.body).not.toContain("%PDF-");
    const stored = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ status: string; pdf_len: number }>("SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", labelB).one());
    expect(stored).toEqual({ status: "cancel_pending", pdf_len: 0 });
  } finally {
    Date.now = realNow;
  }
});

test("reprint refusal, 3-attempt cap, concurrent double-click coalescing, and OAuth not_started preservation", async () => {
  await sendOrder();
  await sendOrder({ orderId: "order:cap", number: 1002 });
  await sendOrder({ orderId: "order:coalesce", number: 1003 });
  const boxId = await setUp();
  const buy = async (orderId: string, shipId: string, tracking: string) => {
    pbShipmentId = shipId;
    pbTracking = tracking;
    pdfFails = true;
    const res = await call("POST", `/v1/admin/orders/${encodeURIComponent(orderId)}/labels`, { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
    expect(res.status).toBe(201);
    pdfFails = false;
    return res.json.label.labelId as string;
  };
  const refusedId = await buy("order:abc", "SANDBOX-SHIPMENT-REFUSED", "TRACK-REFUSED");
  const cappedId = await buy("order:cap", "SANDBOX-SHIPMENT-CAPPED", "TRACK-CAPPED");
  const coalescedId = await buy("order:coalesce", "SANDBOX-SHIPMENT-COALESCE", "TRACK-COALESCE");
  const postsBefore = shipmentPosts().length;

  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    // 1) Permanent 404 refusal returns 410 immediately and exhausts further reprint calls.
    pbReprint = () => Response.json({ errors: [{ message: "Shipment not found" }] }, { status: 404 });
    const refusedFirst = await printThroughLink(refusedId);
    expect(refusedFirst.status).toBe(410);
    expect(await refusedFirst.text()).toContain("expired");
    const refusedCalls = shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-REFUSED")).length;
    expect(refusedCalls).toBe(1);
    const refusedSecond = await printThroughLink(refusedId);
    expect(refusedSecond.status).toBe(410);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-REFUSED"))).toHaveLength(1);

    // 2) OAuth failure (not_started) returns 503 without burning any of the 3 reprint attempts.
    // Advance past the 10-hour cached OAuth token TTL so reprintShipment must call /oauth/token.
    Date.now = () => realNow() + 36 * 3_600_000;
    pbOauth = () => new Response("auth unavailable", { status: 503 });
    pbReprint = () => Response.json({ errors: [{ message: "server busy" }] }, { status: 503 });
    const oauthDown = await printThroughLink(cappedId);
    expect(oauthDown.status).toBe(503);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-CAPPED"))).toHaveLength(0);
    const attemptsAfterOauthFail = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ pdf_reprint_attempts: number | null }>("SELECT pdf_reprint_attempts FROM labels WHERE label_id = ?", cappedId).one().pdf_reprint_attempts);
    expect(attemptsAfterOauthFail ?? 0).toBe(0);
    pbOauth = null;

    // 3) Transient 503 counts each sent GET up to PB's 3-reprint cap, then returns 410 with 0 further PB calls.
    expect((await printThroughLink(cappedId)).status).toBe(503);
    expect((await printThroughLink(cappedId)).status).toBe(503);
    expect((await printThroughLink(cappedId)).status).toBe(410);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-CAPPED"))).toHaveLength(3);
    expect((await printThroughLink(cappedId)).status).toBe(410);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-CAPPED"))).toHaveLength(3);

    // 4) Concurrent rapid double-clicks share one in-flight reprint call and burn only 1 attempt.
    const entered = barrier();
    const gate = barrier();
    pbReprint = async shipmentId => {
      entered.resolve();
      await gate.promise;
      return Response.json({
        shipmentId,
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: REPRINT_LABEL_URL }],
      });
    };
    const printA = (async () => { const r = await printThroughLink(coalescedId); return { status: r.status, text: await r.text() }; })();
    const printB = (async () => { const r = await printThroughLink(coalescedId); return { status: r.status, text: await r.text() }; })();
    try {
      await entered.promise;
    } finally {
      gate.resolve();
    }
    const [resA, resB] = await Promise.all([printA, printB]);
    expect(resA).toEqual({ status: 200, text: "%PDF-1.4 reprinted sandbox label" });
    expect(resB).toEqual({ status: 200, text: "%PDF-1.4 reprinted sandbox label" });
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-COALESCE"))).toHaveLength(1);
    const attemptsCoalesced = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ pdf_reprint_attempts: number | null }>("SELECT pdf_reprint_attempts FROM labels WHERE label_id = ?", coalescedId).one().pdf_reprint_attempts);
    expect(attemptsCoalesced).toBe(1);

    // Never bought any new shipment during any reprint flow.
    expect(shipmentPosts()).toHaveLength(postsBefore);
  } finally {
    Date.now = realNow;
  }
});

test("reprint URL is persisted before download so transient 503 retries that URL across DO recreation without burning another reprint", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(pdfGetsFor(LABEL_URL)).toBe(1);
  expect(shipmentPosts()).toHaveLength(1);

  const realNow = Date.now;
  const baseNow = realNow();
  const reprintNow = baseNow + 25 * 3_600_000;
  Date.now = () => reprintNow;
  try {
    // Drop the expired original work row via alarm; alarm must never burn reprint attempts.
    await makePdfRetryDue();
    await runInDurableObject(shipStore(), async instance => { await instance.alarm(); });
    expect(await pdfWorkRows()).toBe(0);
    expect(shipmentReprints()).toHaveLength(0);

    // 1) First Print after 24h expiry: PB reprint succeeds with REPRINT_LABEL_URL,
    //    but downloading REPRINT_LABEL_URL fails with 503 -> returns 503 (not_ready),
    //    counts 1 reprint attempt, and persists REPRINT_LABEL_URL + fresh 24h pdf_expires_at in SQLite.
    const failedDownload = await printThroughLink(labelId);
    expect(failedDownload.status).toBe(503);
    expect(await failedDownload.text()).toContain("Label PDF not ready");
    expect(shipmentReprints()).toHaveLength(1);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(1);

    const persisted = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ pdf_url: string | null; pdf_expires_at: number | null; pdf_reprint_attempts: number | null; pdf_len: number }>(
        "SELECT pdf_url, pdf_expires_at, pdf_reprint_attempts, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", labelId).one());
    expect(persisted).toEqual({
      pdf_url: REPRINT_LABEL_URL,
      pdf_expires_at: reprintNow + 24 * 3_600_000,
      pdf_reprint_attempts: 1,
      pdf_len: 0,
    });
    expect(await pdfWorkRows()).toBe(1);

    // 2) Three more Prints while the PDF host is still returning 503 retry the persisted
    //    REPRINT_LABEL_URL directly without burning any additional Pitney Bowes reprints or returning 410.
    for (let retry = 2; retry <= 4; retry++) {
      Date.now = () => reprintNow + retry * 10_000;
      const stillUnavailable = await printThroughLink(labelId);
      expect(stillUnavailable.status).toBe(503);
      expect(shipmentReprints()).toHaveLength(1);
      expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(retry);
    }

    // 3) PDF host recovers; simulate Durable Object recreation (fresh StoreShipping over the same SQLite DB)
    //    and print again: retries the persisted REPRINT_LABEL_URL directly with 0 extra PB reprint calls!
    pdfFails = false;
    Date.now = () => reprintNow + 60_000;
    const recoveredBytes = await runInDurableObject(shipStore(), async (_, state) => {
      const recreated = new StoreShipping(state, configured());
      return recreated.labelPdf(labelId);
    });
    expect(typeof recoveredBytes === "string" || recoveredBytes === null).toBe(false);
    expect(new TextDecoder().decode(new Uint8Array(recoveredBytes as ArrayBuffer))).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints()).toHaveLength(1);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(5);
    expect(await pdfWorkRows()).toBe(0);

    const afterRecovery = await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ pdf_reprint_attempts: number | null; pdf_len: number }>(
        "SELECT pdf_reprint_attempts, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", labelId).one());
    expect(afterRecovery.pdf_reprint_attempts).toBe(1);
    expect(afterRecovery.pdf_len).toBeGreaterThan(0);

    // 4) Subsequent Print through the HTTP link serves from SQLite with 0 downloads and 0 reprints.
    const cached = await printThroughLink(labelId);
    expect(cached.status).toBe(200);
    expect(cached.headers.get("content-type")).toBe("application/pdf");
    expect(await cached.text()).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints()).toHaveLength(1);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(5);
    expect(shipmentPosts()).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

test("3rd reprint URL with transient 503 download still recovers across DO recreation without exhausting into 410, and only reprints again if a persisted reprint URL later expires", async () => {
  await sendOrder();
  await sendOrder({ orderId: "order:reprint-reexpire", number: 1004 });
  const boxId = await setUp();
  const buy = async (orderId: string, shipId: string, tracking: string) => {
    pbShipmentId = shipId;
    pbTracking = tracking;
    pdfFails = true;
    const res = await call("POST", `/v1/admin/orders/${encodeURIComponent(orderId)}/labels`, { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
    expect(res.status).toBe(201);
    return res.json.label.labelId as string;
  };
  const thirdAttemptId = await buy("order:abc", "SANDBOX-SHIPMENT-THIRD", "TRACK-THIRD");
  const reexpireId = await buy("order:reprint-reexpire", "SANDBOX-SHIPMENT-REEXPIRE", "TRACK-REEXPIRE");

  const realNow = Date.now;
  const baseNow = realNow();
  const t25h = baseNow + 25 * 3_600_000;
  Date.now = () => t25h;
  try {
    // Part A: 3rd-attempt edge case:
    //   Attempts 1 and 2 fail at PB (503).
    pbReprint = () => Response.json({ errors: [{ message: "server busy" }] }, { status: 503 });
    expect((await printThroughLink(thirdAttemptId)).status).toBe(503);
    expect((await printThroughLink(thirdAttemptId)).status).toBe(503);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-THIRD"))).toHaveLength(2);

    //   Attempt 3 succeeds at PB with REPRINT_LABEL_URL, but the PDF host transiently returns 503.
    //   Must return 503 (NOT 410!) because the 3rd reprint URL is persisted and still valid!
    pbReprint = shipmentId => Response.json({
      shipmentId,
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: REPRINT_LABEL_URL }],
    });
    pdfFails = true;
    const thirdTransient = await printThroughLink(thirdAttemptId);
    expect(thirdTransient.status).toBe(503);
    expect(await thirdTransient.text()).toContain("Label PDF not ready");
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-THIRD"))).toHaveLength(3);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(1);

    //   PDF host recovers and DO is recreated -> Print recovers from the persisted 3rd reprint URL with 0 extra reprints!
    pdfFails = false;
    Date.now = () => t25h + 60_000;
    const recovered = await runInDurableObject(shipStore(), async (_, state) => {
      const recreated = new StoreShipping(state, configured());
      return recreated.labelPdf(thirdAttemptId);
    });
    expect(typeof recovered === "string" || recovered === null).toBe(false);
    expect(new TextDecoder().decode(new Uint8Array(recovered as ArrayBuffer))).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-THIRD"))).toHaveLength(3);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(2);

    //   Subsequent HTTP print uses cached SQLite bytes with 0 extra downloads or reprints.
    const cachedThird = await printThroughLink(thirdAttemptId);
    expect(cachedThird.status).toBe(200);
    expect(await cachedThird.text()).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-THIRD"))).toHaveLength(3);
    expect(pdfGetsFor(REPRINT_LABEL_URL)).toBe(2);

    // Part B: If a persisted reprint URL itself expires (>24h after reprint), a later Print requests a 2nd reprint.
    Date.now = () => t25h;
    pdfFails = true;
    pbReprint = shipmentId => Response.json({
      shipmentId,
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: REPRINT_LABEL_URL }],
    });
    expect((await printThroughLink(reexpireId)).status).toBe(503);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-REEXPIRE"))).toHaveLength(1);

    // Still inside the 1st reprint URL's 24h window: another failed Print retries REPRINT_LABEL_URL without a 2nd reprint.
    Date.now = () => t25h + 12 * 3_600_000;
    expect((await printThroughLink(reexpireId)).status).toBe(503);
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-REEXPIRE"))).toHaveLength(1);

    // 25h after the 1st reprint: the 1st reprint URL expired, so now Print requests a 2nd reprint and caches it.
    Date.now = () => t25h + 25 * 3_600_000;
    pdfFails = false;
    pbReprint = shipmentId => Response.json({
      shipmentId,
      documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: REPRINT_LABEL_URL_B }],
    });
    const secondReprint = await printThroughLink(reexpireId);
    expect(secondReprint.status).toBe(200);
    expect(await secondReprint.text()).toBe("%PDF-1.4 second reprinted sandbox label");
    expect(shipmentReprints().filter(c => c.path.endsWith("/SANDBOX-SHIPMENT-REEXPIRE"))).toHaveLength(2);
    expect(pdfGetsFor(REPRINT_LABEL_URL_B)).toBe(1);
  } finally {
    Date.now = realNow;
  }
});

test("completed order with expired pdf_url still recovers its existing bought label PDF via Reprint Shipment", async () => {
  pdfFails = true;
  const labelId = await buySandboxLabel();
  expect(shipmentPosts()).toHaveLength(1);
  pdfFails = false;

  // Commerce picks up and acknowledges the label, then completes the order (version 2).
  const events = await call("GET", "/v1/labels", { scope: "ship:orders" });
  expect(events.status).toBe(200);
  expect(events.json).toHaveLength(1);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: events.json[0].eventId } })).status).toBe(200);
  await sendOrder({
    version: 2, status: "completed",
    completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-A" },
  });

  // 25 hours later, original pdf_url expired; printing the completed order's label reprints and caches it without buying a new label.
  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000;
  try {
    const printed = await printThroughLink(labelId);
    expect(printed.status).toBe(200);
    expect(printed.headers.get("content-type")).toBe("application/pdf");
    expect(await printed.text()).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints()).toHaveLength(1);
    expect(shipmentPosts()).toHaveLength(1);

    // Second print serves directly from SQLite with zero carrier calls.
    const again = await printThroughLink(labelId);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe("%PDF-1.4 reprinted sandbox label");
    expect(shipmentReprints()).toHaveLength(1);
    expect(shipmentPosts()).toHaveLength(1);
  } finally {
    Date.now = realNow;
  }
});

test("R17: fresh-tracking replay dedupe, dead v2 under v3 pending, trimmed tracking match, backfill polled recovery, and O(1) recordLabel", async () => {
  const boxId = await setUp();
  const box = JSON.stringify({ boxId, name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });

  // 1) R17-7: Replacement B has DIFFERENT (fresh) tracking from cancelled A, and B's legacy NULL-ID
  // event was ACKed -> both a new same-version recordLabel AND a pre-existing unacked record_* stay retired.
  await sendOrder({ orderId: "order:fresh-trk", number: 1041, version: 2 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_ft_a', 'order:fresh-trk', 1, 1, 'PM', ?, 28, 'USPS', 'OLD-TRACK-A', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-FT-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_ft_b', 'order:fresh-trk', 2, 1, 'PM', ?, 28, 'USPS', 'FRESH-TRACK-B', x'', 'bought', 'staff@example.test', '2026-10-19T22:02:00.000Z', 935, 'SHIP-FT-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_ft_b_ack', 'order:fresh-trk', 2, 'USPS', 'FRESH-TRACK-B', '2026-10-19T22:02:00.000Z', '2026-10-19T22:03:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_ft_b_pre_rec', 'order:fresh-trk', 2, 'USPS', 'FRESH-TRACK-B', '2026-10-19T22:04:00.000Z', 'record_ft_pre')");
  });
  const freshReplay = await shipStore().recordLabel({ orderId: "order:fresh-trk", version: 2, carrier: "USPS", tracking: "FRESH-TRACK-B" });

  // 2) R17-8: Cancelled v1 A, cancel_pending v3 B, NO v2 label -> pre-existing v2 synthetic replay is
  // lazily retired on the very first poll (not kept in label_events_pending on every poll!).
  await sendOrder({ orderId: "order:v1c-v3p", number: 1042, version: 3 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_v1c', 'order:v1c-v3p', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-V1C-V3P', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-13-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_v3p', 'order:v1c-v3p', 3, 1, 'PM', ?, 28, 'USPS', 'TRK-V1C-V3P', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:02:00.000Z', 935, 'SHIP-13-3')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_v2_dead_rec', 'order:v1c-v3p', 2, 'USPS', 'TRK-V1C-V3P', '2026-10-19T22:01:30.000Z', 'record_v2_dead')");
  });

  // 3) R17-9: Legacy NULL-ID event holding a cancel_pending label's tracking with trailing ASCII/NBSP
  // whitespace is suppressed on GET /v1/labels.
  await sendOrder({ orderId: "order:trim-trk", number: 1043, version: 1 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_trim_p', 'order:trim-trk', 1, 1, 'PM', ?, 28, 'USPS', '9400100000000000000011', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-TRIM-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_trim_space', 'order:trim-trk', 1, 'USPS', '9400100000000000000011 ', '2026-10-19T22:00:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_trim_nbsp', 'order:trim-trk', 1, 'USPS', '9400100000000000000011\u00A0', '2026-10-19T22:00:00.000Z')");
  });

  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    for (const id of [freshReplay.eventId, "lbl_ft_b_pre_rec", "lbl_v2_dead_rec"]) {
      const row = sql.exec<{ retired: number; acked_at: string | null }>("SELECT retired, acked_at FROM label_events WHERE event_id = ?", id).one();
      expect(row).toEqual({ retired: 1, acked_at: "retired" });
    }
    // Trailing-space pending events stay held back (not retired).
    for (const id of ["lbl_trim_space", "lbl_trim_nbsp"]) {
      expect(sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = ?", id).one().retired).toBe(0);
    }
  });
  // R18-4: restoring label_trim_p (1070001) with two duplicate NULL-ID events (ASCII space vs NBSP)
  // delivers ONLY ONE event ID with trimmed tracking and lazily retires the duplicate!
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_trim_p/cancel")).status).toBe(422);
  const restoredTrim = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(restoredTrim).toEqual([
    expect.objectContaining({ eventId: "lbl_trim_space", orderId: "order:trim-trk", tracking: "9400100000000000000011" }),
  ]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = 'lbl_trim_nbsp'").one().retired).toBe(1);
  });
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_trim_space" } })).status).toBe(200);

  // R18-1: while A's boundary-time v2 replay awaits its ACK, a poll after B's genuine post-cancel NULL-ID
  // event exists delivers B's genuine event (never retiring it as a duplicate of A's boundary replay),
  // and ACKing A's boundary replay afterwards still leaves B's event deliverable until ACKed!
  await sendOrder({ orderId: "order:r18-boundary", number: 1046, version: 2 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_r18_a', 'order:r18-boundary', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R18-BND', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-R18-1')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, polled_at) VALUES ('lbl_r18_a_bnd', 'order:r18-boundary', 2, 'USPS', 'TRK-R18-BND', '2026-10-19T22:01:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r18_b', 'order:r18-boundary', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-R18-BND', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z', 935, 'SHIP-R18-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_r18_b_post', 'order:r18-boundary', 2, 'USPS', 'TRK-R18-BND', '2026-10-19T22:01:00.001Z')");
  });
  const r18Poll1 = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(r18Poll1.some((e: { eventId: string }) => e.eventId === "lbl_r18_b_post")).toBe(true);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_r18_a_bnd" } })).status).toBe(200);
  const r18Poll2 = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(r18Poll2.some((e: { eventId: string }) => e.eventId === "lbl_r18_b_post")).toBe(true);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_r18_b_post" } })).status).toBe(200);

  // R18-5: a backlog of > 8 held cancel_pending orders returns [] cleanly with bounded poll cache.
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < 12; i++) {
      const oid = `order:held-backlog-${i}`;
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
        VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, ?)`,
        `lbl_hb_${i}`, oid, box, `TRK-HB-${i}`, `SHIP-HB-${i}`);
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T22:00:00.000Z')",
        `ev_hb_${i}`, oid, `TRK-HB-${i}`);
    }
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);

  // 4) R17-5: Upgrade backfill on an already-restored live unbound bought label B with BOTH a previously
  // polled, retired, unacked record_* AND a fresh waiting record_* recovers the polled retired event so
  // BOTH event IDs are deliverable on GET /v1/labels!
  await sendOrder({ orderId: "order:backfill-rec", number: 1044, version: 2 });
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_bf_a', 'order:backfill-rec', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-BF-REC', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-BF-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_bf_b', 'order:backfill-rec', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-BF-REC', x'', 'bought', 'staff@example.test', '2026-10-19T22:02:00.000Z', 935, 'SHIP-BF-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired, polled_at) VALUES ('lbl_bf_polled_ret', 'order:backfill-rec', 2, 'USPS', 'TRK-BF-REC', '2026-10-19T22:03:00.000Z', NULL, 'record_bf_1', 1, '2026-10-19T22:03:30.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired) VALUES ('lbl_bf_fresh_wait', 'order:backfill-rec', 2, 'USPS', 'TRK-BF-REC', '2026-10-19T22:04:00.000Z', NULL, 'record_bf_2', 0)");
    sql.exec("DELETE FROM store_meta WHERE key = 'legacy_events_backfill_v'");
    (instance as unknown as { backfillLegacyChunk(): boolean }).backfillLegacyChunk();
  });
  const afterBackfill = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(afterBackfill.some((e: { eventId: string }) => e.eventId === "lbl_bf_polled_ret")).toBe(true);
  expect(afterBackfill.some((e: { eventId: string }) => e.eventId === "lbl_bf_fresh_wait")).toBe(true);

  // 5) R17-11: N successive recordLabel inserts on an order with zero matching labels perform 0 reads of label_events.
  await sendOrder({ orderId: "order:o1-rec", number: 1045, version: 1 });
  let eventReads = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const origExec = state.storage.sql.exec.bind(state.storage.sql);
    state.storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("label_events")) eventReads++;
      return origExec(query, ...bindings);
    }) as typeof state.storage.sql.exec;
    try {
      for (let i = 0; i < 10; i++) {
        await instance.recordLabel({ orderId: "order:o1-rec", version: 1, carrier: "USPS", tracking: `O1-TRK-${i}` });
      }
    } finally {
      state.storage.sql.exec = origExec;
    }
  });
  expect(eventReads).toBe(0);

  // 6) R18-6: With an unbound live bought label AND 10 prior ACKed events on unrelated tracking numbers
  // on the same (order_id, version), recordLabel executes only 1 indexed LIMIT 1 lookup (never reading
  // unrelated ACKed events).
  await sendOrder({ orderId: "order:o1-acked", number: 1047, version: 1 });
  let maxRowsReturned = 0;
  let directLabelEventReads = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_o1_b', 'order:o1-acked', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-O1-TARGET', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-O1-B')`, box);
    for (let i = 0; i < 10; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES (?, 'order:o1-acked', 1, 'USPS', ?, '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z')",
        `ev_o1_unrel_${i}`, `TRK-O1-UNREL-${i}`);
    }
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const cursor = origExec(query, ...bindings);
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM label_events")) {
        directLabelEventReads++;
      }
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM unbound_acked_events")) {
        const origToArray = cursor.toArray.bind(cursor);
        cursor.toArray = () => {
          const arr = origToArray();
          if (arr.length > maxRowsReturned) maxRowsReturned = arr.length;
          return arr;
        };
      }
      return cursor;
    }) as typeof sql.exec;
    try {
      await instance.recordLabel({ orderId: "order:o1-acked", version: 1, carrier: "USPS", tracking: "TRK-O1-TARGET" });
    } finally {
      sql.exec = origExec;
    }
  });
  expect(directLabelEventReads).toBe(0);
  expect(maxRowsReturned).toBeLessThanOrEqual(1);

  // 7) R19-2: Earlier B bought at 22:00 with its NULL-ID event queued at 22:00, later A bought at
  // 22:00:01 -> confirming A's cancellation preserves B's pre-A 22:00 event and delivers it on poll!
  await sendOrder({ orderId: "order:r19-pre-a", number: 1048, version: 1 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r19_pre_b', 'order:r19-pre-a', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R19-PREA', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R19-PREB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_r19_pre_b', 'order:r19-pre-a', 1, 'USPS', 'TRK-R19-PREA', '2026-10-19T22:00:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r19_later_a', 'order:r19-pre-a', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R19-PREA', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:01.000Z', 935, 'SHIP-R19-LATA')`, box);
  });
  pbCancel = null;
  expect((await call("POST", "/v1/admin/labels/label_r19_later_a/cancel")).status).toBe(200);
  const preAPoll = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(preAPoll.some((e: { eventId: string }) => e.eventId === "lbl_r19_pre_b")).toBe(true);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_r19_pre_b" } })).status).toBe(200);

  // 8) R19-3: Upgrade startup backfill does NOT query labels for fully-ACKed orders!
  let backfillLabelQueries = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    // Mark every existing unacked event acked so only fully-ACKed orders remain.
    sql.exec("UPDATE label_events SET acked_at = '2026-10-19T23:59:00.000Z' WHERE acked_at IS NULL");
    for (let i = 0; i < 5; i++) {
      const oid = `order:acked-hist-${i}`;
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
        VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, ?)`,
        `lbl_ah_${i}`, oid, box, `TRK-AH-${i}`, `SHIP-AH-${i}`);
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', ?)",
        `ev_ah_${i}`, oid, `TRK-AH-${i}`, `lbl_ah_${i}`);
    }
    sql.exec("DELETE FROM store_meta WHERE key = 'legacy_events_backfill_v'");
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM labels")) backfillLabelQueries++;
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      (instance as unknown as { backfillLegacyChunk(): boolean }).backfillLegacyChunk();
    } finally {
      sql.exec = origExec;
    }
  });
  expect(backfillLabelQueries).toBe(0);

  // 9) R19-4, R20-4, R21-2: 65 interleaved mixed-version held orders (cancelled v1 + cancel_pending v2 +
  // bought v3/v4 with legacy events on v3/v4) execute ZERO inner label_events queries and read at most
  // 1 row per labels probe (never loading m labels!).
  let pollEventSelects = 0;
  let maxLabelRowsPerQuery = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    for (let o = 0; o < 65; o++) {
      const oid = `order:interleaved-${o}`;
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
        VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', 'cancelled', 'staff@example.test', '2026-10-19T21:00:00.000Z', '2026-10-19T21:01:00.000Z', 935, ?)`,
        `lbl_il_c_${o}`, oid, box, `TRK-IL-${o}`, `SHIP-IL-C-${o}`);
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
        VALUES (?, ?, 2, 1, 'PM', ?, 28, 'USPS', ?, x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, ?)`,
        `lbl_il_p_${o}`, oid, box, `TRK-IL-${o}`, `SHIP-IL-P-${o}`);
      for (const ver of [3, 4]) {
        sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
          VALUES (?, ?, ?, 1, 'PM', ?, 28, 'USPS', ?, x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, ?)`,
          `lbl_il_b_${o}_${ver}`, oid, ver, box, `TRK-IL-${o}`, `SHIP-IL-B-${o}-${ver}`);
      }
    }
    for (const ver of [3, 4]) {
      for (let o = 0; o < 65; o++) {
        sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, ?, ?, 'USPS', ?, '2026-10-19T22:06:00.000Z')",
          `ev_il_${ver}_${o}`, `order:interleaved-${o}`, ver, `TRK-IL-${o}`);
      }
    }
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const cursor = origExec(query, ...bindings);
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("label_events")) pollEventSelects++;
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM labels")) {
        const origToArray = cursor.toArray.bind(cursor);
        cursor.toArray = () => {
          const arr = origToArray();
          if (arr.length > maxLabelRowsPerQuery) maxLabelRowsPerQuery = arr.length;
          return arr;
        };
      }
      return cursor;
    }) as typeof sql.exec;
    try {
      const res = await instance.listLabels();
      expect(res).toMatchObject({ ok: true, body: [] });
    } finally {
      sql.exec = origExec;
    }
  });
  // Only the single outer cursor query touches label_events, and every labels check reads at most 1 row!
  expect(pollEventSelects).toBe(1);
  expect(maxLabelRowsPerQuery).toBeLessThanOrEqual(1);
  // R22-3: Poll 1 lazily marked 100 rows held = 1, Poll 2 marks the remaining 30, and Poll 3 skips all
  // 130 held rows in O(1) via label_events_deliverable (0 labels queries)!
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  let poll3LabelQueries = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const origExec = state.storage.sql.exec.bind(state.storage.sql);
    state.storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM labels")) poll3LabelQueries++;
      return origExec(query, ...bindings);
    }) as typeof state.storage.sql.exec;
    try {
      expect(await instance.listLabels()).toMatchObject({ ok: true, body: [] });
    } finally {
      state.storage.sql.exec = origExec;
    }
  });
  expect(poll3LabelQueries).toBe(0);

  // 10) R20-2: Earlier B (22:00, event 22:00) is cancel_pending while later A (22:00:01) confirms cancel ->
  // B's pre-A 22:00 event is preserved (not retired), so if B's cancel rolls back to bought it delivers!
  await sendOrder({ orderId: "order:r20-pend-b", number: 1052, version: 1 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r20_pb', 'order:r20-pend-b', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R20-PB', x'', 'cancel_pending', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R20-PB')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_r20_pb_ev', 'order:r20-pend-b', 1, 'USPS', 'TRK-R20-PB', '2026-10-19T22:00:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r20_pa', 'order:r20-pend-b', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R20-PB', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:01.000Z', 935, 'SHIP-R20-PA')`, box);
  });
  pbCancel = null;
  expect((await call("POST", "/v1/admin/labels/label_r20_pa/cancel")).status).toBe(200);
  await runInDurableObject(shipStore(), async (_, state) => {
    // B's 22:00 event stayed unretired (held = 1 while B is still cancel_pending).
    expect(state.storage.sql.exec<{ retired: number; held: number }>("SELECT retired, held FROM label_events WHERE event_id = 'lbl_r20_pb_ev'").one()).toEqual({ retired: 0, held: 1 });
  });
  // Restoring B back to bought via 1070001 clears held = 0 and makes B's 22:00 event immediately deliverable!
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_r20_pb/cancel")).status).toBe(422);
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ eventId: "lbl_r20_pb_ev", tracking: "TRK-R20-PB" }),
  ]);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "lbl_r20_pb_ev" } })).status).toBe(200);

  // 11) R20-3a & R20-3b: Disjoint cancelled windows [22:10, 22:11] and [22:20, 22:21] with unbound v2 B
  // bought at 22:11:
  // (a) Boundary replay at 22:11 loses to genuine NULL-ID event in the gap at 22:12 (22:12 delivers, 22:11 retired).
  // (b) Once 22:12 is ACKed, even an ACKed boundary row at 22:20 does not mask 22:12, so a v2 recordLabel replay retires!
  await sendOrder({ orderId: "order:r20-gap", number: 1053, version: 2 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('lbl_gap_c1', 'order:r20-gap', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R20-GAP', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:10:00.000Z', '2026-10-19T22:11:00.000Z', 935, 'SHIP-GAP-1')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('lbl_gap_b', 'order:r20-gap', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-R20-GAP', x'', 'bought', 'staff@example.test', '2026-10-19T22:11:00.000Z', 935, 'SHIP-GAP-B')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('lbl_gap_c2', 'order:r20-gap', 3, 1, 'PM', ?, 28, 'USPS', 'TRK-R20-GAP', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:20:00.000Z', '2026-10-19T22:21:00.000Z', 935, 'SHIP-GAP-2')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_gap_bnd11', 'order:r20-gap', 2, 'USPS', 'TRK-R20-GAP', '2026-10-19T22:11:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_gap_real12', 'order:r20-gap', 2, 'USPS', 'TRK-R20-GAP', '2026-10-19T22:12:00.000Z')");
  });
  const gapPoll = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(gapPoll).toEqual([expect.objectContaining({ eventId: "ev_gap_real12", tracking: "TRK-R20-GAP" })]);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "ev_gap_real12" } })).status).toBe(200);
  await runInDurableObject(shipStore(), async (_, state) => {
    // Insert a newer ACKed boundary row at 22:20 (inside [22:20, 22:21]) — must NOT mask the definitive ACK at 22:12!
    state.storage.sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('ev_gap_bnd20', 'order:r20-gap', 2, 'USPS', 'TRK-R20-GAP', '2026-10-19T22:20:00.000Z', '2026-10-19T22:20:00.000Z')");
  });
  const gapReplay = await shipStore().recordLabel({ orderId: "order:r20-gap", version: 2, carrier: "USPS", tracking: "TRK-R20-GAP" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ retired: number }>("SELECT retired FROM label_events WHERE event_id = ?", gapReplay.eventId).one().retired).toBe(1);
  });

  // 10) R19-5: Deferred retirement is strictly bounded per poll (at most 100 UPDATEs per poll),
  // draining 120 obsolete legacy rows across 2 polls and then delivering the trailing live event.
  let poll1Updates = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('lbl_obs_c', 'order:obs-prefix', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-OBS-C', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z', 935, 'SHIP-OBS-C')`, box);
    for (let i = 0; i < 120; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, 'order:obs-prefix', 2, 'USPS', 'TRK-OBS-C', '2026-10-19T22:02:00.000Z')", `ev_obs_${i}`);
    }
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_after_obs', 'order:after-obs', 1, 'USPS', 'TRK-AFTER-OBS', '2026-10-19T22:03:00.000Z')");
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("UPDATE LABEL_EVENTS")) poll1Updates++;
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const p1 = await instance.listLabels();
      expect(p1).toMatchObject({ ok: true, body: [] });
    } finally {
      sql.exec = origExec;
    }
  });
  expect(poll1Updates).toBe(100);
  const poll2 = (await call("GET", "/v1/labels", { scope: "ship:orders" })).json;
  expect(poll2).toEqual([expect.objectContaining({ eventId: "ev_after_obs", tracking: "TRK-AFTER-OBS" })]);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "ev_after_obs" } })).status).toBe(200);

  // 12) R21-3: Held bound cancel_pending purchases set held = 1 immediately so label_events_deliverable
  // skips them in O(1), and 1070001 restore clears held = 0 so the event immediately delivers!
  await sendOrder({ orderId: "order:r21-held-bound", number: 1055, version: 1 });
  pbShipmentId = "SANDBOX-SHIPMENT-R21-HELD";
  const heldBought = await call("POST", "/v1/admin/orders/order%3Ar21-held-bound/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(heldBought.status).toBe(201);
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", `/v1/admin/labels/${heldBought.json.label.labelId}/cancel`)).status).toBe(503);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ held: number }>("SELECT held FROM label_events WHERE label_id = ?", heldBought.json.label.labelId).one().held).toBe(1);
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", `/v1/admin/labels/${heldBought.json.label.labelId}/cancel`)).status).toBe(422);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ held: number }>("SELECT held FROM label_events WHERE label_id = ?", heldBought.json.label.labelId).one().held).toBe(0);
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ orderId: "order:r21-held-bound" }),
  ]);

  // 13) R21-4 & R24-3: Resumable row-chunked backfill skips retired unpolled rows and resumes strictly
  // past legacy_events_backfill_cursor (seq) without revisiting earlier rows or loading order history!
  const visitedOrders: string[] = [];
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE label_events SET acked_at = '2026-10-19T23:59:00.000Z' WHERE acked_at IS NULL");
    // Already-retired unpolled row (must NOT query track_labels/labels!).
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, retired) VALUES ('ev_r21_ret_skip', 'order:zz-ret-skip', 1, 'USPS', 'TRK-R21-RS', '2026-10-19T22:00:00.000Z', 1)");
    // Row at/before cursor (must NOT be revisited) and row after cursor (MUST be visited).
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, retired) VALUES ('ev_r21_before', 'order:zz-1-before', 1, 'USPS', 'TRK-R21-B1', '2026-10-19T22:00:00.000Z', 0)");
    const beforeSeq = sql.exec<{ seq: number }>("SELECT seq FROM label_events WHERE event_id = 'ev_r21_before'").one().seq;
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, retired) VALUES ('ev_r21_after', 'order:zz-2-after', 1, 'USPS', 'TRK-R21-A2', '2026-10-19T22:00:00.000Z', 0)");
    sql.exec("DELETE FROM store_meta WHERE key = 'legacy_events_backfill_v'");
    sql.exec("INSERT OR REPLACE INTO store_meta (key, value) VALUES ('legacy_events_backfill_cursor', ?)", String(beforeSeq));
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if ((query.includes("FROM track_labels") || query.includes("FROM labels")) && typeof bindings[0] === "string" && !visitedOrders.includes(bindings[0])) {
        visitedOrders.push(bindings[0]);
      }
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      (instance as unknown as { backfillLegacyChunk(): boolean }).backfillLegacyChunk();
    } finally {
      sql.exec = origExec;
    }
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_v'").one().value).toBe("8");
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_cursor'").toArray()).toEqual([]);
  });
  expect(visitedOrders).toEqual(["order:zz-2-after"]);

  // 14) R22-3 (legacy NULL-ID hold on cancel_pending) & R24-2/R24-3/R25-1..3:
  await sendOrder({ orderId: "order:r22-held-null", number: 1058, version: 1 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_r22_hn', 'order:r22-held-null', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R22-HN', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z', 935, 'SHIP-R22-HN')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_r22_hn', 'order:r22-held-null', 1, 'USPS', 'TRK-R22-HN', '2026-10-19T22:00:00.000Z')");
  });
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  expect((await call("POST", "/v1/admin/labels/label_r22_hn/cancel")).status).toBe(503);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ held: number; acked_at: string | null }>("SELECT held, acked_at FROM label_events WHERE event_id = 'ev_r22_hn'").one()).toEqual({ held: 1, acked_at: "held" });
  });
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_r22_hn/cancel")).status).toBe(422);
  await runInDurableObject(shipStore(), async (_, state) => {
    expect(state.storage.sql.exec<{ held: number; acked_at: string | null }>("SELECT held, acked_at FROM label_events WHERE event_id = 'ev_r22_hn'").one()).toEqual({ held: 0, acked_at: null });
  });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json.some((e: { eventId: string }) => e.eventId === "ev_r22_hn")).toBe(true);
  expect((await call("POST", "/v1/labels/ack", { scope: "ship:orders", body: { eventId: "ev_r22_hn" } })).status).toBe(200);

  // 15) R25-2: Classifying 1 pending legacy event on an order where 50 labels reused the same tracking
  // number executes strictly O(1)-row LIMIT 1 probes (never materializing or sorting all 50 labels!).
  await sendOrder({ orderId: "order:r25-many-reuse", number: 1063, version: 2 });
  let maxTrackLabelRows = 0;
  await runInDurableObject(shipStore(), async (instance, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE label_events SET acked_at = '2026-10-19T23:59:00.000Z' WHERE acked_at IS NULL");
    for (let i = 0; i < 49; i++) {
      const sec = String(i).padStart(2, "0");
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
        VALUES (?, 'order:r25-many-reuse', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-R25-50', x'', 'cancelled', 'staff@example.test', ?, ?, 935, ?)`,
        `lbl_r25_c_${i}`, box, `2026-10-19T22:00:${sec}.000Z`, `2026-10-19T22:00:${sec}.500Z`, `SHIP-R25-${i}`);
    }
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('lbl_r25_live', 'order:r25-many-reuse', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-R25-50', x'', 'bought', 'staff@example.test', '2026-10-19T22:05:00.000Z', 935, 'SHIP-R25-LIVE')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_r25_live', 'order:r25-many-reuse', 2, 'USPS', 'TRK-R25-50', '2026-10-19T22:05:01.000Z')");
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const cur = origExec(query, ...bindings);
      if (query.trim().toUpperCase().startsWith("SELECT") && (query.includes("FROM track_labels") || query.includes("FROM labels"))) {
        const origToArray = cur.toArray.bind(cur);
        cur.toArray = () => {
          const arr = origToArray();
          if (arr.length > maxTrackLabelRows) maxTrackLabelRows = arr.length;
          return arr;
        };
      }
      return cur;
    }) as typeof sql.exec;
    try {
      const res = await instance.listLabels();
      expect(res).toMatchObject({ ok: true, body: [expect.objectContaining({ eventId: "ev_r25_live" })] });
    } finally {
      sql.exec = origExec;
    }
  });
  expect(maxTrackLabelRows).toBeLessThanOrEqual(1);

  // 16) R25-3: Confirmed cancellation on a bound purchase with 200 acknowledged events on the same order
  // updates the bound event directly via bound_label_events and reads 0 acknowledged events!
  await sendOrder({ orderId: "order:r25-bound-cancel", number: 1064, version: 1 });
  pbShipmentId = "SANDBOX-SHIPMENT-R25-BC";
  pbCancel = null;
  const r25Bought = await call("POST", "/v1/admin/orders/order%3Ar25-bound-cancel/labels", {
    body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" },
  });
  expect(r25Bought.status).toBe(201);
  let cancelEventSelects = 0;
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    for (let i = 0; i < 200; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES (?, 'order:r25-bound-cancel', 1, 'USPS', ?, '2026-10-19T21:00:00.000Z', '2026-10-19T21:05:00.000Z')",
        `ev_r25_hist_${i}`, `TRK-R25-HIST-${i}`);
    }
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM label_events")) {
        cancelEventSelects++;
      }
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const cancelled = await shipStore().cancelLabel(r25Bought.json.label.labelId);
      expect(cancelled).toMatchObject({ ok: true });
    } finally {
      sql.exec = origExec;
    }
    const row = sql.exec<{ retired: number; acked_at: string | null }>(
      "SELECT retired, acked_at FROM label_events WHERE label_id = ?", r25Bought.json.label.labelId).one();
    expect(row).toEqual({ retired: 1, acked_at: "retired" });
  });
  expect(cancelEventSelects).toBe(0);

  // 17) R25-1: TRUE pre-upgrade origin/main DB fixture test!
  // Reconstruct exact origin/main schema (no new columns, no sidecars, no triggers, ONLY origin/main's
  // label_events_waiting + labels_by_order), seed 120 acknowledged historical events + 1 pre-upgrade label
  // + 1 pending legacy NULL-id event, then construct StoreShipping(state, env) for the very first time:
  // (a) Constructor runs 0 new CREATE INDEX on label_events/labels and 0 backfill scans.
  // (b) First listLabels() runs 0 CREATE INDEX, processes AT MOST 50 sidecar rows, and schedules follow-up alarm.
  // (c) Incremental alarms drain sidecars + pending chunks (<= 50 rows each) until sidecars_v="1" & backfill_v="8",
  //     after which GET /v1/labels cleanly delivers the pending legacy event!
  const preUpgradeStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`${site}:preupgrade-origin-main`));
  await runInDurableObject(preUpgradeStore, async (_, state) => {
    const sql = state.storage.sql;
    for (const trig of [
      "labels_ai_track", "labels_au_track", "labels_ad_track",
      "labels_ai_cancel_spans", "labels_au_cancel_spans_add", "labels_au_cancel_spans_rebuild", "labels_ad_cancel_spans_rebuild",
      "label_events_ai_order", "label_events_ai_bound", "label_events_au_bound",
      "label_events_ai_unbound_acked", "label_events_au_unbound_acked",
      "label_events_ai_pending_unbound", "label_events_au_pending_unbound",
      "label_events_ai_retired_unbound", "label_events_au_retired_unbound", "label_events_ad_cleanup",
    ]) {
      sql.exec(`DROP TRIGGER IF EXISTS ${trig}`);
    }
    for (const tbl of ["bound_label_events", "unbound_acked_events", "pending_unbound_events", "retired_unbound_events", "track_labels", "track_cancelled_spans", "ver_cancelled_spans", "order_event_index", "label_events", "labels"]) {
      sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    // Exact origin/main schema (zero new columns, zero new indexes):
    sql.exec(`CREATE TABLE label_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL,
      version INTEGER NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      created_at TEXT NOT NULL, acked_at TEXT)`);
    sql.exec("CREATE INDEX label_events_waiting ON label_events (acked_at, seq)");
    sql.exec(`CREATE TABLE labels (
      label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
      service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
    sql.exec("CREATE INDEX labels_by_order ON labels (order_id, created_at)");
    sql.exec("DELETE FROM store_meta");
    await state.storage.deleteAlarm();

    // Seed pre-upgrade labels + 120 acknowledged historical events + 1 pending legacy event + v1/v2 same-track order (R26-2)
    // + completed order for mid-backfill listOrders check (R26-3) + 105 deferred legacy rows for bound-purchase non-starvation (R26-4)!
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_preupg_live', 'order:preupg-1', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-PREUPG-LIVE', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_preupg_v1', 'order:preupg-v12', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-PREUPG-V12', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_preupg_v2', 'order:preupg-v12', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-PREUPG-V12', x'', 'bought', 'staff@example.test', '2026-10-19T22:01:00.000Z')`, box);
    for (let i = 1; i <= 120; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T21:00:00.000Z', '2026-10-19T21:05:00.000Z')",
        `ev_preupg_ack_${i}`, `order:preupg-hist-${i}`, `TRK-PREUPG-HIST-${i}`);
    }
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_preupg_live', 'order:preupg-1', 1, 'USPS', 'TRK-PREUPG-LIVE', '2026-10-19T22:00:00.000Z')");
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_preupg_v2', 'order:preupg-v12', 2, 'USPS', 'TRK-PREUPG-V12', '2026-10-19T22:01:00.000Z')");
    for (let i = 1; i <= 105; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, 'order:preupg-1', 1, 'USPS', ?, '2026-10-19T22:02:00.000Z')",
        `ev_preupg_def_${i}`, `TRK-PREUPG-DEF-${i}`);
    }
    const compRec = JSON.stringify({
      orderId: "order:preupg-comp", number: 2001, version: 2, status: "completed", test: true,
      shipTo: { name: "Ada", line1: "1 Main St", city: "Austin", region: "TX", postalCode: "78701", country: "US" },
      lines: [{ name: "Mug", quantity: 1, weightOz: 8 }],
      completed: { at: "2026-10-19T23:00:00.000Z" },
    });
    sql.exec("INSERT OR REPLACE INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:preupg-comp', 2, ?, '2026-10-19T22:00:00.000Z', '2026-10-19T23:00:00.000Z')", compRec);

    const constructorCreatedIndexes: string[] = [];
    let constructorFullScans = 0;
    const origExec = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const upper = query.trim().toUpperCase();
      if (upper.startsWith("CREATE INDEX") && (upper.includes("ON LABEL_EVENTS ") || upper.includes("ON LABELS "))) {
        constructorCreatedIndexes.push(query.trim());
      }
      if (upper.startsWith("SELECT") && !upper.includes("COALESCE(MAX(") && (upper.includes("FROM LABEL_EVENTS") || upper.includes("FROM LABELS"))) {
        constructorFullScans++;
      }
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    let upgraded: StoreShipping;
    try {
      upgraded = new StoreShipping(state, env);
    } finally {
      sql.exec = origExec;
    }
    // Only origin/main's already-existing indexes (no-op IF NOT EXISTS), zero new indexes, zero table scans!
    expect(constructorCreatedIndexes).toEqual([
      "CREATE INDEX IF NOT EXISTS label_events_waiting ON label_events (acked_at, seq)",
      "CREATE INDEX IF NOT EXISTS labels_by_order ON labels (order_id, created_at)",
    ]);
    expect(constructorFullScans).toBe(0);
    expect(sql.exec<{ name: string }>("PRAGMA index_list('label_events')").toArray().map(r => r.name).filter(n => !n.startsWith("sqlite_autoindex_"))).toEqual(["label_events_waiting"]);
    expect(sql.exec<{ name: string }>("PRAGMA index_list('labels')").toArray().map(r => r.name).filter(n => !n.startsWith("sqlite_autoindex_"))).toEqual(["labels_by_order"]);
    // Fixed watermark captured in constructor before any post-upgrade purchase!
    const targets = JSON.parse(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecar_targets'").one().value) as { labelRowid: number; eventSeq: number };
    expect(targets).toEqual({ labelRowid: 3, eventSeq: 227 });

    // R26-1 & R26-4: Insert a post-upgrade bound purchase BEFORE the first poll!
    // Triggers populate track_labels / order_event_index / bound_label_events, yet sidecars_v MUST stay unset
    // AND the first poll MUST immediately deliver this bound purchase even behind 105 deferred legacy rows!
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, shipment_id)
      VALUES ('lbl_post_upg', 'order:post-upg', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-POST-UPG', x'', 'bought', 'staff@example.test', '2026-10-19T22:10:00.000Z', 'SHIP-POST-UPG')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('ev_post_upg', 'order:post-upg', 1, 'USPS', 'TRK-POST-UPG', '2026-10-19T22:10:00.000Z', 'lbl_post_upg')");

    // R26-2: Mid-backfill cancel of v1 label MUST NOT retire still-bought v2 unbound event sharing tracking!
    pbCancel = null;
    sql.exec("UPDATE labels SET shipment_id = 'SHIP-PREUPG-V1' WHERE label_id = 'lbl_preupg_v1'");
    const midCancel = await upgraded.cancelLabel("lbl_preupg_v1");
    expect(midCancel).toMatchObject({ ok: true });
    expect(sql.exec<{ retired: number; acked_at: string | null }>("SELECT retired, acked_at FROM label_events WHERE event_id = 'ev_preupg_v2'").one()).toEqual({ retired: 0, acked_at: null });

    // R26-3: Mid-backfill listOrders() executes ZERO SELECT ... FROM label_events scans on completed orders!
    let midListOrderEventSelects = 0;
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("SELECT") && query.includes("FROM label_events")) midListOrderEventSelects++;
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const midOrders = await upgraded.listOrders();
      expect(midOrders.some(o => o.order.orderId === "order:preupg-comp")).toBe(true);
    } finally {
      sql.exec = origExec;
    }
    expect(midListOrderEventSelects).toBe(0);

    // First poll on upgraded store: zero CREATE INDEX, bounded <= 50-row sidecar chunk, follow-up alarm scheduled,
    // AND delivers post-upgrade bound ev_post_upg immediately despite 105 deferred legacy rows ahead of it!
    let pollCreateIndexes = 0;
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.trim().toUpperCase().startsWith("CREATE INDEX")) pollCreateIndexes++;
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const firstPoll = await upgraded.listLabels();
      expect(firstPoll).toMatchObject({ ok: true });
      const polledEvents = (firstPoll as { ok: true; body: { eventId: string }[] }).body;
      expect(polledEvents.some(e => e.eventId === "ev_post_upg")).toBe(true);
    } finally {
      sql.exec = origExec;
    }
    expect(pollCreateIndexes).toBe(0);
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecars_v'").toArray()).toEqual([]);
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecar_backfill_cursor'").toArray()).toHaveLength(1);
    expect(await state.storage.getAlarm()).not.toBeNull();

    // R27-4 / R28-2: Drain bounded <= 50 total-trigger-expanded-row-write alarms until sidecars + pending
    // backfill complete, counting BOTH SQL write statements AND actual SQLite `cursor.rowsWritten`
    // (including trigger-expanded sidecar writes and store_meta writes!).
    // R27-2: Also inject 10 new unacknowledged post-upgrade purchases on EVERY alarm wake to prove
    // Phase 3 stays strictly bounded by the fixed upgrade watermark and terminates cleanly!
    let alarmSteps = 0;
    let maxWritesInWake = 0;
    let maxRowsWrittenInWake = 0;
    let postUpgBatch = 0;
    while ((await state.storage.getAlarm()) !== null && alarmSteps < 30) {
      await state.storage.deleteAlarm();
      postUpgBatch++;
      for (let j = 1; j <= 10; j++) {
        const lid = `lbl_post_burst_${postUpgBatch}_${j}`;
        const eid = `ev_post_burst_${postUpgBatch}_${j}`;
        sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, shipment_id)
          VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', 'bought', 'staff@example.test', '2026-10-19T22:15:00.000Z', ?)`,
          lid, `order:post-burst-${postUpgBatch}-${j}`, box, `TRK-POST-BURST-${postUpgBatch}-${j}`, `SHIP-PB-${postUpgBatch}-${j}`);
        sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T22:15:00.000Z', ?)",
          eid, `order:post-burst-${postUpgBatch}-${j}`, `TRK-POST-BURST-${postUpgBatch}-${j}`, lid);
      }
      let wakeWrites = 0;
      let wakeRowsWritten = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const upper = query.trim().toUpperCase();
        const cur = origExec(query, ...bindings);
        if (upper.startsWith("INSERT") || upper.startsWith("UPDATE") || upper.startsWith("DELETE") || upper.startsWith("REPLACE")) {
          wakeWrites++;
          wakeRowsWritten += cur.rowsWritten;
        }
        return cur;
      }) as typeof sql.exec;
      try {
        await upgraded.alarm();
      } finally {
        sql.exec = origExec;
      }
      if (wakeWrites > maxWritesInWake) maxWritesInWake = wakeWrites;
      if (wakeRowsWritten > maxRowsWrittenInWake) maxRowsWrittenInWake = wakeRowsWritten;
      alarmSteps++;
    }
    expect(maxWritesInWake).toBeLessThanOrEqual(50);
    expect(maxRowsWrittenInWake).toBeLessThanOrEqual(50);
    expect(alarmSteps).toBeGreaterThanOrEqual(8);
    expect(alarmSteps).toBeLessThan(30);
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecars_v'").one().value).toBe("1");
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_v'").one().value).toBe("8");
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecar_targets'").toArray()).toEqual([]);
    expect(await state.storage.getAlarm()).toBeNull();

    // All 120 historical acked rows migrated (never skipped by the pre-poll post-upgrade purchase!) and v2 live event still delivers!
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM unbound_acked_events").one().n).toBe(120);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM order_event_index").one().n).toBe(228 + postUpgBatch * 10);
    const finalPoll = await upgraded.listLabels();
    expect(finalPoll).toMatchObject({ ok: true });
    const finalIds = (finalPoll as { ok: true; body: { eventId: string }[] }).body.map(e => e.eventId);
    expect(finalIds).toContain("ev_preupg_live");
    expect(finalIds).toContain("ev_preupg_v2");
  });

  // 17b) R28-2 (R26-4): 48 legacy pending retirements in Phase 3 (each triggering 3 row mutations:
  // label_events UPDATE + pending_unbound_events DELETE + retired_unbound_events INSERT) stay strictly
  // <= 50 actual SQLite rowsWritten per wake (never 144 in one wake)!
  const retireBudgetStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`${site}:retire-row-write-budget`));
  await runInDurableObject(retireBudgetStore, async (_, state) => {
    const sql = state.storage.sql;
    const store = new StoreShipping(state, env);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at)
      VALUES ('lbl_rb_canc', 'order:rb-canc', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-RB-CANC', x'', 'cancelled', 'staff@example.test', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z')`, box);
    for (let i = 1; i <= 48; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, 'order:rb-canc', 1, 'USPS', 'TRK-RB-CANC', '2026-10-19T22:00:30.000Z')", `ev_rb_${i}`);
    }
    sql.exec("DELETE FROM store_meta WHERE key IN ('legacy_events_backfill_v', 'legacy_events_backfill_cursor', 'sidecar_targets')");
    const origExec = sql.exec.bind(sql);
    let maxRowsWritten = 0;
    let wakes = 0;
    while (wakes < 15) {
      let wakeRows = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cur = origExec(query, ...bindings);
        wakeRows += cur.rowsWritten;
        return cur;
      }) as typeof sql.exec;
      let more: boolean;
      try {
        more = (store as unknown as { backfillLegacyChunk(): boolean }).backfillLegacyChunk();
      } finally {
        sql.exec = origExec;
      }
      if (wakeRows > maxRowsWritten) maxRowsWritten = wakeRows;
      wakes++;
      if (!more) break;
    }
    expect(maxRowsWritten).toBeLessThanOrEqual(50);
    expect(wakes).toBeGreaterThanOrEqual(4);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_events WHERE order_id = 'order:rb-canc' AND acked_at = 'retired'").one().n).toBe(48);
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_v'").one().value).toBe("8");
  });

  // 18) R26-6 & R28-3 (R26-1): Tuple-stamped isolated store with a RETAINED protected label (event already ACKed)
  // and an admitted legacy purchase waiting: sidecar backfill skips copying the protected label/event WITHOUT
  // stalling the cursor, marks sidecars/backfill scoped to allowedOrderId, and delivers the admitted legacy
  // purchase on the very first poll while the protected label remains in the DB! Unadmitted unacked events
  // still fail closed with 403.
  const isoPreStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`${site}:iso-preupgrade`));
  await runInDurableObject(isoPreStore, async (_, state) => {
    const sql = state.storage.sql;
    const isoEnv = {
      ...env,
      SHIP_STORE_IDS: undefined,
      SHIP_RECIPIENT: "ship-sandbox",
      SHIP_GENERATION: "gen-r26",
      SHIP_SITE_ID: site,
      SHIP_ALLOWED_ORDER_ID: "order:admitted-only",
      SHIP_EXCLUDED_ORDER_ID: "order:protected-legacy",
      ACCOUNT_AUDIENCE: "dinkus-ship-sandbox",
      PB_ENVIRONMENT: "sandbox",
    } as typeof env;
    const isoAdmission = { recipient: "ship-sandbox", generation: "gen-r26", mode: "test" };
    for (const trig of [
      "labels_ai_track", "labels_au_track", "labels_ad_track",
      "labels_ai_cancel_spans", "labels_au_cancel_spans_add", "labels_au_cancel_spans_rebuild", "labels_ad_cancel_spans_rebuild",
      "label_events_ai_order", "label_events_ai_bound", "label_events_au_bound",
      "label_events_ai_unbound_acked", "label_events_au_unbound_acked",
      "label_events_ai_pending_unbound", "label_events_au_pending_unbound",
      "label_events_ai_retired_unbound", "label_events_au_retired_unbound", "label_events_ad_cleanup",
    ]) {
      sql.exec(`DROP TRIGGER IF EXISTS ${trig}`);
    }
    sql.exec("DELETE FROM track_labels");
    sql.exec("DELETE FROM track_cancelled_spans");
    sql.exec("DELETE FROM ver_cancelled_spans");
    sql.exec("DELETE FROM order_event_index");
    sql.exec("DELETE FROM pending_unbound_events");
    sql.exec("DELETE FROM unbound_acked_events");
    sql.exec("DELETE FROM bound_label_events");
    sql.exec("DELETE FROM store_meta");
    sql.exec("INSERT INTO store_meta (key, value) VALUES ('isolation_tuple', ?)",
      JSON.stringify({ recipient: "ship-sandbox", generation: "gen-r26", site }));
    const admittedRec = JSON.stringify({
      orderId: "order:admitted-only", number: 3001, version: 1, status: "processing", test: true,
      shipTo: { name: "Ada", line1: "1 Main St", city: "Austin", region: "TX", postalCode: "78701", country: "US" },
      lines: [{ name: "Mug", quantity: 1, weightOz: 8 }],
      ...isoAdmission,
    });
    sql.exec("INSERT OR REPLACE INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:admitted-only', 1, ?, '2026-10-19T22:00:00.000Z', '2026-10-19T22:00:00.000Z')", admittedRec);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_iso_prot', 'order:protected-legacy', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-ISO-PROT', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('ev_iso_prot_ack', 'order:protected-legacy', 1, 'USPS', 'TRK-ISO-PROT', '2026-10-19T22:00:00.000Z', '2026-10-19T22:01:00.000Z')");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_iso_adm', 'order:admitted-only', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-ISO-ADM', x'', 'bought', 'staff@example.test', '2026-10-19T22:02:00.000Z')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_iso_adm', 'order:admitted-only', 1, 'USPS', 'TRK-ISO-ADM', '2026-10-19T22:02:00.000Z')");
    const isoCold = new StoreShipping(state, isoEnv);
    // Even with lbl_iso_prot & ev_iso_prot_ack retained in the DB, ev_iso_adm is delivered immediately
    // while ZERO protected rows are copied into sidecars!
    const firstIsoPoll = await isoCold.listLabels(isoAdmission);
    expect(firstIsoPoll).toMatchObject({ ok: true });
    expect((firstIsoPoll as { ok: true; body: { eventId: string }[] }).body.map(e => e.eventId)).toEqual(["ev_iso_adm"]);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM labels WHERE label_id = 'lbl_iso_prot'").one().n).toBe(1);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM track_labels WHERE label_id = 'lbl_iso_prot'").one().n).toBe(0);
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM order_event_index WHERE order_id = 'order:protected-legacy'").one().n).toBe(0);
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'sidecars_v'").one().value).toBe("1:iso:order:admitted-only");
    expect(sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_v'").one().value).toBe("8:iso:order:admitted-only");
    // If an unadmitted unacked event exists, listLabels still fails closed with 403:
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_iso_prot_unack', 'order:protected-legacy', 1, 'USPS', 'TRK-ISO-PROT', '2026-10-19T22:03:00.000Z')");
    const forbiddenPoll = await isoCold.listLabels(isoAdmission);
    expect(forbiddenPoll).toMatchObject({ ok: false, status: 403 });
  });

  // 19) R27-3 & R28-1 (R26-3): Mid-backfill cancel -> cancel_pending (hold), 1070001 restore (release), and
  // confirmed cancel (retire) execute ZERO store-wide scans of label_events_waiting (NULL or 'held' buckets),
  // verified BOTH via SQL statement check (zero exemptions!) AND actual `rowsRead` on label_events (even when
  // a matching pending_unbound_events row exists alongside 80 noise waiting/held rows)!
  const midCancelStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`${site}:mid-cancel-no-scan`));
  await runInDurableObject(midCancelStore, async (_, state) => {
    const sql = state.storage.sql;
    for (const trig of [
      "labels_ai_track", "labels_au_track", "labels_ad_track",
      "labels_ai_cancel_spans", "labels_au_cancel_spans_add", "labels_au_cancel_spans_rebuild", "labels_ad_cancel_spans_rebuild",
      "label_events_ai_order", "label_events_ai_bound", "label_events_au_bound",
      "label_events_ai_unbound_acked", "label_events_au_unbound_acked",
      "label_events_ai_pending_unbound", "label_events_au_pending_unbound",
      "label_events_ai_retired_unbound", "label_events_au_retired_unbound", "label_events_ad_cleanup",
    ]) {
      sql.exec(`DROP TRIGGER IF EXISTS ${trig}`);
    }
    for (const tbl of ["bound_label_events", "unbound_acked_events", "pending_unbound_events", "retired_unbound_events", "track_labels", "track_cancelled_spans", "ver_cancelled_spans", "order_event_index", "label_events", "labels"]) {
      sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    sql.exec(`CREATE TABLE label_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL,
      version INTEGER NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      created_at TEXT NOT NULL, acked_at TEXT)`);
    sql.exec("CREATE INDEX label_events_waiting ON label_events (acked_at, seq)");
    sql.exec(`CREATE TABLE labels (
      label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
      service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
    sql.exec("CREATE INDEX labels_by_order ON labels (order_id, created_at)");
    sql.exec("DELETE FROM store_meta");
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_mc_target', 'order:mc-target', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-MC-TARGET', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    for (let i = 1; i <= 80; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T21:00:00.000Z', ?)",
        `ev_mc_noise_${i}`, `order:mc-noise-${i}`, `TRK-MC-NOISE-${i}`, i % 2 === 0 ? "held" : null);
    }
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_mc_target', 'order:mc-target', 1, 'USPS', 'TRK-MC-TARGET', '2026-10-19T22:00:00.000Z')");
    const midStore = new StoreShipping(state, env);
    sql.exec("UPDATE labels SET shipment_id = 'SHIP-MC-TARGET' WHERE label_id = 'lbl_mc_target'");
    // Also insert a post-upgrade pending record_* event on the same track so hold/release/retire actually execute UPDATE label_events!
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('ev_mc_rec', 'order:mc-target', 1, 'USPS', 'TRK-MC-TARGET', '2026-10-19T22:00:05.000Z', 'record_mc_1')");
    const origExec = sql.exec.bind(sql);
    let waitingBucketScans = 0;
    let maxLabelEventRowsRead = 0;
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const norm = query.replace(/\s+/g, " ").trim().toUpperCase();
      const cur = origExec(query, ...bindings);
      if (norm.includes("FROM LABEL_EVENTS") || norm.includes("UPDATE LABEL_EVENTS")) {
        if (!norm.includes("WHERE SEQ = ?") && !norm.includes("WHERE EVENT_ID = ?")) {
          waitingBucketScans++;
        }
        if (cur.rowsRead > maxLabelEventRowsRead) maxLabelEventRowsRead = cur.rowsRead;
      }
      return cur;
    }) as typeof sql.exec;
    try {
      // (a) Mid-backfill cancel -> cancel_pending (500 from PB): holds ev_mc_rec via WHERE seq = ? (zero bucket scan!)
      pbCancel = () => new Response("pb down", { status: 500 });
      expect(await midStore.cancelLabel("lbl_mc_target")).toMatchObject({ ok: false, status: 503 });
      expect(origExec("SELECT held, acked_at FROM label_events WHERE event_id = 'ev_mc_rec'").one()).toEqual({ held: 1, acked_at: "held" });
      // (b) Mid-backfill 1070001 restore -> bought (release): releases ev_mc_rec via WHERE seq = ? (zero bucket scan!)
      pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
      expect(await midStore.cancelLabel("lbl_mc_target")).toMatchObject({ ok: false, status: 422 });
      expect(origExec("SELECT held, acked_at FROM label_events WHERE event_id = 'ev_mc_rec'").one()).toEqual({ held: 0, acked_at: null });
      // (c) Mid-backfill confirmed cancel -> cancelled (retire)
      pbCancel = null;
      expect(await midStore.cancelLabel("lbl_mc_target")).toMatchObject({ ok: true });
      expect(origExec("SELECT retired, acked_at FROM label_events WHERE event_id = 'ev_mc_rec'").one()).toEqual({ retired: 1, acked_at: "retired" });
    } finally {
      sql.exec = origExec;
    }
    expect(waitingBucketScans).toBe(0);
    expect(maxLabelEventRowsRead).toBeLessThanOrEqual(5);
    // Drain backfill and confirm ev_mc_target is cleanly retired (never leaked to Commerce!):
    let steps = 0;
    while (steps < 20) {
      const p = await midStore.listLabels();
      expect(p).toMatchObject({ ok: true });
      const ids = (p as { ok: true; body: { eventId: string }[] }).body.map(e => e.eventId);
      expect(ids).not.toContain("ev_mc_target");
      expect(ids).not.toContain("ev_mc_rec");
      if (sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'legacy_events_backfill_v'").toArray().length > 0) break;
      await midStore.alarm();
      steps++;
    }
    expect(sql.exec<{ retired: number; acked_at: string | null }>("SELECT retired, acked_at FROM label_events WHERE event_id = 'ev_mc_target'").one()).toEqual({ retired: 1, acked_at: "retired" });
  });

  // 20) R27-5: bound_label_events_deliverable excludes held, retired, cancelled, and acked bound rows
  // and serves deliverable bound purchases in seq order without scanning an unbounded backlog!
  const boundDeliverableStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`${site}:bound-deliverable-index`));
  await runInDurableObject(boundDeliverableStore, async (_, state) => {
    const sql = state.storage.sql;
    for (const trig of [
      "labels_ai_track", "labels_au_track", "labels_ad_track",
      "labels_ai_cancel_spans", "labels_au_cancel_spans_add", "labels_au_cancel_spans_rebuild", "labels_ad_cancel_spans_rebuild",
      "label_events_ai_order", "label_events_ai_bound", "label_events_au_bound",
      "label_events_ai_unbound_acked", "label_events_au_unbound_acked",
      "label_events_ai_pending_unbound", "label_events_au_pending_unbound",
      "label_events_ai_retired_unbound", "label_events_au_retired_unbound", "label_events_ad_cleanup",
    ]) {
      sql.exec(`DROP TRIGGER IF EXISTS ${trig}`);
    }
    for (const tbl of ["bound_label_events", "unbound_acked_events", "pending_unbound_events", "retired_unbound_events", "track_labels", "track_cancelled_spans", "ver_cancelled_spans", "order_event_index", "label_events", "labels"]) {
      sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
    }
    sql.exec(`CREATE TABLE label_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL,
      version INTEGER NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      created_at TEXT NOT NULL, acked_at TEXT)`);
    sql.exec("CREATE INDEX label_events_waiting ON label_events (acked_at, seq)");
    sql.exec(`CREATE TABLE labels (
      label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
      service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
    sql.exec("CREATE INDEX labels_by_order ON labels (order_id, created_at)");
    sql.exec("DELETE FROM store_meta");
    // Seed 105 pre-upgrade deferred rows so listLabels hits the mid-backfill bound fallback:
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_bd_leg', 'order:bd-leg', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-BD-LEG', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    for (let i = 1; i <= 105; i++) {
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES (?, 'order:bd-leg', 1, 'USPS', ?, '2026-10-19T22:00:00.000Z')",
        `ev_bd_def_${i}`, `TRK-BD-DEF-${i}`);
    }
    const store = new StoreShipping(state, env);
    // Insert 60 post-upgrade retired/held bound events (acked = 0, deliverable = 0) + 2 live deliverable bound events:
    for (let i = 1; i <= 60; i++) {
      const isHeld = i % 2 === 0;
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at)
        VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', ?, 'staff@example.test', '2026-10-19T22:05:00.000Z', ?)`,
        `lbl_bd_non_${i}`, `order:bd-non-${i}`, box, `TRK-BD-NON-${i}`, isHeld ? "cancel_pending" : "cancelled", isHeld ? null : "2026-10-19T22:06:00.000Z");
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired, held) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T22:05:00.000Z', ?, ?, ?, ?)",
        `ev_bd_non_${i}`, `order:bd-non-${i}`, `TRK-BD-NON-${i}`, isHeld ? "held" : "retired", `lbl_bd_non_${i}`, isHeld ? 0 : 1, isHeld ? 1 : 0);
    }
    for (const n of [1, 2]) {
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
        VALUES (?, ?, 1, 1, 'PM', ?, 28, 'USPS', ?, x'', 'bought', 'staff@example.test', '2026-10-19T22:10:00.000Z')`,
        `lbl_bd_live_${n}`, `order:bd-live-${n}`, box, `TRK-BD-LIVE-${n}`);
      sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES (?, ?, 1, 'USPS', ?, '2026-10-19T22:10:00.000Z', ?)",
        `ev_bd_live_${n}`, `order:bd-live-${n}`, `TRK-BD-LIVE-${n}`, `lbl_bd_live_${n}`);
    }
    expect(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM bound_label_events WHERE deliverable = 1").one().n).toBe(2);
    const poll = await store.listLabels();
    expect(poll).toMatchObject({ ok: true });
    expect((poll as { ok: true; body: { eventId: string }[] }).body.map(e => e.eventId)).toEqual(["ev_bd_live_1", "ev_bd_live_2"]);
  });

  // 21) R27-6 (reverse of R25-3 + middle gap): Legacy unacked v1 event predating 50 same-tracking v2
  // cancellations (and an event in a gap between 25 earlier and 25 later cancellations) uses strictly
  // 1-row O(log N) span lookups on track_cancelled_spans / ver_cancelled_spans (never scanning 50 intervals)!
  await sendOrder({ orderId: "order:rev-r25-3", number: 1091, version: 2 });
  await sendOrder({ orderId: "order:mid-gap-r25", number: 1092, version: 2 });
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // (a) v1 event at 22:00:00 predating 50 v2 cancellations at 22:01..22:50 (also verifies R28-4:
    // appending the 50th disjoint cancelled span reads <= 15 rows total in the merge trigger, never scanning all 49 earlier spans!):
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_rev_v1', 'order:rev-r25-3', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-REV-50', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    let fiftiethCancelRowsRead = 0;
    for (let i = 1; i <= 50; i++) {
      const mm = String(i).padStart(2, "0");
      const cur = sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at)
        VALUES (?, 'order:rev-r25-3', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-REV-50', x'', 'cancelled', 'staff@example.test', ?, ?)`,
        `lbl_rev_c_${i}`, box, `2026-10-19T22:${mm}:00.000Z`, `2026-10-19T22:${mm}:30.000Z`);
      if (i === 50) fiftiethCancelRowsRead = cur.rowsRead;
    }
    expect(fiftiethCancelRowsRead).toBeLessThanOrEqual(15);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_rev_v1', 'order:rev-r25-3', 1, 'USPS', 'TRK-REV-50', '2026-10-19T22:00:00.000Z')");
    // (b) v2 event at 22:00:00 sitting in a gap between 25 earlier (21:01..21:25) and 25 later (22:01..22:25) cancellations:
    for (let i = 1; i <= 25; i++) {
      const mm = String(i).padStart(2, "0");
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at)
        VALUES (?, 'order:mid-gap-r25', 1, 1, 'PM', ?, 28, 'USPS', 'TRK-GAP-50', x'', 'cancelled', 'staff@example.test', ?, ?)`,
        `lbl_gap_early_${i}`, box, `2026-10-19T21:${mm}:00.000Z`, `2026-10-19T21:${mm}:30.000Z`);
      sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at)
        VALUES (?, 'order:mid-gap-r25', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-GAP-50', x'', 'cancelled', 'staff@example.test', ?, ?)`,
        `lbl_gap_late_${i}`, box, `2026-10-19T22:${mm}:00.000Z`, `2026-10-19T22:${mm}:30.000Z`);
    }
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES ('lbl_gap_live', 'order:mid-gap-r25', 2, 1, 'PM', ?, 28, 'USPS', 'TRK-GAP-50', x'', 'bought', 'staff@example.test', '2026-10-19T22:00:00.000Z')`, box);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('ev_gap_live', 'order:mid-gap-r25', 2, 'USPS', 'TRK-GAP-50', '2026-10-19T22:00:00.000Z')");
    const origExec = sql.exec.bind(sql);
    let spanQueries = 0;
    let trackLabelOverlapScans = 0;
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      const upper = query.trim().toUpperCase();
      if (upper.includes("FROM TRACK_CANCELLED_SPANS") || upper.includes("FROM VER_CANCELLED_SPANS")) spanQueries++;
      if (upper.includes("TRACK_LABELS_CANCELLED_END") && upper.includes("CANCELLED_AT >= ?")) trackLabelOverlapScans++;
      return origExec(query, ...bindings);
    }) as typeof sql.exec;
    try {
      const res = await new StoreShipping(state, env).listLabels();
      expect(res).toMatchObject({ ok: true });
      const ids = (res as { ok: true; body: { eventId: string }[] }).body.map(e => e.eventId);
      expect(ids).toContain("ev_rev_v1");
      expect(ids).toContain("ev_gap_live");
    } finally {
      sql.exec = origExec;
    }
    expect(spanQueries).toBeGreaterThanOrEqual(2);
    expect(trackLabelOverlapScans).toBe(0);
  });
});

test("non-admitted store writes are refused before touching storage or provider I/O", async () => {
  const foreign = `site-foreign-${crypto.randomUUID()}`;
  const foreignStore = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(foreign));
  const counts = () => runInDurableObject(foreignStore, async (_, state) =>
    Object.fromEntries(["orders", "labels", "purchases", "boxes", "label_pdf_work", "store_meta"].map(table =>
      [table, state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n])));
  const before = await counts();
  const prevStores = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = site;
  try {
    const writes: Array<[string, string, string, unknown]> = [
      ["POST", "/v1/orders", "ship:orders", {
        schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:blocked", number: 1099, version: 1,
        status: "processing", test: false, completed: null,
        shipTo: { name: "Blocked", line1: "1 No St", city: "Example", region: "CA", postalCode: "90000", country: "US" },
        lines: [{ catalogItemId: "item", name: "Item", quantity: 1, weightOz: 8 }],
      }],
      ["POST", "/v1/labels/ack", "ship:orders", { eventId: "lbl_blocked" }],
      ["POST", "/v1/admin/orders/order%3Ablocked/labels", "ship:admin", { version: 1, boxId: "box_1", weightOz: 8, service: "GA", intent: "buy", by: "staff@example.test" }],
      ["POST", "/v1/admin/labels/lbl_blocked/cancel", "ship:admin", undefined],
      ["POST", "/v1/admin/settings/reply-to", "ship:admin", { replyTo: "blocked@example.test" }],
    ];
    for (const [method, path, scope, body] of writes) {
      const response = await call(method, path, { scope, site: foreign, body });
      expect([method, path, response.status, response.json.error?.code]).toEqual([method, path, 403, "STORE_NOT_SERVED"]);
    }
    expect(await counts()).toEqual(before);
    expect(pbCalls).toHaveLength(0);
    expect(pdfGets).toBe(0);
  } finally {
    if (prevStores === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
    else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStores;
  }
});

test("removing a store from SHIP_STORE_IDS stops deferred label_pdf_work downloads without deleting queued work", async () => {
  const prevStores = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  const setAllowed = async (value: string) => {
    (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = value;
    await runInDurableObject(shipStore(), async instance => {
      (instance as unknown as { env: Env }).env = { ...configured(), SHIP_STORE_IDS: value } as Env;
    });
  };
  try {
    await setAllowed(site);
    pdfFails = true;
    const labelId = await buySandboxLabel();
    expect(pdfGets).toBe(1);
    expect(await pdfWorkRows()).toBe(1);

    // Mint a valid print link while the store is still admitted.
    const linkResp = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
    expect(linkResp.status).toBe(200);
    const printUrl = linkResp.json.url as string;

    // Remove the store from SHIP_STORE_IDS and make its queued PDF retry due.
    pdfFails = false;
    await makePdfRetryDue();
    await setAllowed("site-other-only");

    // Existing print link and direct labelPdf RPC are refused.
    const printDenied = await worker.fetch(new Request(printUrl), configured());
    expect(printDenied.status).toBe(403);
    await runInDurableObject(shipStore(), async instance => { await expect(instance.labelPdf(labelId)).rejects.toThrow("does not serve store"); });

    // Cold alarm (with ctx.id.name absent) still refuses via persisted store_meta.site_id.
    await runInDurableObject(shipStore(), async (instance, state) => {
      const savedSite = state.storage.sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'site_id'").one().value;
      expect(savedSite).toBe(site);
      const fakeCtx = Object.create(state);
      Object.defineProperty(fakeCtx, "id", { value: { name: undefined } });
      const origCtx = (instance as unknown as { ctx: DurableObjectState }).ctx;
      (instance as unknown as { ctx: DurableObjectState }).ctx = fakeCtx;
      try {
        await instance.alarm();
      } finally {
        (instance as unknown as { ctx: DurableObjectState }).ctx = origCtx;
      }
    });
    expect(pdfGets).toBe(1);
    const queuedWhileRemoved = await runInDurableObject(shipStore(), async (_, state) => ({
      rows: state.storage.sql.exec<{ attempts: number }>("SELECT attempts FROM label_pdf_work WHERE label_id = ?", labelId).toArray(),
      pdfLen: state.storage.sql.exec<{ len: number }>("SELECT length(pdf) AS len FROM labels WHERE label_id = ?", labelId).one().len,
    }));
    expect(queuedWhileRemoved).toEqual({ rows: [{ attempts: 0 }], pdfLen: 0 });

    // Re-admitting the store resumes the preserved queued download and re-enables printing.
    await setAllowed(site);
    await runDurableObjectAlarm(shipStore());
    expect(pdfGets).toBe(2);
    expect(await pdfWorkRows()).toBe(0);
    const printOk = await worker.fetch(new Request(printUrl), configured());
    expect(printOk.status).toBe(200);
    expect(printOk.headers.get("content-type")).toBe("application/pdf");
  } finally {
    if (prevStores === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
    else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStores;
  }
});

test("unset, empty, or wildcard-mixed SHIP_STORE_IDS fails closed across HTTP admin routes, checkIsolation, alarm, syncLabelPdfs, and downloadPdf", async () => {
  const prevStores = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  const setStoreIds = async (value: string | undefined) => {
    if (value === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
    else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = value;
    await runInDurableObject(shipStore(), async instance => {
      const next = { ...configured(), SHIP_STORE_IDS: value } as Env;
      if (value === undefined) delete (next as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
      (instance as unknown as { env: Env }).env = next;
    });
  };
  const httpWith = async (method: string, path: string, value: string | undefined, claimSite = site) => {
    const envWith = { ...configured(), SHIP_STORE_IDS: value } as Env;
    if (value === undefined) delete (envWith as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, {
      method, headers: { authorization: `Bearer ${await pass("ship:admin", claimSite)}` },
    }), envWith);
    return { status: response.status, json: await response.json() as any };
  };

  try {
    // Hosted multi-tenant mode requires explicit SHIP_STORE_IDS="*" and persists site_id in store_meta.
    await setStoreIds("*");
    pdfFails = true;
    const labelId = await buySandboxLabel();
    expect(pdfGets).toBe(1);
    expect(await pdfWorkRows()).toBe(1);
    expect(await runInDurableObject(shipStore(), async (_, state) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'site_id'").one().value)).toBe(site);

    const linkResp = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
    expect(linkResp.status).toBe(200);
    const printUrl = linkResp.json.url as string;

    pdfFails = false;
    await makePdfRetryDue();

    // Unset, empty, whitespace, and mixed-wildcard without this site all fail closed everywhere.
    for (const denied of [undefined, "", "   ", "*,site-other-only"]) {
      await setStoreIds(denied);
      for (const [method, path] of [
        ["GET", "/v1/admin/orders"],
        ["GET", "/v1/admin/settings"],
        ["POST", `/v1/admin/labels/${labelId}/print-link`],
      ] as const) {
        const res = await httpWith(method, path, denied);
        expect([res.status, res.json.error?.code]).toEqual([403, "STORE_NOT_SERVED"]);
      }

      const printEnv = { ...configured(), SHIP_STORE_IDS: denied } as Env;
      if (denied === undefined) delete (printEnv as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
      expect((await worker.fetch(new Request(printUrl), printEnv)).status).toBe(403);

      await runInDurableObject(shipStore(), async instance => {
        await expect(instance.getSettings()).rejects.toThrow("does not serve store");
        await expect(instance.labelPdf(labelId)).rejects.toThrow("does not serve store");
        await instance.alarm();
        await (instance as unknown as { syncLabelPdfs: () => Promise<void> }).syncLabelPdfs();
      });
      expect(pdfGets).toBe(1);
      expect(await pdfWorkRows()).toBe(1);
    }

    // "*,<site>" admits ONLY <site> and still rejects site-other.
    const mixed = `*,${site}`;
    await setStoreIds(mixed);
    expect((await httpWith("GET", "/v1/admin/orders", mixed, site)).status).toBe(200);
    const deniedOther = await httpWith("GET", "/v1/admin/orders", mixed, "site-other");
    expect([deniedOther.status, deniedOther.json.error?.code]).toEqual([403, "STORE_NOT_SERVED"]);

    // Explicit allowlist admits listed stores, completes deferred alarm download, and rejects unlisted stores.
    const list = `${site}, site-other-b`;
    await setStoreIds(list);
    expect((await httpWith("GET", "/v1/admin/orders", list, "site-other-b")).status).toBe(200);
    const deniedThird = await httpWith("GET", "/v1/admin/orders", list, "site-other-c");
    expect([deniedThird.status, deniedThird.json.error?.code]).toEqual([403, "STORE_NOT_SERVED"]);
    await runDurableObjectAlarm(shipStore());
    expect(pdfGets).toBe(2);
    expect(await pdfWorkRows()).toBe(0);
  } finally {
    if (prevStores === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
    else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStores;
  }
});
