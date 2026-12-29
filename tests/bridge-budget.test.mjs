import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { meterBridge, SANDBOX_BRIDGE_LIMIT, withBridgeBudget } from "./bridge-budget.mjs";

const SITE = "site_demo";
const KEY = "dk_store_" + "k".repeat(43);
const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const pass = (scope = "ship:admin") => `${b64({ alg: "ES256" })}.${b64({
  iss: "https://dinkuskit.com/account",
  aud: "dinkus-ship",
  sub: "biz",
  site_id: SITE,
  scope,
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 300,
})}.${b64("sig")}`;

function mockContext() {
  const kv = new Map();
  const stored = new Map([["connection", { value: JSON.stringify({ siteId: SITE, storeKey: KEY }), revision: "1" }]]);
  return {
    plugin: { id: "dinkus-ship", version: "0.5.0" },
    site: { url: "https://shop.example.test", name: "Shop", locale: "en" },
    settings: {
      get: async name => stored.get(name)?.value ?? null,
      getVersioned: async name => stored.get(name) ?? null,
      compareAndSet: async () => ({ applied: true }),
      delete: async name => stored.delete(name),
    },
    kv: {
      get: async name => kv.get(name) ?? null,
      getVersioned: async name => kv.has(name) ? { value: kv.get(name), revision: "1" } : null,
      set: async (name, value) => { kv.set(name, value); },
      compareAndDelete: async name => ({ applied: kv.delete(name) }),
      delete: async name => kv.delete(name),
    },
    http: {
      fetch: async (url) => {
        if (url === "https://dinkuskit.com/api/store-passes") return Response.json({ access_token: pass("ship:admin"), token_type: "Bearer", expires_in: 300 });
        if (url === "https://dinkuskit.com/api/store-connections/lookup") return Response.json({ finish_setup: false });
        if (url === "https://dinkuskit.com/api/store-keys/cancel") return Response.json({ cancelled: true });
        if (url.endsWith("/v1/admin/orders")) return Response.json({ orders: [], settings: { shipFrom: true, boxes: [], postageConnected: true, testSandbox: true } });
        if (url.endsWith("/v1/admin/settings")) {
          return Response.json({
            settings: {
              shipFrom: null, boxes: [], replyTo: null, storeName: "Shop",
              postageConnected: false, testSandbox: true, postageAccount: null, signupUrl: null,
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    },
    log: { error() {}, info() {}, warn() {}, debug() {} },
  };
}

test("bridge budget meter rejects the 31st bridge call in one invocation and resets between invocations", async () => {
  assert.equal(SANDBOX_BRIDGE_LIMIT, 30);
  const ctx = mockContext();

  const first = meterBridge(ctx, { label: "first-invocation" });
  for (let i = 0; i < 15; i += 1) {
    await first.ctx.settings.get("connection");
    await first.ctx.kv.get("cache:pass:site_demo");
  }
  assert.equal(first.calls, 30);
  await assert.rejects(
    async () => first.ctx.http.fetch("https://ship.dinkuskit.com/v1/admin/orders"),
    /first-invocation: sandbox bridge call 31 exceeded 30 \(http\.fetch\)/,
  );

  const second = meterBridge(ctx, { label: "second-invocation" });
  for (let i = 0; i < 30; i += 1) {
    await second.ctx.kv.get("cache:pass:site_demo");
  }
  assert.equal(second.calls, 30);
});

test("post-invocation assertion rejects even when a handler catches the 31st-call error and causes zero side effects", async () => {
  const ctx = mockContext();
  let fetchCalls = 0;
  const origFetch = ctx.http.fetch;
  ctx.http.fetch = async (...args) => {
    fetchCalls += 1;
    return origFetch(...args);
  };

  let swallowed = false;
  await assert.rejects(
    () => withBridgeBudget(ctx, { label: "swallowed-overflow" }, async meteredCtx => {
      for (let i = 0; i < 30; i += 1) {
        await meteredCtx.kv.get("cache:pass:site_demo");
      }
      try {
        await meteredCtx.kv.set("should-not-write", "value");
      } catch {
        swallowed = true;
      }
      try {
        await meteredCtx.http.fetch("https://ship.dinkuskit.com/v1/admin/orders");
      } catch {
        // Also swallowed; first overflow error must still be preserved.
      }
      return { ok: true };
    }),
    /swallowed-overflow: sandbox bridge call 31 exceeded 30 \(kv\.set\)/,
  );
  assert.equal(swallowed, true);
  assert.equal(await ctx.kv.get("should-not-write"), null, "rejected 31st call must not mutate KV");
  assert.equal(fetchCalls, 0, "rejected 32nd call must not invoke http.fetch");

  // Even when the handler throws a different non-budget error after exceeding budget, the budget error wins.
  await assert.rejects(
    () => withBridgeBudget(ctx, { label: "overflow-then-throw" }, async meteredCtx => {
      for (let i = 0; i < 30; i += 1) {
        await meteredCtx.kv.get("cache:pass:site_demo");
      }
      try {
        await meteredCtx.http.fetch("https://ship.dinkuskit.com/v1/admin/orders");
      } catch {
        throw new Error("unrelated handler failure");
      }
    }),
    /overflow-then-throw: sandbox bridge call 31 exceeded 30 \(http\.fetch\)/,
  );
  assert.equal(fetchCalls, 0, "rejected 31st call must have zero side effects");
});

test("key sandboxed Ship handlers stay within the 30-call bridge budget", async () => {
  const ctx = mockContext();
  const track = async (label, fn) => {
    let calls = 0;
    await withBridgeBudget(ctx, { label }, async (meteredCtx, meter) => {
      try {
        return await fn(meteredCtx);
      } finally {
        calls = meter.calls;
      }
    });
    assert.ok(calls <= SANDBOX_BRIDGE_LIMIT, `${label} made ${calls} bridge calls`);
    return calls;
  };

  await track("route:admin(/shipping)", c => plugin.routes.admin.handler({
    input: { type: "page_load", page: "/shipping" },
    ui: { surface: "admin-page", locale: "en", direction: "ltr" },
    user: { id: "u1", email: "staff@example.test", name: "Staff", role: 50, createdAt: "" },
    request: { url: "https://shop.example.test/_emdash/api/plugins/dinkus-ship/admin", method: "POST", headers: {} },
  }, c));

  await track("route:admin(/shipping-settings)", c => plugin.routes.admin.handler({
    input: { type: "page_load", page: "/shipping-settings" },
    ui: { surface: "admin-page", locale: "en", direction: "ltr" },
    user: { id: "u1", email: "staff@example.test", name: "Staff", role: 50, createdAt: "" },
    request: { url: "https://shop.example.test/_emdash/api/plugins/dinkus-ship/admin", method: "POST", headers: {} },
  }, c));

  await track("route:store-proof", c => plugin.routes["store-proof"].handler({
    input: { connection_id: "missing" },
    request: { url: "https://shop.example.test/_emdash/api/plugins/dinkus-ship/store-proof", method: "GET", headers: {} },
  }, c));

  await track("hook:plugin:uninstall", c => plugin.hooks["plugin:uninstall"]({}, c));
});
