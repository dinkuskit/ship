import test from "node:test";
import assert from "node:assert/strict";
import { blocks, button, buyAction, form, order, refusal, shipHost, text } from "./ship-host.mjs";

// Buying and cancelling: what is saved before Pitney Bowes is asked, and what a lost, late, repeated or
// concurrent press may and may not do. The store is EmDash's own plugin storage.

const HOUR = 3_600_000;
const ready = async (t, options) => { const h = await shipHost(t, options); await h.sync({ orders: [order(1)] }); return h; };
const clock = t => { t.mock.timers.enable({ apis: ["Date"], now: Date.now() }); return ms => t.mock.timers.tick(ms); };
const lost = () => { throw new Error("socket closed"); };
const cancel = (h, labelId) => h.press("cancel:order%3A1", labelId);

test("the order is claimed and the transaction id saved before Pitney Bowes is asked to sell anything", async t => {
  const h = await ready(t);
  h.pb.on.buy = async call => {
    const [row] = await h.rows("labels"), [saved] = await h.rows("orders");
    assert.deepEqual([row.labelId, row.status, saved.labelId, saved.openLabel], [call.transactionId, "buying", call.transactionId, "yes"]);
    assert.match(call.transactionId, /^shp[a-z0-9]{22}$/);
    return h.pb.sell(call.transactionId, "PM");
  };
  const page = await h.buy("order:1");
  assert.match(page.toast.message, /Label bought, \$9\.35 sandbox/);
  const { body } = h.pb.of("buy")[0];
  assert.deepEqual(body.shipmentOptions, [{ name: "SHIPPER_ID", value: "9000000001" }]);
  assert.deepEqual([body.fromAddress.stateProvince, body.toAddress.postalCode, body.parcel.weight.weight, body.rates[0].serviceId], ["NY", "90000", 28, "PM"]);
  assert.deepEqual(body.rates[0].specialServices, [{ specialServiceId: "DelCon" }]);
});

test("a lost answer is looked up by its transaction id, and the label is recorded once without buying again", async t => {
  const h = await ready(t), tick = clock(t);
  h.pb.on.buy = call => { h.pb.sell(call.transactionId, "PM"); lost(); };
  const page = await h.buy("order:1");
  assert.match(text(page), /does not know yet whether it was bought/);
  assert.ok(button(page, "Check last label"));
  assert.equal(form(page, "prices:"), undefined, "nothing else can be bought meanwhile");
  assert.equal((await h.label()).status, "unknown");
  tick(1000);
  const found = await h.press("check:order%3A1");
  assert.match(found.toast.message, /Label bought/);
  assert.ok(button(found, "Print label"));
  assert.deepEqual([h.pb.of("buy").length, h.pb.of("find").length, h.pb.sold.size], [1, 1, 1]);
  assert.equal(h.pb.of("find")[0].url.searchParams.get("originalTransactionId"), (await h.label()).labelId);
});

test("a request that died after Pitney Bowes sold the label leaves a purchase that is found, never bought again", async t => {
  const h = await ready(t), tick = clock(t);
  const { buy } = await h.quote("order:1"), { updateIf } = h.storage.labels;
  // The purchase went through and nothing after it could be saved.
  h.storage.labels.updateIf = async () => { throw new Error("the request ended"); };
  assert.match(text(await buy()), /Something went wrong/);
  h.storage.labels.updateIf = updateIf;
  assert.equal((await h.label()).status, "buying");
  assert.match(text(await h.press("check:order%3A1")), /buying a label for this order right now/, "it may still be in flight for a minute");
  assert.equal(h.pb.of("find").length, 0);
  tick(61_000);
  assert.match((await h.press("check:order%3A1")).toast.message, /Label bought/);
  assert.equal(h.pb.of("buy").length, 1);
});

test("two presses at once buy one label", async t => {
  const h = await ready(t), first = await h.quote("order:1"), second = await h.quote("order:1");
  await Promise.all([first.buy(), second.buy()]);
  assert.equal(h.pb.of("buy").length, 1);
  const rows = await h.rows("labels");
  assert.deepEqual(rows.map(row => row.status), ["bought"]);
  assert.match(text(await second.buy()), /already has a label/);
  assert.equal(h.pb.of("buy").length, 1);
});

test("a purchase Pitney Bowes cannot find needs a confirmation for exactly that order, address and boxes", async t => {
  const h = await ready(t), tick = clock(t);
  h.pb.on.buy = lost;
  await h.buy("order:1");
  const first = await h.label();
  delete h.pb.on.buy;
  tick(1000);
  const asked = await h.press("check:order%3A1");
  assert.match(text(asked), /did not find the last label/);
  const values = { boxId: first.box.boxId, weightOz: "28", service: "PM" };

  // Unticked, the form only looks again.
  await h.submit(buyAction(asked), { ...values, buyAgain: false });
  assert.equal(h.pb.of("buy").length, 1);

  // Ticked, but the ship-from address changed since: it is asked again, not used.
  const stale = buyAction(await h.press("check:order%3A1"));
  await h.setting("save:ship-from", { name: "Demo Shop", line1: "9 New Rd", city: "Shiptown", region: "NY", postalCode: "10001" });
  const again = await h.submit(stale, { ...values, buyAgain: true });
  assert.equal(h.pb.of("buy").length, 1);

  const bought = await h.submit(buyAction(again), { ...values, buyAgain: true });
  assert.match(bought.toast.message, /Label bought/);
  assert.equal(h.pb.of("buy").length, 2);
  assert.deepEqual((await h.rows("labels")).map(row => row.status).sort(), ["bought", "replaced"]);
  assert.notEqual(h.pb.of("buy")[1].transactionId, first.labelId);
  // The same confirmation again buys nothing more.
  await h.submit(buyAction(again), { ...values, buyAgain: true });
  assert.equal(h.pb.of("buy").length, 2);
});

test("a replacement can be packed differently when the lost purchase's box is gone", async t => {
  const h = await ready(t), tick = clock(t);
  h.pb.on.buy = lost;
  const page = await h.buy("order:1");
  assert.ok(blocks(page).some(block => block.type === "banner" && block.title === "Not confirmed"));
  delete h.pb.on.buy;
  await h.setting("remove_box", (await h.label()).box.boxId);
  await h.setting("save:boxes", { name: "Large", lengthIn: "12", widthIn: "9", heightIn: "6", weightOz: "5" });
  tick(1000);
  const asked = form(await h.press("check:order%3A1"), "buy:"), boxId = asked.fields.find(field => field.action_id === "boxId").initial_value;
  const bought = await h.submit(asked.submit.action_id, { boxId, weightOz: "31", service: "PM", buyAgain: true });
  assert.match(bought.toast.message, /Label bought/);
  const { parcel } = h.pb.of("buy")[1].body;
  assert.deepEqual([parcel.dimension.length, parcel.weight.weight], [12, 31]);
});

test("after 24 hours a miss is not proof, so the person is told to look at Pitney Bowes first", async t => {
  const h = await ready(t), tick = clock(t);
  h.pb.on.buy = lost;
  await h.buy("order:1");
  tick(25 * HOUR);
  const page = text(await h.press("check:order%3A1"));
  assert.match(page, /cannot tell whether the last label was bought/);
  assert.match(page, /I checked my Pitney Bowes transactions and the last label was not bought/);
});

test("a purchase made with another Pitney Bowes account is never looked up, replaced or cancelled with this one", async t => {
  const h = await ready(t), tick = clock(t);
  h.pb.on.buy = lost;
  await h.buy("order:1");
  await h.setting("save:pitney", { shipperId: "9000000002" });
  tick(61_000);
  assert.match(text(await h.press("check:order%3A1")), /different Pitney Bowes account/);
  await h.sync({ poll: true });
  assert.equal(h.pb.of("find").length, 0);
  await h.setting("save:pitney", { shipperId: "9000000001" });
  assert.match(text(await h.press("check:order%3A1")), /did not find the last label/);
});

test("a refused purchase bought nothing: the reason shows and the order can be tried again", async t => {
  const h = await ready(t);
  h.pb.on.buy = () => refusal(400, "Insufficient postage balance");
  const page = await h.buy("order:1");
  assert.match(text(page), /Pitney Bowes said: Insufficient postage balance/);
  assert.ok(form(page, "prices:"));
  assert.equal((await h.rows("orders"))[0].openLabel, "no");
  delete h.pb.on.buy;
  assert.match((await h.buy("order:1")).toast.message, /Label bought/);
});

test("a sign-in Pitney Bowes drops in the middle buys nothing and the next press signs in again", async t => {
  const h = await ready(t), { buy } = await h.quote("order:1");
  h.pb.on.buy = () => refusal(401, "expired token");
  assert.match(text(await buy()), /could not sign in to Pitney Bowes/);
  delete h.pb.on.buy;
  const signIns = h.pb.of("oauth").length;
  assert.match((await h.buy("order:1")).toast.message, /Label bought/);
  assert.equal(h.pb.of("oauth").length, signIns + 1);
});

test("an answer that is not a label is never called one", async t => {
  for (const answer of [() => new Response("oops", { status: 502 }), () => new Response("<html>"), () => Response.json({}), () => refusal(429, "slow down"),
    () => Response.json({ shipmentId: "x", parcelTrackingNumber: "a\nb", rates: [{ totalCarrierCharge: 5 }] }), () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })]) {
    const h = await ready(t);
    h.pb.on.buy = answer;
    await h.buy("order:1");
    assert.equal((await h.label()).status, "unknown");
  }
});

test("prices quoted for an order, box or address that changed are thrown away, before and after they are shown", async t => {
  const h = await ready(t);
  h.pb.on.rates = async call => {
    delete h.pb.on.rates;
    await h.storage.orders.updateIf("order:1", { where: {}, set: { version: 2, record: { ...(await h.storage.orders.get("order:1")).record, version: 2 } } });
    return h.pb.fetch(call.url, { method: "POST", redirect: "manual", headers: { authorization: call.authorization }, body: text(call.body) });
  };
  const changed = (await h.quote("order:1")).page;
  assert.match(text(changed), /The order changed since this page opened/);
  assert.equal(form(changed, "buy:"), undefined);

  const { buy } = await h.quote("order:1", { version: 2 }), [{ boxes: [box] }] = await h.rows("config");
  await h.setting(`save:boxes:${box.boxId}`, { name: "Small", lengthIn: "20", widthIn: "6", heightIn: "4", weightOz: "3" });
  assert.match(text(await buy()), /get new prices before buying/);
  const second = await h.quote("order:1", { version: 2 });
  await h.sync({ orders: [order(1, { version: 3, shipTo: { ...order(1).shipTo, line1: "9 Corrected Way" } })] });
  assert.match(text(await second.buy()), /get new prices before buying/);
  assert.equal(h.pb.of("buy").length, 0);
});

test("an order that changes between the check and the claim is not bought for", async t => {
  const h = await ready(t), { buy } = await h.quote("order:1"), { compareAndSet } = h.storage.labels;
  h.storage.labels.compareAndSet = async (...args) => {
    await h.sync({ orders: [order(1, { version: 2 })] });
    return compareAndSet.apply(h.storage.labels, args);
  };
  assert.match(text(await buy()), /nothing was bought here/);
  assert.equal(h.pb.of("buy").length, 0);
  assert.deepEqual(await h.rows("labels"), [], "a purchase that was never sent leaves no row");
});

test("a real order gets no sandbox label and no prices, whatever is pressed", async t => {
  const h = await shipHost(t);
  await h.sync({ orders: [order(1, { test: false })] });
  const page = await h.open("order:1");
  assert.match(text(page), /Live postage is not available yet/);
  assert.equal(blocks(page).some(block => block.type === "form"), false);
  assert.match(text((await h.quote("order:1")).page), /cannot price a real order/);
  assert.match(text(await h.practice("order:1")), /makes no label for a real order/);
  assert.deepEqual(h.pb.calls, []);
});

test("a practice label asks Pitney Bowes nothing and works without keys", async t => {
  const h = await ready(t);
  await h.setting("remove_pitney");
  h.pb.calls.length = 0;
  const page = await h.practice("order:1");
  assert.match(page.toast.message, /Practice label made/);
  assert.match((await h.label()).tracking, /^TEST\d{18}$/);
  await cancel(h, (await h.label()).labelId);
  assert.equal((await h.label()).status, "cancelled");
  assert.deepEqual(h.pb.calls, []);
});

test("cancelling saves Cancellation unconfirmed before asking, then cancels once Pitney Bowes confirms", async t => {
  const h = await ready(t);
  await h.buy("order:1");
  const { labelId } = await h.label();
  h.pb.on.void = async () => {
    assert.equal((await h.label()).status, "cancel_pending");
    assert.deepEqual((await h.sync({ poll: true })).labels, [], "Commerce is not told of a label that may be void");
    return Response.json({ status: "INITIATED" });
  };
  const page = await cancel(h, labelId);
  assert.match(page.toast.message, /^Label cancelled\.$/, "nothing was charged, so no refund is promised");
  assert.ok(form(page, "prices:"), "another label can be bought");
  assert.deepEqual([(await h.label()).status, (await h.label()).refund], ["cancelled", "INITIATED"]);
  assert.deepEqual((await h.sync({ poll: true })).labels, []);
});

const answered = (status, body) => () => Response.json(body, { status });
const coded = (status, errorCode, message) => answered(status, { errors: [{ errorCode, message }] });
for (const [name, answer, expected] of [
  ["a lost answer", lost, "cancel_pending"],
  ["a server error", answered(503, {}), "cancel_pending"],
  ["a throttle", coded(429, "1070003", "Shipment has already been cancelled"), "cancel_pending"],
  ["a refused sign-in naming a cancel code", coded(401, "1070003", "Shipment has already been cancelled"), "cancel_pending"],
  ["a forbidden answer naming the void window", coded(403, "1070001", "The void window has passed"), "cancel_pending"],
  ["a refusal that proves nothing", coded(400, "1070099", "Something else"), "cancel_pending"],
  ["a success that says nothing", answered(200, {}), "cancel_pending"],
  ["a success that also carries an error", answered(200, { status: "INITIATED", errors: [{ errorCode: "1", message: "no" }] }), "cancel_pending"],
  ["an answer that contradicts itself", coded(400, "1070003", "The void window has passed"), "cancel_pending"],
  ["already cancelled, by code", coded(400, "1070003", "Shipment has already been cancelled"), "cancelled"],
  ["already cancelled, by words", answered(400, { message: "The shipment has already been voided." }), "cancelled"],
  ["an approved refund", answered(200, { refundStatus: "APPROVED" }), "cancelled"],
  ["proof the label is still live", coded(400, "1070001", "The void window has passed"), "bought"],
]) {
  test(`cancel, ${name}: the label is ${expected}`, async t => {
    const h = await ready(t);
    await h.buy("order:1");
    const { labelId } = await h.label();
    h.pb.on.void = answer;
    const page = await cancel(h, labelId);
    assert.equal((await h.label()).status, expected);
    assert.equal(Boolean(button(page, "Print label")), expected === "bought");
    assert.equal(Boolean(button(page, "Check cancellation")), expected === "cancel_pending");
    assert.equal(Boolean(form(page, "prices:")), expected === "cancelled");
    assert.equal((await h.sync({ poll: true })).labels.length, expected === "bought" ? 1 : 0);
  });
}

test("an unconfirmed cancellation blocks a replacement until Check cancellation settles it", async t => {
  const h = await ready(t), { buy } = await h.quote("order:1");
  await buy();
  const { labelId } = await h.label();
  h.pb.on.void = call => { h.pb.voided.add(call.id); lost(); };
  await cancel(h, labelId);
  assert.match(text(await buy()), /cancellation is not confirmed/);
  delete h.pb.on.void;
  const page = await cancel(h, labelId);
  assert.match(page.toast.message, /Label cancelled/);
  assert.equal(h.pb.of("void").length, 2);
});

test("a cancel that cannot sign in changes nothing, and two presses at once void once", async t => {
  const h = await ready(t);
  await h.buy("order:1");
  const { labelId } = await h.label();
  h.kv.rows.clear();
  h.pb.on.oauth = () => new Response(null, { status: 503 });
  assert.match(text(await cancel(h, labelId)), /could not sign in/);
  assert.equal((await h.label()).status, "bought");
  delete h.pb.on.oauth;
  await Promise.all([cancel(h, labelId), cancel(h, labelId)]);
  assert.equal(h.pb.of("void").length, 1);
  assert.equal((await h.label()).status, "cancelled");
});

test("a label USPS has scanned cannot be cancelled, and Pitney Bowes is not asked", async t => {
  const h = await ready(t);
  await h.buy("order:1");
  const { labelId } = await h.label();
  h.pb.on.track = () => Response.json({ status: "InTransit", scanDetailsList: [{ eventDate: "2026-12-30", eventTime: "10:00:00", eventTimeOffset: "-05:00", packageStatus: "InTransit", scanDescription: "Arrived" }] });
  const tracked = await h.press("track:order%3A1", labelId);
  assert.match(tracked.toast.message, /Tracking updated/);
  assert.match(text(tracked), /In transit · Dec 30, 2026/);
  assert.match(text(await cancel(h, labelId)), /USPS already has this package \(in transit\)/);
  assert.equal(h.pb.of("void").length, 0);
  // An older scan arriving later never moves it back, and Delivered stays Delivered.
  const scan = (packageStatus, eventDate) => () => Response.json({ scanDetailsList: [{ eventDate, eventTime: "10:00:00", eventTimeOffset: "+00:00", packageStatus }] });
  h.pb.on.track = scan("Delivered", "2026-12-31");
  await h.press("track:order%3A1", labelId);
  h.pb.on.track = scan("OutForDelivery", "2027-01-05");
  await h.press("track:order%3A1", labelId);
  assert.deepEqual([(await h.label()).deliveryState, (await h.label()).dueAt], ["delivered", null]);
});
