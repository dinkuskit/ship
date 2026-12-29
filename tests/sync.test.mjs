import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import plugin from "../dist/plugin.mjs";
import { SANDBOX_BRIDGE_LIMIT, withBridgeBudget } from "./bridge-budget.mjs";

// The private sync route against stand-ins for DinkusKit.com's store-passes and hosted Ship. The Ship
// stand-in keeps orders by version and labels by event id, as service/src/store.ts does, so repeated,
// late and out-of-order handoffs can be judged by what Ship ends up holding.

const SITE = "site_demo";
const KEY = "dk_store_" + "k".repeat(43);
const PASS_KEY = `cache:pass:${SITE}:orders`;
/** EmDash's sandbox allows this many settings, KV, network and log calls per invocation. */
const SANDBOX_CALLS = SANDBOX_BRIDGE_LIMIT;
const { handler: sync, ...declared } = plugin.routes.sync;

const b64 = value => Buffer.from(JSON.stringify(value)).toString("base64url");
let serial = 0;
const pass = (claims = {}) => `${b64({ alg: "ES256" })}.${b64({ iss: "https://dinkuskit.com/account", aud: "dinkus-ship", sub: "biz", site_id: SITE,
  scope: "ship:orders", jti: String(++serial), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, ...claims })}.${b64("sig")}`;

const order = (n, extra = {}) => ({
  orderId: `order:${n}`, number: 1000 + n, version: 1, status: "processing", test: true,
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
  email: null, completed: null, lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, fulfillment: "physical" }], ...extra,
});
const eight = () => Array.from({ length: 8 }, (_, index) => order(index + 1));
const refusal = (status, code) => Response.json({ error: { code, message: code } }, { status });

/** Hosted Ship as far as the handoff sees it. */
function shipService() {
  const orders = new Map(), events = [];
  return {
    orders, events, intake: null,
    label(orderId, version, eventId = `label_${events.length + 1}`) {
      events.push({ eventId, orderId, version, carrier: "USPS", tracking: `SANDBOX-TRACKING-${events.length + 1}`, acked: 0 });
      return eventId;
    },
    answer(method, path, body, query) {
      if (method === "POST" && path === "/v1/orders") {
        const refused = this.intake?.(body);
        if (refused) return refused;
        const kept = orders.get(body.orderId);
        if (!kept || kept.version <= body.version) orders.set(body.orderId, body);
        return Response.json({ orderId: body.orderId, version: orders.get(body.orderId).version });
      }
      if (method === "GET" && path === "/v1/labels") return Response.json(events.filter(event => !event.acked).slice(0, Number(query.get("limit") ?? 100)).map(({ acked: _acked, ...event }) => event));
      if (method === "POST" && path === "/v1/labels/ack") {
        const event = events.find(candidate => candidate.eventId === body.eventId);
        if (event) event.acked++;
        return Response.json({ eventId: body.eventId });
      }
      throw new Error(`unexpected call ${method} ${path}`);
    },
  };
}

function host({ connection = { siteId: SITE, storeKey: KEY }, service = shipService(), kv = new Map(), trade = () => Response.json({ access_token: pass() }), ship = null, settings = {}, origin = "https://ship.dinkuskit.com" } = {}) {
  const counted = { calls: 0 }, sent = [], trades = [], logs = [];
  let revision = 1;
  const revisions = new Map();
  const ctx = {
    plugin: { id: "dinkus-ship", version: "0.4.0" }, site: { url: "https://shop.example.test", name: "Shop", locale: "en" },
    settings: { get: async name => settings[name] ?? null, getVersioned: async name => name === "connection" && connection ? { value: JSON.stringify(connection), revision: "1" } : null },
    kv: {
      get: async name => kv.get(name) ?? null,
      set: async (name, value) => { kv.set(name, value); revisions.set(name, String(++revision)); },
      getVersioned: async name => kv.has(name) ? { value: kv.get(name), revision: revisions.get(name) ?? "1" } : null,
      compareAndDelete: async (name, expected) => {
        if (!kv.has(name) || (revisions.get(name) ?? "1") !== expected) return { applied: false };
        return { applied: kv.delete(name) };
      },
    },
    http: { fetch: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      if (url === "https://dinkuskit.com/api/store-passes") {
        trades.push({ authorization: init.headers.authorization, body });
        return trade();
      }
      assert.ok(url.startsWith(`${origin}/`), url);
      const call = { method: init.method, path: new URL(url).pathname, query: new URL(url).searchParams, body, headers: init.headers };
      sent.push(call);
      return await ship?.(call) ?? service.answer(call.method, call.path, body, call.query);
    } },
    log: { warn: (message, data) => { logs.push({ message, data }); }, error() {}, info() {}, debug() {} },
  };
  const call = async (input, route = {}) => {
    counted.calls = 0;
    return withBridgeBudget(ctx, { label: "route:sync" }, async (meteredCtx, meter) => {
      try {
        return await sync({ input, request: { url: "https://shop.example.test/", method: "POST", headers: {} }, ...route }, meteredCtx);
      } finally {
        counted.calls = meter.calls;
      }
    });
  };
  return { ctx, call, service, sent, trades, logs, kv, counted };
}
const paths = h => h.sent.map(call => `${call.method} ${call.path}`);
const refused = (code, status) => error => error.name === "PluginRouteError" && error.code === code && error.status === status && error.message.startsWith(`${code}: `);

test("sync is private, takes POST only and refuses anyone signed in, an Administrator included", async () => {
  assert.deepEqual(declared, { public: false, permission: "plugins:manage", methods: ["POST"] });
  const built = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(built.routes.find(route => route.name === "sync"), { name: "sync", methods: ["POST"], public: false, permission: "plugins:manage" });
  const h = host();
  for (const role of [10, 40, 50]) {
    await assert.rejects(h.call({ orders: [order(1)] }, { user: { id: "u1", email: "staff@example.test", name: "Staff", role, createdAt: "" } }), refused("STORE_ONLY", 403));
  }
  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    await assert.rejects(h.call({ poll: true }, { request: { url: "https://shop.example.test/", method, headers: {} } }), refused("METHOD_NOT_ALLOWED", 405));
  }
  assert.equal(h.counted.calls, 0, "a refused call reads and sends nothing");
});

test("a malformed or oversized request is refused before anything is read or sent", async () => {
  const h = host();
  for (const input of [null, undefined, [], "orders", { order: [] }, { orders: {} }, { orders: [null] }, { orders: [{ version: 1 }] }, { orders: [order(1, { orderId: " " })] },
    { orders: [order(1, { version: 0 })] }, { orders: [order(1, { version: "1" })] }, { orders: [order(1, { version: 1.5 })] }, { orders: [...eight(), order(9)] },
    { done: "label_1" }, { done: [1] }, { done: ["a/b"] }, { done: Array(9).fill("label_1") }, { poll: 1 }]) {
    await assert.rejects(h.call(input), refused("BAD_SYNC_REQUEST", 400), JSON.stringify(input));
    assert.equal(h.counted.calls, 0);
  }
});

test("with nothing to carry and no poll asked, Ship is not called; poll asks for labels only", async () => {
  const h = host();
  const idle = { status: "ok", taken: [], labels: [], done: [] };
  assert.deepEqual(await h.call({}), idle);
  assert.deepEqual(await h.call({ orders: [], done: [], poll: false }), idle);
  assert.equal(h.counted.calls, 0);
  assert.deepEqual(await h.call({ poll: true }), idle);
  assert.deepEqual(paths(h), ["GET /v1/labels"]);
});

test("orders go to Ship under Ship's own ship:orders pass, and the bought label comes back for its exact version", async () => {
  const h = host();
  assert.deepEqual(await h.call({ orders: [order(1, { version: 3 })] }), { status: "ok", taken: [{ orderId: "order:1", version: 3 }], labels: [], done: [] });
  assert.deepEqual(h.trades, [{ authorization: `Bearer ${KEY}`, body: { site_id: SITE, scope: "ship:orders", audience: "dinkus-ship" } }]);
  assert.ok(h.sent.every(call => !JSON.stringify(call).includes(KEY)), "the store key never goes to Ship");
  assert.ok(h.sent.every(call => call.headers["x-ship-admin-user"] === undefined));

  const eventId = h.service.label("order:1", 3);
  const bought = await h.call({ poll: true });
  assert.deepEqual(bought.labels, [{ eventId, orderId: "order:1", version: 3, carrier: "USPS", tracking: "SANDBOX-TRACKING-1" }]);
  assert.deepEqual(await h.call({ done: [eventId] }), { status: "ok", taken: [], labels: [], done: [eventId] });
  assert.deepEqual((await h.call({ poll: true })).labels, []);
  assert.equal(h.trades.length, 1, "a minute's calls share one pass");
});

test("the handoff's pass and the Shipping page's pass are kept apart", async () => {
  const adminPass = { token: pass({ scope: "ship:admin" }), key: "kept-by-the-page" };
  const h = host({ kv: new Map([[`cache:pass:${SITE}`, adminPass]]) });
  await h.call({ poll: true });
  assert.deepEqual(h.kv.get(`cache:pass:${SITE}`), adminPass);
  assert.ok(h.kv.has(PASS_KEY));
  // A pass for the wrong scope is never sent to Ship.
  const wrong = host({ trade: () => Response.json({ access_token: pass({ scope: "ship:admin" }) }) });
  assert.equal((await wrong.call({ poll: true })).status, "unavailable");
  assert.deepEqual(wrong.sent, []);
});

test("no shopper email, private field or digital line leaves the store, whatever Commerce sent", async () => {
  const h = host();
  await h.call({ orders: [
    order(1, { email: null, storeName: "Demo Shop", status: "completed", completed: { at: "2026-12-22T12:00:00.000Z", carrier: "USPS", tracking: "SANDBOX-TRACKING-1", by: "staff@example.test" } }),
    order(2, { email: "shopper@example.test", phone: "555-0100", shipTo: { ...order(2).shipTo, phone: "555-0100", email: "shopper@example.test" }, total: { currency: "USD", minor: "2500" }, lines: [
      { catalogItemId: "item_file", name: "Demo Download", quantity: 1, fulfillment: "digital" }, { catalogItemId: "item_demo", name: "Demo Mug", quantity: 1, fulfillment: "physical" }] }),
  ] });
  const [first, second] = h.sent.filter(call => call.path === "/v1/orders").map(call => call.body);
  assert.equal(first.schema, "dinkuskit.commerce.ship-order/v1");
  assert.equal(first.email, null);
  assert.equal(first.storeName, "Demo Shop");
  assert.equal(second.email, null, "Store emails sends the one shipping email");
  assert.deepEqual(first.completed, { at: "2026-12-22T12:00:00.000Z", carrier: "USPS", tracking: "SANDBOX-TRACKING-1" });
  assert.deepEqual(second.lines, [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 1 }]);
  assert.doesNotMatch(JSON.stringify(h.sent), /shopper@example|staff@example|555-0100|2500|fulfillment/);
});

test("repeated, late and out-of-order handoffs leave Ship with one newest version and one label", async () => {
  const h = host();
  const corrected = order(1, { version: 2, shipTo: { ...order(1).shipTo, line1: "2 Corrected Way" } });
  await h.call({ orders: [corrected] });
  // The older version arrives late, twice, then again in one batch out of order.
  for (const orders of [[order(1)], [order(1)], [corrected, order(1)]]) {
    const answer = await h.call({ orders });
    assert.deepEqual(answer.taken, orders.map(({ orderId, version }) => ({ orderId, version })), "each sent version is settled, never another one");
  }
  assert.equal(h.service.orders.get("order:1").version, 2);
  assert.equal(h.service.orders.get("order:1").shipTo.line1, "2 Corrected Way");

  // A label bought before the correction keeps the version it was bought for, so Commerce can refuse it.
  const stale = h.service.label("order:1", 1), current = h.service.label("order:1", 2);
  const first = await h.call({ poll: true }), again = await h.call({ poll: true });
  assert.deepEqual(first, again, "an unacknowledged label is the same label each time");
  assert.deepEqual(first.labels.map(({ eventId, version }) => ({ eventId, version })), [{ eventId: stale, version: 1 }, { eventId: current, version: 2 }]);

  // Acknowledged twice in one call, again later, together with an id Ship never issued, and before a late order repeat.
  assert.deepEqual((await h.call({ done: [stale, current, stale] })).done, [stale, current]);
  assert.deepEqual(await h.call({ done: [current, "label_never_issued"] }), { status: "ok", taken: [], labels: [], done: [current, "label_never_issued"] });
  assert.deepEqual((await h.call({ orders: [order(1)] })).labels, [], "a late repeat brings no label back");
  assert.equal(h.service.events.length, 2, "the handoff never makes a label");
  assert.equal(h.service.orders.size, 1);
});

test("two syncs at once hand over the same order and label without a second copy", async () => {
  const h = host();
  h.service.label("order:1", 1);
  const [one, two] = await Promise.all([h.call({ orders: [order(1)] }), h.call({ orders: [order(1)] })]);
  assert.deepEqual(one, two);
  assert.equal(h.service.orders.size, 1);
  assert.equal(h.service.events.length, 1);
});

test("an order Ship can never label is taken for that version and never holds up the others", async () => {
  const h = host();
  h.service.intake = body => body.orderId === "order:1" ? refusal(422, "NOT_SERVED") : null;
  const answer = await h.call({ orders: [order(1), order(2)] });
  assert.equal(answer.status, "ok");
  assert.deepEqual(answer.taken, [{ orderId: "order:1", version: 1 }, { orderId: "order:2", version: 1 }]);
  assert.deepEqual([...h.service.orders.keys()], ["order:2"]);
  assert.deepEqual(h.logs, [{ message: "Ship order handoff", data: { status: "ok", notes: ["order:1 v1 NOT_SERVED"] } }]);
});

test("an order with nothing to mail is taken without telling Ship", async () => {
  for (const lines of [[], [{ catalogItemId: "item_file", name: "Demo Download", quantity: 1, fulfillment: "digital" }]]) {
    const h = host();
    assert.deepEqual(await h.call({ orders: [order(1, { lines })] }), { status: "ok", taken: [{ orderId: "order:1", version: 1 }], labels: [], done: [] });
    assert.deepEqual(paths(h), ["GET /v1/labels"]);
  }
});

test("only Ship's own refusal counts as never: a 422 or 413 from DinkusKit.com or a proxy takes nothing", async () => {
  for (const answer of [
    host({ trade: () => Response.json({ error: "unprocessable" }, { status: 422 }) }),
    host({ trade: () => Response.json({ error: "INTERNAL" }, { status: 500 }) }),
    host({ ship: () => new Response("<html>too large</html>", { status: 413 }) }),
    host({ ship: () => Response.json({ message: "no" }, { status: 422 }) }),
  ]) assert.deepEqual(await answer.call({ orders: eight() }), { status: "unavailable", taken: [], labels: [], done: [] });
});

test("an order Ship fails on is offered again later, and the orders after it still go", async () => {
  const h = host();
  h.service.intake = body => body.orderId === "order:1" ? refusal(500, "INTERNAL") : null;
  const answer = await h.call({ orders: [order(1), order(2)] });
  assert.equal(answer.status, "unavailable");
  assert.deepEqual(answer.taken, [{ orderId: "order:2", version: 1 }]);
  h.service.intake = null;
  assert.deepEqual((await h.call({ orders: [order(1)] })).taken, [{ orderId: "order:1", version: 1 }]);
});

test("a store that has not connected Ship gets a plain answer and nothing leaves it", async () => {
  for (const connection of [null, {}, { siteId: SITE }, { flow: { id: "flow_1", verifier: "waiting" } }]) {
    const h = host({ connection });
    assert.deepEqual(await h.call({ orders: [order(1)], done: ["label_1"], poll: true }), { status: "not_connected", taken: [], labels: [], done: [] });
    assert.deepEqual([h.sent, h.trades, h.logs], [[], [], []]);
    assert.equal(h.counted.calls, 1);
  }
});

test("a key DinkusKit.com refuses, or a pass it does not give yet, is answered and never thrown", async () => {
  for (const [error, http, status] of [["invalid_store_key", 401, "reconnect"], ["service_not_enabled", 403, "reconnect"], ["scope_not_allowed", 403, "unavailable"], ["rate_limited", 429, "unavailable"]]) {
    const h = host({ trade: () => Response.json({ error }, { status: http }) });
    assert.deepEqual(await h.call({ orders: [order(1)] }), { status, taken: [], labels: [], done: [] }, error);
    assert.deepEqual(h.sent, []);
  }
});

test("while Ship or DinkusKit.com is down the call answers with what did happen and stops asking", async () => {
  const down = () => { throw new Error("connect refused"); };
  const passes = host({ trade: down });
  assert.deepEqual(await passes.call({ orders: eight() }), { status: "unavailable", taken: [], labels: [], done: [] });
  assert.equal(passes.trades.length, 1);

  for (const failure of [down, () => refusal(503, "NOT_CONFIGURED"), () => new Response("<html>bad gateway</html>", { status: 502 }), () => refusal(429, "BUSY")]) {
    const h = host({ ship: call => call.body?.orderId === "order:3" ? failure() : null });
    h.service.label("order:1", 1, "label_a");
    const waiting = h.service.label("order:9", 1);
    const answer = await h.call({ done: ["label_a"], orders: eight() });
    assert.deepEqual(answer, { status: "unavailable", taken: [{ orderId: "order:1", version: 1 }, { orderId: "order:2", version: 1 }], labels: [{ eventId: waiting, orderId: "order:9", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-2" }], done: ["label_a"] },
      "a label already listed still reaches Commerce");
    assert.equal(h.sent.length, 5, "nothing is sent after the outage shows");
    assert.equal(h.logs.length, 1);
    assert.doesNotMatch(JSON.stringify(h.logs), /Example Way|Demo Shopper/);
  }
});

test("a Ship that answers nonsense is not believed", async () => {
  for (const body of [{}, null, { orderId: "order:2", version: 1 }, { orderId: "order:1", version: 0 }]) {
    const h = host({ ship: call => call.path === "/v1/orders" ? Response.json(body) : null });
    assert.deepEqual((await h.call({ orders: [order(1)] })).taken, [], JSON.stringify(body));
  }
  assert.deepEqual(await host({ ship: () => Response.json({}) }).call({ poll: true }), { status: "unavailable", taken: [], labels: [], done: [] });
  assert.deepEqual((await host({ ship: () => Response.json({ eventId: "label_2" }) }).call({ done: ["label_1"] })).done, []);
  // One unreadable label is left with Ship and never holds up its neighbour.
  const good = { eventId: "label_2", orderId: "order:2", version: 1, carrier: "USPS", tracking: "SANDBOX-TRACKING-2" };
  for (const broken of [null, { eventId: "label_1" }, { ...good, version: "1" }, { ...good, tracking: "" }, { ...good, orderId: null }]) {
    const h = host({ ship: () => Response.json([broken, good]) });
    assert.deepEqual((await h.call({ poll: true })).labels, [good]);
    assert.deepEqual(h.logs[0].data.notes, ["unreadable label"]);
  }
});

test("a Ship that never answers is given up on inside the sandbox's 30 seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const h = host({ ship: call => call.body?.orderId === "order:2" ? (reached(), new Promise(() => {})) : null });
  const answer = h.call({ orders: [order(1), order(2)] });
  await waiting;
  t.mock.timers.tick(20_000);
  assert.deepEqual(await answer, { status: "unavailable", taken: [{ orderId: "order:1", version: 1 }], labels: [], done: [] });
});

test("a pass trade that never answers does not hold up the next minute's call", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  let stalled = true;
  const h = host({ trade: () => stalled ? (reached(), new Promise(() => {})) : Response.json({ access_token: pass() }) });
  const first = h.call({ orders: [order(1)] });
  await waiting;
  t.mock.timers.tick(20_000);
  assert.equal((await first).status, "unavailable");
  stalled = false;
  assert.deepEqual((await h.call({ orders: [order(1)] })).taken, [{ orderId: "order:1", version: 1 }]);
});

test("a full call stays inside the sandbox's 30 calls, whatever happens to its pass", async () => {
  const full = async (kv, options, calls) => {
    const h = host({ kv, ...options });
    h.service.intake = body => body.orderId === "order:8" ? refusal(422, "NOT_SERVED") : null;
    const done = Array.from({ length: 8 }, (_, index) => h.service.label(`order:${index + 1}`, 1));
    const answer = await h.call({ orders: eight(), done, poll: true });
    assert.equal(h.trades.length, 1);
    assert.equal(h.counted.calls, calls);
    assert.ok(h.counted.calls <= SANDBOX_CALLS);
    return answer;
  };
  const kept = async () => { const kv = new Map(); await host({ kv }).call({ poll: true }); return kv; };
  const refuseCalls = (...numbers) => { let n = 0; return () => numbers.includes(++n) ? refusal(401, "UNAUTHENTICATED") : null; };
  const whole = answer => assert.deepEqual([answer.status, answer.taken.length, answer.done.length], ["ok", 8, 8]);
  whole(await full(new Map(), {}, 23));
  whole(await full(await kept(), { ship: refuseCalls(1) }, 26));
  // The replacement pass is refused too, on the very last call: Ship is asked nothing more.
  const twice = await full(await kept(), { ship: refuseCalls(1, 18) }, 28);
  assert.deepEqual([twice.status, twice.taken.length, twice.done.length], ["unavailable", 7, 8]);
  // A pass that does not say when it was issued, or says long ago, is still traded for only once.
  for (const iat of [undefined, Math.floor(Date.now() / 1000) - 120]) {
    whole(await full(new Map(), { trade: () => Response.json({ access_token: pass({ iat }) }) }, 23));
  }
});

test("a store that names its own Ship hands orders there; the store key still goes only to DinkusKit.com", async () => {
  const origin = "https://ship.shop.example.test";
  for (const serviceOrigin of [origin, `${origin}/`]) {
    const h = host({ origin, settings: { serviceOrigin } });
    assert.deepEqual((await h.call({ orders: [order(1)] })).taken, [{ orderId: "order:1", version: 1 }]);
    assert.deepEqual(h.trades.map(trade => trade.authorization), [`Bearer ${KEY}`]);
    assert.ok(h.sent.every(call => !JSON.stringify(call).includes(KEY)));
  }
});

test("a Ship address that is not a plain https address stops the handoff: nothing goes to hosted Ship instead", async () => {
  for (const serviceOrigin of ["http://ship.example.test", "https://ship.example.test/v1", "https://ship.example.test?x=1", (() => { const u = new URL("https://ship.example.test"); u.username = "example"; u.password = "placeholder"; return u.href; })(), "ship.example.test", " ", 7, {}]) {
    const h = host({ settings: { serviceOrigin } });
    assert.deepEqual(await h.call({ orders: [order(1)] }), { status: "unavailable", taken: [], labels: [], done: [] }, String(serviceOrigin));
    assert.deepEqual([h.sent.length, h.trades.length], [0, 0]);
    assert.deepEqual(h.logs.map(log => log.data.notes), [["SERVICE_ADDRESS 0"]]);
  }
  const h = host({ settings: { serviceOrigin: "" } });
  assert.equal((await h.call({ orders: [order(1)] })).status, "ok", "a cleared address is hosted Ship");
});

test("a backlog of labels comes eight at a time, oldest first", async () => {
  const h = host();
  for (let n = 1; n <= 20; n++) h.service.label(`order:${n}`, 1);
  const seen = [];
  for (let round = 0; round < 3; round++) {
    const { labels } = await h.call({ poll: true });
    assert.ok(labels.length <= 8);
    seen.push(...labels.map(label => label.orderId));
    await h.call({ done: labels.map(label => label.eventId) });
  }
  assert.deepEqual(seen, Array.from({ length: 20 }, (_, index) => `order:${index + 1}`));
});
