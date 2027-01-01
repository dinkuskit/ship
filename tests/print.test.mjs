import test from "node:test";
import assert from "node:assert/strict";
import { KEYS, order, printToken, refusal, shipHost, LABELS } from "./ship-host.mjs";

// The public label route: a signed five-minute link to one label's PDF.

const DAY = 86_400_000;
async function bought(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await shipHost(t);
  await h.sync({ orders: [order(1)] });
  const token = printToken(await h.buy("order:1"));
  return { h, token, tick: ms => t.mock.timers.tick(ms), fresh: async () => printToken(await h.open("order:1")) };
}

test("a print link serves the label's PDF, keeps a copy, and is private", async t => {
  const { h, token, tick, fresh } = await bought(t);
  const first = await h.print(token);
  assert.deepEqual([first.status, first.body, first.headers["content-type"], first.headers["cache-control"], first.headers["x-content-type-options"]],
    [200, "%PDF-1.4 /usps/USPS-demo-1.pdf", "application/pdf", "private, no-store", "nosniff"]);
  tick(90 * DAY);
  assert.equal((await h.print(await fresh())).body, first.body);
  assert.deepEqual([h.pb.of("pdf").length, h.pb.of("reprint").length], [1, 0], "later prints ask nobody");
});

test("a forged, altered, expired or missing token opens nothing", async t => {
  const { h, token, tick } = await bought(t), [id, expires, signature] = token.split(".");
  const other = `shp${"a".repeat(22)}`;
  for (const bad of [undefined, null, "", "x", [token, token], `${id}.${expires}`, `${other}.${expires}.${signature}`, `${id}.${Number(expires) + 9}.${signature}`, `${id}.${expires}.${"A".repeat(43)}`, `${token}.x`]) {
    const answer = await h.print(bad);
    assert.equal(answer.status, 404, String(bad));
    assert.match(answer.headers["content-type"], /text\/plain/);
  }
  tick(5 * 60_000 + 1000);
  assert.equal((await h.print(token)).status, 410);
  assert.equal(h.calls, 0, "an expired link costs nothing");
  assert.equal(h.pb.of("pdf").length, 0);
});

test("a cancelled label, or one whose cancellation is unconfirmed, does not print from a link made before, or during a download", async t => {
  const { h, token } = await bought(t), { labelId } = await h.label();
  h.pb.on.pdf = async () => {
    h.pb.on.void = () => { throw new Error("lost"); };
    await h.press("cancel:order%3A1", labelId);
    return new Response("%PDF-1.4 late");
  };
  const during = await h.print(token);
  assert.deepEqual([during.status, /Do not mail/.test(during.body)], [409, true]);
  assert.deepEqual(await h.rows("pdfs"), []);
  delete h.pb.on.void;
  await h.press("cancel:order%3A1", labelId);
  assert.match((await h.print(token)).body, /was cancelled/);
});

test("once Pitney Bowes's link expired the label is reprinted, at most three times, and a failed download spends no more", async t => {
  const { h, tick, fresh } = await bought(t);
  tick(2 * DAY);
  h.pb.on.pdf = () => new Response(null, { status: 503 });
  assert.equal((await h.print(await fresh())).status, 503);
  assert.equal((await h.print(await fresh())).status, 503);
  assert.deepEqual([h.pb.of("reprint").length, (await h.label()).reprints], [1, 1], "the new link is tried again first");
  tick(2 * DAY);
  h.kv.rows.clear();
  h.pb.on.oauth = () => new Response(null, { status: 503 });
  assert.equal((await h.print(await fresh())).status, 503);
  assert.equal((await h.label()).reprints, 1, "a failed sign-in is not a reprint");
  delete h.pb.on.oauth;
  h.pb.on.reprint = () => new Response(null, { status: 500 });
  await h.print(await fresh());
  await h.print(await fresh());
  assert.equal((await h.print(await fresh())).status, 410);
  assert.deepEqual([h.pb.of("reprint").length, h.pb.of("buy").length], [3, 1]);
});

test("a reprint that carries the PDF itself is served and kept; a refused one stops asking", async t => {
  const { h, tick, fresh } = await bought(t);
  tick(2 * DAY);
  h.pb.on.reprint = ({ id }) => Response.json({ shipmentId: id, documents: [{ type: "SHIPPING_LABEL", contentType: "BASE64", fileFormat: "PDF", pages: [{ contents: btoa("%PDF-1.4 inline") }] }] });
  assert.equal((await h.print(await fresh())).body, "%PDF-1.4 inline");
  assert.equal((await h.print(await fresh())).body, "%PDF-1.4 inline");
  assert.equal(h.pb.of("reprint").length, 1);
});

test("a reprint rejected with 401 restores the reserved attempt so recovery succeeds", async t => {
  const { h, tick, fresh } = await bought(t);
  tick(2 * DAY);
  // Burn 2 real reprint attempts with 500s so only the 3rd attempt remains.
  h.pb.on.reprint = () => new Response(null, { status: 500 });
  assert.equal((await h.print(await fresh())).status, 503);
  assert.equal((await h.print(await fresh())).status, 503);
  assert.equal((await h.label()).reprints, 2);
  // Now Pitney Bowes rejects our cached OAuth token with 401: not_started must restore the attempt.
  h.pb.on.reprint = () => new Response(null, { status: 401 });
  assert.equal((await h.print(await fresh())).status, 503);
  assert.equal((await h.label()).reprints, 2, "reprint 401 must not consume the last attempt");
  // Once auth recovers, the 3rd attempt succeeds and returns the PDF instead of 410.
  delete h.pb.on.reprint;
  const recovered = await h.print(await fresh());
  assert.equal(recovered.status, 200);
  assert.match(recovered.body, /^%PDF-/);
  assert.equal((await h.label()).reprints, 3);
});

test("a refused reprint is final", async t => {
  const { h, tick, fresh } = await bought(t);
  tick(2 * DAY);
  h.pb.on.reprint = () => refusal(404, "Shipment not found");
  assert.equal((await h.print(await fresh())).status, 410);
  assert.equal((await h.print(await fresh())).status, 410);
  assert.equal(h.pb.of("reprint").length, 1);
});

test("only a PDF of at most 1.5 MB from Pitney Bowes's label host is served", async t => {
  for (const pdf of [() => new Response("<html>"), () => new Response(`%PDF-${"x".repeat(1_500_000)}`), () => new Response("%PDF-", { status: 404 })]) {
    const { h, token } = await bought(t);
    h.pb.on.pdf = pdf;
    assert.equal((await h.print(token)).status, 503);
    t.mock.timers.reset();
  }
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await shipHost(t);
  await h.sync({ orders: [order(1)] });
  for (const contents of ["https://elsewhere.example/label.pdf", "http://stg-labels-cls.gcs.pitneybowes.com/a.pdf", `${LABELS}.elsewhere.example/a.pdf`, "https://user@stg-labels-cls.gcs.pitneybowes.com/a.pdf"]) {
    h.pb.on.buy = call => { h.pb.sell(call.transactionId, "PM"); const label = h.pb.label(h.pb.sold.get(call.transactionId)); label.documents[0].contents = contents; return Response.json(label); };
    await h.buy("order:1");
    const { labelId, status, pdfUrl } = await h.label();
    assert.deepEqual([status, pdfUrl], ["bought", null], "it was paid for, so it is recorded; the link is never opened");
    await h.press("cancel:order%3A1", labelId);
  }
  assert.equal(h.pb.of("pdf").length, 0);
});

test("a practice label prints without Pitney Bowes, and says what it is", async t => {
  const h = await shipHost(t);
  await h.sync({ orders: [order(1, { shipTo: { ...order(1).shipTo, name: "Demo (Shopper)" } })] });
  const { status, body } = await h.print(printToken(await h.practice("order:1")));
  assert.equal(status, 200);
  assert.match(body, /^%PDF-1\.4/);
  for (const words of [/TEST - NOT POSTAGE/, /DO NOT MAIL/, /USPS Priority Mail/, /Demo \\\(Shopper\\\)/]) assert.match(body, words);
  assert.deepEqual(h.pb.calls, []);
});

test("a store whose site address EmDash does not know links to the address the page was opened on", async t => {
  const h = await shipHost(t, { siteUrl: "" });
  await h.sync({ orders: [order(1)] });
  assert.equal((await h.print(printToken(await h.buy("order:1")))).status, 200);
  assert.doesNotMatch(JSON.stringify([...h.kv.rows, ...await h.rows("labels"), h.logs]), new RegExp(`${KEYS.apiSecret}|demo-token`), "neither the secret nor the pass is kept in the clear");
});
