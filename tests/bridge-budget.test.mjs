import assert from "node:assert/strict";
import test from "node:test";
import { budgeted } from "../src/budget.ts";
import { meterBridge, SANDBOX_BRIDGE_LIMIT, withBridgeBudget } from "./bridge-budget.mjs";
import { buyAction, order, shipHost } from "./ship-host.mjs";

function mockContext() {
  const kv = new Map();
  return {
    settings: { get: async () => null }, storage: {}, log: { warn: async () => {} },
    kv: { get: async name => kv.get(name) ?? null, set: async (name, value) => { kv.set(name, value); } },
    http: { fetch: async () => new Response("{}") },
  };
}

test("bridge budget meter rejects the 31st bridge call in one invocation and resets between invocations", async () => {
  assert.equal(SANDBOX_BRIDGE_LIMIT, 30);
  const ctx = mockContext();

  const first = meterBridge(ctx, { label: "first-invocation" });
  for (let i = 0; i < 15; i += 1) {
    await first.ctx.settings.get("pitney_keys");
    await first.ctx.kv.get("cache:demo");
  }
  assert.equal(first.calls, 30);
  await assert.rejects(
    async () => first.ctx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token"),
    /first-invocation: sandbox bridge call 31 exceeded 30 \(http\.fetch\)/,
  );

  const second = meterBridge(ctx, { label: "second-invocation" });
  for (let i = 0; i < 30; i += 1) {
    await second.ctx.kv.get("cache:demo");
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
        await meteredCtx.kv.get("cache:demo");
      }
      try {
        await meteredCtx.kv.set("should-not-write", "value");
      } catch {
        swallowed = true;
      }
      try {
        await meteredCtx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token");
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
        await meteredCtx.kv.get("cache:demo");
      }
      try {
        await meteredCtx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token");
      } catch {
        throw new Error("unrelated handler failure");
      }
    }),
    /overflow-then-throw: sandbox bridge call 31 exceeded 30 \(http\.fetch\)/,
  );
  assert.equal(fetchCalls, 0, "rejected 31st call must have zero side effects");
});

test("Ship's own budget refuses the 31st call before it is made, and drops a log line rather than fail", async () => {
  const meter = meterBridge(mockContext()), { ctx, room } = budgeted(meter.ctx);
  for (let i = 0; i < 29; i += 1) await ctx.kv.get("x");
  assert.deepEqual([room(1), room(2)], [true, false]);
  await ctx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token");
  await assert.rejects(ctx.kv.get("x"), /budget_spent/);
  await assert.rejects(ctx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token"), /budget_spent/);
  await ctx.log.warn("one too many");
  assert.equal(meter.calls, 30);
});

test("nothing new begins after 12 seconds and no answer is waited for past 24", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const host = mockContext();
  host.http.fetch = () => new Promise(() => {});
  const { ctx, room } = budgeted(host);
  t.mock.timers.tick(11_000);
  assert.equal(room(1), true);
  t.mock.timers.tick(2000);
  assert.equal(room(1), false);
  const waiting = assert.rejects(ctx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token"), /no answer in time/);
  t.mock.timers.tick(11_000);
  await waiting;
  await assert.rejects(ctx.http.fetch("https://shipping-api-sandbox.pitneybowes.com/oauth/token"), /budget_spent/);
});

test("the longest presses stay within the 30-call bridge budget", async t => {
  const h = await shipHost(t);
  const used = {}, track = (name, limit = SANDBOX_BRIDGE_LIMIT) => { used[name] = h.calls; assert.ok(h.calls > 0 && h.calls <= limit, `${name} made ${h.calls} bridge calls`); };
  await h.sync({ orders: [order(1)] });
  await h.press("list"); track("list");
  await h.setting("settings"); track("settings");
  // Every press below also has to sign in again.
  const signedOut = () => h.kv.rows.clear();
  signedOut();
  const { page } = await h.quote("order:1"); track("prices");
  h.pb.on.buy = () => { throw new Error("lost"); };
  signedOut();
  await h.submit(buyAction(page), { service: "PM" }); track("buy without an answer");
  delete h.pb.on.buy;
  const asked = await h.press("check:order%3A1"); track("check");
  signedOut();
  // The longest: look the lost purchase up, replace it, buy, and draw the order with a new print link.
  const { box } = await h.label();
  await h.submit(buyAction(asked), { boxId: box.boxId, weightOz: "28", service: "PM", buyAgain: true }); track("replacement", 28);
  assert.equal(h.pb.of("buy").length, 2);
  signedOut();
  await h.press("cancel:order%3A1", (await h.label()).labelId); track("cancel");
  t.diagnostic(JSON.stringify(used));
});
