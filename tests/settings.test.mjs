import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "jsonc-parser";
import { blocks, BOX, button, form, KEYS, refusal, SHIP_FROM, shipHost, text } from "./ship-host.mjs";

// The Shipping settings page: the store's own Pitney Bowes keys, ship-from address and boxes.

const load = h => h.setting("settings");
const saved = h => JSON.parse(h.settings.rows.get("pitney_keys")?.value ?? "null");
const box = page => blocks(page).find(block => block.type === "table").rows;

test("the manifest reaches only Pitney Bowes's sandbox and keeps its keys as secrets", async () => {
  const source = await readFile(new URL("../emdash-plugin.jsonc", import.meta.url), "utf8"), manifest = parse(source);
  assert.deepEqual(manifest.admin.pages, [
    { path: "/shipping", label: "Shipments", icon: "truck", group: "Store" },
    { path: "/shipping-settings", label: "Shipping settings", icon: "gear", group: "Store" },
  ]);
  assert.deepEqual(manifest.capabilities, ["network:request"]);
  assert.deepEqual(manifest.allowedHosts, ["shipping-api-sandbox.pitneybowes.com", "stg-labels-cls.gcs.pitneybowes.com"]);
  assert.deepEqual(Object.entries(manifest.admin.settingsSchema).map(([name, { type }]) => [name, type]), [["pitney_keys", "secret"], ["label_approval_key", "secret"], ["print_signing_key", "secret"]]);
  assert.doesNotMatch(source, /dinkuskit\.com/);
});

test("settings are for Administrators: an Editor is told so and changes nothing", async t => {
  const h = await shipHost(t, { role: 40, ready: false });
  for (const press of [() => load(h), () => h.setting("save:pitney", KEYS), () => h.setting("save:ship-from", SHIP_FROM), () => h.setting("remove_pitney")]) assert.match(text(await press()), /are for Administrators/);
  assert.deepEqual([h.pb.calls, h.settings.rows.size, await h.rows("config")], [[], 0, []]);
});

test("the page says what is still missing until Ship is ready", async t => {
  const h = await shipHost(t, { ready: false });
  assert.match(text(await load(h)), /Still needed: Pitney Bowes keys, a ship-from address, a box size/);
  await h.setting("save:pitney", KEYS);
  await h.setting("save:ship-from", SHIP_FROM);
  assert.match(text(await load(h)), /Still needed: a box size/);
  assert.match(text(await h.setting("save:boxes", BOX)), /Ready for sandbox labels/);
});

test("keys are proved with Pitney Bowes before they are saved, and never shown again", async t => {
  const h = await shipHost(t, { ready: false });
  const wrong = await h.setting("save:pitney", { ...KEYS, apiSecret: "wrong-secret" });
  assert.match(text(wrong), /did not accept the API key and secret/);
  assert.equal(form(wrong, "save:pitney").fields[2].initial_value, KEYS.shipperId);
  assert.doesNotMatch(text(wrong), /wrong-secret|demo-key/);
  assert.equal(saved(h), null);
  assert.match(text(await h.setting("save:pitney", { ...KEYS, shipperId: " " })), /Enter the API key/);
  const page = await h.setting("save:pitney", KEYS);
  assert.match(page.toast.message, /accepted these keys/);
  assert.deepEqual({ ...saved(h), binding: undefined }, { mode: "sandbox", ...KEYS, binding: undefined });
  assert.doesNotMatch(text([page, await load(h), h.logs, [...h.kv.rows]]), /demo-secret|demo-key|demo-token/);
  // A lone new Shipper ID keeps the saved key and secret.
  await h.setting("save:pitney", { apiKey: "", apiSecret: "", shipperId: "9000000002" });
  assert.deepEqual([saved(h).apiSecret, saved(h).shipperId], [KEYS.apiSecret, "9000000002"]);
});

test("keys changed outside the page are not used, and a second save at the same time is refused", async t => {
  const h = await shipHost(t);
  await h.settings.set("pitney_keys", JSON.stringify({ ...saved(h), shipperId: "9000000009" }));
  assert.match(text(await load(h)), /The saved keys can't be used/);
  assert.match(text(await h.press("list")), /Add your Pitney Bowes sandbox keys/);
  h.pb.on.oauth = async () => { await h.settings.set("pitney_keys", "someone else"); return Response.json({ access_token: "demo-token", expiresIn: 60 }); };
  assert.match(text(await h.setting("save:pitney", KEYS)), /Someone else changed these keys/);
  assert.equal(h.settings.rows.get("pitney_keys").value, "someone else");
});

test("Test connection signs in afresh, and Remove keys forgets the keys and the pass", async t => {
  const h = await shipHost(t);
  assert.match((await h.setting("test_pitney")).toast.message, /accepted the saved keys/);
  assert.equal(h.pb.of("oauth").length, 1, "a kept pass proves nothing");
  h.pb.on.oauth = () => refusal(401, "revoked");
  assert.equal((await h.setting("test_pitney")).toast.type, "error");
  const page = await h.setting("remove_pitney");
  assert.match(page.toast.message, /keys removed/);
  assert.equal(button(page, "Remove keys"), undefined);
  assert.deepEqual([saved(h), h.kv.rows.size], [null, 0]);
});

test("a store that used hosted Ship keeps its old connection setting, unread and unchanged", async t => {
  const h = await shipHost(t, { ready: false });
  await h.settings.set("connection", "encrypted under a secret this version does not declare");
  const { get, getVersioned } = h.settings;
  for (const [name, read] of Object.entries({ get, getVersioned })) h.settings[name] = async key => { assert.notEqual(key, "connection"); return read(key); };
  await h.press("list");
  await h.sync({ poll: true });
  await h.setting("save:pitney", KEYS);
  await h.setting("remove_pitney");
  assert.ok(h.settings.rows.has("connection"));
});

test("the ship-from address is checked and tidied; a refusal keeps what was typed", async t => {
  const h = await shipHost(t, { ready: false });
  const refused = await h.setting("save:ship-from", { ...SHIP_FROM, postalCode: "1" });
  assert.match(text(refused), /ZIP code/);
  assert.equal(form(refused, "save:ship-from").fields[2].initial_value, SHIP_FROM.line1);
  await h.setting("save:ship-from", SHIP_FROM);
  assert.deepEqual((await h.rows("config"))[0].shipFrom, { name: "Demo Shop", line1: "2 Warehouse Rd", city: "Shiptown", region: "NY", postalCode: "10001" });
});

test("boxes are added, edited and removed, and two saves at once keep both", async t => {
  const h = await shipHost(t, { ready: false });
  await Promise.all([h.setting("save:boxes", BOX), h.setting("save:boxes", { ...BOX, name: "Large" }), h.setting("save:ship-from", SHIP_FROM)]);
  const page = await load(h), small = box(page).find(row => row.name === "Small");
  assert.deepEqual(box(page).map(row => row.name).sort(), ["Large", "Small"]);
  assert.ok((await h.rows("config"))[0].shipFrom);
  const editing = await h.setting("edit_box", small.edit.value);
  const edit = form(editing, "save:boxes");
  assert.deepEqual([edit.submit.label, edit.fields[0].initial_value, edit.fields[1].initial_value], ["Save Small", "Small", "8"]);
  const refused = await h.setting(edit.submit.action_id, { ...BOX, widthIn: "200" });
  assert.match(text(refused), /Width \(in\) must be a number from 0\.1 to 108/);
  assert.equal(form(refused, "save:boxes").fields[2].initial_value, "200");
  await h.setting(edit.submit.action_id, { ...BOX, name: "Tiny", lengthIn: "4" });
  assert.deepEqual(box(await load(h)).map(row => `${row.name} ${row.size}`).sort(), ["Large 8 × 6 × 4 in", "Tiny 4 × 6 × 4 in"]);
  await h.setting("remove_box", small.edit.value);
  assert.match(text(await h.setting(edit.submit.action_id, BOX)), /removed meanwhile/);
  assert.deepEqual(box(await load(h)).map(row => row.name), ["Large"]);
});
