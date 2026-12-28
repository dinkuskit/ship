import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";
import { assertSite, isMultiTenant, isolation, SANDBOX_AUDIENCE, SANDBOX_ORIGIN, servesStore, tuple } from "../src/isolation";
import { startSignIn, finishSignIn, readSession } from "../src/session";

let site: string, issuer: string, configured: Env, signingKey: CryptoKey;
const admission = { recipient: "ship-sandbox", generation: "fixture_20261014", mode: "test" };
const headers = { "X-Ship-Recipient": admission.recipient, "X-Ship-Generation": admission.generation, "X-Ship-Mode": admission.mode };
const claims = { ship_recipient: admission.recipient, ship_generation: admission.generation, ship_mode: admission.mode };
const store = () => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));
const order = (overrides: Record<string, unknown> = {}) => ({
  schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:fresh", number: 1002, version: 1,
  status: "processing", test: true, email: "fixture@example.test", completed: null,
  shipTo: { name: "Fixture", line1: "1 Test Way", city: "Example", region: "CA", postalCode: "90000", country: "US" },
  lines: [{ catalogItemId: "item", name: "Fixture parcel", quantity: 1, weightOz: 8 }], ...overrides,
});
async function setEnv(value: Env = configured) {
  await runInDurableObject(store(), async instance => { (instance as unknown as { env: Env }).env = value; });
}
async function pass(extra: Record<string, unknown> = {}, audience = configured.ACCOUNT_AUDIENCE) {
  return new SignJWT({ site_id: site, scope: "ship:orders", ...claims, ...extra })
    .setProtectedHeader({ alg: "ES256", kid: "fixture" }).setIssuer(issuer).setAudience(audience)
    .setSubject("fixture-business").setIssuedAt().setExpirationTime("5m").sign(signingKey);
}
async function call(method: string, path: string, body?: unknown, options: {
  headers?: Record<string, string>; claims?: Record<string, unknown>; audience?: string; env?: Env; origin?: string;
} = {}) {
  const response = await worker.fetch(new Request(`${options.origin ?? SANDBOX_ORIGIN}${path}`, {
    method, headers: { authorization: `Bearer ${await pass(options.claims, options.audience)}`, "content-type": "application/json", ...(options.headers ?? headers) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), options.env ?? configured);
  return { status: response.status, json: await response.json() as any };
}
async function counts() {
  return runInDurableObject(store(), async (_, state) => Object.fromEntries(
    ["orders", "label_events", "labels", "purchases", "sessions", "store_meta", "shipped_emails"].map(table =>
      [table, state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n])));
}
beforeEach(async () => {
  site = `isolated-${crypto.randomUUID()}`;
  issuer = `https://issuer-${crypto.randomUUID()}.example.test`;
  const keys = await generateKeyPair("ES256"); signingKey = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "ES256", use: "sig" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    if (new URL(String(input)).href === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    throw new Error("unexpected external fetch");
  });
  configured = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: SANDBOX_AUDIENCE, ACCOUNT_JWKS_URL: `${issuer}/jwks`,
    ACCOUNT_SIGNIN_URL: `${issuer}/sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`,
    SHIP_SESSION_SECRET: "fixture-session-secret-of-more-than-32-characters", PB_ENVIRONMENT: "sandbox",
    SHIP_RECIPIENT: admission.recipient, SHIP_GENERATION: admission.generation, SHIP_SITE_ID: site,
    SHIP_ALLOWED_ORDER_ID: "order:fresh", SHIP_EXCLUDED_ORDER_ID: "order:protected",
    SHIP_EMAIL_FROM: "fixture@example.test",
    EMAIL: { send: async () => { throw new Error("isolated email must never send"); } },
  } as unknown as Env;
  await setEnv();
});
afterEach(() => vi.restoreAllMocks());

test("isolated configuration is fixed and fails closed, with intentionally empty admission", () => {
  expect(isolation({ ...configured, SHIP_ALLOWED_ORDER_ID: "" })?.allowedOrderId).toBe("");
  for (const override of [
    { SHIP_RECIPIENT: "arbitrary" }, { SHIP_GENERATION: "../generation" }, { SHIP_GENERATION: "g".repeat(129) },
    { SHIP_SITE_ID: "" }, { SHIP_EXCLUDED_ORDER_ID: "" }, { SHIP_ALLOWED_ORDER_ID: "order:protected" },
    { SHIP_ALLOWED_ORDER_ID: "line\u2028break" }, { PB_ENVIRONMENT: "production" }, { ACCOUNT_AUDIENCE: "dinkus-ship" },
  ]) expect(() => isolation({ ...configured, ...override })).toThrow();
  expect(tuple({} as Env)).toBeUndefined();
});

test("signed tuple plus matching headers admit exactly one TEST order and return a matching receipt", async () => {
  expect(await call("POST", "/v1/orders", order())).toEqual({ status: 200, json: { orderId: "order:fresh", version: 1, ...admission } });
  expect(await store().getOrder("order:fresh")).toMatchObject({ orderId: "order:fresh", test: true, ...admission });
  expect(await call("POST", "/v1/orders", order({ version: 2 }))).toEqual({ status: 200, json: { orderId: "order:fresh", version: 2, ...admission } });
  expect(await call("POST", "/v1/orders", order())).toEqual({ status: 200, json: { orderId: "order:fresh", version: 2, ...admission } });
});

test("wrong claims, headers, origin and duplicate wire tuples deny before order effects", async () => {
  const baseline = await counts();
  for (const extra of [{ ship_generation: "old" }, { ship_recipient: "other" }, { ship_mode: "live" }, { site_id: "another" }, { scope: "ship:labels" }]) {
    expect((await call("POST", "/v1/orders", order(), { claims: extra })).status).toBe(403);
  }
  expect((await call("POST", "/v1/orders", order(), { audience: "dinkus-ship" })).status).toBe(401);
  for (const fields of [{}, { ...headers, "X-Ship-Generation": "old" }, { ...headers, "X-Ship-Mode": "live" }]) {
    expect((await call("POST", "/v1/orders", order(), { headers: fields })).status).toBe(403);
  }
  expect((await call("POST", "/v1/orders", order(), { origin: "https://ship.dinkuskit.com" })).status).toBe(403);
  expect((await call("POST", "/v1/orders?generation=fixture", order())).status).toBe(403);
  expect((await call("POST", "/v1/orders", order({ ...admission }))).status).toBe(403);
  expect(await counts()).toEqual(baseline);
});

test("protected, foreign and nonTEST orders plus empty admission create no state/provider/email effects", async () => {
  const baseline = await counts();
  for (const override of [{ orderId: "order:protected", number: 1001 }, { orderId: "other" }, { test: false }]) {
    expect((await call("POST", "/v1/orders", order(override))).status).toBe(403);
    expect(await counts()).toEqual(baseline);
  }
  configured = { ...configured, SHIP_ALLOWED_ORDER_ID: "" }; await setEnv();
  expect((await call("POST", "/v1/orders", order())).status).toBe(403);
  expect(await counts()).toEqual(baseline);
});

test("events and acknowledgements require the admitted generation and event; legacy cannot consume them", async () => {
  await call("POST", "/v1/orders", order());
  const event = await store().recordLabel({ orderId: "order:fresh", version: 1, carrier: "USPS", tracking: "FIXTURE-TRACKING" });
  expect(event).toMatchObject(admission);
  expect((await call("GET", "/v1/labels")).json).toEqual([event]);
  expect((await call("GET", "/v1/labels", undefined, { headers: {} })).status).toBe(403);
  expect((await call("POST", "/v1/labels/ack", { eventId: event.eventId }, { headers: { ...headers, "X-Ship-Generation": "old" } })).status).toBe(403);
  expect((await call("GET", "/v1/labels")).json).toEqual([event]);
  expect((await call("POST", "/v1/labels/ack", { eventId: "lbl_unknown" })).status).toBe(403);
  expect(await call("POST", "/v1/labels/ack", { eventId: event.eventId })).toEqual({ status: 200, json: { eventId: event.eventId, ...admission } });
  expect((await call("GET", "/v1/labels")).json).toEqual([]);
  const legacy = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${issuer}/jwks` } as unknown as Env;
  expect((await call("GET", "/v1/labels", undefined, { env: legacy, origin: "https://ship.dinkuskit.com", audience: "dinkus-ship", headers: {} })).status).toBe(403);
  await setEnv(legacy);
  expect((await store().listLabels() as { ok: boolean }).ok).toBe(false);
});

test("isolated completion never queues or sends email even with EMAIL and sender configured", async () => {
  await call("POST", "/v1/orders", order());
  await call("POST", "/v1/orders", order({ version: 2, status: "completed", completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "FIXTURE" } }));
  await runInDurableObject(store(), async instance => { await instance.alarm(); });
  expect((await counts()).shipped_emails).toBe(0);
  expect((await store().getSettings()).signupDeveloperId).toBeNull();
  expect((await store().connectPostage({ username: "fixture", password: "fixture" }, "fixture-owner") as { ok: boolean }).ok).toBe(false);
  expect((await store().disconnectPostage() as { ok: boolean }).ok).toBe(false);
});

test("a generation cannot adopt previously stamped isolated storage", async () => {
  await call("POST", "/v1/orders", order());
  configured = { ...configured, SHIP_GENERATION: "next" }; await setEnv();
  expect((await store().receiveOrder(order(), { ...admission, generation: "next" }) as { ok: boolean }).ok).toBe(false);
  await runInDurableObject(store(), async instance => {
    await expect(instance.getSettings()).rejects.toThrow("storage generation does not match");
  });
});

function cookies(response: Response | Headers): string {
  const source = response instanceof Response ? response.headers : response;
  return source.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("=")).join("; ");
}
async function begin() {
  const response = await startSignIn(configured, site, `/stores/${site}/orders`);
  const target = new URL(response.headers.get("location")!);
  const request = new Request(`${SANDBOX_ORIGIN}/auth/callback?code=fixture&state=${target.searchParams.get("state")}`, { headers: { cookie: cookies(response) } });
  return { response, target, request };
}
const tokenAnswer = async (extra: Record<string, unknown> = {}) => Response.json({
  access_token: await pass({ scope: "ship:labels", uid: "fixture-owner", email: "owner@example.test", ...extra }), refresh_token: "fixture-refresh-" + "x".repeat(40),
});

test("owner wire stays issuer-compatible while passes and sessions pin the deployment tuple", async () => {
  const start = await begin();
  expect([...start.target.searchParams.keys()].sort()).toEqual(["code_challenge", "code_challenge_method", "site_id", "state"]);
  const exchange = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    expect(Object.keys(body).sort()).toEqual(body.grant_type ? ["grant_type", "refresh_token"] : ["code", "code_verifier"]);
    return tokenAnswer();
  });
  const answer = await finishSignIn(start.request, configured, exchange);
  expect(answer.ok).toBe(true);
  if (!answer.ok) throw new Error("fixture sign-in failed");
  const request = new Request(`${SANDBOX_ORIGIN}/stores/${site}/orders`, { headers: { cookie: cookies(answer.headers) } });
  expect((await readSession(request, configured, site, exchange))?.session.uid).toBe("fixture-owner");
  await runInDurableObject(store(), async (_, state) => { state.storage.sql.exec("UPDATE sessions SET checked_at = ?", Math.floor(Date.now()/1000)-301); });
  expect((await readSession(request, configured, site, exchange))?.session.uid).toBe("fixture-owner");
  expect(exchange).toHaveBeenCalledTimes(2);
  await expect(readSession(request, { ...configured, SHIP_GENERATION: "next" }, site, exchange)).rejects.toThrow();
  expect(exchange).toHaveBeenCalledTimes(2);
});

test("pending code cannot cross generations and mismatched refreshed passes end the owner session", async () => {
  const start = await begin();
  const exchange = vi.fn(async () => tokenAnswer());
  expect((await finishSignIn(start.request, { ...configured, SHIP_GENERATION: "next" }, exchange)).ok).toBe(false);
  expect(exchange).not.toHaveBeenCalled();
  const answer = await finishSignIn(start.request, configured, exchange);
  if (!answer.ok) throw new Error("fixture sign-in failed");
  const request = new Request(SANDBOX_ORIGIN, { headers: { cookie: cookies(answer.headers) } });
  await runInDurableObject(store(), async (_, state) => { state.storage.sql.exec("UPDATE sessions SET checked_at = ?", Math.floor(Date.now()/1000)-301); });
  expect(await readSession(request, configured, site, async () => tokenAnswer({ ship_generation: "old" }))).toBeNull();
  expect((await counts()).sessions).toBe(0);
});

test("owner HTML actions cannot select excluded/nonTEST orders or invoke PB", async () => {
  const start = await begin();
  const answer = await finishSignIn(start.request, configured, async () => tokenAnswer());
  if (!answer.ok) throw new Error("fixture sign-in failed");
  const before = await counts();
  const request = new Request(`${SANDBOX_ORIGIN}/stores/${site}/orders/order%3Aprotected/labels`, {
    method: "POST", headers: { cookie: cookies(answer.headers), origin: SANDBOX_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ version: "1", service: "PM", recipient: "ship-sandbox", generation: "other", mode: "test" }),
  });
  expect((await worker.fetch(request, configured)).status).toBeGreaterThanOrEqual(400);
  expect(await counts()).toEqual(before);
  expect(vi.mocked(fetch).mock.calls.every(([input]) => String(input).endsWith("/jwks"))).toBe(true);
});


test("isolated storage refuses populated legacy records rather than upgrading their identity", async () => {
  const legacy = { ...env, SHIP_STORE_IDS: "*" } as unknown as Env;
  await setEnv(legacy);
  await store().receiveOrder(order({ orderId: "order:protected", number: 1001 }));
  await setEnv();
  expect((await call("POST", "/v1/orders", order())).status).toBe(403);
  expect((await counts()).orders).toBe(1);
});

test("owner practice-label action uses verified deployment tuple and ignores caller tuple fields", async () => {
  await call("POST", "/v1/orders", order());
  const start = await begin();
  const answer = await finishSignIn(start.request, configured, async () => tokenAnswer());
  if (!answer.ok) throw new Error("fixture sign-in failed");
  await store().saveShipFrom({ name: "Fixture", line1: "1 Test Way", city: "Example", region: "CA", postalCode: "90000" });
  await store().addBox({ name: "Fixture box", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" });
  const settings = await store().getSettings();
  const response = await worker.fetch(new Request(`${SANDBOX_ORIGIN}/stores/${site}/orders/order%3Afresh/labels`, {
    method: "POST", headers: { cookie: cookies(answer.headers), origin: SANDBOX_ORIGIN, "content-type": "application/x-www-form-urlencoded", "X-Ship-Generation": "foreign" },
    body: new URLSearchParams({ version: "1", service: "PM", weightOz: "9", boxId: settings.boxes[0]!.boxId, kind: "practice", recipient: "foreign", generation: "foreign", mode: "live" }),
  }), configured);
  expect(response.status).toBe(303);
  const events = (await call("GET", "/v1/labels")).json;
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ ...admission, orderId: "order:fresh" });
  expect(vi.mocked(fetch).mock.calls.every(([input]) => String(input).endsWith("/jwks"))).toBe(true);
});

test("settings and box mutations stamp fresh isolated storage first and refuse cross-generation or legacy mutations without side effects", async () => {
  const replyOutcome = await store().saveReplyTo({ replyTo: "owner@example.test" });
  expect(replyOutcome).toMatchObject({ ok: true, status: 200 });

  site = `isolated-shipfrom-${crypto.randomUUID()}`;
  configured = { ...configured, SHIP_SITE_ID: site };
  await setEnv();
  const shipFromOutcome = await store().saveShipFrom({
    name: "Fixture", line1: "1 Test Way", city: "Example", region: "CA", postalCode: "90000",
  });
  expect(shipFromOutcome).toMatchObject({ ok: true, status: 200 });

  site = `isolated-box-${crypto.randomUUID()}`;
  configured = { ...configured, SHIP_SITE_ID: site };
  await setEnv();
  const boxOutcome = await store().addBox({ name: "Small", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" });
  expect(boxOutcome).toMatchObject({ ok: true, status: 201 });
  const boxId = (boxOutcome as { ok: true; body: { boxId: string } }).body.boxId;
  expect((await store().getSettings()).boxes.map(box => box.boxId)).toEqual([boxId]);

  const snapshot = async () => runInDurableObject(store(), async (_, state) => ({
    meta: state.storage.sql.exec<{ key: string; value: string }>("SELECT key, value FROM store_meta ORDER BY key").toArray(),
    boxes: state.storage.sql.exec<{ box_id: string }>("SELECT box_id FROM boxes ORDER BY box_id").toArray(),
  }));
  const beforeMismatch = await snapshot();

  await setEnv({ ...configured, SHIP_GENERATION: "next" });
  for (const attempt of [
    () => store().saveReplyTo({ replyTo: "intruder@example.test" }),
    () => store().saveShipFrom({ name: "Intruder", line1: "2 Test Way", city: "Example", region: "CA", postalCode: "90000" }),
    () => store().addBox({ name: "Intruder", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" }),
    () => store().removeBox(boxId),
    () => store().connectPostage({ username: "fixture", password: "fixture" }, "intruder"),
    () => store().disconnectPostage(),
  ]) {
    expect(await attempt()).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  }
  expect(await snapshot()).toEqual(beforeMismatch);

  const legacy = { ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: `${issuer}/jwks` } as unknown as Env;
  await setEnv(legacy);
  for (const attempt of [
    () => store().saveReplyTo({ replyTo: "legacy@example.test" }),
    () => store().saveShipFrom({ name: "Legacy", line1: "3 Test Way", city: "Example", region: "CA", postalCode: "90000" }),
    () => store().addBox({ name: "Legacy", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" }),
    () => store().removeBox(boxId),
    () => store().connectPostage({ username: "fixture", password: "fixture" }, "legacy"),
    () => store().disconnectPostage(),
  ]) {
    expect(await attempt()).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  }
  expect(await snapshot()).toEqual(beforeMismatch);
});

test("recordLabel, labelOrder, printLink, order reads and shippedEmailState fail closed across generations and legacy callers", async () => {
  await call("POST", "/v1/orders", order());
  await store().saveShipFrom({ name: "Fixture", line1: "1 Test Way", city: "Example", region: "CA", postalCode: "90000" });
  const boxOutcome = await store().addBox({ name: "Small", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" });
  const boxId = (boxOutcome as { ok: true; body: { boxId: string } }).body.boxId;
  const bought = await store().buyLabel({
    orderId: "order:fresh",
    fields: { version: "1", boxId, weightOz: "9", service: "PM", kind: "practice" },
    uid: "fixture-owner",
  });
  expect(bought).toMatchObject({ ok: true, status: 201 });
  const labelId = (bought as { ok: true; body: { labelId: string } }).body.labelId;
  const baseline = await counts();

  await setEnv({ ...configured, SHIP_GENERATION: "next" });
  await runInDurableObject(store(), async instance => {
    await expect(instance.recordLabel({ orderId: "order:fresh", version: 1, carrier: "USPS", tracking: "INTRUDER" }))
      .rejects.toThrow("storage generation does not match");
    await expect(instance.labelOrder(labelId)).rejects.toThrow("storage generation does not match");
    await expect(instance.getOrder("order:missing")).rejects.toThrow("storage generation does not match");
    await expect(instance.orderSummary("order:missing")).rejects.toThrow("storage generation does not match");
    await expect(instance.shippedEmailState("order:fresh")).rejects.toThrow("storage generation does not match");
  });
  expect(await store().quoteLabel({ orderId: "order:missing", fields: {} })).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  expect(await store().buyLabel({ orderId: "order:missing", fields: {}, uid: "intruder" })).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  expect(await counts()).toEqual(baseline);

  const legacy = {
    ...env,
    ACCOUNT_ISSUER: issuer,
    ACCOUNT_AUDIENCE: "dinkus-ship",
    ACCOUNT_JWKS_URL: `${issuer}/jwks`,
    SHIP_SESSION_SECRET: configured.SHIP_SESSION_SECRET,
  } as unknown as Env;
  await setEnv(legacy);
  await runInDurableObject(store(), async instance => {
    await expect(instance.recordLabel({ orderId: "order:fresh", version: 1, carrier: "USPS", tracking: "LEGACY" }))
      .rejects.toThrow("isolated storage cannot serve legacy requests");
    await expect(instance.labelOrder(labelId)).rejects.toThrow("isolated storage cannot serve legacy requests");
    await expect(instance.getOrder("order:missing")).rejects.toThrow("isolated storage cannot serve legacy requests");
    await expect(instance.orderSummary("order:missing")).rejects.toThrow("isolated storage cannot serve legacy requests");
    await expect(instance.shippedEmailState("order:fresh")).rejects.toThrow("isolated storage cannot serve legacy requests");
  });
  expect(await store().quoteLabel({ orderId: "order:missing", fields: {} })).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  expect(await store().buyLabel({ orderId: "order:missing", fields: {}, uid: "legacy" })).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });

  const legacyAdminPass = await new SignJWT({ site_id: site, scope: "ship:admin" })
    .setProtectedHeader({ alg: "ES256", kid: "fixture" })
    .setIssuer(issuer)
    .setAudience("dinkus-ship")
    .setSubject("fixture-business")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingKey);
  const printResponse = await worker.fetch(new Request(`https://ship.dinkuskit.com/v1/admin/labels/${encodeURIComponent(labelId)}/print-link`, {
    method: "POST",
    headers: { authorization: `Bearer ${legacyAdminPass}` },
  }), legacy);
  expect(printResponse.status).toBeGreaterThanOrEqual(400);
  expect(await printResponse.json()).not.toHaveProperty("url");
  expect(await counts()).toEqual(baseline);
});

test("isolated storage refuses pre-populated legacy boxes, sessions and tracking_work", async () => {
  const legacy = { ...env, SHIP_STORE_IDS: "*" } as unknown as Env;

  site = `legacy-boxes-${crypto.randomUUID()}`;
  configured = { ...configured, SHIP_SITE_ID: site };
  await setEnv(legacy);
  expect(await store().addBox({ name: "Legacy box", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" })).toMatchObject({ ok: true, status: 201 });
  await setEnv();
  await runInDurableObject(store(), async instance => {
    await expect(instance.getSettings()).rejects.toThrow("isolated storage must start empty");
  });

  site = `legacy-sessions-${crypto.randomUUID()}`;
  configured = { ...configured, SHIP_SITE_ID: site };
  await setEnv(legacy);
  await store().startSession("legacy-uid", "legacy@example.test", "legacy-refresh-" + "x".repeat(40));
  await setEnv();
  await runInDurableObject(store(), async instance => {
    await expect(instance.getSettings()).rejects.toThrow("isolated storage must start empty");
  });

  site = `legacy-tracking-${crypto.randomUUID()}`;
  configured = { ...configured, SHIP_SITE_ID: site };
  await setEnv(legacy);
  await runInDurableObject(store(), async (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at) VALUES ('lbl_legacy', '9400100000000000000000', 'add', 0, 0, 0)",
    );
  });
  await setEnv();
  await runInDurableObject(store(), async instance => {
    await expect(instance.getSettings()).rejects.toThrow("isolated storage must start empty");
  });
});

test("isolated GET /v1/labels refuses and never lazily retires a protected order's suppressed replay", async () => {
  expect((await call("POST", "/v1/orders", order())).status).toBe(200);
  const box = JSON.stringify({ boxId: "box_1", name: "Small", lengthIn: 6, widthIn: 4, heightIn: 3, weightOz: 1 });
  const at = "2026-10-19T22:00:00.000Z";
  await runInDurableObject(store(), async (_, state) => {
    const sql = state.storage.sql;
    // Inject an unadmitted/protected legacy order with a cancelled label and suppressed replay.
    sql.exec("INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES ('order:protected', 1, ?, ?, ?)",
      JSON.stringify(order({ orderId: "order:protected", number: 1001 })), at, at);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id)
      VALUES ('label_prot_c', 'order:protected', 1, 1, 'PM', ?, 8, 'USPS', 'PROT-TRK', x'', 'cancelled', 'staff@example.test', ?, ?, 935, 'SHIP-PROT-1')`, box, at, at);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, label_id) VALUES ('lbl_prot_replay', 'order:protected', 2, 'USPS', 'PROT-TRK', ?, 'record_prot_1')", at);
  });

  const polled = await call("GET", "/v1/labels");
  expect(polled.status).toBe(403);
  await runInDurableObject(store(), async (_, state) => {
    const row = state.storage.sql.exec<{ retired: number; acked_at: string | null; polled_at: string | null }>(
      "SELECT retired, acked_at, polled_at FROM label_events WHERE event_id = 'lbl_prot_replay'").one();
    expect(row).toEqual({ retired: 0, acked_at: null, polled_at: null });
  });
});

test("SHIP_STORE_IDS fails closed when unset or empty, requires exact * for multi-tenant, ignores mixed * entries, and preserves sandbox isolation", () => {
  for (const unsetOrEmpty of [undefined, "", "   ", ","]) {
    const candidate = { SHIP_STORE_IDS: unsetOrEmpty } as Env;
    expect(isMultiTenant(candidate)).toBe(false);
    expect(servesStore(candidate, "store-a")).toBe(false);
    expect(() => assertSite(candidate, "store-a")).toThrow("does not serve store store-a");
  }

  for (const wildcard of ["*", " * "]) {
    const candidate = { SHIP_STORE_IDS: wildcard } as Env;
    expect(isMultiTenant(candidate)).toBe(true);
    expect(servesStore(candidate, "store-a")).toBe(true);
    expect(servesStore(candidate, "")).toBe(false);
    expect(() => assertSite(candidate, "store-a")).not.toThrow();
  }

  for (const mixedValue of ["*,store-a", "store-a, *"]) {
    const mixed = { SHIP_STORE_IDS: mixedValue } as Env;
    expect(isMultiTenant(mixed)).toBe(false);
    expect(servesStore(mixed, "store-a")).toBe(true);
    expect(servesStore(mixed, "store-b")).toBe(false);
    expect(servesStore(mixed, "*")).toBe(false);
    expect(() => assertSite(mixed, "store-a")).not.toThrow();
    expect(() => assertSite(mixed, "store-b")).toThrow("does not serve store store-b");
  }

  const listed = { SHIP_STORE_IDS: "store-a, store-b" } as Env;
  expect(isMultiTenant(listed)).toBe(false);
  expect(servesStore(listed, "store-a")).toBe(true);
  expect(servesStore(listed, "store-b")).toBe(true);
  expect(servesStore(listed, "store-c")).toBe(false);
  expect(() => assertSite(listed, "store-c")).toThrow("does not serve store store-c");

  // Sandbox isolation with SHIP_STORE_IDS unset admits ONLY SHIP_SITE_ID.
  expect(configured.SHIP_STORE_IDS).toBeUndefined();
  expect(() => assertSite(configured, site)).not.toThrow();
  expect(() => assertSite(configured, "other-site")).toThrow("this Ship recipient does not admit the request");
  // Setting SHIP_STORE_IDS (even "*") in sandbox mode can never widen sandbox isolation.
  expect(() => assertSite({ ...configured, SHIP_STORE_IDS: "*" }, "other-site")).toThrow("this Ship recipient does not admit the request");
  expect(() => assertSite({ ...configured, SHIP_STORE_IDS: "other-site" }, site)).toThrow("does not serve store");
  expect(() => assertSite({ ...configured, SHIP_STORE_IDS: "" }, site)).toThrow("does not serve store");
});

test("sandbox alarm, syncLabelPdfs, and downloadPdf work with SHIP_STORE_IDS unset", async () => {
  const PB = "https://shipping-api-sandbox.pitneybowes.com";
  const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sandbox-iso.pdf";
  let pdfGets = 0;
  let pdfFails = true;
  vi.restoreAllMocks();
  const keys = await generateKeyPair("ES256");
  signingKey = keys.privateKey;
  const jwk = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "ES256", use: "sig" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new Request(input, init).url;
    const { origin, pathname } = new URL(url);
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === LABEL_URL) {
      pdfGets++;
      if (pdfFails) return new Response("busy", { status: 503 });
      return new Response("%PDF-1.4 sandbox iso", { headers: { "content-type": "application/pdf" } });
    }
    if (origin !== PB) throw new Error(`unexpected fetch ${url}`);
    if (pathname === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (pathname === "/shippingservices/v1/rates") {
      const rate = JSON.parse(String(init?.body))?.rates?.[0];
      return Response.json({ rates: [{ ...rate, totalCarrierCharge: 9.35, currencyCode: "USD" }] });
    }
    if (pathname === "/shippingservices/v1/shipments" && (init?.method ?? "GET") === "POST") {
      return Response.json({
        shipmentId: "SANDBOX-ISO-1", parcelTrackingNumber: "SANDBOX-ISO-TRK-1",
        rates: [{ carrier: "USPS", serviceId: "PM", parcelType: "PKG", totalCarrierCharge: 9.35, currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  configured = {
    ...configured,
    PB_API_KEY: "synthetic-key", PB_API_SECRET: "synthetic-value", PB_SHIPPER_ID: "synthetic-shipper",
    SHIP_STORE_IDS: undefined,
  } as unknown as Env;
  await setEnv(configured);

  expect((await call("POST", "/v1/orders", order())).status).toBe(200);
  expect(await store().saveShipFrom({ name: "Fixture", line1: "1 Test Way", city: "Example", region: "CA", postalCode: "90000" })).toMatchObject({ ok: true });
  const box = await store().addBox({ name: "Small", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" }) as { ok: true; body: { boxId: string } };
  const bought = await store().buyLabel({ orderId: "order:fresh", fields: { version: "1", boxId: box.body.boxId, weightOz: "9", service: "PM", intent: "buy" }, uid: "fixture-owner" }) as { ok: boolean; body?: { labelId: string } };
  expect(bought).toMatchObject({ ok: true });
  const labelId = bought.body!.labelId;
  expect(pdfGets).toBe(1);

  pdfFails = false;
  await runInDurableObject(store(), async (instance, state) => {
    state.storage.sql.exec("UPDATE label_pdf_work SET next_at = 0");
    await instance.alarm();
  });
  expect(pdfGets).toBe(2);
  const bytes = await store().labelPdf(labelId);
  expect(bytes).toBeInstanceOf(ArrayBuffer);
  expect(new TextDecoder().decode(bytes as ArrayBuffer)).toBe("%PDF-1.4 sandbox iso");
});
