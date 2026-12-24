import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "jsonc-parser";
import descriptor from "../../dist/index.mjs";
import { buyLabel, connection, dinkusKit, emdashStore, handoffCall, hostedShip, newStoreKey, order, queueDueLabelPdf, readLabelPdfState, readStoreFile, setUpShipping, sleep, trace, until } from "./harness.mjs";

// A store with its own Ship, as docs/self-hosting.md sets it up: this package mounted under its Registry id with the
// store's own Ship among its hosts, and the service bundle running on the vars of service/wrangler.self-host.jsonc.
// harness.mjs says what stands in.

const OWN = "https://ship.shop.example.test";
const config = parse(readFileSync(new URL("../../service/wrangler.self-host.jsonc", import.meta.url), "utf8"));
/** The mount in docs/self-hosting.md. */
const mount = {
  ...descriptor,
  id: "r_ehdlg5cxkb3ffqvr",
  allowedHosts: ["dinkuskit.com", new URL(OWN).hostname],
  settingsSchema: { ...descriptor.settingsSchema, serviceOrigin: { type: "url", label: "Ship service address", default: OWN } },
};

async function selfHosted(t, serves = siteId => siteId) {
  const siteId = `site_own_${randomBytes(4).toString("hex")}`, dir = mkdtempSync(join(tmpdir(), "ship-self-host-")), issuer = await dinkusKit();
  const undo = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  const shipDir = join(dir, "ship");
  const vars = { ...config.vars, SHIP_STORE_IDS: serves(siteId), SHIP_SESSION_SECRET: randomBytes(32).toString("hex") };
  const ship = await hostedShip({ issuer, dir: shipDir, vars });
  undo.push(() => ship.stop());
  const store = await emdashStore({ issuer, ship, dir, mount, shipAt: OWN });
  undo.push(() => store.stop());
  const admin = await store.signIn("owner@example.test", 50), key = newStoreKey();
  issuer.keys.set(key, siteId);
  await store.connect(admin, connection(siteId, key));
  return { issuer, ship, store, admin, key, siteId, shipDir, vars };
}

test("a mounted store runs the whole label journey on its own Ship, and hosted Ship is never called", async t => {
  const { issuer, ship, store, admin, key, siteId } = await selfHosted(t);
  // The settings form shows the default but does not save it: until it is saved the plugin would call hosted Ship,
  // and the mount's hosts stop that inside the sandbox.
  assert.equal((await store.sync({ orders: [order(1)] })).status, "unavailable");
  assert.equal(ship.calls.length, 0);
  trace("self-host", "address not saved: sync unavailable, no Ship called");

  assert.equal((await store.saveSettings(admin, { serviceOrigin: OWN })).status, 200);
  await setUpShipping({ issuer, ship, siteId });
  assert.deepEqual(await store.sync({ orders: [order(1)] }), { status: "ok", taken: [{ orderId: "order:1", version: 1 }], labels: [], done: [] });

  const list = await store.press(admin, { type: "page_load" });
  assert.equal(list.status, 200);
  assert.match(JSON.stringify(list.body), /#1001/);
  const label = await buyLabel({ store, ship, siteId }, admin, "order:1", 1);
  const page = JSON.stringify((await store.press(admin, { type: "block_action", action_id: "open", value: "order:1" })).body);
  assert.doesNotMatch(`${JSON.stringify(list.body)}${page}`, /ship\.dinkuskit\.com/);
  const [print] = /https:\/\/[^"]+\/print\/[^"]+/.exec(page) ?? [];
  assert.equal(new URL(print).origin, OWN);
  assert.equal((await ship.fetch(print)).headers.get("content-type"), "application/pdf");

  const { labels: [sent] } = await store.sync({ poll: true });
  assert.deepEqual([sent.orderId, sent.version, sent.tracking], ["order:1", 1, label.tracking]);
  assert.deepEqual((await store.sync({ done: [sent.eventId] })).done, [sent.eventId]);
  assert.ok(ship.calls.every(call => call.pass !== key), "the store key never goes to Ship");
  assert.ok(!store.outside.includes("https://ship.dinkuskit.com"));
  trace("self-host", "address saved: order taken, practice label bought, printed from the store's own Ship and acknowledged");
});

test("a self-hosted Ship refuses another DinkusKit store's valid pass", async t => {
  const { issuer, ship } = await selfHosted(t);
  for (const [scope, path] of [["ship:orders", "/v1/labels"], ["ship:admin", "/v1/admin/orders"]]) {
    const answer = await handoffCall({ ship }, await issuer.sign("site_other", scope), "GET", path);
    assert.deepEqual([answer.status, answer.body.error.code], [403, "STORE_NOT_SERVED"]);
  }
  assert.equal(config.vars.SHIP_STORE_IDS, "", "the config serves no store until the owner names theirs");
  trace("self-host", "another store's pass: 403 STORE_NOT_SERVED");
});

test("until the service lists the store, the Shipments page names the store id to add", async t => {
  const { store, admin, siteId } = await selfHosted(t, () => config.vars.SHIP_STORE_IDS);
  await store.saveSettings(admin, { serviceOrigin: OWN });
  const page = JSON.stringify((await store.press(admin, { type: "page_load" })).body);
  assert.match(page, new RegExp(`does not serve store ${siteId}\\.`));
  assert.match(page, /"action_id":"list"/);
  assert.equal((await store.sync({ orders: [order(1)] })).status, "unavailable");
});

test("a foreign store cannot write orders, acks, labels or settings on a self-hosted Ship", async t => {
  const { issuer, ship, siteId, shipDir } = await selfHosted(t);
  // Warm the admitted store DO so the SQLite file exists on disk to count rows if desired,
  // and verify foreign-store writes leave zero persisted records.
  const foreign = `site_other_${randomBytes(4).toString("hex")}`;
  const orderPass = await issuer.sign(foreign, "ship:orders");
  const adminPass = await issuer.sign(foreign, "ship:admin");
  const checks = [
    ["POST", "/v1/orders", orderPass, order(1)],
    ["POST", "/v1/labels/ack", orderPass, { eventId: "lbl_foreign" }],
    ["POST", "/v1/admin/orders/order%3A1/labels", adminPass, { version: 1, boxId: "box_1", weightOz: 8, service: "GA", intent: "buy", by: "other@example.test" }],
    ["POST", "/v1/admin/settings/reply-to", adminPass, { replyTo: "other@example.test" }],
  ];
  for (const [method, path, pass, body] of checks) {
    const answer = await handoffCall({ ship }, pass, method, path, body);
    assert.deepEqual([answer.status, answer.body.error.code], [403, "STORE_NOT_SERVED"], `${method} ${path}`);
    trace("self-host", `foreign ${method} ${path} -> ${answer.status} ${answer.body.error.code}`);
  }
  const admitted = await handoffCall({ ship }, await issuer.sign(siteId, "ship:orders"), "GET", "/v1/labels");
  assert.equal(admitted.status, 200);
  await ship.restart();
  const saved = readStoreFile(shipDir);
  assert.equal(saved.rows.orders.length, 0);
  assert.equal(saved.rows.labels.length, 0);
  assert.equal(saved.rows.purchases.length, 0);
  assert.equal(saved.rows.label_pdf_work.length, 0);
  assert.equal(ship.pdfGets, 0);
  trace("self-host", "foreign writes persisted orders=0 labels=0 purchases=0 label_pdf_work=0 pdf_gets=0");
});

test("removing a store from SHIP_STORE_IDS stops print links, sync writes and queued label_pdf_work downloads across restart", async t => {
  const { issuer, ship, store, admin, siteId, shipDir, vars } = await selfHosted(t);
  await store.saveSettings(admin, { serviceOrigin: OWN });
  await setUpShipping({ issuer, ship, siteId });
  assert.equal((await store.sync({ orders: [order(1)] })).status, "ok");
  const label = await buyLabel({ store, ship, siteId }, admin, "order:1", 1);
  const page = JSON.stringify((await store.press(admin, { type: "block_action", action_id: "open", value: "order:1" })).body);
  const [printUrl] = /https:\/\/[^"]+\/print\/[^"]+/.exec(page) ?? [];
  assert.ok(printUrl, "expected print link");

  // Schedule a real workerd alarm while the store is still admitted, with PDF host temporarily 503.
  ship.pdfStatus = 503;
  await ship.restart(() => queueDueLabelPdf(shipDir, label.labelId, "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf"));
  assert.equal(await (await ship.store(siteId)).labelPdf(label.labelId), "not_ready");
  const initialGets = ship.pdfGets;
  assert.equal(initialGets, 1);

  // Now remove the store from SHIP_STORE_IDS with the PDF host back online and work due.
  ship.pdfStatus = 200;
  await ship.restart(
    () => queueDueLabelPdf(shipDir, label.labelId, "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf"),
    { ...vars, SHIP_STORE_IDS: "site_other_only" },
  );

  const deniedPrint = await ship.fetch(printUrl);
  assert.equal(deniedPrint.status, 403);
  const deniedWrite = await handoffCall({ ship }, await issuer.sign(siteId, "ship:orders"), "POST", "/v1/orders", order(2));
  assert.deepEqual([deniedWrite.status, deniedWrite.body.error.code], [403, "STORE_NOT_SERVED"]);
  assert.equal((await store.sync({ orders: [order(2)] })).status, "unavailable");

  // Wait past the 1s real workerd alarm window while unserved: zero extra PDF fetches, queued work preserved.
  await sleep(1500);
  assert.equal(ship.pdfGets, initialGets);
  await ship.restart();
  const whileRemoved = readLabelPdfState(shipDir, label.labelId);
  assert.deepEqual(whileRemoved, { rows: 1, attempts: 0, pdfBytes: 0 });
  trace("self-host", `removed store: GET /print/<redacted> -> ${deniedPrint.status}, POST /v1/orders -> ${deniedWrite.status} ${deniedWrite.body.error.code}, alarm_new_pdf_gets=0, label_pdf_work rows=${whileRemoved.rows} attempts=${whileRemoved.attempts} pdf_bytes=${whileRemoved.pdfBytes}`);

  // Re-admitting the store re-enables printing, downloads the preserved PDF, and clears label_pdf_work.
  await ship.restart(undefined, { ...vars, SHIP_STORE_IDS: siteId });
  const allowedPrint = await ship.fetch(printUrl);
  assert.equal(allowedPrint.status, 200);
  assert.equal(allowedPrint.headers.get("content-type"), "application/pdf");
  assert.equal(ship.pdfGets, initialGets + 1);
  await ship.restart();
  const afterReadmit = readLabelPdfState(shipDir, label.labelId);
  assert.equal(afterReadmit.rows, 0);
  assert.ok(afterReadmit.pdfBytes > 0);
  trace("self-host", `re-admitted store: GET /print/<redacted> -> ${allowedPrint.status} application/pdf, new_pdf_gets=${ship.pdfGets - initialGets}, label_pdf_work rows=${afterReadmit.rows} pdf_bytes=${afterReadmit.pdfBytes}`);
});
