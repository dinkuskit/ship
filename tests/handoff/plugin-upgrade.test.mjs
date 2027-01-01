import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BOX, button, buyAction, form, KEYS, pitneyBowes, SHIP_FROM } from "../ship-host.mjs";
import { dinkusKit, emdashStore, newStoreKey, order, PLUGIN, pluginSettings, trace } from "./harness.mjs";

// A store that has run the 0.5.0 plugin updates to this one: same database, same plugin id (harness.mjs says what
// stands in). Nothing is migrated, by decision (GrillTrack ship-direct-pitney-001), so what 0.5.0 left must do no harm.

const SELF_HOSTED = "https://ship.self-hosted.example.test";
const PITNEY_HOSTS = ["https://shipping-api-sandbox.pitneybowes.com", "https://stg-labels-cls.gcs.pitneybowes.com"];
const legacyRows = db => db.selectFrom("options").selectAll().where("name", "like", `plugin:${PLUGIN}:%`).orderBy("name").execute();

/** A store's database as 0.5.0 left it, with every older setting a store can still hold. */
async function storeLeftBy050(dir) {
  const issuer = await dinkusKit(), key = newStoreKey(), pastedKey = newStoreKey(), text = readFileSync(new URL("v0.5.0-plugin-store.json", import.meta.url), "utf8");
  const { siteId } = JSON.parse(text), pass = await issuer.sign(siteId, "ship:admin");
  const saved = JSON.parse(text.replaceAll("{store key}", key).replaceAll("{store key sha256}", createHash("sha256").update(key).digest("hex")).replaceAll("{pass}", pass));
  // EmDash makes the empty database; no page of the plugin is opened before the older data is in it.
  const empty = await emdashStore({ pitney: pitneyBowes(), dir });
  try {
    const { db } = empty.runtime;
    // `connection` is what 0.5.0 saved. An npm-mounted 0.5.0 declared serviceOrigin itself (docs/self-hosting.md of that
    // version), and 0.2.1 declared the pasted siteId and storeKey, which stay until a Connect finishes.
    const settings = pluginSettings(db, { connection: { type: "secret" }, serviceOrigin: { type: "url" }, siteId: { type: "string" }, storeKey: { type: "secret" } });
    for (const [name, value] of Object.entries({ ...saved.settings, serviceOrigin: SELF_HOSTED, siteId: "site_v021_store", storeKey: pastedKey })) await settings.set(name, value);
    for (const [name, value] of Object.entries(saved.kv)) await db.insertInto("options").values({ name: `plugin:${PLUGIN}:${name}`, value: JSON.stringify(value) }).execute();
    assert.equal(JSON.parse(await settings.get("connection")).storeKey, key);
    return { rows: await legacyRows(db), secrets: [key, pastedKey, pass, siteId, "site_v021_store"] };
  } finally {
    await empty.stop();
  }
}

test("a store that ran the 0.5.0 plugin updates: both pages open, nothing old is read or sent, and a sandbox label is bought, printed and cancelled", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ship-plugin-upgrade-")), pitney = pitneyBowes();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = await storeLeftBy050(dir);
  assert.deepEqual(legacy.rows.map(row => row.name.slice(`plugin:${PLUGIN}:`.length)),
    ["cache:pass:site_v050_store", "cache:pass:site_v050_store:orders", "settings:connection", "settings:serviceOrigin", "settings:siteId", "settings:storeKey"]);

  const store = await emdashStore({ pitney, dir });
  t.after(() => store.stop());
  assert.deepEqual(await legacyRows(store.runtime.db), legacy.rows, "the updated plugin starts on what 0.5.0 left");
  const admin = await store.signIn("owner@example.test", 50), editor = await store.signIn("packer@example.test", 40);
  store.bound.length = 0;
  const press = async (who, input) => {
    const answer = await store.press(who, input), page = answer.body.data;
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.doesNotMatch(JSON.stringify(page), /Something went wrong|Not done|dinkuskit\.com|self-hosted/i);
    return page;
  };
  const submit = (who, action_id, values, page = "/shipping") => press(who, { type: "form_submit", action_id, values, page });

  // Both pages open, and ask for the setup 0.5.0 kept elsewhere.
  assert.match(JSON.stringify(await press(admin, { type: "page_load", page: "/shipping" })), /Add your Pitney Bowes sandbox keys and your ship-from address/);
  assert.match(JSON.stringify(await press(admin, { type: "page_load", page: "/shipping-settings" })), /Still needed: Pitney Bowes keys, a ship-from address, a box size/);
  assert.deepEqual((await store.sync({ orders: [order(1)], poll: true })).taken, [{ orderId: "order:1", version: 1 }]);
  assert.deepEqual(store.sent, [], "opening the pages and taking an order asks nobody anything");
  trace("5 plugin upgrade", "on 0.5.0's database: /shipping and /shipping-settings open, an order is taken, 0 outside requests");

  for (const [name, values] of [["pitney", KEYS], ["ship-from", SHIP_FROM], ["boxes", BOX]]) {
    assert.equal((await submit(admin, `save:${name}`, values, "/shipping-settings")).toast?.type, "success", name);
  }
  assert.match(JSON.stringify(await press(admin, { type: "page_load", page: "/shipping-settings" })), /Ready for sandbox labels/);
  const prices = form(await press(editor, { type: "block_action", action_id: "open", value: "order:1" }), "prices:");
  const review = await submit(editor, prices.submit.action_id, Object.fromEntries(prices.fields.map(field => [field.action_id, field.initial_value])));
  const bought = await submit(editor, buyAction(review), { service: "PM" });
  assert.match(bought.toast.message, /Label bought, \$9\.35 sandbox/);
  const pdf = await store.visit(button(bought, "Print label").target.url);
  assert.deepEqual([pdf.status, pdf.headers.get("content-type"), await pdf.text()], [200, "application/pdf", "%PDF-1.4 /usps/USPS-demo-1.pdf"]);
  const cancel = button(bought, "Cancel label");
  assert.match((await press(editor, { type: "block_action", action_id: cancel.action_id, value: cancel.value })).toast.message, /Label cancelled/);
  assert.deepEqual(["rates", "buy", "pdf", "void"].map(kind => pitney.of(kind).length), [3, 1, 1, 1]);
  trace("5 plugin upgrade", "keys, ship-from and box saved; label priced, bought, printed and cancelled at Pitney Bowes's sandbox");

  // Never read: no statement named an old entry, and the new keys show that a read would have been seen.
  const named = store.bound.filter(value => typeof value === "string");
  assert.ok(named.includes(`plugin:${PLUGIN}:settings:pitney_keys`), "a setting that is read is seen here");
  const { rows } = legacy;
  assert.deepEqual(rows.filter(row => named.includes(row.name)).map(row => row.name), [], "an old entry was asked for");
  assert.deepEqual(named.filter(value => value.startsWith("plugin:") && value.includes("%")), [], "a whole prefix was asked for");
  // Never sent: only Pitney Bowes was called (a DNS lookup is EmDash checking that host), and with nothing old in it.
  assert.deepEqual([...new Set(store.outside)].filter(origin => !origin.includes("cloudflare-dns")).sort(), PITNEY_HOSTS);
  assert.ok(store.sent.some(request => request.includes(KEYS.shipperId)), "headers and bodies are seen here");
  for (const old of [...legacy.secrets, "dinkuskit.com", new URL(SELF_HOSTED).hostname]) assert.ok(!store.sent.some(request => request.includes(old)), "something old was sent");
  // And left as it was, as the reference article says.
  assert.deepEqual((await legacyRows(store.runtime.db)).filter(row => rows.some(old => old.name === row.name)), rows);
  trace("5 plugin upgrade", "connection, serviceOrigin, siteId, storeKey and kept passes: 0 reads, 0 sent, unchanged; hosts reached: Pitney Bowes's two");
});
