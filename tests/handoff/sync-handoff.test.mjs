import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { button, buyAction, form, KEYS, pitneyBowes, SHIP_FROM, BOX } from "../ship-host.mjs";
import { signer } from "../mcp-approval.mjs";
import { emdashStore, order, PLUGIN, SHOPPER, trace } from "./harness.mjs";

// The built plugin inside EmDash's own dispatch, sandbox, storage and encrypted settings, end to end (harness.mjs says
// what stands in). tests/*.test.mjs have each route's own rules.

const at = (orderId, version) => ({ orderId, version });
async function newStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "ship-handoff-")), pitney = pitneyBowes();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await emdashStore({ pitney, dir });
  t.after(() => store.stop());
  const admin = await store.signIn("owner@example.test", 50), editor = await store.signIn("packer@example.test", 40);
  const press = async (who, input) => {
    const answer = await store.press(who, input);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.data;
  };
  const submit = (who, action_id, values, page = "/shipping") => press(who, { type: "form_submit", action_id, values, page });
  const click = (who, action_id, value) => press(who, { type: "block_action", action_id, value });
  for (const [name, values] of [["pitney", KEYS], ["ship-from", SHIP_FROM], ["boxes", BOX]]) {
    assert.equal((await submit(admin, `save:${name}`, values, "/shipping-settings")).toast?.type, "success", name);
  }
  /** An Editor prices the order's prefilled package and buys it with the service named. */
  const buy = async (orderId, service = "PM") => {
    const prices = form(await click(editor, "open", orderId), "prices:");
    const values = Object.fromEntries(prices.fields.map(field => [field.action_id, field.initial_value]));
    return submit(editor, buyAction(await submit(editor, prices.submit.action_id, values)), { service });
  };
  return { dir, pitney, store, admin, editor, press, submit, click, buy };
}

test("only the store's own code reaches sync: anonymous, Administrator and API-token requests change nothing", async t => {
  const { store, admin, editor, click, buy } = await newStore(t);
  await store.sync({ orders: [order(1)] });
  await buy("order:1");
  const { labels: [label] } = await store.sync({ poll: true });
  assert.equal(label.orderId, "order:1");
  // Everything a caller could want: an order to write, a bought label to acknowledge, labels to read.
  const wanted = { orders: [order(2)], done: [label.eventId], poll: true };
  const callers = [
    ["anonymous HTTP", {}, 401, "UNAUTHORIZED"],
    ["anonymous HTTP, unknown API token", { Authorization: "Bearer ec_pat_unknown" }, 401, "INVALID_TOKEN"],
    ["Editor, signed in", editor, 403, "FORBIDDEN"],
    ["API token without admin scope", await store.apiToken(admin, ["content:read"]), 403, "INSUFFICIENT_SCOPE"],
    ["Administrator, signed in", admin, 400, "ROUTE_ERROR"],
    ["Administrator's API token, admin scope", await store.apiToken(admin, ["admin"]), 400, "ROUTE_ERROR"],
  ];
  for (const [who, headers, status, code] of callers) {
    const answer = await store.http("POST", `/plugins/${PLUGIN}/sync`, wanted, headers);
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code], `${who}: ${JSON.stringify(answer.body)}`);
    // EmDash lets an Administrator into a private route; the route itself then refuses anyone signed in.
    if (code === "ROUTE_ERROR") assert.match(answer.body.error.message, /\bSTORE_ONLY: /);
    assert.match(JSON.stringify(await click(admin, "open", "order:2")), /Ship does not have this order/, `${who} wrote an order`);
    trace("1 callers", `${who}: ${status} ${code}${code === "ROUTE_ERROR" ? " (STORE_ONLY)" : ""}, order written=no`);
  }
  assert.deepEqual((await store.sync({ poll: true })).labels, [label], "the label is still waiting: nobody acknowledged it");
  // In-process too, a refusal is EmDash's ROUTE_ERROR with the route's code in the message (docs/contracts/ship-sync-v1.md).
  await assert.rejects(store.sync({ orders: "all" }), /"code":"ROUTE_ERROR".*\bBAD_SYNC_REQUEST: /);
  assert.deepEqual(await store.sync({ ...wanted, orders: [order(2, { email: SHOPPER })] }), { status: "ok", taken: [at("order:2", 1)], labels: [], done: [label.eventId] });
  trace("1 callers", "store's own code, nobody signed in: ok, taken=order:2 v1, done=1 label");
});

test("price, buy, print, track and cancel in the sandbox, with the keys encrypted and nobody but Pitney Bowes called", async t => {
  const { dir, pitney, store, editor, click, buy } = await newStore(t);
  await store.sync({ orders: [order(1, { email: SHOPPER })] });
  const bought = await buy("order:1");
  assert.match(bought.toast.message, /Label bought, \$9\.35 sandbox/);

  // Print label is opened by a browser that is signed in to nothing.
  const link = button(bought, "Print label").target.url, pdf = await store.visit(link);
  assert.deepEqual([pdf.status, await pdf.text()], [200, "%PDF-1.4 /usps/USPS-demo-1.pdf"]);
  assert.deepEqual(["content-type", "cache-control", "x-content-type-options"].map(name => pdf.headers.get(name)), ["application/pdf", "private, no-store", "nosniff"]);
  assert.match(pdf.headers.get("content-disposition"), /^inline; /);
  assert.equal((await store.visit(link.replace(/.$/, last => last === "A" ? "Q" : "A"))).status, 404);
  assert.equal((await store.visit(link.replace(/\?.*/, ""))).status, 404);
  trace("2 print", "signed link: 200 application/pdf, private, no-store, nosniff; altered or missing token: 404");

  const { action_id, value } = button(bought, "Check tracking");
  assert.match((await click(editor, action_id, value)).toast.message, /no scans/);
  const cancelled = await click(editor, button(bought, "Cancel label").action_id, value);
  assert.match(cancelled.toast.message, /Label cancelled/);
  assert.equal((await store.visit(link)).status, 409, "the link made before the cancel opens nothing");
  assert.deepEqual((await store.sync({ poll: true })).labels, []);
  assert.deepEqual(["rates", "buy", "track", "void"].map(kind => pitney.of(kind).length), [3, 1, 1, 1]);

  // A public DNS lookup is EmDash checking the host before it lets the plugin out.
  assert.deepEqual([...new Set(store.outside)].filter(origin => !origin.includes("cloudflare-dns")).sort(), ["https://shipping-api-sandbox.pitneybowes.com", "https://stg-labels-cls.gcs.pitneybowes.com"]);
  const disk = ["store.db", "store.db-wal"].map(name => { try { return readFileSync(join(dir, name), "latin1"); } catch { return ""; } }).join("");
  assert.match(disk, /USPS-demo-1/, "this is the store's database");
  for (const secret of [KEYS.apiSecret, KEYS.apiKey, "demo-token", SHOPPER]) assert.ok(!disk.includes(secret), `${secret} is on disk in the clear`);
  trace("2 secrets", "outside hosts: Pitney Bowes's two sandbox hosts; API key, secret, pass and shopper email not on disk in the clear");
});

test("a manual shipment needs no Commerce, and two staff pressing Buy label at once buy one label", async t => {
  const { pitney, store, editor, submit, buy } = await newStore(t);
  const made = await submit(editor, "create-manual", { name: "Demo Friend", line1: "3 Hand Rd", city: "Testville", region: "CA", postalCode: "90000", lengthIn: "10", widthIn: "7", heightIn: "3", weightOz: "20" });
  const prices = form(made, "prices:"), orderId = decodeURIComponent(prices.submit.action_id.split(":")[2]);
  const pages = await Promise.all([buy(orderId, "GA"), buy(orderId, "GA")]);
  assert.equal(pages.filter(page => page.toast?.type === "success").length >= 1, true);
  assert.equal(pitney.of("buy").length, 1);
  assert.deepEqual((await store.sync({ poll: true })).labels, [], "Commerce is never told of it");
  trace("3 manual", "two presses at once: 1 purchase at Pitney Bowes, 0 labels offered to Commerce");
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

test("labels settle by exact version, and late and repeated handoffs change nothing", async t => {
  const { store, editor, click, buy } = await newStore(t), shop = commerce(order(1));
  await store.sync({ orders: [shop.order] });
  const stale = button(await buy("order:1"), "Cancel label"), late = shop.order;
  shop.correct("9 Corrected Way");
  const second = await store.sync({ orders: [shop.order] });
  assert.deepEqual([second.taken, second.labels.map(label => label.version)], [[at("order:1", 2)], [1]]);
  const refused = shop.settle(second.labels);
  assert.deepEqual([refused.completed, shop.order.status], [[], "processing"]);

  // Version 1 turns up late, twice at once.
  for (const answer of await Promise.all([store.sync({ orders: [late] }), store.sync({ orders: [late] })])) assert.deepEqual([answer.status, answer.taken], ["ok", [at("order:1", 1)]]);
  assert.match(JSON.stringify(await click(editor, "open", "order:1")), /9 Corrected Way/);
  for (let times = 0; times < 2; times++) assert.deepEqual(await store.sync({ done: refused.done }), { status: "ok", taken: [], labels: [], done: refused.done });

  // Staff cancel the old label and buy one for version 2. The first answer that lists it is lost.
  await click(editor, stale.action_id, stale.value);
  await buy("order:1");
  const lost = await store.sync({ poll: true }), repeated = await store.sync({ poll: true });
  assert.deepEqual(repeated, lost);
  const settled = shop.settle(repeated.labels);
  assert.deepEqual([settled.completed, shop.order.status, shop.order.version], [settled.done, "completed", 3]);
  for (let times = 0; times < 3; times++) assert.deepEqual(await store.sync({ orders: [shop.order], done: settled.done }), { status: "ok", taken: [at("order:1", 3)], labels: [], done: settled.done });
  assert.ok(button(await click(editor, "open", "order:1"), "Print label"), "a completed order still prints its label");
  trace("4 versions", "v1 label completes nothing after a correction; v2 label completes v2 once; 3 replays give 3 identical answers");
});

test("EmDash discovers and dispatches native MCP in workerd; Editor HTTP purchase is forbidden", async t => {
  const { store, pitney, admin, editor } = await newStore(t);
  await store.sync({ orders: [order(1)] });
  assert.deepEqual(await store.runtime.getEnabledPluginMcpTools(), [], "off without MCP consent");
  const consent = who => store.http("PUT", `/admin/plugins/${PLUGIN}/mcp`, { enabled: true }, who);
  assert.equal((await consent(editor)).status, 403);
  assert.equal((await consent(admin)).status, 200);
  const tools = await store.runtime.getEnabledPluginMcpTools();
  assert.equal(tools.length, 5);
  const actor = { id: "owner", email: "owner@example.test", role: 50, name: "Demo", createdAt: new Date().toISOString() };
  const invoke = async (name, input) => {
    const tool = tools.find(entry => entry.name === name);
    const answer = await store.runtime.handlePluginMcpTool(PLUGIN, name, tool.route, tool.inputSchema.parse(input), actor.id,
      new Request("https://shop.example.test/_emdash/api/mcp", { headers: { "Content-Type": "application/json" } }), actor);
    assert.equal(answer.success, true, JSON.stringify(answer));
    return tool.outputSchema.parse(answer.data);
  };
  const { shipments: [{ orderId, version }] } = await invoke("ship_shipments_list", {});
  const { boxes: [{ boxId }] } = await invoke("ship_shipment_show", { orderId });
  const parcel = { orderId, version, boxId, weightOz: 28 };
  assert.equal((await invoke("ship_quote_rates", parcel)).rates.length, 3);
  const { proposal } = await invoke("ship_prepare_label_preview", { ...parcel, service: "PM" });
  const human = signer(), input = human.approve(proposal, actor.id);
  assert.equal((await store.saveSettings(admin, { label_approval_key: human.key })).status, 200);
  const denied = await store.http("POST", `/plugins/${PLUGIN}/buy-label`, input, editor);
  assert.deepEqual([denied.status, denied.body.error.code], [403, "FORBIDDEN"]);
  assert.equal(pitney.of("buy").length, 0);
  const bought = await invoke("ship_buy_label", input);
  assert.equal(bought.priceCents, 935);
  assert.deepEqual(await invoke("ship_buy_label", input), bought);
  assert.equal(pitney.of("buy").length, 1);
});
