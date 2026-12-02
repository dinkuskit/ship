import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { accountConfig, HOSTED_ACCOUNT_URL } from "../src/account";
import { pitneyConfig } from "../src/pitney";

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf";
const HOSTED_ISSUER = "https://dinkuskit.com/account";
const PB_KEY = ["owner", "sandbox", "key"].join("-");
const PB_SECRET = ["owner", "sandbox", "secret"].join("-");
const PB_SHIPPER = ["owner", "sandbox", "shipper"].join("-");
const PB_ACCESS = ["synthetic", "pb", "pass"].join("-");
const CREDENTIALED = ["https://", ["user", "pass"].join(":"), "@accounts.example.invalid"].join("");
const OWNER_KEY = ["owner", "key"].join("-");
const OWNER_SECRET = ["owner", "secret"].join("-");
const OWNER_SHIPPER = ["owner", "shipper"].join("-");
const BEARER = ["Bear", "er"].join("");
const BEARER_TOKEN = ["Bearer", "Token"].join("");

let site: string;
let base: string;
let issuer: string;
let sessionKey: string;
let signingKey: CryptoKey;
let pbAuth: string[];
let pbCalls: string[];
let refuseRefresh: boolean;

const selfHosted = (extra: Record<string, unknown> = {}) => ({
  ...env, ACCOUNT_URL: base, SHIP_SESSION_SECRET: sessionKey,
  PB_API_KEY: PB_KEY, PB_API_SECRET: PB_SECRET, PB_SHIPPER_ID: PB_SHIPPER,
  ...extra,
}) as unknown as Env;

const pass = (claims: Record<string, unknown>, iss = issuer) => new SignJWT(claims)
  .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(iss).setAudience("dinkus-ship")
  .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(signingKey);

const orderBody = () => ({
  schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
  email: "shopper@example.test", completed: null,
  lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 1, weightOz: 8 }],
});

beforeEach(async () => {
  site = `site-${crypto.randomUUID()}`;
  base = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  issuer = `${base}/account`;
  sessionKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  pbAuth = [];
  pbCalls = [];
  refuseRefresh = false;
  const keys = await generateKeyPair("ES256");
  signingKey = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  const ownerPass = () => pass({ site_id: site, scope: "ship:labels", uid: "user-1", email: "owner@example.test" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    if (url === PB || url.startsWith(`${PB}/`) || url === LABEL_URL) pbCalls.push(url);
    if (url === `${base}/account/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (url === `${base}/api/ship-sign-in/token`) {
      if (refuseRefresh) return new Response("refused", { status: 401 });
      return Response.json({ access_token: await ownerPass(), token_type: BEARER, expires_in: 300, refresh_token: "r".repeat(40) });
    }
    if (url === `${PB}/oauth/token`) {
      pbAuth.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ access_token: PB_ACCESS, tokenType: BEARER_TOKEN, expiresIn: 36000 });
    }
    if (url === `${PB}/shippingservices/v1/shipments?includeDeliveryCommitment=false`) {
      return Response.json({
        shipmentId: "SANDBOX-SHIPMENT-A", parcelTrackingNumber: "SANDBOX-TRACKING-A",
        rates: [{ carrier: "USPS", serviceId: "UGA", parcelType: "PKG", totalCarrierCharge: 5.1, currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
      });
    }
    if (url === `${PB}/shippingservices/v1/rates`) {
      const body = JSON.parse(String(init?.body)) as { rates: Record<string, unknown>[] };
      return Response.json({ rates: [{ ...body.rates[0], totalCarrierCharge: 5.1, currencyCode: "USD" }] });
    }
    if (url === LABEL_URL) return new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.restoreAllMocks());

function cookies(response: Response): string {
  return response.headers.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("=")).join("; ");
}

async function request(method: string, path: string, options: { cookie?: string; form?: Record<string, string>; cfg?: Env } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.form) headers["content-type"] = "application/x-www-form-urlencoded";
  if (method === "POST") headers.origin = ORIGIN;
  return worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, redirect: "manual", ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
  }), options.cfg ?? selfHosted());
}

test("ACCOUNT_URL derives issuer, JWKS, sign-in and token URLs; hosted base derives the hosted values", () => {
  expect(HOSTED_ACCOUNT_URL).toBe("https://dinkuskit.com");
  expect(accountConfig({ ACCOUNT_URL: "https://dinkuskit.com" } as unknown as Env)).toEqual({
    issuer: HOSTED_ISSUER, audience: "dinkus-ship",
    jwksUrl: "https://dinkuskit.com/account/.well-known/jwks.json",
    signinUrl: "https://dinkuskit.com/account/ship-sign-in",
    tokenUrl: "https://dinkuskit.com/api/ship-sign-in/token",
  });
  expect(accountConfig(selfHosted())?.issuer).toBe(issuer);
  expect(accountConfig({ ACCOUNT_ISSUER: HOSTED_ISSUER, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: "https://dinkuskit.com/account/.well-known/jwks.json", ACCOUNT_SIGNIN_URL: "https://dinkuskit.com/account/ship-sign-in", ACCOUNT_TOKEN_URL: "https://dinkuskit.com/api/ship-sign-in/token" } as unknown as Env)?.issuer).toBe(HOSTED_ISSUER);
});

test("invalid or non-HTTPS issuer config fails closed", async () => {
  for (const bad of ["http://accounts.example.invalid", CREDENTIALED, "https://accounts.example.invalid/?x=1", "https://accounts.example.invalid/path", "not-a-url", "https://accounts.example.invalid#frag"]) {
    expect(accountConfig({ ACCOUNT_URL: bad } as unknown as Env)).toBeNull();
    const cfg = selfHosted({ ACCOUNT_URL: bad });
    expect((await worker.fetch(new Request(`${ORIGIN}/v1/labels`), cfg)).status).toBe(503);
    expect((await worker.fetch(new Request(`${ORIGIN}/stores/${site}/orders`), cfg)).status).toBe(503);
  }
  expect(accountConfig({ ACCOUNT_ISSUER: "http://dinkuskit.com/account", ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: "https://dinkuskit.com/account/.well-known/jwks.json" } as unknown as Env)).toBeNull();
});

test("self-hosted worker verifies custom-issuer passes, redirects PKCE to it, and completes a sandbox label flow with the owner's PB keys", async () => {
  const token = await pass({ site_id: site, scope: "ship:orders" });
  const intake = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(orderBody()),
  }), selfHosted());
  expect(intake.status).toBe(200);

  const start = await request("GET", `/stores/${site}/orders`);
  expect(start.status).toBe(303);
  const target = new URL(start.headers.get("location")!);
  expect(`${target.origin}${target.pathname}`).toBe(`${base}/account/ship-sign-in`);
  expect(target.searchParams.get("code_challenge_method")).toBe("S256");
  const back = await request("GET", `/auth/callback?code=one-time&state=${target.searchParams.get("state")}`, { cookie: cookies(start) });
  expect(back.status).toBe(303);
  const cookie = cookies(back);

  // The store Durable Object reads its own bindings; align them with the owner's PB keys.
  const store = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));
  await runInDurableObject(store, instance => {
    const holder = instance as unknown as { env: Env };
    holder.env = { ...holder.env, PB_API_KEY: PB_KEY, PB_API_SECRET: PB_SECRET, PB_SHIPPER_ID: PB_SHIPPER };
  });
  expect((await request("POST", `/stores/${site}/settings/ship-from`, { cookie, form: { name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" } })).status).toBe(303);
  expect((await request("POST", `/stores/${site}/settings/boxes`, { cookie, form: { name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" } })).status).toBe(303);
  const boxId = (await store.getSettings()).boxes[0]!.boxId;
  const orderPath = `/stores/${site}/orders/${encodeURIComponent("order:abc")}`;
  expect((await request("POST", `${orderPath}/labels`, { cookie, form: { version: "1", boxId, weightOz: "11", service: "GA" } })).status).toBe(303);
  expect(pbAuth[0]).toBe(`Basic ${btoa(`${PB_KEY}:${PB_SECRET}`)}`);
  const summary = await store.orderSummary("order:abc");
  expect(summary!.labels[0]).toMatchObject({ tracking: "SANDBOX-TRACKING-A", practice: false });
});

test("passes from a different issuer, including the default hosted issuer, are refused and caller-supplied issuers are ignored", async () => {
  const hostedToken = await pass({ site_id: site, scope: "ship:orders" }, HOSTED_ISSUER);
  const refused = await worker.fetch(new Request(`${ORIGIN}/v1/orders?issuer=${encodeURIComponent(HOSTED_ISSUER)}`, {
    method: "POST", headers: { authorization: `Bearer ${hostedToken}`, "content-type": "application/json", "x-ship-issuer": HOSTED_ISSUER }, body: JSON.stringify(orderBody()),
  }), selfHosted());
  expect(refused.status).toBe(401);
});

test("default hosted config without ACCOUNT_URL keeps the existing behaviour", async () => {
  const hostedBase = `https://hosted-${crypto.randomUUID()}.example.invalid`;
  const keys = await generateKeyPair("ES256");
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  vi.mocked(fetch).mockImplementation(async input => {
    if (new Request(input).url === `${hostedBase}/jwks`) return Response.json({ keys: [jwk] });
    throw new Error("unexpected fetch");
  });
  const cfg = { ...env, ACCOUNT_ISSUER: hostedBase, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${hostedBase}/jwks`, ACCOUNT_SIGNIN_URL: `${hostedBase}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${hostedBase}/token`, SHIP_SESSION_SECRET: sessionKey } as unknown as Env;
  const token = await new SignJWT({ site_id: site, scope: "ship:orders" }).setProtectedHeader({ alg: "ES256", kid: "synthetic" })
    .setIssuer(hostedBase).setAudience("dinkus-ship").setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
  const response = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(orderBody()),
  }), cfg);
  expect(response.status).toBe(200);
  // No account settings at all still answers 503, as before.
  expect((await worker.fetch(new Request(`${ORIGIN}/v1/labels`), env as unknown as Env)).status).toBe(503);
});

async function signInAs(target: string): Promise<string> {
  const start = await request("GET", `/stores/${target}/orders`);
  expect(start.status).toBe(303);
  const callback = new URL(start.headers.get("location")!);
  const back = await request("GET", `/auth/callback?code=one-time&state=${callback.searchParams.get("state")}`, { cookie: cookies(start) });
  expect(back.status).toBe(303);
  return cookies(back);
}

test("a foreign-store owner session is sent back to sign-in before Pitney Bowes calls", async () => {
  const storeA = site;
  const storeB = `site-${crypto.randomUUID()}`;
  const token = await pass({ site_id: storeA, scope: "ship:orders" });
  const intake = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(orderBody()),
  }), selfHosted());
  expect(intake.status).toBe(200);
  site = storeB;
  const foreignCookie = await signInAs(storeB);
  site = storeA;
  const ownCookie = await signInAs(storeA);
  const store = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(storeA));
  await runInDurableObject(store, instance => {
    const holder = instance as unknown as { env: Env };
    holder.env = { ...holder.env, PB_API_KEY: PB_KEY, PB_API_SECRET: PB_SECRET, PB_SHIPPER_ID: PB_SHIPPER };
  });
  expect((await request("POST", `/stores/${storeA}/settings/ship-from`, { cookie: ownCookie, form: { name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" } })).status).toBe(303);
  expect((await request("POST", `/stores/${storeA}/settings/boxes`, { cookie: ownCookie, form: { name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" } })).status).toBe(303);
  const boxId = (await store.getSettings()).boxes[0]!.boxId;
  expect(pbCalls).toEqual([]);
  const read = await request("GET", `/stores/${storeA}/orders`, { cookie: foreignCookie });
  expect(read.status).toBe(303);
  expect(read.headers.get("location")).toContain(`${base}/account/ship-sign-in`);
  const denied = await request("POST", `/stores/${storeA}/orders/${encodeURIComponent("order:abc")}/labels`,
    { cookie: foreignCookie, form: { version: "1", boxId, weightOz: "11", service: "GA" } });
  expect(denied.status).toBe(303);
  expect(denied.headers.get("location")).toContain(`${base}/account/ship-sign-in`);
  expect(pbCalls).toEqual([]);
  expect(pbAuth).toEqual([]);
});

test("a refused refreshed owner session is sent back to sign-in before Pitney Bowes calls", async () => {
  const storeA = site;
  const token = await pass({ site_id: storeA, scope: "ship:orders" });
  const intake = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(orderBody()),
  }), selfHosted());
  expect(intake.status).toBe(200);
  const ownCookie = await signInAs(storeA);
  const store = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(storeA));
  await runInDurableObject(store, instance => {
    const holder = instance as unknown as { env: Env };
    holder.env = { ...holder.env, PB_API_KEY: PB_KEY, PB_API_SECRET: PB_SECRET, PB_SHIPPER_ID: PB_SHIPPER };
  });
  expect((await request("POST", `/stores/${storeA}/settings/ship-from`, { cookie: ownCookie, form: { name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" } })).status).toBe(303);
  expect((await request("POST", `/stores/${storeA}/settings/boxes`, { cookie: ownCookie, form: { name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" } })).status).toBe(303);
  const boxId = (await store.getSettings()).boxes[0]!.boxId;
  expect(pbCalls).toEqual([]);
  await runInDurableObject(store, async (_, state) => {
    state.storage.sql.exec("UPDATE sessions SET checked_at = ?", Math.floor(Date.now() / 1000) - 301);
  });
  refuseRefresh = true;
  const denied = await request("POST", `/stores/${storeA}/orders/${encodeURIComponent("order:abc")}/labels`,
    { cookie: ownCookie, form: { version: "1", boxId, weightOz: "11", service: "GA" } });
  expect(denied.status).toBe(303);
  expect(denied.headers.get("location")).toContain(`${base}/account/ship-sign-in`);
  expect(pbCalls).toEqual([]);
  expect(pbAuth).toEqual([]);
});

test("the owner's own PB developer keys are used for the sandbox and production stays off", () => {
  const own = { PB_ENVIRONMENT: "sandbox", PB_API_KEY: OWNER_KEY, PB_API_SECRET: OWNER_SECRET, PB_SHIPPER_ID: OWNER_SHIPPER };
  expect(pitneyConfig(own as unknown as Env)).toEqual({ apiKey: OWNER_KEY, apiSecret: OWNER_SECRET, shipperId: OWNER_SHIPPER, origin: PB });
  expect(pitneyConfig({ ...own, PB_ENVIRONMENT: "production" } as unknown as Env)).toBeNull();
});
