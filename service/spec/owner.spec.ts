import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { trackingIndex } from "../src/tracking";
import { pitneyConfig } from "../src/pitney";
import { addLabelColumns, addPurchaseColumns } from "../src/store";
import { labelAddress } from "../src/address";

const ORIGIN = "https://ship.example.invalid";
let site: string;
let issuer: string;
let sessionKey: string;
let privateKey: CryptoKey;
let signingKey: CryptoKey;
let ownerClaims: Record<string, unknown>;
let tokenAnswer: (body: Record<string, string>) => Promise<Response>;
let refreshes: number;
let jwksUrl: string;
/** Per-test changes to the Worker's settings, such as Pitney Bowes being off. */
let envOverrides: Record<string, unknown>;

const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
interface PbCall { method: string; url: URL; headers: Headers; body: any }
let pbCalls: PbCall[];
/** The stand-in Pitney Bowes sandbox; a test swaps in its own answer for one route. */
let pbAnswer: (call: PbCall) => Response | Promise<Response>;
const sandbox = (call: PbCall): Response => {
  const route = `${call.method} ${call.url.pathname}`;
  if (route === "POST /oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
  if (route === "POST /shippingservices/v1/rates") return Response.json({ rates: [{ ...call.body.rates[0], totalCarrierCharge: PB_PRICES[call.body.rates[0].serviceId], currencyCode: "USD" }] });
  if (route === "POST /shippingservices/v1/shipments") return Response.json(pbLabel(call.body.rates[0].serviceId));
  if (route === "GET /shippingservices/v1/shipments") return Response.json({ errors: [{ errorCode: "PB-SHIPMENT-NOT-FOUND", message: "not found" }] }, { status: 404 });
  if (call.method === "DELETE" && call.url.pathname.startsWith("/shippingservices/v1/shipments/")) return Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
  if (route === "POST /shippingservices/v1/developers/synthetic-developer/merchants/credentials") {
    if (call.body.username !== "owner@example.test" || call.body.password !== "not-a-real-login") {
      return Response.json({ errors: [{ errorCode: "PB-SYNTHETIC", message: "Invalid credentials" }] }, { status: 401 });
    }
    return Response.json(merchant);
  }
  if (call.url.href === LABEL_URL) return new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
  throw new Error(`unexpected Pitney Bowes call ${route}`);
};
/** The store owner's own PB postage account, as PB describes it after they sign up. */
let merchant: Record<string, unknown>;
const ownMerchant = () => ({
  company: "Demo Store", fullName: "Demo Owner", email: "owner@example.test", developerId: "synthetic-developer",
  merchantStatus: "ACTIVE", merchantStatusReason: null, merchantType: "INDIVIDUAL", paymentAccountNumber: "SANDBOX-ACCT-0042",
  paymentServicesAccountId: "synthetic-payments", paymentServicesAccountIdActive: true, postalReportingNumber: "SANDBOX-OWNER-SHIPPER",
});
const pbLabel = (serviceId: string) => ({
  shipmentId: "SANDBOX-SHIPMENT-A", parcelTrackingNumber: "SANDBOX-TRACKING-A",
  rates: [{ carrier: "USPS", serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[serviceId], currencyCode: "USD" }],
  documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
});

let prevStoreIds: string | undefined;

const configured = () => ({
  ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: jwksUrl,
  ACCOUNT_SIGNIN_URL: `${issuer}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`, SHIP_SESSION_SECRET: sessionKey,
  SHIP_STORE_IDS: "*", ...envOverrides,
}) as unknown as Env;

const pass = (claims: Record<string, unknown>) => new SignJWT(claims)
  .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
  .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(signingKey);

beforeEach(async () => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
  site = `site-${crypto.randomUUID()}`;
  issuer = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  jwksUrl = `${issuer}/jwks`;
  sessionKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const keys = await generateKeyPair("ES256");
  privateKey = keys.privateKey;
  signingKey = privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  ownerClaims = { site_id: site, scope: "ship:labels", uid: "user-1", email: "owner@example.test" };
  refreshes = 0;
  pbCalls = [];
  pbAnswer = sandbox;
  merchant = ownMerchant();
  envOverrides = {};
  tokenAnswer = async () => Response.json({ access_token: await pass(ownerClaims), token_type: "Bearer", expires_in: 300, refresh_token: `refresh-${++refreshes}-${"r".repeat(40)}` });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // Validate options with workerd itself; a pure fetch stub hides unsupported modes.
    const nativeRequest = new Request(input, init);
    const url = nativeRequest.url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${issuer}/jwks-down`) return new Response("busy", { status: 503 });
    if (url === `${issuer}/token`) return tokenAnswer(JSON.parse(String(init?.body)));
    if (url.startsWith(`${PB}/`) || url === LABEL_URL) {
      const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init?.body;
      const call = { method: init?.method ?? "GET", url: new URL(url), headers: new Headers(init?.headers), body };
      pbCalls.push(call);
      return pbAnswer(call);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

function cookies(response: Response): string {
  return response.headers.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("=")).join("; ");
}

async function request(method: string, path: string, options: { cookie?: string; form?: Record<string, string>; origin?: string | null; from?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.from) headers["sec-fetch-site"] = options.from;
  if (options.form) headers["content-type"] = "application/x-www-form-urlencoded";
  if (method === "POST" && options.origin !== null) headers.origin = options.origin ?? ORIGIN;
  return worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, redirect: "manual", ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
  }), configured());
}

/** Runs the whole Sign in with DinkusKit.com round trip and returns Ship's session cookie. */
async function signIn(path = `/stores/${site}/orders`) {
  const start = await request("GET", path);
  expect(start.status).toBe(303);
  const target = new URL(start.headers.get("location")!);
  expect(`${target.origin}${target.pathname}`).toBe(`${issuer}/ship-sign-in`);
  expect(target.searchParams.get("site_id")).toBe(site);
  expect(target.searchParams.get("code_challenge_method")).toBe("S256");
  const back = await request("GET", `/auth/callback?code=one-time&state=${target.searchParams.get("state")}`, { cookie: cookies(start) });
  return { back, start, target };
}

async function signedIn() {
  const { back } = await signIn();
  expect(back.status).toBe(303);
  return cookies(back);
}

async function sendOrder(overrides: Record<string, unknown> = {}) {
  const token = await new SignJWT({ site_id: site, scope: "ship:orders" }).setProtectedHeader({ alg: "ES256", kid: "synthetic" })
    .setIssuer(issuer).setAudience("dinkus-ship").setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const response = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
      shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "California", postalCode: "90000", country: "US" },
      email: "shopper@example.test", completed: null,
      lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
      ...overrides,
    }),
  }), configured());
  expect(response.status).toBe(200);
}

async function labels() {
  const token = await new SignJWT({ site_id: site, scope: "ship:orders" }).setProtectedHeader({ alg: "ES256", kid: "synthetic" })
    .setIssuer(issuer).setAudience("dinkus-ship").setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  return (await worker.fetch(new Request(`${ORIGIN}/v1/labels`, { headers: { authorization: `Bearer ${token}` } }), configured())).json() as Promise<any[]>;
}

async function setUp(cookie: string) {
  expect((await request("POST", `/stores/${site}/settings/ship-from`, { cookie, form: { name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" } })).status).toBe(303);
  expect((await request("POST", `/stores/${site}/settings/boxes`, { cookie, form: { name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" } })).status).toBe(303);
  const settings = await env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site)).getSettings();
  return settings.boxes[0]!.boxId;
}

test("the label page is unreachable until Ship's sign-in is configured", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/stores/${site}/orders`), env as unknown as Env);
  expect(response.status).toBe(503);
});

test("signing in goes through DinkusKit.com with PKCE and comes back to the page first asked for", async () => {
  let traded: { code: string; code_verifier: string } | undefined;
  tokenAnswer = async body => {
    traded = body as typeof traded;
    return Response.json({ access_token: await pass(ownerClaims), refresh_token: "r".repeat(40) });
  };
  const { back, target } = await signIn(`/stores/${site}/settings`);
  expect(back.status).toBe(303);
  expect(back.headers.get("location")).toBe(`/stores/${site}/settings`);
  expect(back.headers.getSetCookie().join("\n")).toMatch(/__Host-ship-session=[^;]+; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax/);
  const challenge = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(traded!.code_verifier)));
  expect(btoa(String.fromCharCode(...challenge)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")).toBe(target.searchParams.get("code_challenge"));
  expect(traded!.code).toBe("one-time");
  const settings = await env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site)).getSettings();
  // The first sign-in fills the reply-to address; the store name comes with Commerce's orders.
  expect([settings.storeName, settings.replyTo]).toEqual([null, "owner@example.test"]);
  const page = await request("GET", `/stores/${site}/settings`, { cookie: cookies(back) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("owner@example.test");
});

test("settings labels identify distinct ship-from and box-name controls", async () => {
  const cookie = await signedIn();
  const response = await request("GET", `/stores/${site}/settings`, { cookie });
  expect(response.status).toBe(200);
  const html = await response.text();
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  expect(new Set(ids).size).toBe(ids.length);
  const nameId = html.match(/<label for="([^"]+)">Name<\/label>/)![1];
  const boxId = html.match(/<label for="([^"]+)">Box name<\/label>/)![1];
  expect(boxId).not.toBe(nameId);
  // Labels change their DOM targets, not the existing POST field names.
  expect(html).toContain(`<input id="${nameId}" name="name"`);
  expect(html).toContain(`<input id="${boxId}" name="name"`);
});

test("a refused box size returns the draft beside its error so the owner can correct it", async () => {
  const cookie = await signedIn();
  const path = `/stores/${site}/settings/boxes`;
  const form = { name: "Camp & Cabin", lengthIn: "8", widthIn: "6.5", heightIn: "0", weightOz: "3.4" };
  const refused = await request("POST", path, { cookie, form });
  expect(refused.status).toBe(400);
  const html = await refused.text();
  const boxForm = html.match(/<form[^>]+id="add-box"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
  expect(boxForm).toContain("Height (in)");
  expect(boxForm).toContain('id="box-error"');
  expect(boxForm).toContain('name="name" value="Camp &amp; Cabin"');
  for (const key of ["lengthIn", "widthIn", "heightIn", "weightOz"] as const) {
    expect(boxForm).toContain(`name="${key}" value="${form[key]}"`);
  }
  expect((await shipStore().getSettings()).boxes).toEqual([]);
  expect((await request("POST", path, { cookie, form: { ...form, heightIn: "4.25" } })).status).toBe(303);
  expect((await shipStore().getSettings()).boxes).toMatchObject([{ name: form.name, lengthIn: 8, widthIn: 6.5, heightIn: 4.25, weightOz: 3.4 }]);
  expect(pbCalls).toEqual([]);
});

test("a callback without the browser's sign-in cookie offers to start again", async () => {
  const response = await request("GET", "/auth/callback?code=one-time&state=elsewhere");
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Start again");
});

test("DinkusKit.com's refusals and bad passes never start a session", async () => {
  const start = await request("GET", `/stores/${site}/orders`);
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const refused = await request("GET", `/auth/callback?error=ship_not_enabled&state=${state}`, { cookie: cookies(start) });
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("Ship is turned off for this store");
  expect(refused.headers.getSetCookie().join()).not.toContain("ship-session=");
  for (const claims of [{ ...ownerClaims, site_id: "another-store" }, { ...ownerClaims, scope: "ship:orders" }, { ...ownerClaims, uid: undefined }]) {
    ownerClaims = claims;
    const { back } = await signIn();
    expect(back.status).toBe(502);
    expect(back.headers.getSetCookie().join()).not.toContain("ship-session=");
  }
  tokenAnswer = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  expect((await signIn()).back.status).toBe(502);
});

test("a session is for one store only, and a forged cookie is ignored", async () => {
  const cookie = await signedIn();
  expect((await request("GET", `/stores/other-${site}/orders`, { cookie })).status).toBe(303);
  // A well-formed session for this store whose signature was not made with Ship's secret.
  // It names the real session, so only the signature check can refuse it.
  const genuine = JSON.parse(atob(cookie.split("=")[1]!.split(".")[0]!.replaceAll("-", "+").replaceAll("_", "/"))) as { sessionId: string };
  const payload = btoa(JSON.stringify({ site, sessionId: genuine.sessionId, exp: Math.floor(Date.now() / 1000) + 600 }))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const forged = cookie.replace(/=([^.]+)\./, `=${payload}.`);
  expect(forged).not.toBe(cookie);
  expect((await request("GET", `/stores/${site}/orders`, { cookie: forged })).status).toBe(303);
});

test("a TEST order goes from Commerce to a practice label, when the owner asks for one, to a label event Commerce picks up", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const list = await request("GET", `/stores/${site}/orders`, { cookie });
  expect(await list.text()).toContain("#1001");
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const page = await (await request("GET", orderPath, { cookie })).text();
  expect(page).toContain('name="kind" value="practice"');
  expect(page).toContain('value="28"'); // 2 × 12.5 oz plus the 3 oz box
  expect(page).toContain("$12.50");
  const bought = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "GA", kind: "practice" } });
  expect(bought.status).toBe(303);
  const [event] = await labels();
  expect(event).toMatchObject({ orderId: "order:abc", version: 1, carrier: "USPS" });
  expect(event.tracking).toMatch(/^TEST\d{18}$/);
  const summary = await env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site)).orderSummary("order:abc");
  const label = summary!.labels[0]!;
  const pdf = await request("GET", `/stores/${site}/labels/${label.labelId}.pdf`, { cookie });
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  const text = await pdf.text();
  expect(text.startsWith("%PDF-1.4")).toBe(true);
  expect(text).toContain("TEST - NOT POSTAGE");
  expect(text).toContain("TO: Demo Shopper");
  expect(label).toMatchObject({ test: true, practice: true, priceCents: null });
  expect(await (await request("GET", orderPath, { cookie })).text()).toContain("PRACTICE");
  const again = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "GA", kind: "practice" } });
  expect(again.status).toBe(409);
  expect((await request("POST", `/stores/${site}/labels/${label.labelId}/cancel`, { cookie })).status).toBe(303);
  expect((await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", kind: "practice" } })).status).toBe(303);
  const replacement = await labels();
  expect(replacement).toHaveLength(1);
  expect(replacement[0]!.tracking).not.toBe(event.tracking);
  expect(pbCalls).toEqual([]);
});

test("a TEST order gets a free Pitney Bowes sandbox label that stays TEST, shows sandbox prices, and cancels with a void", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const page = await (await request("GET", orderPath, { cookie })).text();
  expect(page).toContain("free Pitney Bowes sandbox label");
  expect(page).toContain("Make sandbox label");
  expect(page).not.toContain("Postage is paid from your Pitney Bowes postage account");
  expect(page).toContain('name="intent" value="buy"');
  const form = { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy" };
  const prices = await request("POST", `${orderPath}/prices`, { cookie, form });
  expect(prices.status).toBe(200);
  expect(await prices.text()).toContain("USPS Priority Mail: $9.35");

  expect((await request("POST", `${orderPath}/labels`, { cookie, form })).status).toBe(303);
  expect(creates()).toHaveLength(1);
  expect(creates()[0]!.url.origin).toBe(PB);
  expect(await labels()).toMatchObject([{ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-A" }]);
  const label = (await shipStore().orderSummary("order:abc"))!.labels[0]!;
  expect(label).toMatchObject({ test: true, practice: false, priceCents: 935, status: "bought" });
  expect(await (await request("GET", `/stores/${site}/labels/${label.labelId}.pdf`, { cookie })).text()).toBe("%PDF-1.4 sandbox label");
  const withLabel = await (await request("GET", orderPath, { cookie })).text();
  expect(withLabel).toContain("TEST SANDBOX");
  expect(withLabel).toContain("(sandbox, not charged)");

  expect((await request("POST", `/stores/${site}/labels/${label.labelId}/cancel`, { cookie })).status).toBe(303);
  expect(pbCalls.find(call => call.method === "DELETE")!.url.pathname).toBe("/shippingservices/v1/shipments/SANDBOX-SHIPMENT-A");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ test: true, status: "cancelled", refund: "INITIATED" });
  expect(await (await request("GET", orderPath, { cookie })).text()).not.toContain("USPS refunds your postage account");
});

test("an address correction during See prices discards the old rates and keeps the package for a new quote", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const path = `/stores/${site}/orders/${encodeURIComponent("order:abc")}/prices`;
  const form = { version: "1", boxId, weightOz: "30.5", service: "PM", intent: "buy" };
  pbAnswer = async call => {
    if (call.url.pathname.endsWith("/rates") && call.body.rates[0].serviceId === "PM") {
      await sendOrder({ version: 2, shipTo: { name: "Demo Shopper", line1: "2 Example Way", city: "Brooklyn", region: "NY", postalCode: "11201", country: "US" } });
    }
    return sandbox(call);
  };
  const changed = await request("POST", path, { cookie, form });
  const page = await changed.text();
  expect(changed.status).toBe(409);
  expect(page).toContain("The order changed in Commerce");
  expect(page).toContain("11201");
  expect(page).not.toContain("$9.35");
  expect(page).toContain('name="version" value="2"');
  expect(page).toContain('value="30.5"');

  pbAnswer = sandbox;
  const fresh = await request("POST", path, { cookie, form: { ...form, version: "2" } });
  expect(fresh.status).toBe(200);
  expect(await fresh.text()).toContain("USPS Priority Mail: $9.35");
  expect(creates()).toHaveLength(0);
});

test("Ground Advantage and Priority Mail ask Pitney Bowes for USPS Tracking, which Express already has", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  // "See prices" asks Pitney Bowes about every service Ship offers.
  expect((await request("POST", `${orderPath}/prices`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "GA", intent: "buy" } })).status).toBe(200);
  // Without a trackable service PB refuses the package ("must be trackable", error 1022026).
  expect(pbCalls.filter(call => call.url.pathname === "/shippingservices/v1/rates").map(call => call.body.rates[0])).toEqual([
    { carrier: "USPS", serviceId: "UGA", parcelType: "PKG", specialServices: [{ specialServiceId: "DelCon" }] },
    { carrier: "USPS", serviceId: "PM", parcelType: "PKG", specialServices: [{ specialServiceId: "DelCon" }] },
    { carrier: "USPS", serviceId: "EM", parcelType: "PKG" },
  ]);
});

test("a TEST order whose sandbox answer was lost stays TEST when Ship finds the label", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const buy = () => request("POST", `/stores/${site}/orders/${encodeURIComponent("order:abc")}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy" } });
  pbAnswer = call => {
    if (call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments") throw new Error("connection reset");
    if (call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments") return Response.json(pbLabel("PM"));
    return sandbox(call);
  };
  expect((await buy()).status).toBe(502);
  const practice = await request("POST", `/stores/${site}/orders/${encodeURIComponent("order:abc")}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", kind: "practice" } });
  expect(practice.status).toBe(409);
  expect((await buy()).status).toBe(303);
  expect((await shipStore().orderSummary("order:abc"))!.labels).toMatchObject([{ test: true, practice: false }]);
});

test("a TEST order never reaches Pitney Bowes unless Ship runs on its sandbox with every key set", async () => {
  for (const off of [{ PB_ENVIRONMENT: "production" }, { PB_SHIPPER_ID: "" }]) {
    envOverrides = off;
    site = `site-${crypto.randomUUID()}`;
    ownerClaims = { ...ownerClaims, site_id: site };
    // The store's Durable Object reads its own settings, not the Worker's.
    await runInDurableObject(shipStore(), instance => {
      const store = instance as unknown as { env: Env };
      store.env = { ...store.env, ...off };
    });
    await sendOrder();
    const cookie = await signedIn();
    const boxId = await setUp(cookie);
    const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
    const page = await (await request("GET", orderPath, { cookie })).text();
    expect(page).toContain("Ship makes a practice label");
    expect(page).not.toContain("Make sandbox label");
    const form = { version: "1", boxId, weightOz: "28", service: "GA", intent: "buy" };
    expect((await request("POST", `${orderPath}/prices`, { cookie, form })).status).toBe(409);
    const omitted = await request("POST", `${orderPath}/labels`, { cookie, form });
    expect(omitted.status).toBe(409);
    expect(await omitted.text()).toContain("Sandbox postage is no longer available");
    expect((await shipStore().orderSummary("order:abc"))!.labels).toEqual([]);
    expect((await request("POST", `${orderPath}/labels`, { cookie, form: { ...form, kind: "practice" } })).status).toBe(303);
    expect((await shipStore().orderSummary("order:abc"))!.labels).toMatchObject([{ test: true, practice: true }]);
  }
  expect(pbCalls).toEqual([]);
});

test("the hosted practice-only button stays practice if the sandbox becomes available before submit", async () => {
  const store = shipStore();
  const sandboxEnabled = (available: boolean) => runInDurableObject(store, instance => {
    const target = instance as unknown as { env: Env };
    target.env = { ...target.env, PB_ENVIRONMENT: available ? "sandbox" : "production" };
  });
  await sandboxEnabled(false);
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const page = await (await request("GET", orderPath, { cookie })).text();
  const button = page.match(/<button([^>]*)>Make practice label<\/button>/)?.[1];
  expect(button).toBeDefined();
  const kind = button?.match(/name="kind" value="([a-z]+)"/)?.[1];
  await sandboxEnabled(true);
  const form = { version: "1", boxId, weightOz: "28", service: "GA", intent: "buy", ...(kind ? { kind } : {}) };
  expect((await request("POST", `${orderPath}/labels`, { cookie, form })).status).toBe(303);
  expect((await store.orderSummary("order:abc"))!.labels[0]).toMatchObject({ test: true, practice: true, priceCents: null });
  expect(pbCalls).toEqual([]);
});

test("a hosted sandbox choice is refused, not replaced by practice, if the sandbox goes offline", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const page = await (await request("GET", orderPath, { cookie })).text();
  const kind = page.match(/<button name="kind" value="([a-z]+)">Make sandbox label<\/button>/)?.[1];
  await runInDurableObject(shipStore(), instance => {
    const target = instance as unknown as { env: Env };
    target.env = { ...target.env, PB_ENVIRONMENT: "production" };
  });
  const form = { version: "1", boxId, weightOz: "28", service: "GA", intent: "buy", ...(kind ? { kind } : {}) };
  const refused = await request("POST", `${orderPath}/labels`, { cookie, form });
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("Reopen label options");
  expect(await labels()).toEqual([]);
  expect(pbCalls).toEqual([]);
  expect((await request("POST", `${orderPath}/labels`, { cookie, form: { ...form, kind: "practice" } })).status).toBe(303);
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ test: true, practice: true });
});

test("a busy hosted retry stays lookup-only even after the other tab's replacement is refused", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const buy = (extra: Record<string, string>) => request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "GA", ...extra } });
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy({ intent: "buy" })).status).toBe(502);
  const ask = await buy({});
  const approval = (await ask.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval).toBeDefined();
  let enter!: () => void, unblock!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { unblock = resolve; });
  pbAnswer = async call => {
    if (call.url.pathname !== "/shippingservices/v1/shipments") return sandbox(call);
    if (call.method === "POST") return new Response(null, { status: 400 });
    enter();
    await released;
    return sandbox(call);
  };
  const checked = buy({ retryTransactionId: approval!, buyAgain: approval! });
  try {
    await Promise.race([entered, checked.then(() => { throw new Error("expected a carrier lookup"); })]);
    const busy = await buy({ retryTransactionId: approval! });
    expect(busy.status).toBe(409);
    const html = await busy.text();
    expect(html).toContain("Ship is already checking the last label");
    expect(html).toContain('name="intent" value="lookup"');
    expect(html).not.toContain('name="buyAgain"');
    expect(html).not.toContain(`href="${orderPath}"`);
  } finally { unblock(); await checked; }
  expect((await checked).status).toBe(422);
  expect((await buy({ intent: "lookup" })).status).toBe(409);
  expect(creates()).toHaveLength(2);
  expect(await labels()).toEqual([]);
});

test("labels are refused for a changed, unaddressable or completed order", async () => {
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const buy = (form: Record<string, string> = {}) => request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "20", service: "GA", ...form } });
  await sendOrder();
  await sendOrder({ version: 2, shipTo: { name: "A", line1: "B", city: "C", postalCode: "00901", country: "US", region: "PR" } });
  expect((await buy()).status).toBe(409);
  expect(await (await buy({ version: "2" })).text()).toContain("customs forms");
  await sendOrder({ version: 3, status: "completed", completed: { at: "2026-10-10T20:00:00.000Z" } });
  expect(await (await buy({ version: "3" })).text()).toContain("already Completed");
  expect(await labels()).toEqual([]);
});

test("a territory or military ZIP code needs customs forms whatever state was typed, and Hawaii does not", () => {
  const to = (region: string, postalCode: string) => labelAddress({ name: "A", line1: "B", city: "C", region, postalCode });
  for (const [region, zip] of [["CA", "00901"], ["NY", "00802"], ["TX", "09012"], ["FL", "34001"], ["CA", "96201"], ["WA", "96910"], ["HI", "96799"]]) {
    expect(to(region!, zip!)).toMatchObject({ ok: false, problem: expect.stringContaining("customs forms") });
  }
  for (const [region, zip] of [["HI", "96813"], ["HI", "96701"], ["CA", "90000"], ["NY", "10001"], ["AK", "99501"]]) {
    expect(to(region!, zip!)).toMatchObject({ ok: true });
  }
});

test("forms from anywhere but Ship's own pages are refused", async () => {
  const cookie = await signedIn();
  for (const origin of [null, "https://evil.example.invalid"]) {
    const response = await request("POST", `/stores/${site}/settings/boxes`, { cookie, origin, form: { name: "Big", lengthIn: "1", widthIn: "1", heightIn: "1", weightOz: "1" } });
    expect(response.status).toBe(403);
  }
  expect((await env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site)).getSettings()).boxes).toEqual([]);
});

test("settings explain what is wrong instead of saving it", async () => {
  const cookie = await signedIn();
  const bad = await request("POST", `/stores/${site}/settings/ship-from`, { cookie, form: { name: "Demo", line1: "1 Road", city: "Town", region: "Atlantis", postalCode: "10001" } });
  expect(bad.status).toBe(400);
  expect(await bad.text()).toContain("The address has no US state.");
  const box = await request("POST", `/stores/${site}/settings/boxes`, { cookie, form: { name: "Huge", lengthIn: "500", widthIn: "1", heightIn: "1", weightOz: "1" } });
  expect(await box.text()).toContain("Length (in) must be a number from 0.1 to 108.");
});

test("page text from Commerce is escaped", async () => {
  await sendOrder({ lines: [{ catalogItemId: "x", name: "<script>alert(1)</script>", quantity: 1 }] });
  const cookie = await signedIn();
  const page = await (await request("GET", `/stores/${site}/orders/${encodeURIComponent("order:abc")}`, { cookie })).text();
  expect(page).not.toContain("<script>alert");
  expect(page).toContain("&lt;script&gt;");
});

const shipStore = () => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));

/** Moves every session's last check with DinkusKit.com back by this many seconds. */
async function age(seconds: number) {
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE sessions SET checked_at = checked_at - ?", seconds);
  });
}

test("Ship stays signed in by checking with DinkusKit.com every few minutes", async () => {
  const cookie = await signedIn();
  const sent: Record<string, string>[] = [];
  const answer = tokenAnswer;
  tokenAnswer = async body => (sent.push(body), answer(body));
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).headers.getSetCookie()).toEqual([]);
  expect(sent).toEqual([]);
  await age(6 * 60);
  const checked = await request("GET", `/stores/${site}/orders`, { cookie });
  expect(checked.status).toBe(200);
  expect(checked.headers.getSetCookie().join()).toContain("__Host-ship-session=");
  expect(sent).toEqual([{ grant_type: "refresh_token", refresh_token: `refresh-1-${"r".repeat(40)}` }]);
  // DinkusKit.com hands out a new refresh token each time; the next check uses it.
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent[1]!.refresh_token).toBe(`refresh-2-${"r".repeat(40)}`);
});

test("signing out of DinkusKit.com, or losing access, signs Ship out at the next check", async () => {
  const cookie = await signedIn();
  await age(6 * 60);
  tokenAnswer = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
  tokenAnswer = async () => { throw new Error("no second check: the session is gone"); };
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

test("a pass for another person never continues the session", async () => {
  const cookie = await signedIn();
  await age(6 * 60);
  ownerClaims = { ...ownerClaims, uid: "user-2" };
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

test("while DinkusKit.com is down Ship waits up to 20 minutes, then asks for sign-in", async () => {
  const cookie = await signedIn();
  tokenAnswer = async () => new Response("busy", { status: 503 });
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  await age(15 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

test("a token check that takes too long is cut off after 10 seconds and counts as DinkusKit.com being down", async () => {
  const cookie = await signedIn();
  const waits = vi.spyOn(AbortSignal, "timeout");
  tokenAnswer = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(waits).toHaveBeenCalledWith(10_000);
  const tokenCall = vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input) === `${issuer}/token`).at(-1);
  expect(tokenCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
});

test("signing out of Ship ends the session even for a copied cookie", async () => {
  const cookie = await signedIn();
  const out = await request("POST", "/auth/sign-out", { cookie });
  expect(out.status).toBe(200);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

test("the shipped email's reply-to is the owner's to change, and the sender name is the store's Site title", async () => {
  await sendOrder({ storeName: "  Demo Site Title  " });
  const cookie = await signedIn();
  const bad = await request("POST", `/stores/${site}/settings/reply-to`, { cookie, form: { replyTo: "not an email" } });
  expect(bad.status).toBe(400);
  expect((await request("POST", `/stores/${site}/settings/reply-to`, { cookie, form: { replyTo: "help@example.test" } })).status).toBe(303);
  const settings = await shipStore().getSettings();
  expect([settings.storeName, settings.replyTo]).toEqual(["Demo Site Title", "help@example.test"]);
  // A later sign-in keeps what the owner chose.
  await signedIn();
  expect((await shipStore().getSettings()).replyTo).toBe("help@example.test");
  expect(await (await request("GET", `/stores/${site}/settings`, { cookie })).text()).toContain("Demo Site Title");
});

test("a key set DinkusKit.com cannot serve right now keeps the session in its grace window", async () => {
  const cookie = await signedIn();
  await age(6 * 60);
  jwksUrl = `${issuer}/jwks-down`;
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  await age(15 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

test("a key set outage does not lose the replacement refresh token", async () => {
  const goodJwksUrl = jwksUrl;
  const cookie = await signedIn();
  const sent: Record<string, string>[] = [];
  const answer = tokenAnswer;
  tokenAnswer = async body => (sent.push(body), answer(body));
  await age(6 * 60);
  jwksUrl = `${issuer}/jwks-down`;
  // The token route still answers, but the pass cannot be verified: the session rides out the grace window.
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.refresh_token).toBe(`refresh-1-${"r".repeat(40)}`);
  // The key set is back: the next check must use the replacement token the outage issued, or the sign-in is lost.
  jwksUrl = goodJwksUrl;
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent[1]!.refresh_token).toBe(`refresh-2-${"r".repeat(40)}`);
});

test("a replacement refresh token is preserved even when the token route returns a missing or malformed access_token", async () => {
  const cookie = await signedIn();
  const sent: Record<string, string>[] = [];
  const goodAnswer = tokenAnswer;
  const replacement = `refresh-replacement-${"r".repeat(40)}`;
  await age(6 * 60);
  tokenAnswer = async body => {
    sent.push(body);
    return Response.json({ access_token: null, refresh_token: replacement });
  };
  // Missing/non-string access_token counts as unavailable, stays within grace, and preserves the replacement token.
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.refresh_token).toBe(`refresh-1-${"r".repeat(40)}`);
  // Once DinkusKit.com recovers, the next check presents the preserved replacement token.
  tokenAnswer = async body => (sent.push(body), goodAnswer(body));
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent[1]!.refresh_token).toBe(replacement);
});

test("preserveRefreshToken never overwrites a newer token or clears a successor's refresh lock, and handles deleted sessions", async () => {
  await signedIn();
  const sessionRow = async () => runInDurableObject(shipStore(), async (_, state) =>
    state.storage.sql.exec<{ session_id: string; refresh_token: string; refreshing_until: number }>(
      "SELECT session_id, refresh_token, refreshing_until FROM sessions LIMIT 1").toArray()[0] ?? null);
  const initial = (await sessionRow())!;
  const store = shipStore();
  // First refresher acquires lock on token 1; then a successor supersedes the lock (same token, newer lock).
  await age(6 * 60);
  const first = (await store.readSession(initial.session_id))!;
  expect(first.refreshToken).toBe(initial.refresh_token);
  expect(first.refreshLock).toBeTypeOf("number");
  const successorLock = first.refreshLock! + 60;
  await runInDurableObject(store, async (_, state) => {
    state.storage.sql.exec("UPDATE sessions SET refreshing_until = ? WHERE session_id = ?", successorLock, initial.session_id);
  });
  // Late refresher 1 with stale lock cannot overwrite the token or clear successor's lock.
  expect(await store.preserveRefreshToken(initial.session_id, `stale-replace-${"a".repeat(40)}`, first.refreshToken!, first.refreshLock)).toBe(true);
  expect(await store.refreshFailed(initial.session_id, first.refreshLock)).toBe(true);
  const afterStaleLock = (await sessionRow())!;
  expect(afterStaleLock.refresh_token).toBe(initial.refresh_token);
  expect(afterStaleLock.refreshing_until).toBe(successorLock);
  // Once the successor rotates the token and another refresh lock is held, a stale expectedRefreshToken cannot overwrite or unlock either.
  const newerToken = `refresh-newer-${"b".repeat(40)}`;
  await runInDurableObject(store, async (_, state) => {
    state.storage.sql.exec("UPDATE sessions SET refresh_token = ?, refreshing_until = ? WHERE session_id = ?", newerToken, successorLock + 30, initial.session_id);
  });
  expect(await store.preserveRefreshToken(initial.session_id, `stale-replace-${"c".repeat(40)}`, initial.refresh_token)).toBe(true);
  const afterStaleToken = (await sessionRow())!;
  expect(afterStaleToken.refresh_token).toBe(newerToken);
  expect(afterStaleToken.refreshing_until).toBe(successorLock + 30);
  // Deleting the session makes preserveRefreshToken return false and readSession return null cleanly.
  await store.endSession(initial.session_id);
  expect(await store.preserveRefreshToken(initial.session_id, `after-delete-${"d".repeat(40)}`, newerToken)).toBe(false);
  expect(await store.readSession(initial.session_id)).toBeNull();
  expect(await sessionRow()).toBeNull();
});

test("signing out while a refresh is in flight does not keep the deleted session alive", async () => {
  const cookie = await signedIn();
  await age(6 * 60);
  let releaseToken!: () => void;
  const gate = new Promise<void>(resolve => { releaseToken = resolve; });
  let inFlight!: () => void;
  const started = new Promise<void>(resolve => { inFlight = resolve; });
  const goodAnswer = tokenAnswer;
  tokenAnswer = async body => {
    inFlight();
    await gate;
    return goodAnswer(body);
  };
  const pendingRead = request("GET", `/stores/${site}/orders`, { cookie });
  await started;
  // Sign out deletes the session while the token refresh is still in flight.
  expect((await request("POST", "/auth/sign-out", { cookie })).status).toBe(200);
  releaseToken();
  expect((await pendingRead).status).toBe(303);
});

test("a session recovered through an outage still cannot act once access is revoked or the pass names another principal", async () => {
  const goodJwksUrl = jwksUrl;
  const goodClaims = ownerClaims;
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const goodAnswer = tokenAnswer;
  const sent: Record<string, string>[] = [];
  tokenAnswer = async body => (sent.push(body), goodAnswer(body));
  // The verifier outage preserves the rotated replacement token, and recovery uses it.
  await age(6 * 60);
  jwksUrl = `${issuer}/jwks-down`;
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent[0]!.refresh_token).toBe(`refresh-1-${"r".repeat(40)}`);
  jwksUrl = goodJwksUrl;
  await age(6 * 60);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
  expect(sent[1]!.refresh_token).toBe(`refresh-2-${"r".repeat(40)}`);
  // With authority intact, a final effect is permitted: this settings save lands.
  const saved = await request("POST", `/stores/${site}/settings/reply-to`, { cookie, form: { replyTo: "help@example.test" } });
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe(`/stores/${encodeURIComponent(site)}/settings`);
  expect((await shipStore().getSettings()).replyTo).toBe("help@example.test");
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const shipments = () => pbCalls.filter(call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments").length;
  // Every final effect under broken authority is turned away to sign-in, with nothing changed.
  const expectNoEffect = async (sessionCookie: string) => {
    const labelsBefore = (await labels()).length;
    const shipmentsBefore = shipments();
    const settingsTry = await request("POST", `/stores/${site}/settings/reply-to`, { cookie: sessionCookie, form: { replyTo: "attacker@example.test" } });
    const buyTry = await request("POST", `${orderPath}/labels`, { cookie: sessionCookie, form: { version: "1", boxId, weightOz: "28", service: "PM" } });
    for (const turnedAway of [settingsTry, buyTry]) {
      expect(turnedAway.status).toBe(303);
      expect(turnedAway.headers.get("location")).toMatch(new RegExp(`^${issuer.replaceAll(".", "\\.")}/ship-sign-in\\?`));
    }
    expect((await shipStore().getSettings()).replyTo).toBe("help@example.test");
    expect((await labels()).length).toBe(labelsBefore);
    expect(shipments()).toBe(shipmentsBefore);
  };
  // Revoked at the token route: neither the settings save nor the label purchase happens.
  await age(6 * 60);
  tokenAnswer = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await expectNoEffect(cookie);
  // A pass for another person: a fresh session loses its final effects the same way.
  tokenAnswer = async body => (sent.push(body), goodAnswer(body));
  ownerClaims = goodClaims;
  const secondCookie = await signedIn();
  await age(6 * 60);
  ownerClaims = { ...goodClaims, uid: "user-2" };
  await expectNoEffect(secondCookie);
  // A pass for another store: same refusal, same lack of side effects.
  ownerClaims = goodClaims;
  const thirdCookie = await signedIn();
  await age(6 * 60);
  ownerClaims = { ...goodClaims, site_id: "site-other" };
  await expectNoEffect(thirdCookie);
  ownerClaims = goodClaims;
});

test("a pass DinkusKit.com did not sign ends the session at the next check", async () => {
  const cookie = await signedIn();
  await age(6 * 60);
  signingKey = (await generateKeyPair("ES256")).privateKey;
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
  signingKey = privateKey;
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(303);
});

const creates = () => pbCalls.filter(call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments");

const connect = (cookie: string, form = { username: "owner@example.test", password: "not-a-real-login" }) =>
  request("POST", `/stores/${site}/settings/postage`, { cookie, form });

async function liveOrder() {
  await sendOrder({ test: false });
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  expect((await connect(cookie)).status).toBe(303);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const buy = (form: Record<string, string> = {}) => request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy", ...form } });
  return { cookie, boxId, orderPath, buy };
}

test("explicit practice on a live order is refused without a postage call", async () => {
  const { buy } = await liveOrder();
  pbCalls.length = 0; // Ignore the synthetic account-connect call.
  const refused = await buy({ kind: "practice" });
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("Practice labels are only for TEST orders.");
  expect(pbCalls).toEqual([]);
  expect(await labels()).toEqual([]);
});

test("two cancels of one label at once void it at Pitney Bowes once and both get the same answer", async () => {
  const { buy } = await liveOrder();
  expect((await buy()).status).toBe(303);
  const store = shipStore();
  const label = (await store.orderSummary("order:abc"))!.labels[0]!;
  const [first, second] = await Promise.all([store.cancelLabel(label.labelId), store.cancelLabel(label.labelId)]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({ ok: true });
  expect(pbCalls.filter(call => call.method === "DELETE")).toHaveLength(1);
  // Once it has finished, a later press is told there is nothing left to cancel.
  expect(await store.cancelLabel(label.labelId)).toMatchObject({ ok: false });
  expect(pbCalls.filter(call => call.method === "DELETE")).toHaveLength(1);
});

test("a real order's label is bought from the store's Pitney Bowes postage account and can be cancelled for a refund", async () => {
  const { cookie, boxId, orderPath, buy } = await liveOrder();
  const prices = await request("POST", `${orderPath}/prices`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy" } });
  expect(prices.status).toBe(200);
  const pricePage = await prices.text();
  expect(pricePage).toContain("USPS Ground Advantage: $5.10");
  expect(pricePage).toContain("USPS Priority Mail: $9.35");
  expect(pricePage).toContain("USPS Priority Mail Express: $31.20");
  expect(pricePage).toMatch(/<option value="PM" selected>/);

  expect((await buy()).status).toBe(303);
  const [create] = creates();
  expect(create!.headers.get("x-pb-transactionid")).toMatch(/^shp[a-z0-9]{22}$/);
  expect(create!.headers.get("authorization")).toBe("Bearer synthetic-pb-pass");
  // The store's own postage account pays, never the sandbox test merchant DinkusKit holds.
  expect(create!.body.shipmentOptions).toEqual([{ name: "SHIPPER_ID", value: "SANDBOX-OWNER-SHIPPER" }]);
  expect(create!.body.rates).toEqual([{ carrier: "USPS", serviceId: "PM", parcelType: "PKG", specialServices: [{ specialServiceId: "DelCon" }] }]);
  expect(create!.body.parcel).toEqual({ weight: { unitOfMeasurement: "OZ", weight: 28 }, dimension: { unitOfMeasurement: "IN", length: 8, width: 6, height: 4 } });
  expect(create!.body.fromAddress).toMatchObject({ name: "Demo Store", stateProvince: "NY", postalCode: "10001", countryCode: "US" });
  expect(create!.body.toAddress).toMatchObject({ name: "Demo Shopper", addressLines: ["1 Example Way"], stateProvince: "CA", postalCode: "90000" });
  expect(await labels()).toMatchObject([{ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-A" }]);

  const label = (await shipStore().orderSummary("order:abc"))!.labels[0]!;
  expect(label).toMatchObject({ test: false, priceCents: 935, status: "bought", delivery: null });
  // A live label's number is in the tracking index, so Pitney Bowes's updates find this store.
  expect(await trackingIndex(env as unknown as Env).find("SANDBOX-TRACKING-A")).toEqual({ tracking: "SANDBOX-TRACKING-A", site, labelId: label.labelId });
  const pdf = await request("GET", `/stores/${site}/labels/${label.labelId}.pdf`, { cookie });
  expect(await pdf.text()).toBe("%PDF-1.4 sandbox label");
  expect(pbCalls.filter(call => call.url.href === LABEL_URL)).toHaveLength(1);
  expect(await (await request("GET", orderPath, { cookie })).text()).toContain("$9.35");
  expect((await buy()).status).toBe(409);

  expect((await request("POST", `/stores/${site}/labels/${label.labelId}/cancel`, { cookie })).status).toBe(303);
  const cancel = pbCalls.find(call => call.method === "DELETE")!;
  expect(cancel.url.pathname).toBe("/shippingservices/v1/shipments/SANDBOX-SHIPMENT-A");
  expect(cancel.url.searchParams.get("cancelInitiator")).toBe("SHIPPER");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled", refund: "INITIATED" });
  expect(await trackingIndex(env as unknown as Env).find("SANDBOX-TRACKING-A")).toBeNull();
  expect(await (await request("GET", orderPath, { cookie })).text()).toContain("USPS refunds your postage account");
});

test("a label bought while the tracking index is unreachable is still bought, and reaches the index from the alarm", async () => {
  const { cookie, orderPath, buy } = await liveOrder();
  const store = shipStore();
  const realIndex = env.SHIP_TRACKING;
  const index = () => trackingIndex(env as unknown as Env);
  const swapIndex = (binding: unknown) => runInDurableObject(store, async instance => { (instance as unknown as { env: Record<string, unknown> }).env = { ...env, SHIP_TRACKING: binding }; });
  const work = () => runInDurableObject(store, async (_, state) =>
    state.storage.sql.exec<{ label_id: string; action: string; attempts: number }>("SELECT label_id, action, attempts FROM tracking_work").toArray());
  const down = { idFromName: () => ({}), get: () => ({ add: async () => { throw new Error("index down"); }, remove: async () => { throw new Error("index down"); } }) };
  await swapIndex(down);
  // The purchase is complete: one label, one Commerce event, the owner sees it bought; only the index entry waits.
  expect((await buy()).status).toBe(303);
  const label = (await store.orderSummary("order:abc"))!.labels[0]!;
  expect(label).toMatchObject({ status: "bought", tracking: "SANDBOX-TRACKING-A", test: false });
  expect(await labels()).toHaveLength(1);
  expect(await index().find("SANDBOX-TRACKING-A")).toBeNull();
  expect(await work()).toEqual([{ label_id: label.labelId, action: "add", attempts: 1 }]);
  expect(await runInDurableObject(store, async (_, state) => state.storage.getAlarm())).not.toBeNull();
  expect((await buy()).status).toBe(409);
  expect(await labels()).toHaveLength(1);
  // Still down at the next try: it waits again, longer.
  await runInDurableObject(store, async (_, state) => state.storage.sql.exec("UPDATE tracking_work SET next_at = 0"));
  await runDurableObjectAlarm(store);
  expect(await work()).toMatchObject([{ action: "add", attempts: 2 }]);
  // Back up: the alarm registers the label and the work is done.
  await swapIndex(realIndex);
  await runInDurableObject(store, async (_, state) => state.storage.sql.exec("UPDATE tracking_work SET next_at = 0"));
  await runDurableObjectAlarm(store);
  expect(await work()).toEqual([]);
  expect(await index().find("SANDBOX-TRACKING-A")).toEqual({ tracking: "SANDBOX-TRACKING-A", site, labelId: label.labelId });
  // A cancel while it is down leaves a "remove" that replaces any waiting "add", and the alarm finishes it.
  await swapIndex(down);
  expect((await request("POST", `/stores/${site}/labels/${label.labelId}/cancel`, { cookie })).status).toBe(303);
  expect((await store.orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled" });
  expect(await work()).toEqual([{ label_id: label.labelId, action: "remove", attempts: 1 }]);
  expect(await index().find("SANDBOX-TRACKING-A")).not.toBeNull();
  await swapIndex(realIndex);
  await runInDurableObject(store, async (_, state) => state.storage.sql.exec("UPDATE tracking_work SET next_at = 0"));
  await runDurableObjectAlarm(store);
  expect(await work()).toEqual([]);
  expect(await index().find("SANDBOX-TRACKING-A")).toBeNull();
  expect(await (await request("GET", orderPath, { cookie })).text()).toContain("USPS refunds your postage account");
});

test("Pitney Bowes refusing a label buys nothing and tells the owner why", async () => {
  const { buy } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments"
    ? Response.json({ errors: [{ errorCode: "PB-SYNTHETIC", message: "Insufficient funds in the postage account." }] }, { status: 400 })
    : sandbox(call);
  const refused = await buy();
  expect(refused.status).toBe(422);
  expect(await refused.text()).toContain("Pitney Bowes said: Insufficient funds in the postage account.");
  expect(await labels()).toEqual([]);
  pbAnswer = sandbox;
  expect((await buy()).status).toBe(303);
  expect(creates()).toHaveLength(2);
});

test("when Pitney Bowes's answer is lost, Ship finds the label it bought instead of buying again", async () => {
  const { buy } = await liveOrder();
  pbAnswer = call => {
    if (call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments") throw new Error("connection reset");
    if (call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments") return Response.json(pbLabel("PM"));
    return sandbox(call);
  };
  const lost = await buy();
  expect(lost.status).toBe(502);
  expect(await lost.text()).toContain("does not buy a second label without asking");
  expect(await labels()).toEqual([]);
  expect((await buy({ service: "GA" })).status).toBe(303);
  expect(creates()).toHaveLength(1);
  const lookup = pbCalls.find(call => call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments")!;
  expect(lookup.url.searchParams.get("originalTransactionId")).toBe(creates()[0]!.headers.get("x-pb-transactionid"));
  expect(await labels()).toMatchObject([{ tracking: "SANDBOX-TRACKING-A" }]);
  // The label is the one Pitney Bowes sold (Priority Mail), not the service on the second form.
  expect((await shipStore().orderSummary("order:abc"))!.labels).toMatchObject([{ service: "PM", priceCents: 935 }]);
});

test("when Pitney Bowes has no record of a lost purchase, the owner decides whether to buy again", async () => {
  const { buy } = await liveOrder();
  pbAnswer = call => {
    if (call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments") return new Response("gateway timeout", { status: 504 });
    return sandbox(call);
  };
  const lost = await buy();
  expect(lost.status).toBe(502);
  // The page says what came back, so a failed journey names it without anyone reading PB's answer.
  expect(await lost.text()).toContain("Pitney Bowes did not confirm the label (it answered 504), so Ship does not know yet");
  pbAnswer = sandbox;
  const ask = await buy();
  expect(ask.status).toBe(409);
  const retryTransactionId = (await ask.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(retryTransactionId).toMatch(/^shp[a-z0-9]{22}$/);
  expect(retryTransactionId).not.toBe(creates()[0]!.headers.get("x-pb-transactionid"));
  expect(creates()).toHaveLength(1);
  expect((await buy({ buyAgain: retryTransactionId! })).status).toBe(303);
  expect(creates()).toHaveLength(2);
  expect(creates()[1]!.headers.get("x-pb-transactionid")).not.toBe(creates()[0]!.headers.get("x-pb-transactionid"));
  expect(await labels()).toHaveLength(1);
});

test("the lost-answer form checks only, and a stale retry cannot come back from prices as a fresh purchase", async () => {
  const { buy, cookie, orderPath, boxId } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  const lost = await buy();
  expect(lost.status).toBe(502);
  const page = await lost.text();
  const intent = page.match(/name="intent" value="([a-z]+)"/)?.[1];
  const check = () => buy(intent ? { intent } : {});
  const prompt = await check();
  expect(prompt.status).toBe(409);
  const review = await prompt.text();
  const id = review.match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(id).toBeDefined();
  const priced = await request("POST", `${orderPath}/prices`, { cookie, form: {
    version: "1", boxId, weightOz: "28", service: "PM", retryTransactionId: id!,
  } });
  expect(priced.status).toBe(409);
  expect(await priced.text()).not.toContain('name="intent" value="buy"');
  expect(review).not.toContain("See prices");
  expect(page).toContain("Check last label");
  expect(intent).toBe("lookup");

  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 400 }) : sandbox(call);
  expect((await buy({ retryTransactionId: id!, buyAgain: id! })).status).toBe(422);
  pbAnswer = sandbox;
  for (const stale of [await check(), await buy({ retryTransactionId: id! })]) {
    expect(stale.status).toBe(409);
    const error = await stale.text();
    expect(error).toContain("Reopen label options");
    expect(error).not.toContain('name="intent" value="buy"');
  }
  expect(creates()).toHaveLength(2);
  expect(await labels()).toEqual([]);
});

test("connecting a different account after approval cannot check or replace the original purchase", async () => {
  const { buy, cookie } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const checked = await buy({ intent: "lookup" });
  const id = (await checked.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(id).toBeDefined();
  merchant = { ...ownMerchant(), postalReportingNumber: "SANDBOX-OTHER-SHIPPER" };
  expect((await connect(cookie)).status).toBe(303);
  const carrierCalls = () => pbCalls.filter(call => call.url.pathname === "/shippingservices/v1/shipments").map(call => call.method);
  expect(carrierCalls()).toEqual(["POST", "GET"]);
  pbAnswer = sandbox;
  const forms: Record<string, string>[] = [{ intent: "lookup" }, { retryTransactionId: id!, buyAgain: id! }];
  for (const form of forms) {
    const refused = await buy(form);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("The last label used a different postage account");
  }
  expect(carrierCalls()).toEqual(["POST", "GET"]);
  expect(await labels()).toEqual([]);
  merchant = ownMerchant();
  expect((await connect(cookie)).status).toBe(303);
  expect((await buy({ retryTransactionId: id!, buyAgain: id! })).status).toBe(303);
  expect(carrierCalls()).toEqual(["POST", "GET", "GET", "POST"]);
  expect(creates()[1]!.body.shipmentOptions).toEqual([{ name: "SHIPPER_ID", value: "SANDBOX-OWNER-SHIPPER" }]);
  expect(await labels()).toHaveLength(1);
});

test("a legacy unresolved purchase can still be found, but a miss cannot approve replacement", async () => {
  const { buy } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const id = (await (await buy({ intent: "lookup" })).text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(id).toBeDefined();
  // Simulate an unresolved purchase and approval written by an older Worker.
  await runInDurableObject(shipStore(), (_, state) => { state.storage.sql.exec("UPDATE purchases SET shipper_id = NULL, carrier_origin = NULL"); });
  pbAnswer = sandbox;
  const forms: Record<string, string>[] = [{ intent: "lookup" }, { retryTransactionId: id!, buyAgain: id! }];
  for (const form of forms) {
    const refused = await buy(form);
    expect(refused.status).toBe(409);
    const html = await refused.text();
    expect(html).toContain("Ship cannot verify which postage account bought the last label");
    expect(html).not.toContain('name="buyAgain"');
  }
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);
  pbAnswer = call => call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments" ? Response.json(pbLabel("PM")) : sandbox(call);
  expect((await buy({ intent: "lookup" })).status).toBe(303);
  expect(creates()).toHaveLength(1);
  expect(await labels()).toHaveLength(1);
});

test("a failed lookup stays lookup-only, even if the original submission was a buy form", async () => {
  const { buy, cookie, orderPath, boxId } = await liveOrder();
  pbAnswer = call => call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: call.method === "POST" ? 504 : 503 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const form = { version: "1", boxId, weightOz: "28", service: "PM" };
  for (const posted of [form, { ...form, intent: "buy" }]) {
    const retry = await request("POST", `${orderPath}/labels`, { cookie, form: posted });
    expect(retry.status).toBe(503);
    const checked = await retry.text();
    expect(checked).toContain('name="intent" value="lookup"');
    expect(checked).toContain("Check last label");
    expect(checked).not.toContain("See prices");
  }
  const price = await request("POST", `${orderPath}/prices`, { cookie, form });
  expect(price.status).toBe(409);
  const rejected = await price.text();
  expect(rejected).toContain("Reopen order");
  expect(rejected).not.toContain('name="intent" value="buy"');
  expect(pbCalls.filter(call => call.url.pathname.endsWith("/rates"))).toEqual([]);
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);

  // Another tab checks the original and its expressly approved replacement is refused.
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 400 }) : sandbox(call);
  const approval = await buy({ intent: "lookup" });
  const id = (await approval.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval.status).toBe(409);
  expect(id).toBeDefined();
  expect((await buy({ retryTransactionId: id!, buyAgain: id! })).status).toBe(422);
  pbAnswer = sandbox;
  const stale = await request("POST", `${orderPath}/labels`, { cookie, form: { ...form, intent: "lookup" } });
  expect(stale.status).toBe(409);
  expect(await stale.text()).not.toContain('name="intent" value="buy"');
  expect(creates()).toHaveLength(2);
  expect(await labels()).toEqual([]);
});

test("Check last label recovers the original after the only box is removed", async () => {
  const { buy, cookie, orderPath, boxId } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const draft = await buy({ intent: "lookup" });
  expect(draft.status).toBe(409);
  const approval = (await draft.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval).toBeDefined();
  expect((await request("POST", `/stores/${site}/settings/boxes/${boxId}/remove`, { cookie })).status).toBe(303);
  pbAnswer = call => call.method === "GET" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 503 }) : sandbox(call);
  const check = () => request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", intent: "lookup" } });
  const unavailable = await check();
  expect(unavailable.status).toBe(503);
  const page = await unavailable.text();
  expect(page).toContain('<button>Check last label</button>');
  expect(page).not.toContain('name="boxId"');
  expect(page).not.toContain('name="buyAgain"');
  pbAnswer = sandbox;
  const missing = await check();
  expect(missing.status).toBe(409);
  const missed = await missing.text();
  expect(missed).toContain('<button>Check last label</button>');
  expect(missed).toContain('Add a box in Settings before reviewing a replacement');
  expect(missed).not.toContain('name="buyAgain"');
  expect(missed).not.toContain('Tick');
  const opened = await request("GET", orderPath, { cookie });
  expect(opened.status).toBe(200);
  const reopened = await opened.text();
  expect(reopened).toContain('<button>Check last label</button>');
  expect(reopened).not.toContain(`href="${orderPath}"`);
  pbAnswer = call => call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments" ? Response.json(pbLabel("PM")) : sandbox(call);
  const reads = () => pbCalls.filter(call => call.method === "GET" && call.url.pathname.endsWith("/shipments"));
  const before = reads().length;
  const badApproval = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", retryTransactionId: `shp${"x".repeat(22)}` } });
  expect(badApproval.status).toBe(409);
  expect(reads()).toHaveLength(before);
  const unchecked = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", retryTransactionId: approval! } });
  expect(unchecked.status).toBe(303);
  expect(reads()).toHaveLength(before + 1);
  expect(creates()).toHaveLength(1);
  expect(await labels()).toMatchObject([{ tracking: "SANDBOX-TRACKING-A" }]);
});

test("a completed order can check and recover the original label but cannot replace it", async () => {
  const { buy, cookie, orderPath } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const draft = await buy({ intent: "lookup" });
  const approval = (await draft.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval).toBeDefined();
  await sendOrder({ test: false, version: 2, status: "completed", completed: { at: "2026-10-10T20:00:00.000Z" } });
  const page = await (await request("GET", orderPath, { cookie })).text();
  expect(page).toContain("Completed in Commerce");
  expect(page).toContain('<input type="hidden" name="version" value="2">');
  expect(page).toContain("Check last label");
  expect(page).not.toContain('name="buyAgain"');
  const reads = () => pbCalls.filter(call => call.method === "GET" && call.url.pathname.endsWith("/shipments"));
  const before = reads().length;
  expect((await buy({ intent: "lookup" })).status).toBe(409); // stale version
  expect((await buy({ version: "2", retryTransactionId: approval!, buyAgain: approval! })).status).toBe(409);
  expect(reads()).toHaveLength(before);
  const miss = await buy({ intent: "lookup", version: "2" });
  expect(miss.status).toBe(409);
  const missed = await miss.text();
  expect(missed).toContain("Check last label");
  expect(missed).not.toContain('name="buyAgain"');
  expect(reads()).toHaveLength(before + 1);
  pbAnswer = call => call.method === "GET" && call.url.pathname.endsWith("/shipments") ? Response.json(pbLabel("PM")) : sandbox(call);
  expect((await buy({ intent: "lookup", version: "2" })).status).toBe(303);
  expect(creates()).toHaveLength(1);
  const recovered = await (await request("GET", orderPath, { cookie })).text();
  expect(recovered).toContain("SANDBOX-TRACKING-A");
  expect(recovered).toContain("older order version");
  expect(recovered).toContain("Cancel label");
  expect(recovered).not.toContain("Check last label");
});

test("pending sandbox recovery explains how to proceed without linking back to itself", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  pbAnswer = call => call.method === "POST" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy", kind: "sandbox" } })).status).toBe(502);
  await runInDurableObject(shipStore(), instance => {
    const store = instance as unknown as { env: Env };
    store.env = { ...store.env, PB_ENVIRONMENT: "production" };
  });
  const page = await (await request("GET", orderPath, { cookie })).text();
  expect(page).toContain("Contact DinkusKit support to restore sandbox access");
  expect(page).not.toContain(`href="${orderPath}"`);
  expect(page).not.toContain("Make practice label");
  expect(page).not.toContain('name="intent" value="buy"');
  expect(creates()).toHaveLength(1);
});

test("a buy-shaped lookup that overlaps an order update cannot render a new purchase", async () => {
  const { buy } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  let entered!: () => void, finish!: () => void;
  const lookupStarted = new Promise<void>(resolve => { entered = resolve; });
  const resumeLookup = new Promise<void>(resolve => { finish = resolve; });
  pbAnswer = async call => {
    if (call.method === "GET" && call.url.pathname.endsWith("/shipments")) {
      entered();
      await resumeLookup;
    }
    return sandbox(call);
  };
  const checking = buy({ intent: "buy" }).then(async result => ({ status: result.status, page: await result.text() }));
  try {
    await Promise.race([lookupStarted, checking.then(() => { throw new Error("expected carrier lookup"); })]);
    await sendOrder({ test: false, version: 2 });
  } finally { finish(); }
  const { status, page } = await checking;
  expect(status).toBe(409);
  expect(page).toContain("The order changed in Commerce");
  expect(page).not.toContain('name="intent" value="buy"');
  expect(page).not.toContain('name="buyAgain"');
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);
});

test("a replacement approval stops if ship-from changed before the form was submitted", async () => {
  const { buy, cookie, orderPath } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname.endsWith("/shipments") ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const previous = await buy({ intent: "lookup" });
  expect(previous.status).toBe(409);
  const approval = (await previous.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval).toBeDefined();
  const addr = { name: "Demo Store", line1: "8 Example Way", city: "Austin", region: "TX", postalCode: "78701" };
  expect((await request("POST", `/stores/${site}/settings/ship-from`, { cookie, form: addr })).status).toBe(303);
  pbAnswer = sandbox;
  const stale = await buy({ retryTransactionId: approval!, buyAgain: approval! });
  expect(stale.status).toBe(409);
  const page = await stale.text();
  expect(page).toContain("Check last label");
  expect(page).not.toContain('name="buyAgain"');
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);

  const checked = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", intent: "lookup" } });
  expect(checked.status).toBe(409);
  const review = await checked.text();
  expect(review).toContain("8 Example Way");
  expect(review).toMatch(/name="weightOz"[^>]*value="28"/);
  expect(review).toContain('<option value="PM" selected>');
  const next = review.match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(next).toBeDefined();
  expect(next).not.toBe(approval);
  expect((await buy({ retryTransactionId: next!, buyAgain: next! })).status).toBe(303);
  expect(creates()).toHaveLength(2);
  expect(creates()[1]!.body.fromAddress.postalCode).toBe("78701");
});

test.each(["ship-from", "box"])("an approved replacement stops if the %s changes during lookup", async change => {
  const { buy, cookie, boxId } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const approval = (await (await buy({ intent: "lookup" })).text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(approval).toBeDefined();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  pbAnswer = async call => {
    if (call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments") {
      enter();
      await released;
    }
    return sandbox(call);
  };
  const retry = buy({ retryTransactionId: approval!, buyAgain: approval! }).then(async response => ({ status: response.status, page: await response.text() }));
  try {
    await Promise.race([entered, retry.then(() => { throw new Error("expected a carrier lookup"); })]);
    const saved = change === "box" ? await request("POST", `/stores/${site}/settings/boxes/${boxId}/remove`, { cookie })
      : await request("POST", `/stores/${site}/settings/ship-from`, { cookie, form: { name: "Demo Store", line1: "8 Example Way", city: "Austin", region: "TX", postalCode: "78701" } });
    expect(saved.status).toBe(303);
  } finally { release(); }
  const { status, page } = await retry;
  expect(status).toBe(409);
  expect(page).toContain("Ship-from or box settings changed");
  expect(page).toContain('<button>Check last label</button>');
  expect(page).not.toContain('name="buyAgain"');
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);
  const purchase = await runInDurableObject(shipStore(), (_, state) => state.storage.sql.exec("SELECT state, retry_id FROM purchases").toArray());
  expect(purchase).toEqual([{ state: "unknown", retry_id: null }]);
  if (change === "ship-from") {
    expect((await buy({ retryTransactionId: approval!, buyAgain: approval! })).status).toBe(409);
    expect(creates()).toHaveLength(1);
    const rechecked = await buy({ intent: "lookup" });
    const fresh = (await rechecked.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(approval);
    expect((await buy({ retryTransactionId: fresh!, buyAgain: fresh! })).status).toBe(303);
    expect(creates()).toHaveLength(2);
    expect(creates()[1]!.body.fromAddress.postalCode).toBe("78701");
  }
});

test("an approved replacement does not use the account that was disconnected during lookup", async () => {
  const { buy, cookie, boxId } = await liveOrder();
  pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? new Response(null, { status: 504 }) : sandbox(call);
  expect((await buy()).status).toBe(502);
  const prompt = await buy();
  const id = (await prompt.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
  expect(id).toBeDefined();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  pbAnswer = async call => {
    if (call.method === "GET" && call.url.pathname === "/shippingservices/v1/shipments") {
      enter();
      await released;
    }
    return sandbox(call);
  };
  const retry = (async () => await shipStore().buyLabel({ orderId: "order:abc", uid: "user-1", fields: {
    version: 1, boxId, weightOz: 28, service: "PM", retryTransactionId: id!, buyAgain: id!,
  } }))();
  try {
    await Promise.race([entered, retry.then(() => { throw new Error("expected a carrier lookup"); })]);
    const disconnected = await request("POST", `/stores/${site}/settings/postage/disconnect`, { cookie });
    expect(disconnected.status).toBe(303);
  } finally { release(); }
  expect(await retry).toMatchObject({ ok: false, status: 409, code: "NO_POSTAGE_ACCOUNT" });
  expect(creates()).toHaveLength(1);
  expect(await labels()).toEqual([]);
  const purchase = await runInDurableObject(shipStore(), (_store, state) =>
    state.storage.sql.exec("SELECT state, retry_id FROM purchases").toArray());
  expect(purchase).toEqual([{ state: "unknown", retry_id: id }]);
});

test("a label whose PDF Pitney Bowes could not hand over yet is fetched when opened", async () => {
  const { cookie, buy } = await liveOrder();
  pbAnswer = call => call.url.href === LABEL_URL ? new Response("busy", { status: 503 }) : sandbox(call);
  expect((await buy()).status).toBe(303);
  expect(await labels()).toHaveLength(1);
  const label = (await shipStore().orderSummary("order:abc"))!.labels[0]!;
  const waiting = await request("GET", `/stores/${site}/labels/${label.labelId}.pdf`, { cookie });
  expect(waiting.status).toBe(503);
  expect(await waiting.text()).toContain("Label PDF not ready");
  pbAnswer = sandbox;
  expect(await (await request("GET", `/stores/${site}/labels/${label.labelId}.pdf`, { cookie })).text()).toBe("%PDF-1.4 sandbox label");
});

test("postage stays off until the Pitney Bowes sandbox keys are all set", () => {
  const keys = { PB_ENVIRONMENT: "sandbox", PB_API_KEY: "k", PB_API_SECRET: "s", PB_SHIPPER_ID: "m" };
  expect(pitneyConfig(keys as unknown as Env)).toEqual({ apiKey: "k", apiSecret: "s", shipperId: "m", origin: "https://shipping-api-sandbox.pitneybowes.com" });
  for (const off of [{ PB_ENVIRONMENT: "" }, { PB_ENVIRONMENT: "live" }, { PB_SHIPPER_ID: "" }, { PB_API_SECRET: undefined }]) {
    expect(pitneyConfig({ ...keys, ...off } as unknown as Env)).toBeNull();
  }
});

test("a purchase Ship started before TEST orders reached the sandbox finishes as a real order's label", async () => {
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    sql.exec("DROP TABLE purchases");
    sql.exec(`CREATE TABLE purchases (
      transaction_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, service TEXT NOT NULL, box TEXT NOT NULL,
      weight_oz REAL NOT NULL, state TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`);
    sql.exec("INSERT INTO purchases VALUES ('shp-old', 'order:abc', 1, 'PM', '{}', 28, 'unknown', 'user-1', 0)");
    addPurchaseColumns(sql);
    addPurchaseColumns(sql);
    expect(sql.exec("SELECT test FROM purchases").one().test).toBe(0);
  });
});

test("a store whose labels were kept before Pitney Bowes postage gets the new label columns", async () => {
  await sendOrder();
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  expect((await request("POST", `/stores/${site}/orders/${encodeURIComponent("order:abc")}/labels`, { cookie, form: { version: "1", boxId, weightOz: "28", service: "GA", kind: "practice" } })).status).toBe(303);
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // The labels table exactly as the label page (PR 24) made it.
    sql.exec("ALTER TABLE labels RENAME TO labels_now");
    sql.exec(`CREATE TABLE labels (
      label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
      service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
      pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
    sql.exec(`INSERT INTO labels SELECT label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at FROM labels_now`);
    sql.exec("DROP TABLE labels_now");
    addLabelColumns(sql);
    addLabelColumns(sql);
  });
  expect((await shipStore().orderSummary("order:abc"))!.labels).toMatchObject([{ test: true, practice: true, priceCents: null, refund: null }]);
  expect((await request("GET", `/stores/${site}/orders`, { cookie })).status).toBe(200);
});

test("an owner creates their own Pitney Bowes account from Ship's link and connects it without Ship keeping the password", async () => {
  const cookie = await signedIn();
  await setUp(cookie);
  const page = await (await request("GET", `/stores/${site}/settings`, { cookie })).text();
  expect(page).toContain("you need your own Pitney Bowes postage account");
  const link = new URL(page.match(/href="([^"]+)" target="_blank"/)![1]!.replaceAll("&amp;", "&"));
  expect(`${link.origin}${link.pathname}`).toBe("https://developer.pbshippingmerchant.pitneybowes.com/create/accountInfo");
  expect(Object.fromEntries(link.searchParams)).toEqual({
    developerID: "synthetic-developer", fName: "Demo", lName: "Store", email: "owner@example.test",
    addressLine1: "2 Warehouse Rd", city: "Shiptown", state: "NY", postalCode: "10001",
  });

  const refused = await connect(cookie, { username: "owner@example.test", password: "wrong-login" });
  expect(refused.status).toBe(422);
  const refusedPage = await refused.text();
  expect(refusedPage).toContain("did not accept that username and password");
  expect(refusedPage).not.toContain("wrong-login");
  expect((await shipStore().getSettings()).postageAccount).toBeNull();

  expect((await connect(cookie)).status).toBe(303);
  const call = pbCalls.filter(item => item.url.pathname.endsWith("/merchants/credentials")).at(-1)!;
  expect(call.method).toBe("POST");
  expect(call.headers.get("authorization")).toBe("Bearer synthetic-pb-pass");
  expect((await shipStore().getSettings()).postageAccount).toMatchObject({
    shipperId: "SANDBOX-OWNER-SHIPPER", company: "Demo Store", email: "owner@example.test", accountEnding: "0042", connectedBy: "user-1",
  });
  const connected = await (await request("GET", `/stores/${site}/settings`, { cookie })).text();
  expect(connected).toContain("Connected to Pitney Bowes: Demo Store · postage account ending 0042 · owner@example.test");
  expect(connected).not.toContain('name="password"');
  await runInDurableObject(shipStore(), async (_, state) => {
    const kept = JSON.stringify(state.storage.sql.exec("SELECT * FROM store_meta").toArray());
    expect(kept).toContain("SANDBOX-OWNER-SHIPPER");
    expect(kept).not.toContain("not-a-real-login");
  });

  expect((await request("POST", `/stores/${site}/settings/postage/disconnect`, { cookie })).status).toBe(303);
  expect((await shipStore().getSettings()).postageAccount).toBeNull();
});

test("a Pitney Bowes account that is not active or cannot pay yet is not connected", async () => {
  const cookie = await signedIn();
  const refusals: [Record<string, unknown>, string][] = [
    [{ merchantStatus: "INACTIVE" }, "not active yet"],
    [{ paymentServicesAccountIdActive: false }, "no working way to pay"],
    // PB has to say the payment account works; a missing or odd answer is not a yes.
    [{ paymentServicesAccountIdActive: undefined }, "no working way to pay"],
    [{ paymentServicesAccountIdActive: "true" }, "no working way to pay"],
  ];
  for (const [change, words] of refusals) {
    merchant = { ...ownMerchant(), ...change };
    const response = await connect(cookie);
    expect(response.status).toBe(422);
    expect(await response.text()).toContain(words);
  }
  expect((await shipStore().getSettings()).postageAccount).toBeNull();
});

test("a real order gets no label until the owner connects their own Pitney Bowes account, while TEST orders still use the sandbox", async () => {
  await sendOrder({ test: false });
  const cookie = await signedIn();
  const boxId = await setUp(cookie);
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  const form = { version: "1", boxId, weightOz: "28", service: "PM", intent: "buy" };
  expect(await (await request("GET", orderPath, { cookie })).text()).toContain("Connect your Pitney Bowes postage account in <a");
  for (const action of ["labels", "prices"]) {
    const refused = await request("POST", `${orderPath}/${action}`, { cookie, form });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("Connect your Pitney Bowes postage account in Settings");
  }
  expect(pbCalls).toEqual([]);

  expect((await connect(cookie)).status).toBe(303);
  await sendOrder({ orderId: "order:test", number: 1002 });
  expect((await request("POST", `/stores/${site}/orders/${encodeURIComponent("order:test")}/labels`, { cookie, form })).status).toBe(303);
  expect(creates()[0]!.body.shipmentOptions).toEqual([{ name: "SHIPPER_ID", value: "synthetic-shipper" }]);
  expect((await request("POST", `${orderPath}/labels`, { cookie, form })).status).toBe(303);
  expect(creates()[1]!.body.shipmentOptions).toEqual([{ name: "SHIPPER_ID", value: "SANDBOX-OWNER-SHIPPER" }]);
});

test("a token endpoint redirect is refused without forwarding the sign-in code", async () => {
  tokenAnswer = async () => new Response(null, { status: 302, headers: { location: "https://redirect-target.example.invalid/token" } });
  const { back } = await signIn();
  expect(back.status).toBe(502);
  const tokenCall = vi.mocked(globalThis.fetch).mock.calls.find(([input]) => String(input) === `${issuer}/token`);
  expect(tokenCall?.[1]?.redirect).toBe("manual");
  expect(vi.mocked(globalThis.fetch).mock.calls.some(([input]) => String(input).startsWith("https://redirect-target.example.invalid/"))).toBe(false);
});

test("once the store's Ship plugin has called, Commerce's label button lands a signed-in owner on the store admin's Shipping page", async () => {
  await sendOrder();
  const adminPage = "https://shop.example.invalid/_emdash/admin/plugins/dinkus-ship-1/shipping";
  const orderPath = `/stores/${site}/orders/order%3Aabc`;
  const store = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));
  // Before the plugin has called, Ship's own order page is the only page: sign-in first.
  const before = await request("GET", orderPath, { from: "cross-site" });
  expect(before.status).toBe(303);
  expect(before.headers.get("location")).toContain("/ship-sign-in");
  await store.rememberAdminPage(adminPage);
  // Anyone not signed in to Ship still signs in first, and queues nothing.
  const anonymous = await request("GET", orderPath, { from: "cross-site" });
  expect(anonymous.headers.get("location")).toContain("/ship-sign-in");
  expect(await store.takeAdminOpen("owner@example.test")).toBeNull();
  // An owner the plugin has never acted for keeps Ship's own page: there is nobody to open the order for over there.
  const cookie = await signedIn();
  expect((await request("GET", orderPath, { cookie, from: "cross-site" })).status).toBe(200);
  expect(await store.takeAdminOpen("owner@example.test")).toBeNull();
  // Once the plugin has named them (however it spells the address), the owner arriving from Commerce (another site)
  // is forwarded, and the order waits for that person's Shipping page.
  await store.rememberAdminUser("owner@example.test");
  const forwarded = await request("GET", orderPath, { cookie, from: "cross-site" });
  expect(forwarded.status).toBe(303);
  expect(forwarded.headers.get("location")).toBe(adminPage);
  expect(forwarded.headers.get("cache-control")).toBe("no-store");
  // A second button press by the same owner before the first page opened keeps Ship's own page for it; the first still waits.
  await sendOrder({ orderId: "order:def", number: 1002 });
  const otherPath = `/stores/${site}/orders/order%3Adef`;
  expect((await request("GET", otherPath, { cookie, from: "cross-site" })).status).toBe(200);
  expect(await store.takeAdminOpen("someone-else@example.test")).toBeNull();
  expect(await store.takeAdminOpen("Owner@example.test")).toBe("order:abc");
  expect(await store.takeAdminOpen("owner@example.test")).toBeNull();
  expect((await request("GET", otherPath, { cookie, from: "cross-site" })).status).toBe(303);
  expect(await store.takeAdminOpen("owner@example.test")).toBe("order:def");
  // Signing in on the way to the full page comes back to the full page, so the plugin's "Open in Ship" link never bounces.
  const { back } = await signIn(`${orderPath}?view=full`);
  expect(back.headers.get("location")).toBe(`${orderPath}?view=full`);
  // The way back from DinkusKit.com's sign-in counts as from outside Ship too.
  expect((await request("GET", orderPath, { cookie, from: "same-site" })).headers.get("location")).toBe(adminPage);
  // Ship's own links and redirects, and a browser that does not say where it came from, keep Ship's page.
  for (const from of ["same-origin", undefined]) expect((await request("GET", orderPath, { cookie, from })).status).toBe(200);
  // The plugin's own "Open in Ship" link asks for the full version and gets Ship's page, so the two never bounce.
  expect((await request("GET", `${orderPath}?view=full`, { cookie, from: "cross-site" })).status).toBe(200);
  // The list and settings pages are never forwarded.
  expect((await request("GET", `/stores/${site}/orders`, { cookie, from: "cross-site" })).status).toBe(200);
  expect((await request("GET", `/stores/${site}/settings`, { cookie, from: "cross-site" })).status).toBe(200);
  // A plugin that has not called in a week is forgotten: Commerce's button is back on Ship's own page.
  await runInDurableObject(store, async (_, state) => state.storage.sql.exec("UPDATE store_meta SET value = ? WHERE key = 'admin_page_at'", new Date(Date.now() - 8 * 86_400_000).toISOString()));
  expect(await store.adminPage()).toBeNull();
  expect((await request("GET", orderPath, { cookie, from: "cross-site" })).status).toBe(200);
  // The plugin's next call brings it back.
  await store.rememberAdminPage(adminPage);
  expect((await request("GET", orderPath, { cookie, from: "cross-site" })).headers.get("location")).toBe(adminPage);
});

test("an answer Ship cannot read as a label says which part was missing, in plain words and never a link", async () => {
  const { buy } = await liveOrder();
  const answers: [Record<string, unknown>, string][] = [
    [{ ...pbLabel("PM"), parcelTrackingNumber: "" }, "(it gave no tracking number)"],
    [{ ...pbLabel("PM"), rates: [{ carrier: "USPS", serviceId: "PM", totalCarrierCharge: 0 }] }, "(it gave no price)"],
    [{ ...pbLabel("PM"), shipmentId: undefined }, "(it gave no shipment id)"],
  ];
  for (const [answer, expected] of answers) {
    pbAnswer = call => call.method === "POST" && call.url.pathname === "/shippingservices/v1/shipments" ? Response.json(answer) : sandbox(call);
    let page = await buy();
    if (page.status === 409) {
      const retry = (await page.text()).match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];
      expect(retry).toBeTruthy();
      page = await buy({ buyAgain: retry! });
    }
    expect(page.status).toBe(502);
    const text = await page.text();
    expect(text).toContain(expected);
    expect(text).not.toContain("token=secret");
  }
});

test("Ship's own order page shows the options Commerce sent under each item, and an order sent without them as before (commerce#264)", async () => {
  const cookie = await signedIn();
  await sendOrder({ lines: [
    { catalogItemId: "item_tee_m", name: "Wrong Turn Tee", quantity: 1, weightOz: 6.5, options: "Size: M" },
    { catalogItemId: "item_tee_l", name: "Wrong Turn Tee", quantity: 1, weightOz: 6.5, options: "Size: L" }] });
  await sendOrder({ orderId: "order:def", number: 1002 });
  const tees = await (await request("GET", `/stores/${site}/orders/order%3Aabc`, { cookie })).text();
  expect(tees).toContain('<td>Wrong Turn Tee<br><span class="muted">Size: M</span></td>');
  expect(tees).toContain('<td>Wrong Turn Tee<br><span class="muted">Size: L</span></td>');
  const mug = await (await request("GET", `/stores/${site}/orders/order%3Adef`, { cookie })).text();
  expect(mug).toContain("<td>Demo Mug</td>");
});

const UNLISTED_URL = "https://labels-cls.gcs.pitneybowes.com/usps/x/label.pdf?token=secret";
const isShipments = (call: { url: URL }) => call.url.pathname === "/shippingservices/v1/shipments";
const lookups = () => pbCalls.filter(call => call.method === "GET" && isShipments(call));
const rows = <T extends Record<string, SqlStorageValue>>(query: string) => runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec<T>(query).toArray());
const purchases = () => rows<{ transaction_id: string; state: string; created_at: number; lookup_attempts: number; next_lookup_at: number | null }>("SELECT * FROM purchases");
const replaced = () => rows<{ transaction_id: string; order_id: string; version: number; shipper_id: string; unverified: number; replaced_by: string; replaced_by_uid: string }>("SELECT * FROM replaced_purchases ORDER BY replaced_at");
/** Moves the open purchase into the past, as if this much time had gone by since it was sent. */
const agePurchase = (ms: number) => rows(`UPDATE purchases SET created_at = created_at - ${ms}, next_lookup_at = next_lookup_at - ${ms}`);
const lookupDue = () => rows("UPDATE purchases SET next_lookup_at = 1");
const HOUR = 3_600_000;
/** Pitney Bowes loses the answer to a purchase and then answers lookups with `found`. */
const loseAnswers = (found: () => Response) => {
  pbAnswer = call => isShipments(call) ? call.method === "POST" ? new Response("busy", { status: 503 }) : found() : sandbox(call);
};
const notFound = () => Response.json({ errors: [{ message: "Not found" }] }, { status: 404 });
const approvalOf = (page: string) => page.match(/name="buyAgain" value="(shp[a-z0-9]{22})"/)?.[1];

for (const [name, documents, url] of [
  ["whose PDF link is on a host Ship does not open", [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: UNLISTED_URL }], UNLISTED_URL],
  ["that comes with no PDF link", [], null],
] as const) {
  test(`a paid label ${name} is recorded, not treated as unconfirmed, and is never bought twice`, async () => {
    const { cookie, orderPath, buy } = await liveOrder();
    pbAnswer = call => isShipments(call) && call.method === "POST" ? Response.json({ ...pbLabel("PM"), documents }) : sandbox(call);
    // The fetch stand-in throws for any address it does not know, the unlisted host included.
    expect((await buy()).status).toBe(303);
    expect(await rows("SELECT shipment_id, tracking, price_cents, pdf_url, status, length(pdf) AS bytes FROM labels")).toEqual([
      { shipment_id: "SANDBOX-SHIPMENT-A", tracking: "SANDBOX-TRACKING-A", price_cents: 935, pdf_url: url, status: "bought", bytes: 0 }]);
    expect(await purchases()).toEqual([]);
    expect(await labels()).toHaveLength(1);
    expect(await rows("SELECT attempts FROM label_pdf_work")).toHaveLength(url ? 1 : 0);
    const page = await (await request("GET", orderPath, { cookie })).text();
    expect(page).toContain("SANDBOX-TRACKING-A");
    expect(page).not.toContain("token=secret");
    if (url) {
      await rows("UPDATE label_pdf_work SET next_at = 1");
      await runDurableObjectAlarm(shipStore());
      expect(await rows("SELECT attempts FROM label_pdf_work")).toEqual([{ attempts: 1 }]);
    }
    expect(vi.mocked(fetch).mock.calls.some(([input]) => new Request(input).url.includes("labels-cls.gcs.pitneybowes.com/usps/x"))).toBe(false);
    expect((await buy()).status).toBe(409);
    expect(creates()).toHaveLength(1);
  });
}

test("after 24 hours a missing purchase is unknown: the owner checks Pitney Bowes and says so before a new label, and the old id is kept", async () => {
  const { cookie, orderPath, buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  const [first] = await purchases();
  await agePurchase(24 * HOUR);
  const checked = await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", intent: "lookup" } });
  expect(checked.status).toBe(409);
  const page = await checked.text();
  expect(page).toContain("Ship cannot tell whether the last label was bought");
  expect(page).toContain("Look for it in your Pitney Bowes transactions.");
  expect(page).toContain("I checked my Pitney Bowes transactions and the last label was not bought. Buy a new label");
  expect(page).not.toContain("has no record of the last one");
  expect(page).not.toContain("did not find the last label");
  const approval = approvalOf(page)!;
  expect(approval).toBeTruthy();

  // Buy pressed with the box left unticked checks again and buys nothing.
  const unticked = await buy({ retryTransactionId: approval });
  expect(unticked.status).toBe(409);
  expect(approvalOf(await unticked.text())).toBe(approval);
  expect(creates()).toHaveLength(1);
  expect(await replaced()).toEqual([]);

  pbAnswer = call => isShipments(call) && call.method === "GET" ? notFound() : sandbox(call);
  expect((await buy({ retryTransactionId: approval, buyAgain: approval })).status).toBe(303);
  expect(creates()).toHaveLength(2);
  expect(await replaced()).toMatchObject([{
    transaction_id: first!.transaction_id, order_id: "order:abc", version: 1, shipper_id: "SANDBOX-OWNER-SHIPPER", unverified: 1,
    replaced_by: creates()[1]!.headers.get("x-pb-transactionid"), replaced_by_uid: "user-1",
  }]);
  expect(await purchases()).toEqual([]);
  expect(await labels()).toHaveLength(1);
});

test("an approval given within 24 hours does not carry past them, and one used in time keeps the old id too", async () => {
  const { buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  const inTime = approvalOf(await (await buy({ intent: "lookup" })).text())!;
  await agePurchase(24 * HOUR);
  const late = await buy({ retryTransactionId: inTime, buyAgain: inTime });
  expect(late.status).toBe(409);
  const page = await late.text();
  expect(page).toContain("I checked my Pitney Bowes transactions");
  expect(approvalOf(page)).not.toBe(inTime);
  expect(creates()).toHaveLength(1);
  // The same purchase, had the approval been used while Pitney Bowes could still answer.
  await agePurchase(-24 * HOUR);
  const again = approvalOf(await (await buy({ intent: "lookup" })).text())!;
  const [first] = await purchases();
  expect((await buy({ retryTransactionId: again, buyAgain: again })).status).toBe(502);
  expect(creates()).toHaveLength(2);
  const [second] = await purchases();
  expect(await replaced()).toMatchObject([{ transaction_id: first!.transaction_id, unverified: 0, replaced_by: second!.transaction_id }]);
});

test("a lookup answered only after the 24 hours are up counts as too late", async () => {
  const { buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  await agePurchase(24 * HOUR - 60_000);
  const now = Date.now.bind(Date);
  loseAnswers(() => { vi.spyOn(Date, "now").mockImplementation(() => now() + 2 * 60_000); return notFound(); });
  expect(await (await buy({ intent: "lookup" })).text()).toContain("Ship cannot tell whether the last label was bought");
  expect(creates()).toHaveLength(1);
});

test("after 24 hours a found label is still recorded, a declined lookup is unknown, and an outage is still only an outage", async () => {
  const { buy } = await liveOrder();
  const declined = () => Response.json({ errors: [{ message: "Invalid transaction" }] }, { status: 400 });
  loseAnswers(declined);
  expect((await buy()).status).toBe(502);
  expect((await buy({ intent: "lookup" })).status).toBe(503);
  await agePurchase(24 * HOUR);
  loseAnswers(() => new Response("busy", { status: 503 }));
  expect((await buy({ intent: "lookup" })).status).toBe(503);
  loseAnswers(declined);
  const unknown = await buy({ intent: "lookup" });
  expect(unknown.status).toBe(409);
  expect(await unknown.text()).toContain("I checked my Pitney Bowes transactions");
  loseAnswers(() => Response.json(pbLabel("PM")));
  expect((await buy({ intent: "lookup" })).status).toBe(303);
  expect(await labels()).toHaveLength(1);
  expect(await purchases()).toEqual([]);
  expect(creates()).toHaveLength(1);
});

test("a completed order's old purchase is reported as unknown, never as not found", async () => {
  const { buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  await agePurchase(24 * HOUR);
  await sendOrder({ test: false, version: 2, status: "completed", completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "BY-HAND" } });
  const page = await (await buy({ version: "2", intent: "lookup" })).text();
  expect(page).toContain("Ship cannot tell whether the last label was bought");
  expect(page).not.toContain("did not find the last label");
  expect(approvalOf(page)).toBeUndefined();
  expect(await purchases()).toHaveLength(1);
});

test("the alarm finds a label whose answer was lost and records it, with nobody opening the order", async () => {
  const { buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  const [sent] = await purchases();
  const alarm = await runInDurableObject(shipStore(), async (_, state) => state.storage.getAlarm());
  expect(alarm).toBeLessThanOrEqual(sent!.created_at + 60_000);
  // Too early: a purchase may still be in flight.
  await runDurableObjectAlarm(shipStore());
  expect(lookups()).toHaveLength(0);

  // A miss changes nothing but the next time to look.
  await lookupDue();
  await runDurableObjectAlarm(shipStore());
  expect(lookups()).toHaveLength(1);
  expect(lookups()[0]!.url.searchParams.get("originalTransactionId")).toBe(sent!.transaction_id);
  const [missed] = await purchases();
  expect(missed).toMatchObject({ transaction_id: sent!.transaction_id, state: "unknown", lookup_attempts: 1 });
  expect(missed!.next_lookup_at).toBeGreaterThan(Date.now());
  expect(await runInDurableObject(shipStore(), async (_, state) => state.storage.getAlarm())).toBeLessThanOrEqual(missed!.next_lookup_at! + 1000);
  // So does an outage.
  loseAnswers(() => new Response("busy", { status: 503 }));
  await lookupDue();
  await runDurableObjectAlarm(shipStore());
  expect(await purchases()).toMatchObject([{ lookup_attempts: 2 }]);

  loseAnswers(() => Response.json(pbLabel("PM")));
  await lookupDue();
  await runDurableObjectAlarm(shipStore());
  expect(await purchases()).toEqual([]);
  expect(await labels()).toMatchObject([{ orderId: "order:abc", version: 1, tracking: "SANDBOX-TRACKING-A" }]);
  expect((await buy()).status).toBe(409);
  expect(creates()).toHaveLength(1);
});

test("the alarm looks a last time just before the 24 hours are up, then stops, and never buys", async () => {
  const { buy } = await liveOrder();
  loseAnswers(notFound);
  expect((await buy()).status).toBe(502);
  await agePurchase(23 * HOUR + 42 * 60_000);
  await lookupDue();
  await runDurableObjectAlarm(shipStore());
  const [row] = await purchases();
  expect(row!.next_lookup_at).toBe(row!.created_at + 24 * HOUR - 15 * 60_000);
  await agePurchase(5 * 60_000);
  await runDurableObjectAlarm(shipStore());
  expect(lookups()).toHaveLength(2);
  // Nothing left to schedule, even before the window closes.
  await runInDurableObject(shipStore(), async (_, state) => state.storage.deleteAlarm());
  await labels();
  expect(await runInDurableObject(shipStore(), async (_, state) => state.storage.getAlarm())).toBeNull();
  // Once closed, an overdue row is left for the owner.
  await agePurchase(HOUR);
  await lookupDue();
  await runInDurableObject(shipStore(), async instance => instance.alarm());
  expect(lookups()).toHaveLength(2);
  expect(await purchases()).toHaveLength(1);
  expect(creates()).toHaveLength(1);
});

test("the alarm asks nothing while the store's postage account is not the one that bought the label", async () => {
  const { buy } = await liveOrder();
  loseAnswers(() => Response.json(pbLabel("PM")));
  expect((await buy()).status).toBe(502);
  await rows("UPDATE purchases SET shipper_id = 'ANOTHER-ACCOUNT', next_lookup_at = 1");
  await runDurableObjectAlarm(shipStore());
  expect(lookups()).toHaveLength(0);
  await rows("UPDATE purchases SET shipper_id = 'SANDBOX-OWNER-SHIPPER', next_lookup_at = 1");
  await runDurableObjectAlarm(shipStore());
  expect(await labels()).toHaveLength(1);
});

test("the alarm and the owner checking at once record one label", async () => {
  const { buy } = await liveOrder();
  loseAnswers(() => Response.json(pbLabel("PM")));
  expect((await buy()).status).toBe(502);
  await lookupDue();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(done => { release = done; }), asked = new Promise<void>(done => { entered = done; });
  pbAnswer = async call => {
    if (!isShipments(call) || call.method !== "GET") return sandbox(call);
    entered();
    await gate;
    return Response.json(pbLabel("PM"));
  };
  const alarm = runDurableObjectAlarm(shipStore());
  await asked;
  const owner = await buy({ intent: "lookup" });
  expect(owner.status).toBe(409);
  expect(await owner.text()).toContain("Ship is already checking the last label");
  release();
  await alarm;
  expect(await labels()).toHaveLength(1);
  expect(lookups()).toHaveLength(1);
  expect(creates()).toHaveLength(1);
});
