import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buyLabel, connectedStore, connection, emailsDue, handoffCall, newStoreKey, oldCommerceOrder, order, PLUGIN, readStoreFile, seconds, SHOPPER, sleep, trace, until } from "./harness.mjs";

// The order handoff end to end: EmDash's own dispatch and sandbox on one side, hosted Ship's deployment bundle and
// Durable Object on the other (harness.mjs says what stands in). tests/sync.test.mjs has the route's own rules.

const calls = ship => ship.calls.map(call => `${call.method} ${call.path} ${call.status}`);
const writes = ship => ship.calls.filter(call => call.method === "POST" && call.status === 200).length;
const at = (orderId, version) => ({ orderId, version });

test("only the store's own code reaches hosted Ship: anonymous, Administrator and API-token requests write nothing", async t => {
  const { issuer, ship, store, admin, kept, ...rest } = await connectedStore(t);
  await store.sync({ orders: [order(1)] });
  await buyLabel({ store, ship, ...rest }, admin, "order:1", 1);
  const { labels: [label] } = await store.sync({ poll: true });
  assert.equal(label.orderId, "order:1");
  // Everything a caller could want: an order to write, a bought label to acknowledge, labels to read. A pass is already kept.
  const wanted = { orders: [order(2)], done: [label.eventId], poll: true };

  const editor = await store.signIn("packer@example.test", 40);
  const callers = [
    ["anonymous HTTP", {}, 401, "UNAUTHORIZED"],
    ["anonymous HTTP, unknown API token", { Authorization: "Bearer ec_pat_unknown" }, 401, "INVALID_TOKEN"],
    ["Editor, signed in", editor, 403, "FORBIDDEN"],
    ["API token without admin scope", await store.apiToken(admin, ["content:read"]), 403, "INSUFFICIENT_SCOPE"],
    ["Administrator, signed in", admin, 400, "ROUTE_ERROR"],
    ["Administrator's API token, admin scope", await store.apiToken(admin, ["admin"]), 400, "ROUTE_ERROR"],
  ];
  for (const [who, headers, status, code] of callers) {
    ship.calls.length = issuer.trades.length = 0;
    const answer = await store.http("POST", `/plugins/${PLUGIN}/sync`, wanted, headers);
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code], `${who}: ${JSON.stringify(answer.body)}`);
    // EmDash lets an Administrator into a private route; the route itself then refuses anyone signed in.
    if (code === "ROUTE_ERROR") assert.match(answer.body.error.message, /\bSTORE_ONLY: /);
    assert.equal(ship.calls.length, 0, `${who} reached hosted Ship`);
    assert.equal(issuer.trades.length, 0, `${who} used the store key`);
    assert.equal(await kept("order:2"), null, `${who} wrote an order`);
    trace("1 callers", `${who}: ${status} ${code}${code === "ROUTE_ERROR" ? " (STORE_ONLY)" : ""}, hostedCalls=${ship.calls.length}, passTrades=${issuer.trades.length}, order written=no`);
  }
  assert.deepEqual((await store.sync({ poll: true })).labels, [label], "the label is still waiting: nobody acknowledged it");

  // In-process too, a refusal is EmDash's ROUTE_ERROR with the route's code in the message (docs/contracts/ship-sync-v1.md).
  await assert.rejects(store.sync({ orders: "all" }), /"code":"ROUTE_ERROR".*\bBAD_SYNC_REQUEST: /);

  // The same request from the store's own code, so the refusals above are about the caller and nothing else.
  ship.calls.length = 0;
  assert.deepEqual(await store.sync({ ...wanted, orders: [order(2, { email: SHOPPER })] }), { status: "ok", taken: [at("order:2", 1)], labels: [], done: [label.eventId] });
  assert.deepEqual(calls(ship), ["POST /v1/labels/ack 200", "GET /v1/labels?limit=8 200", "POST /v1/orders 200"]);
  assert.equal((await kept("order:2")).email, null);
  trace("1 callers", `store's own code, nobody signed in: ok, taken=order:2 v1, done=1 label, hostedCalls=${ship.calls.length} (${calls(ship).join(", ")}), email kept=null`);
});

test("a revoked store key stops order writes and acknowledgments once its kept pass is a minute old", async t => {
  const { issuer, ship, store, admin, key, kept, siteId } = await connectedStore(t);
  await store.sync({ orders: [order(1)] });
  await buyLabel({ store, ship, siteId }, admin, "order:1", 1);
  // A fresh pass stamped 35 seconds old: 25 seconds of its minute are left, so the test need not wait it all out.
  await store.connect(admin, null);
  assert.equal((await store.sync({ poll: true })).status, "not_connected");
  const revoked = newStoreKey();
  issuer.keys.set(revoked, siteId);
  issuer.keys.delete(key);
  await store.connect(admin, connection(siteId, revoked));
  issuer.age = 35;
  const { labels: [label] } = await store.sync({ poll: true }), { iat: issued } = JSON.parse(Buffer.from(issuer.trades.at(-1).pass.split(".")[1], "base64url"));
  issuer.age = 0;

  issuer.keys.delete(revoked);
  ship.calls.length = issuer.trades.length = 0;
  assert.equal((await store.sync({ orders: [order(2)] })).status, "ok");
  assert.ok(seconds() - issued < 60, "this machine is too slow to look inside the window");
  assert.equal(issuer.trades.length, 0);
  trace("2 revoked", `key revoked, kept pass ${seconds() - issued}s old: still authorized, as documented (under 60s), passTrades=0`);

  while (seconds() < issued + 60) await sleep(100);
  ship.calls.length = 0;
  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(await store.sync({ orders: [order(3)], done: [label.eventId], poll: true }), { status: "reconnect", taken: [], labels: [], done: [] });
    assert.equal(ship.calls.length, 0);
    assert.deepEqual(issuer.trades.map(trade => trade.pass), Array(attempt).fill(null), "the key is tried again, and refused, each time");
    trace("2 revoked", `try ${attempt}, kept pass ${seconds() - issued}s old: reconnect, key refused, hostedCalls=0, writes=0, acks=0`);
  }
  assert.equal(await kept("order:3"), null);

  // A pass that leaked is worth nothing to Ship either once it expires, five minutes after it was signed.
  const expired = await issuer.sign(siteId, "ship:orders", 301);
  for (const [path, body] of [["/v1/orders", oldCommerceOrder(3)], ["/v1/labels/ack", { eventId: label.eventId }]]) {
    assert.equal((await handoffCall({ ship }, expired, "POST", path, body)).status, 401);
  }
  assert.equal(await kept("order:3"), null);
  trace("2 revoked", "expired pass sent straight to hosted Ship: 401 for the order, 401 for the ack");

  // Connected again, the label nobody could acknowledge is still there.
  const renewed = newStoreKey();
  issuer.keys.set(renewed, siteId);
  await store.connect(admin, connection(siteId, renewed));
  assert.deepEqual((await store.sync({ poll: true })).labels, [label]);
  trace("2 revoked", "connected again: the same label is still waiting, so nothing was acknowledged meanwhile");
});

test("a retry after Ship refuses the kept pass is stopped by the revoked key", async t => {
  const { issuer, ship, store, admin, key, kept, siteId } = await connectedStore(t);
  await store.sync({ orders: [order(1)] });
  const label = await buyLabel({ store, ship, siteId }, admin, "order:1", 1);
  const { labels: [{ eventId }] } = await store.sync({ poll: true });
  // DinkusKit.com drops its signing key and Ship starts afresh, so the kept pass is refused inside its minute.
  await issuer.rotateSigningKey();
  await ship.restart();
  issuer.keys.delete(key);
  ship.calls.length = issuer.trades.length = 0;
  for (const attempt of [1, 2]) {
    assert.deepEqual(await store.sync({ orders: [order(2)], done: [eventId] }), { status: "reconnect", taken: [], labels: [], done: [] });
    assert.deepEqual(calls(ship), ["POST /v1/labels/ack 401"], "the refused pass is dropped and never sent again");
    assert.deepEqual(issuer.trades.map(trade => trade.pass), Array(attempt).fill(null));
    trace("2 retry", `try ${attempt}: hosted answers so far [${calls(ship).join(", ")}], key trades refused=${issuer.trades.filter(trade => !trade.pass).length}, writes=${writes(ship)}, acks=0`);
  }
  assert.equal(await kept("order:2"), null);
  const waiting = await handoffCall({ ship }, await issuer.sign(siteId, "ship:orders"), "GET", "/v1/labels");
  assert.deepEqual(waiting.body.map(event => event.tracking), [label.tracking]);
});

test("a replaced store key is used at once, and the old key's pass is never sent again", async t => {
  const { issuer, ship, store, admin, key, kept, siteId } = await connectedStore(t);
  await store.sync({ orders: [order(1)] });
  const old = issuer.trades.at(-1);
  assert.equal(old.key, key);
  const replacement = newStoreKey();
  issuer.keys.delete(key);
  issuer.keys.set(replacement, siteId);
  await store.connect(admin, connection(siteId, replacement));
  ship.calls.length = issuer.trades.length = 0;
  for (let times = 0; times < 2; times++) assert.deepEqual(await store.sync({ orders: [order(2)] }), { status: "ok", taken: [at("order:2", 1)], labels: [], done: [] });
  assert.equal(ship.calls.length, 4);
  assert.deepEqual(issuer.trades.map(trade => trade.key === replacement), [true], "one trade, with the new key");
  assert.ok(ship.calls.every(call => call.pass === issuer.trades[0].pass && call.pass !== old.pass));
  trace("2 replaced", `new key saved while the old pass was seconds old: passTrades=1 (new key), hosted calls with the old pass=0, with the new pass=${ship.calls.length}`);
  await store.connect(admin, null);
  ship.calls.length = 0;
  assert.equal((await store.sync({ orders: [order(3)] })).status, "not_connected");
  assert.equal(ship.calls.length, 0);
  assert.equal(await kept("order:3"), null);
  trace("2 replaced", "connection cleared: not_connected, hostedCalls=0");
});

test("a store saved by Ship 0.4.0 keeps its connection, orders, labels and waiting emails", async t => {
  const saved = JSON.parse(await readFile(new URL("v0.4.0-store.json", import.meta.url), "utf8"));
  const { ship, store, admin, kept, siteId, data } = await connectedStore(t, saved);
  const object = await ship.store(siteId);
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(async n => Object.values(await kept(`order:${n}`)))), [
    [1, "1 Example Way", "processing", SHOPPER, null], [2, "1 Example Way", "completed", SHOPPER, "sent"], [2, "1 Example Way", "completed", SHOPPER, "pending"],
    [2, "1 Example Way", "completed", SHOPPER, "pending"], [1, "1 Example Way", "processing", SHOPPER, null]]);
  const settings = await object.getSettings();
  assert.deepEqual([settings.shipFrom.line1, settings.replyTo, settings.boxes.map(box => box.name)], ["2 Example Way", "owner@example.test", ["Demo box"]]);
  assert.deepEqual((await object.labelHistory(null, 50)).body.labels.map(label => [label.orderId, label.version, label.status]).sort(), [["order:1", 1, "bought"], ["order:2", 1, "bought"]]);
  const page = await store.press(admin, { type: "page_load" });
  assert.equal(page.status, 200);
  for (const number of [1001, 1002, 1003, 1004, 1005]) assert.ok(JSON.stringify(page.body).includes(`#${number}`), `#${number} is on the Shipments page`);
  trace("3 upgrade", "saved by 0.4.0, read by this version: connection used as saved, 5 orders, 2 labels, 1 box, ship-from, reply-to, 1 sent and 2 waiting emails");

  // The label 0.4.0 bought and never handed over arrives once; the one Commerce acknowledged does not come back.
  const [waiting] = saved.rows.label_events.filter(row => row.acked_at === "NULL").map(row => row.event_id.slice(1, -1));
  const first = await store.sync({ poll: true });
  assert.deepEqual([first.status, first.labels.map(label => [label.eventId, label.orderId, label.version])], ["ok", [[waiting, "order:1", 1]]]);
  assert.deepEqual((await store.sync({ done: [waiting] })).done, [waiting]);
  assert.deepEqual((await store.sync({ poll: true })).labels, []);
  trace("3 upgrade", "label bought under 0.4.0: listed once for order:1 v1, acknowledged, not listed again; the one acknowledged under 0.4.0 stayed so");

  // Orders 2 and 4 are handed over again as sync does, without an email; order 3 is not, so its own email still goes out.
  const again = n => { const { schema: _schema, ...record } = JSON.parse(saved.rows.orders.find(row => row.order_id === `'order:${n}'`).record.slice(1, -1).replaceAll("''", "'")); return record; };
  const corrected = order(5, { version: 2, shipTo: { ...order(5).shipTo, line1: "5 Corrected Way" } });
  assert.deepEqual((await store.sync({ orders: [again(4), again(2), corrected, again(5)] })).taken, [at("order:4", 2), at("order:2", 2), at("order:5", 2), at("order:5", 1)]);
  assert.deepEqual(ship.mail, []);
  await ship.restart(() => emailsDue(data));
  await store.sync({ poll: true });
  await until("the waiting emails", async () => (await Promise.all([3, 4].map(async n => (await kept(`order:${n}`)).mail))).every(state => state !== "pending"));
  assert.deepEqual(await Promise.all([2, 3, 4].map(async n => (await kept(`order:${n}`)).mail)), ["sent", "sent", "no_recipient"]);
  assert.deepEqual(ship.mail.map(mail => mail.to), [SHOPPER]);
  assert.match(ship.mail[0].subject + ship.mail[0].text, /1003/);
  assert.deepEqual(Object.values(await kept("order:5")).slice(0, 2), [2, "5 Corrected Way"]);
  trace("3 upgrade", "waiting emails: order:3 sent once to the shopper; order:4, handed over again by sync, no_recipient; order:2 not sent twice; order:5 moved to v2 and a late v1 changed nothing");

  await ship.stop();
  const now = readStoreFile(data), untouched = rows => rows.filter(row => ["'order:1'", "'order:3'"].includes(row.order_id));
  // Additive upgrades on 0.4.0's schema: purchases, labels, and tracking_work gain columns, plus the new sidecar tables.
  const purchases = sql => /^CREATE TABLE purchases /.test(sql), replaced = sql => /^CREATE TABLE replaced_purchases /.test(sql);
  const labels = sql => /^CREATE TABLE labels /.test(sql), trackingWork = sql => /^CREATE TABLE tracking_work /.test(sql);
  const labelTxn = sql => /^CREATE TABLE label_transactions /.test(sql), labelConflicts = sql => /^CREATE TABLE label_tracking_conflicts /.test(sql);
  const changed = sql => purchases(sql) || replaced(sql) || labels(sql) || trackingWork(sql) || labelTxn(sql) || labelConflicts(sql);
  assert.deepEqual(now.schema.filter(sql => !changed(sql)), saved.schema.filter(sql => !purchases(sql) && !labels(sql) && !trackingWork(sql)), "no other table, index or trigger was added, changed or dropped");
  assert.equal(now.schema.filter(replaced).length, 1);
  assert.equal(now.schema.filter(labelTxn).length, 1);
  assert.equal(now.schema.filter(labelConflicts).length, 1);
  assert.equal(now.schema.find(purchases), saved.schema.find(purchases).replace(/\)$/, ", retry_unverified INTEGER, lookup_attempts INTEGER NOT NULL DEFAULT 0, next_lookup_at INTEGER)"));
  assert.equal(now.schema.find(labels), saved.schema.find(labels).replace(/\)$/, ", transaction_id TEXT, tracking_rev INTEGER NOT NULL DEFAULT 0, purchased_at INTEGER)"));
  assert.equal(now.schema.find(trackingWork), saved.schema.find(trackingWork).replace(/\)$/, ", tracking_rev INTEGER NOT NULL DEFAULT 0)"));
  assert.deepEqual(now.rows.replaced_purchases, []);
  assert.deepEqual(now.rows.label_transactions, []);
  assert.deepEqual(now.rows.label_tracking_conflicts, []);
  delete now.rows.replaced_purchases;
  delete now.rows.label_transactions;
  delete now.rows.label_tracking_conflicts;
  assert.deepEqual(now.rows.store_meta.filter(row => row.key === "'site_id'"), [{ key: "'site_id'", value: `'${siteId}'` }]);
  now.rows.store_meta = now.rows.store_meta.filter(row => row.key !== "'site_id'");
  assert.deepEqual(now.rows.labels, saved.rows.labels.map(row => ({ ...row, transaction_id: "NULL", tracking_rev: "0", purchased_at: "NULL" })));
  assert.deepEqual(now.rows.boxes, saved.rows.boxes);
  assert.deepEqual(untouched(now.rows.orders), untouched(saved.rows.orders));
  assert.deepEqual(Object.entries(now.rows).map(([name, rows]) => [name, rows.length]), Object.entries(saved.rows).map(([name, rows]) => [name, rows.length]));
  trace("3 upgrade", `on disk afterwards: ${saved.schema.length - 1} tables, indexes and triggers identical, 3 columns added to purchases and an empty replaced_purchases table, labels and boxes identical, no row lost or added in any table`);
});

/** Commerce's side of the contract (docs/contracts/ship-sync-v1.md): a label completes only the exact version it was bought for. */
function commerce(first) {
  let current = first;
  return {
    get order() { return current; },
    correct(line1) { current = { ...current, version: current.version + 1, shipTo: { ...current.shipTo, line1 } }; },
    settle(labels) {
      const completed = [];
      for (const label of labels) {
        if (current.status !== "processing" || label.orderId !== current.orderId || label.version !== current.version) continue;
        current = { ...current, version: current.version + 1, status: "completed", completed: { at: new Date().toISOString(), carrier: label.carrier, tracking: label.tracking } };
        completed.push(label.eventId);
      }
      return { completed, done: labels.map(label => label.eventId) };
    },
  };
}

test("labels settle by exact version, late and repeated handoffs change nothing, and Ship emails nobody", async t => {
  const { issuer, ship, store, admin, kept, siteId } = await connectedStore(t), shop = commerce(order(1, { email: SHOPPER })), staff = { store, ship, siteId };
  assert.deepEqual((await store.sync({ orders: [shop.order] })).taken, [at("order:1", 1)]);
  const stale = await buyLabel(staff, admin, "order:1", 1), late = shop.order;
  shop.correct("9 Corrected Way");
  const second = await store.sync({ orders: [shop.order] });
  assert.deepEqual([second.taken, second.labels.map(label => [label.version, label.tracking])], [[at("order:1", 2)], [[1, stale.tracking]]]);
  const refused = shop.settle(second.labels);
  assert.deepEqual([refused.completed, shop.order.status, shop.order.version], [[], "processing", 2]);
  trace("4 versions", "label bought for v1, order corrected to v2: the label arrives as v1 and completes nothing");

  // Version 1 turns up late, twice at once.
  for (const answer of await Promise.all([store.sync({ orders: [late] }), store.sync({ orders: [late] })])) assert.deepEqual([answer.status, answer.taken], ["ok", [at("order:1", 1)]]);
  assert.deepEqual(Object.values(await kept("order:1")).slice(0, 2), [2, "9 Corrected Way"]);
  trace("4 versions", "late v1 sent twice: Ship still holds v2 and its corrected address");
  for (let times = 0; times < 2; times++) assert.deepEqual(await store.sync({ done: refused.done }), { status: "ok", taken: [], labels: [], done: refused.done });
  assert.deepEqual((await store.sync({ poll: true })).labels, []);

  // Staff cancel the old label and make one for version 2. The first answer that lists it is lost.
  await store.press(admin, { type: "block_action", action_id: `cancel:${encodeURIComponent("order:1")}`, value: stale.labelId });
  const right = await buyLabel(staff, admin, "order:1", 2);
  const lost = await store.sync({ poll: true }), repeated = await store.sync({ poll: true });
  assert.deepEqual(repeated, lost);
  assert.deepEqual(repeated.labels.map(label => [label.version, label.tracking]), [[2, right.tracking]]);
  const settled = shop.settle(repeated.labels);
  assert.deepEqual([settled.completed, shop.order.status, shop.order.version, shop.order.completed.tracking], [settled.done, "completed", 3, right.tracking]);
  assert.deepEqual(shop.settle(lost.labels).completed, [], "the same label never completes twice");
  trace("4 versions", "label bought for v2: listed twice with one event id, completes v2 once, order now v3 Completed");

  // Completed goes back to Ship with the acknowledgment, again and again.
  const answers = [];
  for (let times = 0; times < 3; times++) answers.push(await store.sync({ orders: [shop.order], done: settled.done }));
  for (const answer of answers) assert.deepEqual(answer, { status: "ok", taken: [at("order:1", 3)], labels: [], done: settled.done });
  assert.deepEqual(await kept("order:1"), { version: 3, line1: "9 Corrected Way", status: "completed", email: null, mail: "no_recipient" });
  assert.deepEqual((await (await ship.store(siteId)).orderSummary("order:1")).labels.map(label => [label.version, label.status]).sort(), [[1, "cancelled"], [2, "bought"]]);
  trace("4 replay", "v3 and its acknowledgment sent 3 times: 3 identical answers, one order at v3, one live label, nothing left to list");

  // An older Commerce that sends an email still gets one from Ship, so the silence above is not a dead mailbox.
  const control = oldCommerceOrder(2, { test: false, status: "completed", completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-2" } });
  assert.equal((await handoffCall({ ship }, await issuer.sign(siteId, "ship:orders"), "POST", "/v1/orders", control)).status, 200);
  await until("the older Commerce's email", () => ship.mail.length > 0);
  assert.deepEqual(ship.mail.map(mail => [mail.to, /1002/.test(mail.subject + mail.text)]), [[SHOPPER, true]]);
  trace("4 email", "Commerce gave sync the shopper's email: Ship kept null, state no_recipient, emails sent=0; control order from an older Commerce: 1 email");
});

test("a Registry install has no Ship address to set: EmDash refuses it, and orders go to hosted Ship as before", async t => {
  const { ship, store, admin } = await connectedStore(t);
  const refused = await store.saveSettings(admin, { serviceOrigin: "https://ship.shop.example.test" });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /Unknown setting/);
  assert.equal((await store.sync({ orders: [order(1)] })).status, "ok");
  assert.deepEqual(calls(ship), ["GET /v1/labels?limit=8 200", "POST /v1/orders 200"]);
});
