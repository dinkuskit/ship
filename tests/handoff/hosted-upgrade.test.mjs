import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dinkusKit, emailsDue, handoffCall, hostedShip, kept as keptOrder, oldCommerceOrder, order, readStoreFile, restoreStore, SHOPPER, trace, until } from "./harness.mjs";

// Stores on plugin 0.5.0 and older keep their orders and labels at hosted Ship. Its deployment bundle must go on
// reading what an older version saved (harness.mjs says what stands in).

test("a store saved by Ship 0.4.0 keeps its orders, labels and waiting emails", async t => {
  const saved = JSON.parse(await readFile(new URL("v0.4.0-store.json", import.meta.url), "utf8"));
  const { siteId } = saved, dir = mkdtempSync(join(tmpdir(), "ship-upgrade-")), data = join(dir, "ship"), issuer = await dinkusKit();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await restoreStore(data, issuer, saved);
  const ship = await hostedShip({ issuer, dir: data });
  t.after(() => ship.stop());
  const kept = orderId => keptOrder(ship, siteId, orderId);
  /** What an older plugin's sync route sends. */
  const call = async (method, path, body, scope = "ship:orders") => {
    const answer = await handoffCall({ ship }, await issuer.sign(siteId, scope), method, path, body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const waitingLabels = () => call("GET", "/v1/labels?limit=8");
  const object = await ship.store(siteId);
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(async n => Object.values(await kept(`order:${n}`)))), [
    [1, "1 Example Way", "processing", SHOPPER, null], [2, "1 Example Way", "completed", SHOPPER, "sent"], [2, "1 Example Way", "completed", SHOPPER, "pending"],
    [2, "1 Example Way", "completed", SHOPPER, "pending"], [1, "1 Example Way", "processing", SHOPPER, null]]);
  const settings = await object.getSettings();
  assert.deepEqual([settings.shipFrom.line1, settings.replyTo, settings.boxes.map(box => box.name)], ["2 Example Way", "owner@example.test", ["Demo box"]]);
  assert.deepEqual((await object.labelHistory(null, 50)).body.labels.map(label => [label.orderId, label.version, label.status]).sort(), [["order:1", 1, "bought"], ["order:2", 1, "bought"]]);
  const { orders } = await call("GET", "/v1/admin/orders", undefined, "ship:admin");
  assert.deepEqual(orders.map(listed => listed.number).sort(), [1001, 1002, 1003, 1004, 1005]);
  trace("3 upgrade", "saved by 0.4.0, read by this version: 5 orders, 2 labels, 1 box, ship-from, reply-to, 1 sent and 2 waiting emails");

  // The label 0.4.0 bought and never handed over arrives once; the one Commerce acknowledged does not come back.
  const [waiting] = saved.rows.label_events.filter(row => row.acked_at === "NULL").map(row => row.event_id.slice(1, -1));
  assert.deepEqual((await waitingLabels()).map(label => [label.eventId, label.orderId, label.version]), [[waiting, "order:1", 1]]);
  await call("POST", "/v1/labels/ack", { eventId: waiting });
  assert.deepEqual(await waitingLabels(), []);
  trace("3 upgrade", "label bought under 0.4.0: listed once for order:1 v1, acknowledged, not listed again; the one acknowledged under 0.4.0 stayed so");

  // Orders 2 and 4 are handed over again as the plugin does, without an email; order 3 is not, so its own email still goes out.
  const again = n => ({ schema: "dinkuskit.commerce.ship-order/v1", ...JSON.parse(saved.rows.orders.find(row => row.order_id === `'order:${n}'`).record.slice(1, -1).replaceAll("''", "'")), email: null });
  const corrected = { ...oldCommerceOrder(5), email: null, version: 2, shipTo: { ...order(5).shipTo, line1: "5 Corrected Way" } };
  for (const record of [again(4), again(2), corrected, again(5)]) await call("POST", "/v1/orders", record);
  assert.deepEqual(ship.mail, []);
  await ship.restart(() => emailsDue(data));
  await waitingLabels();
  await until("the waiting emails", async () => (await Promise.all([3, 4].map(async n => (await kept(`order:${n}`)).mail))).every(state => state !== "pending"));
  assert.deepEqual(await Promise.all([2, 3, 4].map(async n => (await kept(`order:${n}`)).mail)), ["sent", "sent", "no_recipient"]);
  assert.deepEqual(ship.mail.map(mail => mail.to), [SHOPPER]);
  assert.match(ship.mail[0].subject + ship.mail[0].text, /1003/);
  assert.deepEqual(Object.values(await kept("order:5")).slice(0, 2), [2, "5 Corrected Way"]);
  trace("3 upgrade", "waiting emails: order:3 sent once to the shopper; order:4, handed over again, no_recipient; order:2 not sent twice; order:5 moved to v2 and a late v1 changed nothing");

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
