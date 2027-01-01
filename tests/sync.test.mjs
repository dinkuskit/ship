import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import plugin from "../dist/plugin.mjs";
import { order, shipHost, text } from "./ship-host.mjs";

// The private sync route (docs/contracts/ship-sync-v1.md) on EmDash's own plugin storage.

const { handler: _handler, ...declared } = plugin.routes.sync;
const eight = () => Array.from({ length: 8 }, (_, index) => order(index + 1));
const at = (orderId, version) => ({ orderId, version });
const refused = (code, status) => error => error.name === "PluginRouteError" && error.code === code && error.status === status && error.message.startsWith(`${code}: `);
const kept = async (h, orderId) => (await h.rows("orders")).find(row => row.orderId === orderId);

test("sync is private, takes POST only and refuses anyone signed in, an Administrator included", async t => {
  assert.deepEqual(declared, { public: false, permission: "plugins:manage", methods: ["POST"] });
  const built = JSON.parse(await readFile(new URL("../dist/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(built.routes.find(route => route.name === "sync"), { name: "sync", methods: ["POST"], public: false, permission: "plugins:manage" });
  const h = await shipHost(t);
  for (const role of [10, 40, 50]) await assert.rejects(h.sync({ orders: [order(1)] }, { user: { id: "u1", email: "staff@example.test", name: "Staff", role, createdAt: "" } }), refused("STORE_ONLY", 403));
  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) await assert.rejects(h.sync({ poll: true }, { request: { url: "", method, headers: {} } }), refused("METHOD_NOT_ALLOWED", 405));
  assert.equal(h.calls, 0, "a refused call reads and sends nothing");
});

test("a malformed or oversized request is refused before anything is read or kept", async t => {
  const h = await shipHost(t);
  for (const input of [null, undefined, [], "orders", { order: [] }, { orders: {} }, { orders: [null] }, { orders: [{ version: 1 }] }, { orders: [order(1, { orderId: " " })] },
    { orders: [order(1, { version: 0 })] }, { orders: [order(1, { version: "1" })] }, { orders: [order(1, { version: 1.5 })] }, { orders: [...eight(), order(9)] },
    { done: "label_1" }, { done: [1] }, { done: ["a/b"] }, { done: Array(9).fill("label_1") }, { poll: 1 }]) {
    await assert.rejects(h.sync(input), refused("BAD_SYNC_REQUEST", 400), text(input));
    assert.equal(h.calls, 0);
  }
});

test("with nothing to carry and no poll asked nothing is read, and a store without keys still takes orders", async t => {
  const h = await shipHost(t, { ready: false }), idle = { status: "ok", taken: [], labels: [], done: [] };
  assert.deepEqual(await h.sync({}), idle);
  assert.deepEqual(await h.sync({ orders: [], done: [], poll: false }), idle);
  assert.equal(h.calls, 0);
  assert.deepEqual(await h.sync({ poll: true }), idle);
  assert.deepEqual(await h.sync({ orders: [order(1)] }), { ...idle, taken: [at("order:1", 1)] });
  assert.deepEqual(h.pb.calls, []);
});

test("a bought label comes back for its exact version until it is acknowledged", async t => {
  const h = await shipHost(t);
  await h.sync({ orders: [order(1, { version: 3 })] });
  await h.buy("order:1", { version: 3 });
  const { labelId, tracking } = await h.label(), bought = [{ eventId: labelId, orderId: "order:1", version: 3, carrier: "USPS", tracking }];
  // The order is corrected afterwards: the label keeps the version it was bought for, so Commerce can refuse it.
  const answer = await h.sync({ orders: [order(1, { version: 4 })] });
  assert.deepEqual([answer.taken, answer.labels], [[at("order:1", 4)], bought]);
  assert.deepEqual((await h.sync({ poll: true })).labels, bought, "an unacknowledged label is the same label each time");
  // Acknowledged twice in one call, together with an id Ship never issued, and again later.
  assert.deepEqual(await h.sync({ done: [labelId, "label_unknown", labelId] }), { status: "ok", taken: [], labels: [], done: [labelId, "label_unknown"] });
  assert.deepEqual((await h.sync({ done: [labelId], poll: true })).labels, []);
  assert.equal((await h.label()).status, "bought");
});

test("repeated, late, concurrent and out-of-order handoffs leave one newest order, and never touch its label", async t => {
  const h = await shipHost(t), corrected = order(1, { version: 2, shipTo: { ...order(1).shipTo, line1: "2 Corrected Way" } });
  await Promise.all([h.sync({ orders: [order(1)] }), h.sync({ orders: [corrected] }), h.sync({ orders: [corrected, order(1)] })]);
  for (const orders of [[order(1)], [order(1)], [corrected, order(1)]]) {
    assert.deepEqual((await h.sync({ orders })).taken, orders.map(({ orderId, version }) => at(orderId, version)), "each sent version is settled, never another one");
    assert.deepEqual((await h.rows("orders")).map(row => [row.version, row.record.shipTo.line1]), [[2, "2 Corrected Way"]]);
  }
  await h.buy("order:1", { version: 2 });
  await h.sync({ orders: [order(1, { version: 3, status: "completed", completed: { at: "2026-12-30T12:00:00.000Z" } })] });
  const row = await kept(h, "order:1");
  assert.deepEqual([row.version, row.status, row.labelId], [3, "completed", (await h.label()).labelId]);
  // The same version again is not written again.
  const { updatedAt } = row;
  await h.sync({ orders: [order(1, { version: 3, status: "completed" })] });
  assert.equal((await kept(h, "order:1")).updatedAt, updatedAt);
});

test("the shopper's email, prices, private fields and digital lines are never kept", async t => {
  const h = await shipHost(t);
  await h.sync({ orders: [order(2, { email: "shopper@example.test", phone: "555-0100", shipTo: { ...order(2).shipTo, phone: "555-0100", email: "shopper@example.test" }, total: { currency: "USD", minor: "2500" }, lines: [
    { catalogItemId: "item_file", name: "Demo Download", quantity: 1, fulfillment: "digital" }, { catalogItemId: "item_demo", name: "Demo Mug", quantity: 1, fulfillment: "physical", unitPrice: { currency: "USD", minor: "2500" } }] })] });
  const saved = await kept(h, "order:2");
  assert.deepEqual(saved.record.lines, [{ name: "Demo Mug", quantity: 1, weightOz: null, options: null }]);
  assert.doesNotMatch(text([saved, h.logs]), /shopper@example|555-0100|2500|Download/);
});

test("an order Ship can never label, or with nothing to mail, is taken for that version and holds up nothing", async t => {
  const h = await shipHost(t);
  const answer = await h.sync({ orders: [order(1, { shipTo: { ...order(1).shipTo, country: "CA" } }), order(2, { lines: [{ name: "Demo Download", quantity: 1, fulfillment: "digital" }] }), order(3)] });
  assert.equal(answer.status, "ok");
  assert.deepEqual(answer.taken.map(entry => entry.orderId).sort(), ["order:1", "order:2", "order:3"]);
  assert.deepEqual((await h.rows("orders")).map(row => row.orderId), ["order:3"]);
  assert.match(text(h.logs), /order:1 v1 shipTo.country/);
  assert.doesNotMatch(text(h.logs), /Example Way|Demo Shopper/);
});

test("when storage fails midway the answer holds what did go through, and the rest is offered again", async t => {
  const h = await shipHost(t), { compareAndSet } = h.storage.orders;
  h.storage.orders.compareAndSet = async (id, ...rest) => { if (id === "order:2") throw new Error("database is locked"); return compareAndSet.call(h.storage.orders, id, ...rest); };
  const answer = await h.sync({ orders: [order(1), order(2), order(3)] });
  assert.deepEqual([answer.status, answer.taken], ["unavailable", [at("order:1", 1)]]);
  h.storage.orders.compareAndSet = compareAndSet;
  assert.equal((await h.sync({ orders: [order(2), order(3)] })).taken.length, 2);
});

test("labels come eight at a time, oldest first, and a manual shipment's label never goes to Commerce", async t => {
  const h = await shipHost(t);
  await h.sync({ orders: eight() });
  await h.sync({ orders: [order(9)] });
  for (let n = 9; n >= 1; n--) await h.practice(`order:${n}`);
  await h.submit("create-manual", { name: "Demo Friend", line1: "3 Hand Rd", city: "Testville", region: "CA", postalCode: "90000", lengthIn: "5", widthIn: "5", heightIn: "5", weightOz: "10" });
  const manual = (await h.rows("orders")).find(row => row.orderId.startsWith("manual:"));
  await h.practice(manual.orderId);
  const first = (await h.sync({ poll: true })).labels;
  assert.equal(first.length, 8);
  await h.sync({ done: first.map(label => label.eventId) });
  const rest = (await h.sync({ poll: true })).labels;
  assert.deepEqual([...first, ...rest].map(label => label.orderId).sort(), Array.from({ length: 9 }, (_, index) => `order:${index + 1}`));
});

test("a poll finds a purchase nobody confirmed and tells Commerce on the next one", async t => {
  const h = await shipHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await h.sync({ orders: [order(1)] });
  h.pb.on.buy = call => { h.pb.sell(call.transactionId, "UGA"); throw new Error("socket closed"); };
  await h.buy("order:1", { service: "GA" });
  await h.sync({ poll: true });
  assert.equal(h.pb.of("find").length, 0, "not while it may still be in flight");
  t.mock.timers.tick(61_000);
  await h.sync({ poll: true });
  assert.equal((await h.sync({ poll: true })).labels[0].eventId, (await h.label()).labelId);
  assert.equal(h.pb.of("buy").length, 1);
});

test("a purchase never found is asked about less and less, then not at all, and is never dropped or bought again", async t => {
  const h = await shipHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await h.sync({ orders: [order(1)] });
  h.pb.on.buy = () => { throw new Error("socket closed"); };
  await h.buy("order:1");
  for (let minutes = 0; minutes < 48 * 60; minutes += 5) { t.mock.timers.tick(300_000); await h.sync({ poll: true }); }
  const asked = h.pb.of("find").length;
  assert.ok(asked >= 5 && asked <= 12, `${asked} lookups`);
  assert.deepEqual([(await h.label()).status, (await h.label()).dueAt, h.pb.of("buy").length], ["unknown", null, 1]);
});

test("a poll asks where due labels are, a few at a time within the sandbox's 30 calls, until they are delivered", async t => {
  const h = await shipHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T00:00:00Z") });
  await h.sync({ orders: eight() });
  for (const { orderId } of eight()) await h.buy(orderId);
  await h.sync({ poll: true });
  assert.equal(h.pb.of("track").length, 0, "not due yet");
  h.pb.on.track = () => Response.json({ status: "Delivered", deliveryDate: "2027-01-09", deliveryTime: "12:00:00", deliveryTimeOffset: "-05:00", scanDetailsList: [] });
  t.mock.timers.tick(7 * 3_600_000);
  const first = await h.sync({ poll: true });
  assert.equal(first.labels.length, 8, "the labels are answered whatever tracking costs");
  for (let times = 0; times < 3; times++) await h.sync({ poll: true });
  assert.ok((await h.rows("labels")).every(row => row.deliveryState === "delivered" && row.delivery.at === "2027-01-09T17:00:00.000Z" && row.dueAt === null));
  assert.equal(h.pb.of("track").length, 8, "each label is asked about once");
  // Pitney Bowes being down is never an error to Commerce.
  await h.sync({ orders: [order(9)] });
  delete h.pb.on.track;
  await h.buy("order:9");
  h.pb.on.track = () => { throw new Error("down"); };
  t.mock.timers.tick(7 * 3_600_000);
  assert.equal((await h.sync({ poll: true })).status, "ok");
});

test("a full call stays inside the sandbox's 30 calls", async t => {
  const h = await shipHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await h.sync({ orders: eight() });
  for (const { orderId } of eight()) await h.buy(orderId);
  const { labels } = await h.sync({ poll: true });
  t.mock.timers.tick(12 * 3_600_000);
  h.kv.rows.clear();
  const answer = await h.sync({ orders: eight().map(entry => ({ ...entry, version: 2 })), done: labels.map(label => label.eventId), poll: true });
  assert.deepEqual([answer.status, answer.taken.length, answer.done.length], ["ok", 8, 8]);
  assert.ok(h.calls <= 30 && h.calls > 18, `${h.calls} calls`);
});
