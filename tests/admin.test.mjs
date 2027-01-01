import test from "node:test";
import assert from "node:assert/strict";
import { blocks, BOX, button, buyAction, form, order, refusal, shipHost, text } from "./ship-host.mjs";

// The Shipments page: what staff see and what each press does. Buying and cancelling rules are in labels.test.mjs.

const MANUAL = { name: "Demo Friend", company: "Demo Co", line1: "3 Hand Rd", line2: "", city: "Testville", region: "california", postalCode: "900001234", lengthIn: "10", widthIn: "7", heightIn: "3.5", weightOz: "20" };
const table = (page, id) => blocks(page).find(block => block.type === "table" && block.page_action_id === id);
const stats = page => Object.fromEntries(blocks(page).find(block => block.type === "stats").items.map(item => [item.label, item.value]));
const field = (found, id) => found.fields.find(entry => entry.action_id === id);
const ready = async (t, ...extra) => { const h = await shipHost(t); await h.sync({ orders: [order(1, ...extra)] }); return h; };

test("lower roles and other surfaces see nothing and reach nothing", async t => {
  const h = await ready(t);
  h.role = 30;
  assert.match(text(await h.press("list")), /Editors and Administrators/);
  h.role = 50;
  assert.match(text(await h.page({ type: "page_load" }, { ui: { surface: "dashboard-widget" } })), /Editors and Administrators/);
  assert.match(text(await h.page({ type: "page_load" }, { user: undefined })), /Editors and Administrators/);
  assert.equal(h.calls, 0);
  for (const bad of [{}, { type: "block_action" }, { type: "form_submit", action_id: "buy:1:x" }]) assert.ok((await h.page(bad)).blocks.length < 20);
});

test("a new store is told what to set up, can start a manual shipment, and is never sent to DinkusKit.com", async t => {
  const h = await shipHost(t, { ready: false }), page = await h.page({ type: "page_load" });
  assert.match(text(page), /Add your Pitney Bowes sandbox keys and your ship-from address/);
  assert.equal(button(page, "Create manual shipment").style, "primary");
  for (const shown of [page, await h.press("manual"), await h.press("history"), await h.setting("settings")]) assert.doesNotMatch(text(shown), /dinkuskit|Connect to|Open in Ship|Open Ship/i);
  assert.deepEqual(h.pb.calls, []);
});

test("without Commerce: an Editor types a shipment, prices it, buys, prints, tracks and cancels", async t => {
  const h = await shipHost(t, { ready: false });
  await h.setting("save:pitney", { apiKey: "demo-key", apiSecret: "demo-secret", shipperId: "9000000001" });
  await h.setting("save:ship-from", { name: "Demo Shop", line1: "2 Warehouse Rd", city: "Shiptown", region: "NY", postalCode: "10001" });
  h.role = 40;
  const made = await h.submit("create-manual", MANUAL);
  assert.match(made.toast.message, /Shipment created/);
  assert.match(text(made), /Manual [a-z0-9]{10} \(TEST\)/);
  assert.match(text(made), /Testville, CA 90000-1234/);
  const [{ orderId }] = await h.rows("orders"), prices = form(made, "prices:");
  // The shipment brings its own package: no saved box is needed, and the weight is the one typed.
  assert.deepEqual([field(prices, "boxId").initial_value, field(prices, "weightOz").initial_value], ["parcel", "20"]);
  const review = await h.submit(prices.submit.action_id, { boxId: "parcel", weightOz: "20", kind: "sandbox" });
  const bought = await h.submit(buyAction(review), { service: "GA" });
  assert.match(bought.toast.message, /Label bought, \$6\.15 sandbox/);
  assert.deepEqual(h.pb.of("buy")[0].body.parcel.dimension, { unitOfMeasurement: "IN", length: 10, width: 7, height: 3.5 });
  assert.equal(h.pb.of("buy")[0].body.toAddress.company, "Demo Co");
  assert.ok(button(bought, "Print label"));
  const { labelId } = await h.label(), id = encodeURIComponent(orderId);
  assert.match((await h.press(`track:${id}`, labelId)).toast.message, /no scans for this label yet/);
  assert.match((await h.press(`cancel:${id}`, labelId)).toast.message, /Label cancelled/);
  await h.press(`delete:${id}`);
  assert.equal((await h.rows("orders")).length, 1, "a shipment that had a label stays, so its history opens");
});

test("a manual shipment is checked as typed, and one without a label can be deleted", async t => {
  const h = await shipHost(t);
  for (const [change, reason] of [[{ name: "" }, /Name is required/], [{ region: "ZZ" }, /no US state/], [{ postalCode: "123" }, /ZIP code/], [{ postalCode: "00901" }, /customs forms/],
    [{ lengthIn: "0" }, /Length \(in\) must be a number/], [{ weightOz: "1121" }, /Package weight/], [{ city: "A\nB" }, /one line/]]) {
    const page = await h.submit("create-manual", { ...MANUAL, ...change });
    assert.match(text(page), reason);
    assert.equal(field(form(page, "create-manual"), "line1").initial_value, "3 Hand Rd", "what was typed stays");
  }
  assert.deepEqual(await h.rows("orders"), []);
  await h.submit("create-manual", MANUAL);
  const [{ orderId }] = await h.rows("orders");
  assert.ok(button(await h.open(orderId), "Delete shipment"));
  await h.press(`delete:${encodeURIComponent(orderId)}`);
  assert.deepEqual(await h.rows("orders"), []);
  await h.sync({ orders: [order(1)] });
  assert.equal(button(await h.open("order:1"), "Delete shipment"), undefined);
  assert.match(text(await h.press("delete:order%3A1")), /Only a manual shipment/);
});

test("the list counts what waits, shows 50 orders a page, and a cursor EmDash cannot use starts again at the newest", async t => {
  const h = await shipHost(t);
  for (let from = 0; from < 64; from += 8) await h.sync({ orders: Array.from({ length: 8 }, (_, index) => order(from + index + 1, from === 0 ? { status: "completed" } : index === 0 ? { shipTo: { ...order(1).shipTo, region: "" } } : {})) });
  await h.practice("order:10");
  await h.buy("order:11");
  const first = await h.press("list"), rows = table(first, "list").rows;
  assert.equal(rows.length, 50);
  assert.deepEqual(stats(first), { "To ship": 47, "Fix address": 7, "On the way": 2 });
  const second = table(await h.press("list", { cursor: table(first, "list").next_cursor }), "list");
  assert.deepEqual([second.rows.length, second.next_cursor], [14, undefined]);
  assert.equal(new Set([...rows, ...second.rows].map(row => row.order.value)).size, 64);
  assert.ok(second.rows.slice(-8).every(row => row.status === "⚪ Completed"), "orders still to ship come first");
  assert.equal(table(await h.press("list", { cursor: "nonsense" }), "list").rows.length, 50);
  assert.deepEqual([...rows, ...second.rows].filter(row => ["order:10", "order:11"].includes(row.order.value)).map(row => row.status), ["🔵 Label bought", "🔵 Label bought"]);
});

test("the order page shows options, missing weights and items plus box, and a very large order still draws", async t => {
  const h = await ready(t, { lines: [{ name: "Mug", quantity: 2, weightOz: 12.5, options: "Size: M" }, { name: "Hat", quantity: 1 }] }), page = await h.open("order:1");
  assert.deepEqual(table(page, "items").rows.map(row => [row.item, row.options, row.total]), [["Mug", "Size: M", "1 lb 9 oz"], ["Hat", "", "Not set"]]);
  assert.match(text(page), /Item weights missing/);
  assert.equal(field(form(page, "prices:"), "weightOz").initial_value, "28");
  await h.sync({ orders: [order(2, { lines: Array.from({ length: 500 }, (_, index) => ({ name: `Item ${index}`, quantity: 1, weightOz: 1 })) })] });
  const large = await h.open("order:2");
  assert.equal(table(large, "items").rows.length, 50);
  assert.match(text(large), /Plus 450 more/);
});

test("only services with a price are offered, Ground Advantage first", async t => {
  const h = await ready(t);
  const only = codes => call => codes.includes(call.body.rates[0].serviceId) ? Response.json({ rates: [{ serviceId: call.body.rates[0].serviceId, totalCarrierCharge: 9 }] }) : refusal(400, "Not available");
  const offered = async codes => { h.pb.on.rates = only(codes); return (await h.quote("order:1")).page; };
  let service = field(form(await offered(["UGA", "PM"]), "buy:"), "service");
  assert.deepEqual([service.initial_value, service.options.map(option => option.value)], ["GA", ["GA", "PM"]]);
  const page = await offered(["PM"]);
  service = field(form(page, "buy:"), "service");
  assert.deepEqual([service.initial_value, service.options.length], ["PM", 1]);
  assert.match(text(await h.submit(buyAction(page), { service: "GA" })), /not available for this package/);
  const none = await offered([]);
  assert.match(text(none), /No USPS rate available/);
  assert.ok(form(none, "prices:"));
  h.pb.on.rates = () => refusal(429, "slow down");
  assert.match(text((await h.quote("order:1")).page), /Pitney Bowes is busy/, "a throttle is not called unavailable");
  h.pb.on.rates = () => Response.json({ rates: [{ serviceId: "EM", totalCarrierCharge: 1 }] });
  assert.match(text((await h.quote("order:1")).page), /did not return a price/, "another service's price never stands in");
  assert.equal(h.pb.of("buy").length, 0);
});

test("a package that was not the one priced is never bought, whatever the form sends", async t => {
  const h = await ready(t), { page } = await h.quote("order:1"), action = buyAction(page);
  for (const values of [{ service: "PM", weightOz: "40" }, { service: "PM", boxId: "other" }, { service: "constructor" }, {}]) await h.submit(action, values);
  for (const forged of [action.replace(":28:", ":1:"), action.replace(/:[0-9a-f]{16}$/, ":"), action.replace("GA,PM,EM", "XX"), action.replace(":review:", ":fresh:"), "buy:1:order%3A1", "buy:1:%E0%A4%A"]) await h.submit(forged, { service: "PM" });
  assert.equal(h.pb.of("buy").length, 0);
  const edited = await h.press("edit-package", action);
  assert.equal(field(form(edited, "prices:"), "weightOz").initial_value, "28");
  await h.submit(action, { service: "PM" });
  assert.equal(h.pb.of("buy").length, 1);
});

test("a weight that is not a weight keeps the draft and asks Pitney Bowes nothing", async t => {
  const h = await ready(t), [{ boxes: [{ boxId }] }] = await h.rows("config");
  for (const weightOz of ["", "abc", "0", "1121", "x".repeat(500)]) {
    const page = await h.submit("prices:1:order%3A1", { boxId, weightOz, kind: "sandbox" });
    assert.match(text(page), /Enter the package weight in ounces/);
    assert.equal(field(form(page, "prices:"), "weightOz").initial_value ?? "", weightOz.length > 200 ? "" : weightOz);
  }
  assert.ok(form(await h.submit("prices:1:order%3A1", { boxId, weightOz: "28", kind: "practice" }), "buy:1:order%3A1:practice"));
  assert.deepEqual(h.pb.calls, []);
});

test("a bad address and a completed order get no form; a completed order keeps its label's Print and Cancel", async t => {
  const h = await ready(t, { shipTo: { ...order(1).shipTo, region: "" } });
  const bad = await h.open("order:1");
  assert.match(text(bad), /This address cannot take a label yet/);
  assert.equal(form(bad, "prices:"), undefined);
  await h.sync({ orders: [order(1, { version: 2 })] });
  await h.buy("order:1", { version: 2 });
  await h.sync({ orders: [order(1, { version: 3, status: "completed" }), order(2, { status: "completed" })] });
  const done = await h.open("order:1");
  assert.ok(button(done, "Print label") && button(done, "Cancel label"));
  const other = await h.open("order:2");
  assert.match(text(other), /Move it back to Processing/);
  assert.equal(form(other, "prices:"), undefined);
});

test("label history lists every label newest first, and its orders lead back to the same page", async t => {
  const h = await shipHost(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let n = 1; n <= 52; n++) {
    t.mock.timers.tick(1000);
    await h.sync({ orders: [order(n)] });
    await h.practice(`order:${n}`);
  }
  const first = table(await h.press("history"), "history");
  assert.deepEqual([first.rows.length, first.rows[0].order.label], [50, "#1052 (TEST)"]);
  const older = table(await h.press("history", { cursor: first.next_cursor }), "history");
  assert.deepEqual(older.rows.map(row => row.order.label), ["#1002 (TEST)", "#1001 (TEST)"]);
  const opened = await h.press(older.rows[0].order.action_id, older.rows[0].order.value), back = button(opened, "Back to Label history");
  assert.deepEqual(back.value, { cursor: first.next_cursor });
  const cancel = button(opened, "Cancel label"), cancelled = await h.press(cancel.action_id, cancel.value);
  assert.deepEqual(button(cancelled, "Back to Label history").value, back.value);
  assert.match(text(table(await h.press("history", back.value), "history")), /🔴 Cancelled/);
});

test("an order that is gone, or storage that fails, is a plain page and never an error", async t => {
  const h = await shipHost(t);
  assert.match(text(await h.open("order:404")), /Ship does not have this order/);
  h.storage.orders.query = async () => { throw new Error("secret detail"); };
  const page = text(await h.press("list"));
  assert.match(page, /Something went wrong/);
  assert.doesNotMatch(page, /secret detail/);
  assert.match(text(h.logs), /secret detail/);
});

test("a box whose empty weight is 0 shows that 0 in Shipping settings, and saves it as it stands", async t => {
  const h = await shipHost(t, { ready: false });
  /** The box form as a browser sends it back: each field's drawn value, with what was typed over it. */
  const filled = (found, typed = {}) => ({ ...Object.fromEntries(found.fields.map(entry => [entry.action_id, entry.initial_value ?? ""])), ...typed });
  const added = form(await h.setting("settings"), "save:boxes");
  assert.equal(field(added, "weightOz").initial_value, "0", "a new box starts at 0, not blank");
  assert.ok(!("initial_value" in field(added, "name")), "an empty field stays empty");
  const { weightOz: _weight, ...typed } = BOX;
  const saved = await h.setting(added.submit.action_id, filled(added, typed));
  assert.equal(saved.toast?.message, "Box size added.");
  const [{ boxes: [box] }] = await h.rows("config");
  assert.equal(box.weightOz, 0);
  const edit = form(await h.setting("edit_box", box.boxId), "save:boxes:");
  assert.equal(field(edit, "weightOz").initial_value, "0");
  assert.equal((await h.setting(edit.submit.action_id, filled(edit, { name: "Renamed" }))).toast?.message, "Box size saved.");
  assert.deepEqual((await h.rows("config"))[0].boxes, [{ ...box, name: "Renamed" }]);
});
