import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import test from "node:test";
import { z } from "zod";
import plugin from "../.tmp/registry-bundle/extracted/backend.js";
import manifest from "../.tmp/registry-bundle/extracted/manifest.json" with { type: "json" };
import { withBridgeBudget } from "./bridge-budget.mjs";
import { shipmentHash, signer } from "./mcp-approval.mjs";
import { KEYS, order, refusal, shipHost, text } from "./ship-host.mjs";

const tools = manifest.mcp.tools;
const names = ["ship_shipments_list", "ship_shipment_show", "ship_quote_rates", "ship_prepare_label_preview", "ship_buy_label"];
const [list, show, rates, preview, buy] = names.map(name => tools.find(tool => tool.name === name));
const admin = { role: 50, id: "owner" }, editor = { role: 40, id: "packer" };
const denied = { status: 403, code: "FORBIDDEN", message: "FORBIDDEN: Not authorized" };
const expired = { ...denied, message: "FORBIDDEN: Approval expired; review and reapprove." };
const conflict = { status: 409, code: "COMMAND_CONFLICT" };
const orderId = "order:1";

async function fixture(t) {
  const h = await shipHost(t);
  await h.sync({ orders: [order(1)] });
  h.kv.rows.clear();
  const calls = {};
  const call = (tool, input, user = admin) => withBridgeBudget(h.ctx, { label: tool.name }, async (ctx, meter) => {
    try {
      // Invoke directly, bypassing schema parsing, as a private route caller could.
      const answer = await plugin.routes[tool.route].handler({ input, user }, ctx);
      assert.deepEqual(z.fromJSONSchema(tool.outputSchema).parse(answer), answer);
      assert.deepEqual(z.fromJSONSchema(tool.inputSchema).parse(input), input);
      return answer;
    } finally {
      calls[tool.name] = Math.max(calls[tool.name] ?? 0, meter.calls);
      if (tool !== buy) assert.ok(meter.names.every(name => /\.(get|getMany|getVersioned|query|fetch)$/.test(name)), text(meter.names));
    }
  });
  const { boxId } = (await h.rows("config"))[0].boxes[0];
  const parcel = { orderId, version: 1, weightOz: 28, boxId };
  const prepare = () => call(preview, { ...parcel, service: "PM" }, editor);
  const human = signer();
  const provision = () => h.settings.set("label_approval_key", human.key);
  const approve = (proposal, changes) => human.approve(proposal, admin.id, changes);
  return { ...h, parcel, call, prepare, approve, provision, calls };
}

test("Registry discovery: five private JSON POST routes and schemas; only the purchase is destructive", async () => {
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...names].sort());
  assert.equal(plugin.mcp, undefined);
  for (const tool of tools) {
    const { handler, ...route } = plugin.routes[tool.route];
    assert.equal(typeof handler, "function");
    assert.deepEqual(route, { public: false, methods: ["POST"], permission: tool === buy ? "plugins:manage" : "content:edit_any" });
    assert.equal(tool.destructive, tool === buy);
    assert.equal(tool.permission, route.permission);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema.additionalProperties, false);
  }
  assert.ok((await stat(new URL("../.tmp/registry-bundle/extracted/backend.js", import.meta.url))).size < 120 * 1024);
});

test("READ and SUGGEST project only the allowed fields, never cache a token, write or spend", async t => {
  const h = await fixture(t);
  const summary = { orderId, version: 1, status: "processing", test: true, labelStatus: null, trackingStatus: null };
  assert.deepEqual(await h.call(list, {}, editor), { shipments: [summary], nextCursor: null });
  assert.deepEqual(await h.call(show, { orderId }), { ...summary, boxes: [{ boxId: h.parcel.boxId, lengthIn: 8, widthIn: 6, heightIn: 4 }] });
  const prices = await h.call(rates, h.parcel, editor);
  assert.deepEqual(prices.rates, [["GA", 615], ["PM", 935], ["EM", 3140]].map(([service, priceCents]) => ({ carrier: "USPS", service, currency: "USD", priceCents })));
  const draft = await h.prepare();
  assert.deepEqual(draft.destination, { name: "Demo Shopper", company: null, lines: ["1 Example Way"], city: "Testville", state: "CA", zip: "90000", country: "US" });
  assert.equal(draft.approved, false);
  assert.deepEqual(draft.proposal, { ...h.parcel, ...prices.rates[1], shipmentHash: shipmentHash(draft), expectedRevision: (await h.storage.orders.getVersioned(orderId)).revision });
  assert.doesNotMatch(text(draft), /Warehouse|Demo Shop"|demo-key|demo-secret|demo-token|9000000001|Demo Mug|approval/);
  assert.equal(h.kv.rows.size, 0);
  assert.equal(h.pb.of("rates").length, 6);
  assert.ok(h.pb.calls.every(c => ["rates", "oauth"].includes(c.kind) && !c.body?.documents));
  assert.deepEqual(await h.rows("labels"), []);
  assert.deepEqual(h.logs, []);
  t.diagnostic(text(h.calls));
});

test("READ reports only saved tracking state, not scan notes, recipient, provider data, tracking or print credentials", async t => {
  const h = await fixture(t);
  await h.buy(orderId);
  const row = await h.label();
  await h.storage.labels.put(row.labelId, { ...row, delivery: { state: "delivered", note: KEYS.apiSecret }, deliveryState: "delivered" });
  h.pb.calls.length = 0;
  const page = await h.call(list, {}), one = await h.call(show, { orderId }, editor);
  assert.deepEqual([one.labelStatus, one.trackingStatus], ["bought", "delivered"]);
  assert.equal(page.shipments[0].trackingStatus, "delivered");
  for (const value of [row.account, row.tracking, row.pdfUrl, row.shipmentId, row.labelId, ...Object.values(KEYS), "Demo Shopper", "Example Way", "Demo Mug"]) {
    assert.ok(!text([page, one]).includes(value));
  }
  assert.equal(h.pb.calls.length, 0);
});

test("every handler denies unbound and lower roles, unknown input and attempted dispatch to another operation", async t => {
  const h = await fixture(t);
  for (const tool of tools) {
    for (const user of [null, { id: "", role: 50 }, { id: "staff", role: 30 }, { id: "staff", role: 60 }]) await assert.rejects(h.call(tool, {}, user), denied);
    const args = tool === list ? {} : tool === show ? { orderId } : tool === rates ? h.parcel : { ...h.parcel, service: "PM" };
    await assert.rejects(h.call(tool, { ...args, action: "buy" }), { status: tool === buy ? 403 : 400 });
  }
  for (const weightOz of [-1, 0, 1.01, 1121, "1"]) await assert.rejects(h.call(rates, { ...h.parcel, weightOz }), { status: 400 });
  await assert.rejects(h.call(preview, { ...h.parcel, service: "constructor" }), { status: 400 });
  assert.equal(h.pb.calls.length, 0);
});

test("real orders explain the sandbox restriction before looking up a box or contacting the carrier", async t => {
  const h = await fixture(t);
  await h.sync({ orders: [order(1, { test: false, version: 2 })] });
  await assert.rejects(h.call(rates, { orderId, version: 2, boxId: "parcel", weightOz: 28 }, editor), {
    status: 422, code: "LIVE_POSTAGE", message: "LIVE_POSTAGE: Live postage is unavailable. Use a TEST order or a manual shipment for sandbox rates and labels.",
  });
  assert.equal(h.pb.calls.length, 0);
});

test("a missing ship-from address directs users to Shipping settings", async t => {
  const h = await fixture(t);
  const config = await h.storage.config.get("shipping");
  await h.storage.config.put("shipping", { ...config, shipFrom: null });
  const problem = { status: 409, code: "NO_SHIP_FROM", message: "NO_SHIP_FROM: Ask an Administrator to save a valid U.S. ship-from address in Shipping settings." };
  await assert.rejects(h.call(rates, h.parcel, editor), problem);
  await assert.rejects(h.prepare(), problem);
  assert.equal(h.pb.calls.length, 0);
});

test("missing or invalid carrier settings give the same connection remedy without exposing keys", async t => {
  const h = await fixture(t);
  await h.provision();
  const input = h.approve((await h.prepare()).proposal);
  h.pb.calls.length = 0;
  await h.settings.delete("pitney_keys");
  const problem = { status: 409, code: "NOT_CONNECTED", message: "NOT_CONNECTED: Ask an Administrator to connect Pitney Bowes in Shipping settings." };
  await assert.rejects(h.call(rates, h.parcel, editor), problem);
  await assert.rejects(h.call(buy, input), problem);
  await h.settings.set("pitney_keys", text(KEYS));
  await assert.rejects(h.prepare(), problem);
  assert.equal(h.pb.calls.length, 0);
  assert.deepEqual(await h.rows("labels"), []);
});

test("package, address and completed-order refusals are distinct and omit customer details", async t => {
  const h = await fixture(t);
  await assert.rejects(h.call(rates, { ...h.parcel, boxId: "missing" }), { status: 422, code: "INPUT", message: /available box/ });
  await h.sync({ orders: [order(1, { shipTo: { ...order(1).shipTo, postalCode: "invalid" } })] });
  await assert.rejects(h.prepare(), { status: 422, code: "ADDRESS_PROBLEM", message: "ADDRESS_PROBLEM: Check the destination in Shipments. A supported U.S. address is required." });
  await h.sync({ orders: [order(1, { status: "completed" })] });
  await assert.rejects(h.prepare(), { status: 409, code: "ALREADY_COMPLETED", message: /processing shipment/ });
  assert.equal(h.pb.calls.length, 0);
});

test("unexpected carrier and storage exceptions stay sanitized even if they claim a known domain code", async t => {
  const h = await fixture(t);
  const fail = () => { throw Object.assign(new Error(`internal failure: ${text(KEYS)}`), { name: "ShipError", code: "LIVE_POSTAGE" }); };
  const unavailable = { status: 503, code: "UNAVAILABLE", message: "UNAVAILABLE: Check shipment and shipping settings." };
  h.pb.on.rates = fail;
  await assert.rejects(h.call(rates, h.parcel), unavailable);
  assert.equal(h.pb.of("rates").length, 3);
  h.pb.calls.length = 0;
  t.mock.method(h.storage.orders, "getVersioned", fail);
  await assert.rejects(h.prepare(), unavailable);
  assert.deepEqual(h.logs, []);
  assert.equal(h.pb.calls.length, 0);
});

test("carrier refusals and failures cannot echo provider text or credentials", async t => {
  const h = await fixture(t);
  h.pb.on.rates = () => refusal(400, text(KEYS));
  assert.deepEqual(await h.call(rates, h.parcel), { rates: [] });
  await assert.rejects(h.prepare(), conflict);
  h.pb.on.rates = () => refusal(401, text(KEYS));
  await assert.rejects(h.call(rates, h.parcel), { status: 503, message: "UNAVAILABLE: Check shipment and shipping settings." });
  assert.equal(h.logs.length, 0);
  assert.equal(h.pb.of("buy").length, 0);
});

test("only a verified Administrator gets expiry guidance; signature covers principal, site, full preview, expiry and key", async t => {
  const h = await fixture(t);
  const { proposal } = await h.prepare();
  const now = 1_800_000_000;
  t.mock.method(Date, "now", () => now * 1000);
  const valid = h.approve(proposal), old = h.approve(proposal, { issuedAt: now - 120, expires: now });
  h.pb.calls.length = 0;
  await assert.rejects(h.call(buy, old), denied);
  await h.settings.set("label_approval_key", "04".repeat(65));
  await assert.rejects(h.call(buy, old), denied);
  await h.provision();
  await assert.rejects(h.call(buy, old), expired);
  await assert.rejects(h.call(buy, { ...old, approval: "00".repeat(64) }), denied);
  await assert.rejects(h.call(buy, old, editor), denied);
  await assert.rejects(h.call(buy, valid, { ...admin, role: 40 }), denied);
  await assert.rejects(h.call(buy, old, { ...admin, id: "different" }), denied);
  await assert.rejects(h.call(buy, h.approve(proposal, { expires: now + 301 })), denied);
  await assert.rejects(h.call(buy, h.approve(proposal, { issuedAt: now + 1 })), denied);
  for (const [field, value] of Object.entries({ orderId: "order:2", version: 2, service: "EM", carrier: "UPS", currency: "EUR", boxId: "other", weightOz: 30,
    shipmentHash: "cd".repeat(32), priceCents: 937, expectedRevision: "other", expires: now + 1, idempotencyKey: "00".repeat(16) })) {
    await assert.rejects(h.call(buy, { ...valid, [field]: value }), denied);
  }
  h.ctx.site.url += "/other";
  await assert.rejects(h.call(buy, valid), denied);
  assert.deepEqual(await h.rows("labels"), []);
  assert.equal(h.pb.calls.length, 0);
});

test("ADMIN requotes the selected service and refuses changed price, address, origin or stale revision", async t => {
  const h = await fixture(t);
  await h.provision();
  const { proposal } = await h.prepare(), input = h.approve(proposal);
  await assert.rejects(h.call(buy, h.approve(proposal, { shipmentHash: "ac".repeat(32) })), conflict);
  h.pb.on.rates = () => Response.json({ rates: [{ serviceId: "PM", carrier: "USPS", totalCarrierCharge: 9.36 }] });
  await assert.rejects(h.call(buy, input), conflict);
  delete h.pb.on.rates;
  const config = await h.storage.config.get("shipping");
  await h.storage.config.put("shipping", { ...config, shipFrom: { ...config.shipFrom, line1: "4 Elsewhere" } });
  await assert.rejects(h.call(buy, input), conflict);
  await h.storage.config.put("shipping", config);
  await h.sync({ orders: [order(1, { shipTo: { ...order(1).shipTo, line1: "2 New Address" } })] });
  await assert.rejects(h.call(buy, input), conflict);
  await assert.rejects(h.call(buy, h.approve(proposal, { expectedRevision: (await h.storage.orders.getVersioned(orderId)).revision })), conflict);
  assert.deepEqual(await h.rows("labels"), []);
  assert.equal(h.pb.of("buy").length, 0);
});

test("ADMIN loses a real order CAS after the price check even at the same Commerce version", async t => {
  const h = await fixture(t);
  await h.provision();
  const { proposal } = await h.prepare();
  h.pb.on.rates = async () => {
    await h.sync({ orders: [order(1, { number: 2001 })] });
    return Response.json({ rates: [{ totalCarrierCharge: 9.35 }] });
  };
  await assert.rejects(h.call(buy, h.approve(proposal)), conflict);
  assert.equal((await h.storage.orders.get(orderId)).record.number, 2001);
  assert.deepEqual(await h.rows("labels"), []);
  assert.equal(h.pb.of("buy").length, 0);
});

test("ADMIN: concurrent approvals, a retry after cancellation and idempotency key reuse buy only one label", async t => {
  const h = await fixture(t);
  await h.provision();
  const { proposal } = await h.prepare(), input = h.approve(proposal);
  const attempts = await Promise.allSettled([h.call(buy, input), h.call(buy, input)]);
  for (const attempt of attempts) if (attempt.status === "rejected") assert.equal(attempt.reason.status, 409);
  const result = attempts.find(attempt => attempt.status === "fulfilled").value;
  assert.deepEqual(result, { orderId, labelId: (await h.label()).labelId, status: "bought", carrier: "USPS", service: "PM", currency: "USD", priceCents: 935 });
  assert.equal(h.pb.of("buy").length, 1);
  assert.equal(h.pb.of("buy")[0].transactionId, result.labelId);
  assert.equal((await h.rows("labels")).length, 1);
  await h.press("cancel:order%3A1", result.labelId);
  assert.equal((await h.label()).status, "cancelled");
  h.kv.rows.clear();
  const count = h.pb.calls.length;
  assert.deepEqual(await h.call(buy, input), result);
  await assert.rejects(h.call(buy, h.approve(proposal, { priceCents: 500 })), conflict);
  assert.equal(h.pb.calls.length, count);
  assert.equal((await h.label()).status, "cancelled");
  t.diagnostic(text(h.calls));
});

test("a lost reply stays unconfirmed; retries never buy again and read the receipt after normal reconciliation", async t => {
  const h = await fixture(t);
  await h.provision();
  const input = h.approve((await h.prepare()).proposal);
  h.pb.on.buy = ({ transactionId }) => { h.pb.sell(transactionId, "PM"); throw new Error(text(KEYS)); };
  await assert.rejects(h.call(buy, input), { status: 503, message: "UNAVAILABLE: Check label status in Shipments before retrying." });
  await assert.rejects(h.call(buy, input), conflict);
  assert.equal((await h.label()).status, "unknown");
  await h.press("check:order%3A1");
  assert.equal((await h.call(buy, input)).status, "bought");
  assert.equal(h.pb.of("buy").length, 1);
});

test("READ pages are bounded, skip non-identifiers and do not repair stale claims", async t => {
  const h = await fixture(t);
  await h.storage.orders.updateIf(orderId, { where: {}, set: { openLabel: "yes" } });
  const before = await h.storage.orders.getVersioned(orderId);
  for (let n = 2; n <= 51; n += 8) {
    await h.sync({ orders: Array.from({ length: Math.min(8, 52 - n) }, (_, i) => order(n + i)) });
  }
  const first = await h.call(list, {}, editor);
  assert.equal(first.shipments.length, 50);
  const second = await h.call(list, { cursor: first.nextCursor }, editor);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.shipments, ...second.shipments].map(row => row.orderId)).size, 51);
  await h.call(show, { orderId }, editor);
  assert.deepEqual(await h.storage.orders.getVersioned(orderId), before);
  const email = "shopper@example.test";
  await h.sync({ orders: [order(52, { orderId: email })] });
  await assert.rejects(h.call(show, { orderId: email }), { status: 400 });
  assert.ok(!text(await h.call(list, {})).includes(email));
});

test("an approval that expires while re-quoting never reaches the purchase endpoint", async t => {
  const h = await fixture(t);
  await h.provision();
  const { proposal } = await h.prepare();
  let now = 1_800_000_000;
  t.mock.method(Date, "now", () => now * 1000);
  const input = h.approve(proposal, { expires: now + 1 });
  h.pb.on.rates = () => {
    now += 1;
    return Response.json({ rates: [{ serviceId: "PM", carrier: "USPS", totalCarrierCharge: 9.35 }] });
  };
  await assert.rejects(h.call(buy, input), expired);
  assert.equal(h.pb.of("buy").length, 0);
  assert.deepEqual(await h.rows("labels"), []);
});
