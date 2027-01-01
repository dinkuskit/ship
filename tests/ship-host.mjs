import { readFileSync } from "node:fs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { PluginStorageRepository } from "emdash/internal/plugins/host";
import { createDialect } from "emdash/db/sqlite";
import { Kysely, sql } from "kysely";
import plugin from "../dist/plugin.mjs";
import { withBridgeBudget } from "./bridge-budget.mjs";

/*
 * The built plugin on EmDash's own plugin storage (SQLite in memory, with the manifest's indexes) and a stand-in
 * for Pitney Bowes that remembers what it sold. Every call runs under the sandbox's 30-call meter. All values are synthetic.
 */
const manifest = JSON.parse(readFileSync(new URL("../dist/manifest.json", import.meta.url), "utf8"));
export const API = "https://shipping-api-sandbox.pitneybowes.com";
export const LABELS = "https://stg-labels-cls.gcs.pitneybowes.com";
export const SITE = "https://shop.example.test";
export const KEYS = { apiKey: "demo-key", apiSecret: "demo-secret", shipperId: "9000000001" };
export const SHIP_FROM = { name: "Demo Shop", company: "", line1: "2 Warehouse Rd", line2: "", city: "Shiptown", region: "New York", postalCode: "10001" };
export const BOX = { name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" };
export const PRICES = { UGA: 6.15, PM: 9.35, EM: 31.4 };
export const text = value => JSON.stringify(value);
export const refusal = (status, message, errorCode) => Response.json({ errors: [{ errorCode, message }] }, { status });

/** Pitney Bowes, standing in. `on.<call>` replaces one kind of answer: oauth, rates, buy, find, void, reprint, track or pdf. */
export function pitneyBowes() {
  const pb = {
    calls: [], on: {}, sold: new Map(), voided: new Set(),
    of: kind => pb.calls.filter(call => call.kind === kind),
    label(shipment) {
      return { shipmentId: shipment.id, parcelTrackingNumber: shipment.tracking, rates: [{ serviceId: shipment.service, carrier: "USPS", totalCarrierCharge: PRICES[shipment.service] }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", contents: `${LABELS}/usps/${shipment.id}.pdf` }] };
    },
    sell(transactionId, service) {
      const n = pb.sold.size + 1, shipment = { id: `USPS-demo-${n}`, service, tracking: `9400100000000000000${String(n).padStart(3, "0")}` };
      pb.sold.set(transactionId, shipment);
      return Response.json(pb.label(shipment));
    },
    async fetch(address, init = {}) {
      const url = new URL(address), sent = init.body ? await new Response(init.body).text() : "", body = sent.startsWith("{") ? JSON.parse(sent) : undefined;
      const headers = new Headers(init.headers), [, id] = /^\/shippingservices\/v1\/shipments\/(.+)$/.exec(url.pathname) ?? [];
      const kind = url.origin === LABELS ? "pdf" : url.origin !== API ? null : url.pathname === "/oauth/token" ? "oauth" : url.pathname.endsWith("/v1/rates") ? "rates"
        : url.pathname.includes("/v1/tracking/") ? "track" : init.method === "POST" ? "buy" : init.method === "DELETE" ? "void" : id ? "reprint" : "find";
      if (!kind) throw new Error(`the plugin reached ${url.origin}`);
      if (init.redirect !== "manual") throw new Error(`${kind} would follow a redirect`);
      const call = { kind, url, body, id, transactionId: headers.get("x-pb-transactionid"), authorization: headers.get("authorization") };
      pb.calls.push(call);
      if (pb.on[kind]) return pb.on[kind](call);
      if (kind === "oauth") {
        return call.authorization === `Basic ${btoa(`${KEYS.apiKey}:${KEYS.apiSecret}`)}` ? Response.json({ access_token: "demo-token", expiresIn: "36000" }) : refusal(401, "Invalid client");
      }
      if (kind === "pdf") return new Response(`%PDF-1.4 ${url.pathname}`);
      if (call.authorization !== "Bearer demo-token") return refusal(401, "Invalid token");
      if (kind === "rates") return Response.json({ rates: [{ serviceId: body.rates[0].serviceId, carrier: "USPS", totalCarrierCharge: PRICES[body.rates[0].serviceId] }] });
      if (kind === "buy") return pb.sell(call.transactionId, body.rates[0].serviceId);
      if (kind === "find") {
        const shipment = pb.sold.get(url.searchParams.get("originalTransactionId"));
        return shipment ? Response.json(pb.label(shipment)) : refusal(404, "Not found");
      }
      if (kind === "void") {
        if (pb.voided.has(id)) return refusal(400, "Shipment has already been cancelled", "1070003");
        pb.voided.add(id);
        return Response.json({ status: "INITIATED" });
      }
      if (kind === "reprint") return Response.json(pb.label([...pb.sold.values()].find(shipment => shipment.id === id)));
      return refusal(404, "No tracking");
    },
  };
  return pb;
}

/** EmDash settings or KV: a value and a revision per key. */
function versioned() {
  const rows = new Map();
  let revisions = 0;
  const set = async (key, value) => { rows.set(key, { value: structuredClone(value), revision: String(++revisions) }); };
  return {
    rows, set, get: async key => rows.get(key)?.value ?? null, getVersioned: async key => rows.get(key) ?? null, delete: async key => rows.delete(key),
    async compareAndSet(key, revision, value) {
      if ((rows.get(key)?.revision ?? null) !== revision) return { applied: false };
      await set(key, value);
      return { applied: true, revision: rows.get(key).revision };
    },
    async compareAndDelete(key, revision) { return { applied: rows.get(key)?.revision === revision && rows.delete(key) }; },
  };
}

/** A new store with the plugin installed. `ready` gives it keys, a ship-from address and one box. */
export async function shipHost(t, { ready = true, role = 50, siteUrl = SITE } = {}) {
  const db = new Kysely({ dialect: createDialect({ url: "file::memory:" }) });
  t.after(() => db.destroy());
  await sql`create table _plugin_storage (plugin_id text, collection text, id text, data text, created_at text, updated_at text, revision text, primary key (plugin_id, collection, id))`.execute(db);
  // EmDash migration 077 advances the revision even for updateIf (including same-version sync corrections).
  await sql`create trigger advance_revision after update on _plugin_storage when new.revision = old.revision
    begin update _plugin_storage set revision = lower(hex(randomblob(16))) where rowid = new.rowid; end`.execute(db);
  const pb = pitneyBowes(), settings = versioned(), kv = versioned(), logs = [];
  const storage = Object.fromEntries(Object.entries(manifest.storage).map(([name, { indexes }]) => [name, new PluginStorageRepository(db, manifest.id, name, indexes)]));
  const log = level => async (message, data) => { logs.push({ level, message, data }); };
  const ctx = {
    plugin: { id: manifest.id, version: manifest.version }, site: { url: siteUrl, name: "Shop", locale: "en" }, storage, settings, kv,
    http: { fetch: (url, init) => pb.fetch(url, init) }, log: { error: log("error"), warn: log("warn"), info: log("info"), debug: log("debug") },
  };
  const h = { ctx, pb, logs, storage, settings, kv, calls: 0, role };
  const metered = (label, run) => withBridgeBudget(ctx, { label }, async (meteredCtx, meter) => {
    try { return await run(meteredCtx); } finally { h.calls = meter.calls; }
  });
  const request = { url: `${SITE}/_emdash/api/plugins/${manifest.id}/admin`, method: "POST", headers: {} };
  /** A press on one of the plugin's pages; every answer must be Block Kit EmDash would draw. */
  h.page = async (input, route = {}) => {
    const response = await metered("route:admin", c => plugin.routes.admin.handler({ input: { page: "/shipping", ...input }, ui: { surface: "admin-page", locale: "en", direction: "ltr" },
      user: { id: "u1", email: "staff@example.test", name: "Staff", role: h.role, createdAt: "" }, request, ...route }, c));
    const checked = validateBlockResponse(response);
    if (!checked.valid) throw new Error(`invalid Block Kit: ${text(checked.errors)}`);
    return response;
  };
  h.press = (action_id, value) => h.page({ type: "block_action", action_id, ...(value === undefined ? {} : { value }) });
  h.submit = (action_id, values) => h.page({ type: "form_submit", action_id, values });
  h.open = orderId => h.press("open", orderId);
  h.setting = (action_id, values) => h.page({ type: values && typeof values === "object" ? "form_submit" : "block_action", action_id, values, value: values, page: "/shipping-settings" });
  h.sync = (input, route = {}) => metered("route:sync", c => plugin.routes.sync.handler({ input, request: { url: SITE, method: "POST", headers: {} }, ...route }, c));
  h.print = async token => {
    const answer = await metered("route:label", c => plugin.routes.label.handler({ input: { token }, request: { url: SITE, method: "GET", headers: {} } }, c));
    return { status: answer.status, headers: Object.fromEntries(answer.headers), body: answer.body.kind === "bytes" ? new TextDecoder().decode(answer.body.value) : answer.body.value };
  };
  h.rows = async name => (await storage[name].query({ limit: 100 })).items.map(item => item.data);
  h.label = async () => storage.labels.get((await h.rows("orders"))[0].labelId);
  /** The prices form, then the review's Buy label button: what staff press to buy. */
  h.quote = async (orderId, { version = 1, weightOz = "28", boxId, service = "PM" } = {}) => {
    boxId ??= (await h.rows("config"))[0].boxes[0].boxId;
    const page = await h.submit(`prices:${version}:${encodeURIComponent(orderId)}`, { boxId, weightOz, kind: "sandbox" });
    return { page, buy: () => h.submit(buyAction(page), { service }) };
  };
  h.buy = async (orderId, options) => (await h.quote(orderId, options)).buy();
  h.practice = (orderId, version = 1) => h.rows("config").then(([{ boxes }]) =>
    h.submit(`buy:${version}:${encodeURIComponent(orderId)}:practice`, { boxId: boxes[0].boxId, weightOz: "28", service: "PM", kind: "practice" }));
  if (ready) {
    await h.setting("save:pitney", KEYS);
    await h.setting("save:ship-from", SHIP_FROM);
    await h.setting("save:boxes", BOX);
    pb.calls.length = 0;
  }
  return h;
}

/** The blocks of a page, columns included. */
export const blocks = page => page.blocks.flatMap(block => block.type === "columns" ? [block, ...block.columns.flat()] : [block]);
export const form = (page, prefix) => blocks(page).find(block => block.type === "form" && block.submit.action_id.replace(/^history-order:[^:]*:/, "").startsWith(prefix));
export const buyAction = page => {
  const found = form(page, "buy:");
  if (!found) throw new Error(`no Buy label on this page: ${text(page)}`);
  return found.submit.action_id;
};
export const buttons = page => blocks(page).flatMap(block => block.type === "actions" ? block.elements : block.accessory ? [block.accessory] : []);
export const button = (page, label) => buttons(page).find(element => element.label === label);
export const printToken = page => new URL(button(page, "Print label").target.url).searchParams.get("token");

/** A paid order as Commerce offers it. */
export const order = (n, extra = {}) => ({
  orderId: `order:${n}`, number: 1000 + n, version: 1, status: "processing", test: true, storeName: "Demo Shop",
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
  email: null, completed: null, lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, fulfillment: "physical" }], ...extra,
});
