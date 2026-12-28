import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";

const audience = "dinkus-ship";
let site: string;
let issuer: string;
let sign: (claims?: { site?: unknown; scope?: string; audience?: string; age?: number }) => Promise<string>;
let prevStoreIds: string | undefined;
const configured = () => ({ ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: audience, ACCOUNT_JWKS_URL: `${issuer}/jwks`, SHIP_STORE_IDS: "*" }) as unknown as Env;

beforeEach(async () => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
  site = `site-${crypto.randomUUID()}`;
  // A fresh issuer per test, since the Worker caches each issuer's keys.
  issuer = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...await exportJWK(publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    if (new URL(String(input)).href === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    throw new Error(`unexpected fetch ${String(input)}`);
  });
  sign = ({ site: claimSite = site, scope = "ship:orders", audience: claimAudience = audience, age = 0 } = {}) =>
    new SignJWT({ site_id: claimSite, scope })
      .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience(claimAudience)
      .setSubject("synthetic-business").setIssuedAt(Math.floor(Date.now() / 1000) - age)
      .setExpirationTime(Math.floor(Date.now() / 1000) - age + 300).sign(privateKey);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

async function call(method: string, path: string, body?: unknown, token?: string | null, vars: Partial<Env> = {}) {
  const bearer = token === undefined ? await sign() : token;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const response = await worker.fetch(new Request(`https://ship.example.invalid${path}`, {
    method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }), { ...configured(), ...vars });
  return { status: response.status, json: await response.json() as any };
}

const order = (overrides: Record<string, unknown> = {}) => ({
  schema: "dinkuskit.commerce.ship-order/v1",
  orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
  email: "shopper@example.test", completed: null,
  lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
  ...overrides,
});

const store = (siteId = site) => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(siteId));

test("the bare origin names the service and nothing else", async () => {
  const response = await worker.fetch(new Request("https://ship.example.invalid/"), configured());
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("DinkusKit Ship service\n");
});

test("an unconfigured service refuses every Commerce call", async () => {
  const response = await worker.fetch(new Request("https://ship.example.invalid/v1/labels"), env as unknown as Env);
  expect(response.status).toBe(503);
  expect((await response.json() as any).error.code).toBe("NOT_CONFIGURED");
});

test("Commerce's example order is kept under the pass's store, with only the fields Ship uses", async () => {
  const sent = order({ phone: "not kept", total: { currency: "USD", minor: "2500" } });
  (sent.shipTo as Record<string, unknown>).company = "Ignored Co";
  expect(await call("POST", "/v1/orders", sent)).toEqual({ status: 200, json: { orderId: "order:abc", version: 1 } });
  const kept = await store().getOrder("order:abc");
  expect(kept).toEqual({
    orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
    shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
    email: "shopper@example.test", completed: null,
    lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
  });
  // Another store's pass never sees it.
  expect(await store(`other-${site}`).getOrder("order:abc")).toBeNull();
});

test("lines without a price, weight or region are kept: Commerce sends prices only after commerce#98", async () => {
  const sent = order({ number: null, email: null, lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 1 }] });
  delete (sent.shipTo as Record<string, unknown>).region;
  expect((await call("POST", "/v1/orders", sent)).status).toBe(200);
  const kept = await store().getOrder("order:abc");
  expect(kept?.lines).toEqual([{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 1 }]);
  expect(kept?.shipTo.region).toBeUndefined();
});

test("each line keeps the options the shopper chose, and an unusable one is dropped without stopping the order (commerce#264)", async () => {
  const tee = (catalogItemId: string, options: unknown) => ({ catalogItemId, name: "Wrong Turn Tee", quantity: 1, options });
  const sent = order({ lines: [tee("tee_m", "Size: M"), tee("tee_l", " Size: L · Colour: Red "), tee("tee_x", "Line\nbreak"), tee("tee_y", "x".repeat(201)), tee("tee_z", 7), { catalogItemId: "mug", name: "Mug", quantity: 1 }] });
  expect((await call("POST", "/v1/orders", sent)).status).toBe(200);
  const kept = await store().getOrder("order:abc");
  expect(kept?.lines.map(line => line.options)).toEqual(["Size: M", "Size: L · Colour: Red", undefined, undefined, undefined, undefined]);
  expect(kept?.lines.map(line => "options" in line)).toEqual([true, true, false, false, false, false]);
});

test("a newer version replaces the order, an older retry changes nothing, a repeat is still a success", async () => {
  expect((await call("POST", "/v1/orders", order({ version: 2 }))).json).toEqual({ orderId: "order:abc", version: 2 });
  expect((await call("POST", "/v1/orders", order({ version: 1, shipTo: { ...order().shipTo, line1: "Old Street" } }))).json)
    .toEqual({ orderId: "order:abc", version: 2 });
  expect((await store().getOrder("order:abc"))?.shipTo.line1).toBe("1 Example Way");
  const completed = order({ version: 3, status: "completed", completed: { at: "2026-10-10T20:00:00.000Z", carrier: "USPS", tracking: "9400" } });
  expect((await call("POST", "/v1/orders", completed)).status).toBe(200);
  expect((await call("POST", "/v1/orders", completed)).status).toBe(200);
  expect(await store().getOrder("order:abc")).toMatchObject({ version: 3, status: "completed", completed: { carrier: "USPS", tracking: "9400" } });
});

test("Commerce's largest orders fit, and a long ZIP code is kept for the label page to flag", async () => {
  const name = "長".repeat(160);
  const lines = Array.from({ length: 100 }, (_, index) => ({ catalogItemId: `item_${index}_${"i".repeat(180)}`, name, quantity: 1, weightOz: 1 }));
  const shipTo = { name: "名".repeat(200), line1: "番".repeat(200), city: "市".repeat(200), region: "州".repeat(200), postalCode: "1".repeat(200), country: "US" };
  const sent = order({ lines, shipTo });
  expect(new TextEncoder().encode(JSON.stringify(sent)).byteLength).toBeGreaterThan(64 * 1024);
  expect((await call("POST", "/v1/orders", sent)).status).toBe(200);
  expect((await store().getOrder("order:abc"))?.shipTo.postalCode).toHaveLength(200);
});

test("orders Ship can never label are 422, so Commerce waits for the order to change", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [order({ shipTo: { ...order().shipTo, country: "CA" } }), "NOT_SERVED"],
    [order({ schema: "dinkuskit.commerce.ship-order/v2" }), "INVALID_ORDER"],
    [order({ status: "shipped" }), "INVALID_ORDER"],
    [order({ status: "completed", completed: null }), "INVALID_ORDER"],
    [order({ completed: { at: "2026-10-10T20:00:00.000Z" } }), "INVALID_ORDER"],
    [order({ version: 0 }), "INVALID_ORDER"],
    [order({ test: "yes" }), "INVALID_ORDER"],
    [order({ shipTo: { ...order().shipTo, name: "Line\nbreak" } }), "INVALID_ORDER"],
    [order({ shipTo: { ...order().shipTo, name: "Line\u2028separator" } }), "INVALID_ORDER"],
    [order({ shipTo: { ...order().shipTo, line1: "Paragraph\u2029separator" } }), "INVALID_ORDER"],
    [order({ lines: [{ catalogItemId: "item_demo", name: "Next\u0085line", quantity: 1 }] }), "INVALID_ORDER"],
    [order({ lines: [{ catalogItemId: "item_demo", name: "Mug", quantity: 0 }] }), "INVALID_ORDER"],
    [order({ lines: [{ catalogItemId: "item_demo", name: "Mug", quantity: 1, weightOz: -1 }] }), "INVALID_ORDER"],
    [order({ lines: [{ catalogItemId: "item_demo", name: "Mug", quantity: 1, unitPrice: { currency: "USD", minor: "12.50" } }] }), "INVALID_ORDER"],
    [order({ email: "not an email" }), "INVALID_ORDER"],
  ];
  for (const [body, code] of cases) {
    const answer = await call("POST", "/v1/orders", body);
    expect([answer.status, answer.json.error.code]).toEqual([422, code]);
  }
  expect(await store().getOrder("order:abc")).toBeNull();
});

test("labels are listed oldest first until Commerce acknowledges them, and repeats acknowledge cleanly", async () => {
  expect(await call("GET", "/v1/labels")).toEqual({ status: 200, json: [] });
  const first = await store().recordLabel({ orderId: "order:abc", version: 1, carrier: "USPS", tracking: "EXAMPLE-TRACKING-1" });
  const second = await store().recordLabel({ orderId: "order:def", version: 2, carrier: "USPS", tracking: "EXAMPLE-TRACKING-2" });
  expect((await call("GET", "/v1/labels")).json).toEqual([first, second]);
  expect(await call("POST", "/v1/labels/ack", { eventId: first.eventId })).toEqual({ status: 200, json: { eventId: first.eventId } });
  expect((await call("POST", "/v1/labels/ack", { eventId: first.eventId })).status).toBe(200);
  expect((await call("POST", "/v1/labels/ack", { eventId: "lbl_never_issued" })).status).toBe(200);
  expect((await call("GET", "/v1/labels")).json).toEqual([second]);
  expect((await call("POST", "/v1/labels/ack", { eventId: 7 })).status).toBe(400);
  // Another store has its own, empty list.
  expect((await call("GET", "/v1/labels", undefined, await sign({ site: `other-${site}` }))).json).toEqual([]);
});

test("Commerce reads at most 100 labels at a time", async () => {
  for (let index = 0; index < 101; index++) {
    await store().recordLabel({ orderId: `order:${index}`, version: 1, carrier: "USPS", tracking: `9400${index}` });
  }
  const listed = (await call("GET", "/v1/labels")).json;
  expect(listed).toHaveLength(100);
  expect(listed[0].orderId).toBe("order:0");
});

test("?limit= lists the oldest few and records only those as seen; an unusable limit lists the full page", async () => {
  for (let index = 0; index < 10; index++) {
    await store().recordLabel({ orderId: `order:${index}`, version: 1, carrier: "USPS", tracking: `EXAMPLE-TRACKING-${index}` });
  }
  const listed = (await call("GET", "/v1/labels?limit=8")).json as { orderId: string }[];
  expect(listed.map(label => label.orderId)).toEqual(Array.from({ length: 8 }, (_, index) => `order:${index}`));
  const polled = await runInDurableObject(store(), async (_, state) =>
    state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM label_events WHERE polled_at IS NOT NULL").one().n);
  expect(polled).toBe(8);
  for (const limit of ["0", "-1", "101", "8.5", "all", ""]) {
    expect((await call("GET", `/v1/labels?limit=${limit}`)).json).toHaveLength(10);
  }
});

test("only a current ship:orders pass from DinkusKit.com for some store gets in", async () => {
  expect((await call("GET", "/v1/labels", undefined, null)).status).toBe(401);
  expect((await call("GET", "/v1/labels", undefined, "not-a-token")).status).toBe(401);
  expect((await call("GET", "/v1/labels", undefined, await sign({ audience: "dinkus-coupons" }))).status).toBe(401);
  expect((await call("GET", "/v1/labels", undefined, await sign({ age: 3600 }))).status).toBe(401);
  expect((await call("GET", "/v1/labels", undefined, await sign({ scope: "coupons:checkout" }))).status).toBe(403);
  expect((await call("GET", "/v1/labels", undefined, await sign({ site: 42 }))).status).toBe(403);
  expect((await call("GET", "/v1/labels", undefined, await sign({ site: "bad/site" }))).status).toBe(403);
});

test("a Ship that lists its stores serves only those; unset or empty fails closed and only exact * admits all", async () => {
  const other = `site-${crypto.randomUUID()}`;
  for (const list of [site, `${other}, ${site}`, "*", " * ", `*,${site}`]) {
    expect((await call("POST", "/v1/orders", order(), undefined, { SHIP_STORE_IDS: list })).status).toBe(200);
  }
  for (const list of [undefined, "", " ", "   ", other, `${site}x`, `${site};${other}`, `*,${other}`]) {
    const refused = await call("GET", "/v1/labels", undefined, undefined, { SHIP_STORE_IDS: list });
    expect([refused.status, refused.json.error.code]).toEqual([403, "STORE_NOT_SERVED"]);
  }
  expect((await call("GET", "/v1/labels")).status).toBe(200);

  // checkIsolation() via DO RPC also fails closed when SHIP_STORE_IDS is unset/empty/mismatched,
  // and rememberStoreSiteId() records site_id even under SHIP_STORE_IDS="*".
  expect(await runInDurableObject(store(), async (_, state) =>
    state.storage.sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = 'site_id'").one().value)).toBe(site);
  for (const list of [undefined, "", "   ", `*,${other}`]) {
    await runInDurableObject(store(), async instance => {
      (instance as unknown as { env: Env }).env = { ...configured(), SHIP_STORE_IDS: list } as Env;
      await expect(instance.getOrder("order:abc")).rejects.toThrow("does not serve store");
      expect(await instance.listLabels()).toMatchObject({ ok: false, status: 403, code: "STORE_NOT_SERVED" });
    });
  }
});

test("requests Commerce never makes are refused before any store is touched", async () => {
  expect((await call("GET", "/v1/orders")).status).toBe(405);
  expect((await call("GET", "/v1/nothing")).status).toBe(404);
  expect((await call("POST", "/v1/orders", "{not json")).status).toBe(400);
  expect((await call("POST", "/v1/orders", JSON.stringify({ pad: "x".repeat(300 * 1024) }))).status).toBe(413);
});

test("the store's Site title is kept for the shipped email, and a bad one never stops the order", async () => {
  expect((await call("POST", "/v1/orders", order({ storeName: "Demo Site Title" }))).status).toBe(200);
  expect((await store().getOrder("order:abc"))?.storeName).toBe("Demo Site Title");
  for (const [version, storeName] of [[2, 42], [3, "line\nbreak"], [4, "x".repeat(201)], [5, "   "], [6, "line\u2028separator"]] as const) {
    expect((await call("POST", "/v1/orders", order({ version, storeName }))).status).toBe(200);
    expect((await store().getOrder("order:abc"))?.storeName).toBeUndefined();
  }
  expect((await store().getSettings()).storeName).toBe("Demo Site Title");
});
