/**
 * One store and hosted Ship, run for real and joined by their own HTTP calls:
 *
 * - The store is EmDash itself (its runtime on Node's SQLite) with the built Ship plugin (dist/) loaded by
 *   EmDash's workerd sandbox runner. Outside requests are real HTTP: a loopback server runs EmDash's own auth
 *   middleware and route modules, so sessions, API tokens, CSRF and roles are EmDash's to decide.
 * - Hosted Ship is its deployment bundle (service/dist/entry.js) in the Workers runtime with its real Durable
 *   Objects, kept on disk so a later Ship can start on the same data.
 *
 * Stand-ins, and only these: DinkusKit.com (signs ES256 store passes for the store keys it knows and publishes
 * its key set), the transport (https://ship.dinkuskit.com is answered by the bundle), public DNS, Astro's session
 * storage, and the mailbox behind Ship's EMAIL binding. Any other address fails the call. Every value is synthetic.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const PLUGIN = "dinkus-ship";
export const SHOPPER = "shopper@example.test";
const root = new URL("../../", import.meta.url);
const ISSUER = "https://dinkuskit.com/account";
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const SHIP = "https://ship.dinkuskit.com";
const ORIGIN = "https://shop.example.test";

// What Astro's build puts behind these names for a store with EmDash's own sign-in.
const asModule = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "astro:middleware") return asModule("export const defineMiddleware = handler => handler;");
    if (specifier === "astro/zod") return next("zod", context);
    if (specifier === "virtual:emdash/build") return asModule("export const buildTime = 0; export const devServer = false;");
    if (specifier === "virtual:emdash/auth") return asModule("export const authenticate = undefined;");
    if (specifier.startsWith("virtual:emdash/")) return asModule("export default {};");
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context);
    return url.includes("/node_modules/emdash/dist/") && loaded.source
      ? { ...loaded, source: String(loaded.source).replaceAll("import.meta.env", "({ DEV: false, PROD: true })") } : loaded;
  },
});
process.env.EMDASH_ENCRYPTION_KEY = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;

const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");
const { createDialect } = await import("emdash/db/sqlite");
const { onRequest: auth } = await import("emdash/internal/middleware/auth");
const { WorkerdSandboxRunner } = await import("@emdash-cms/sandbox-workerd/sandbox");
const { createKyselyAdapter } = await import("@emdash-cms/auth/adapters/kysely");
const { exportJWK, generateKeyPair, SignJWT } = await import("jose");
const { Miniflare, convertV4MiniflareOptions } = createRequire(new URL("service/package.json", root))("miniflare");
const ROUTES = [
  [/^\/_emdash\/api\/plugins\/(?<pluginId>[^/]+)\/(?<path>.+)$/, await import("emdash/internal/routes/api/plugins/_pluginId_/_...path_")],
  [/^\/_emdash\/api\/admin\/plugins\/(?<id>[^/]+)\/settings$/, await import("emdash/internal/routes/api/admin/plugins/_id_/settings")],
  [/^\/_emdash\/api\/admin\/api-tokens$/, await import("emdash/internal/routes/api/admin/api-tokens/index")],
];

export const seconds = () => Math.floor(Date.now() / 1000);
export const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });
/** A store key of the shape DinkusKit.com gives out, made up on the spot. */
export const newStoreKey = () => `dk_store_${randomBytes(32).toString("base64url")}`;

/** DinkusKit.com, standing in: a pass only for a store key it still knows, for that key's store. */
export async function dinkusKit() {
  let signer, published, serial = 0;
  const keys = new Map();
  const site = {
    /** Passes asked for with a store key, and the pass each one got (null when refused). */
    trades: [], keys,
    /** Passes are stamped this many seconds old, so a test need not wait out the whole minute. */
    age: 0,
    async rotateSigningKey() {
      const pair = await generateKeyPair("ES256"), kid = `signing-${++serial}`;
      signer = { kid, key: pair.privateKey };
      published = { keys: [{ ...await exportJWK(pair.publicKey), kid, alg: "ES256", use: "sig" }] };
    },
    sign: (siteId, scope, age = 0) => new SignJWT({ site_id: siteId, scope, site_origin: ORIGIN, jti: `pass-${++serial}` })
      .setProtectedHeader({ alg: "ES256", kid: signer.kid }).setIssuer(ISSUER).setAudience("dinkus-ship").setSubject("synthetic-business")
      .setIssuedAt(seconds() - age).setExpirationTime(seconds() - age + 300).sign(signer.key),
    jwks: () => Response.json(published),
    async passes(init) {
      const key = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, ""), { site_id: siteId, scope, audience } = await new Response(init.body).json();
      if (init.method !== "POST" || audience !== "dinkus-ship" || !["ship:orders", "ship:admin"].includes(scope)) return Response.json({ error: "scope_not_allowed" }, { status: 403 });
      const pass = keys.get(key) === siteId ? await site.sign(siteId, scope, site.age) : null;
      site.trades.push({ scope, key, pass });
      return pass ? Response.json({ access_token: pass, token_type: "Bearer", expires_in: 300 - site.age }) : Response.json({ error: "invalid_store_key" }, { status: 401 });
    },
  };
  await site.rotateSigningKey();
  return site;
}

const MAILBOX = `import { WorkerEntrypoint } from "cloudflare:workers";
export class Mailbox extends WorkerEntrypoint {
  async send(message) {
    const answer = await fetch("https://mailbox.example.test/", { method: "POST", body: JSON.stringify(message) });
    if (!answer.ok) throw new Error("synthetic mailbox is down");
    return { messageId: "synthetic" };
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };`;

/** Hosted Ship from a deployment bundle, on the data in `dir`; `vars` replaces hosted Ship's own vars, as a self-hosted Ship's config does. */
export async function hostedShip({ issuer, dir, vars = { ACCOUNT_ISSUER: ISSUER, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: JWKS, SHIP_EMAIL_FROM: "orders@dinkuskit.com", PB_ENVIRONMENT: "sandbox", SHIP_STORE_IDS: "*" }, bundle = fileURLToPath(new URL("service/dist/entry.js", root)) }) {
  const worker = { modules: true, compatibilityDate: "2026-09-29" };
  let activeVars = vars;
  const ship = { calls: [], mail: [], pdfGets: 0, pdfStatus: 200, mailbox: "up", refused: 0, pdfBody: "%PDF-1.4 recovered label" };
  const outboundService = async request => {
    if (request.url === JWKS) return issuer.jwks();
    if (request.url.startsWith("https://stg-labels-cls.gcs.pitneybowes.com/")) {
      ship.pdfGets++;
      if (ship.pdfStatus !== 200) return new Response(null, { status: ship.pdfStatus });
      return new Response(ship.pdfBody, { status: 200, headers: { "content-type": "application/pdf" } });
    }
    if (request.url !== "https://mailbox.example.test/") throw new Error(`hosted Ship reached ${request.url}`);
    if (ship.mailbox === "down") { ship.refused++; return new Response(null, { status: 503 }); }
    ship.mail.push(await request.json());
    return new Response(null, { status: 204 });
  };
  const start = () => new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: dir,
    workers: [{
      ...worker, name: "ship", script: readFileSync(bundle, "utf8"), compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      durableObjects: {
        SHIP_STORES: { className: "StoreShipping", useSQLite: true, unsafeUniqueKey: "ship-stores" },
        SHIP_TRACKING: { className: "TrackingIndex", useSQLite: true, unsafeUniqueKey: "ship-tracking" },
      },
      serviceBindings: { EMAIL: { name: "mailbox", entrypoint: "Mailbox" } },
      bindings: activeVars,
      outboundService,
    }, { ...worker, name: "mailbox", script: MAILBOX, outboundService }],
  }));
  let mf = start();
  await mf.ready;
  Object.assign(ship, {
    /** What reaches ship.dinkuskit.com, logged with its answer. */
    async fetch(url, init = {}) {
      const { pathname, search } = new URL(url), { cache: _cache, redirect: _redirect, signal: _signal, ...sent } = init;
      const call = { method: init.method ?? "GET", path: pathname + search, pass: new Headers(init.headers).get("authorization")?.replace(/^Bearer /, ""), status: 0 };
      ship.calls.push(call);
      const answer = await mf.dispatchFetch(url, sent);
      call.status = answer.status;
      return new Response(await answer.arrayBuffer(), { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
    },
    /** The store's Durable Object, read directly rather than through Ship's API. */
    async store(siteId) {
      const stores = await mf.getDurableObjectNamespace("SHIP_STORES");
      return stores.get(stores.idFromName(siteId));
    },
    /** Another isolate on the same data, as after a deploy: nothing held in memory survives. `between` runs while it is stopped. */
    async restart(between, nextVars) { await mf.dispose(); between?.(); if (nextVars) activeVars = nextVars; mf = start(); await mf.ready; },
    async stop() { await mf?.dispose(); mf = null; },
  });
  return ship;
}

/** The SQLite file holding this data directory's one store. */
function storeFile(dir) {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(name => name.includes("ship-stores") && name.endsWith(".sqlite") && !name.endsWith("metadata.sqlite"));
  if (files.length !== 1) throw new Error(`expected one store, found ${files.join(", ")}`);
  return join(dir, files[0]);
}

/** Everything in a stopped Ship's store file but the Workers runtime's own tables: the schema as written, and each table's rows. */
export function readStoreFile(dir) {
  const db = new DatabaseSync(storeFile(dir));
  try {
    const own = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY type = 'index', rowid").all();
    return {
      schema: own.map(row => row.sql),
      rows: Object.fromEntries(own.filter(({ type }) => type === "table").map(({ name }) => {
        const columns = db.prepare(`PRAGMA table_info(${name})`).all().map(column => column.name);
        return [name, db.prepare(`SELECT ${columns.map(column => `quote(${column}) AS ${column}`).join(", ")} FROM ${name}`).all().map(row => ({ ...row }))];
      })),
    };
  } finally {
    db.close();
  }
}

/** Puts a saved store (v0.4.0-store.json) where Ship will look for it, in place of the empty one Ship makes. */
export async function restoreStore(dir, issuer, saved) {
  const empty = await hostedShip({ issuer, dir });
  try { await (await empty.store(saved.siteId)).getOrder("none"); } finally { await empty.stop(); }
  const made = readStoreFile(dir), db = new DatabaseSync(storeFile(dir));
  try {
    for (const name of Object.keys(made.rows)) db.exec(`DROP TABLE ${name}`);
    // Indexes and triggers come after the rows, so a trigger does not add what is already saved.
    const isTable = sql => /^CREATE TABLE /i.test(sql);
    for (const sql of saved.schema.filter(isTable)) db.exec(sql);
    for (const [name, rows] of Object.entries(saved.rows)) {
      for (const row of rows) db.exec(`INSERT INTO ${name} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).join(", ")})`);
    }
    for (const sql of saved.schema.filter(sql => !isTable(sql))) db.exec(sql);
    // Ship drops an email after three days, so the waiting ones are made as old as they were when the store was saved.
    // None is due yet: emailsDue says when.
    db.prepare("UPDATE shipped_emails SET created_at = created_at + ?, next_at = ? WHERE state = 'pending'").run(Date.now() - saved.madeAt, Date.now() + 3_600_000);
  } finally {
    db.close();
  }
}

/** Makes a stopped Ship's waiting emails due, as if their wait for another try had passed. */
export function emailsDue(dir) {
  const db = new DatabaseSync(storeFile(dir));
  try { db.exec("UPDATE shipped_emails SET next_at = 1 WHERE state = 'pending'"); } finally { db.close(); }
}

/** Queues a due label_pdf_work row on a stopped Ship's label with no cached PDF bytes yet. */
export function queueDueLabelPdf(dir, labelId, pdfUrl) {
  const db = new DatabaseSync(storeFile(dir));
  try {
    const expiresAt = Date.now() + 3_600_000;
    db.prepare("UPDATE labels SET pdf = x'', pdf_url = ?, pdf_expires_at = ? WHERE label_id = ?").run(pdfUrl, expiresAt, labelId);
    db.prepare("INSERT OR REPLACE INTO label_pdf_work (label_id, attempts, next_at, expires_at, created_at) VALUES (?, 0, 1, ?, ?)").run(labelId, expiresAt, Date.now());
  } finally { db.close(); }
}

/** Reads the queued label_pdf_work count/attempts and cached PDF byte length on a stopped Ship. */
export function readLabelPdfState(dir, labelId) {
  const db = new DatabaseSync(storeFile(dir));
  try {
    const work = db.prepare("SELECT COUNT(*) AS rows, COALESCE(MAX(attempts), 0) AS attempts FROM label_pdf_work WHERE label_id = ?").get(labelId);
    const label = db.prepare("SELECT length(pdf) AS pdfBytes FROM labels WHERE label_id = ?").get(labelId);
    return { rows: Number(work.rows), attempts: Number(work.attempts), pdfBytes: Number(label?.pdfBytes ?? 0) };
  } finally { db.close(); }
}

/**
 * EmDash 1.8+ routes a sandboxed plugin's outbound fetch through the runner's
 * `httpFetch` option (default: a direct SSRF-safe fetch that bypasses globalThis.fetch,
 * so the fake below would never see the plugin's calls). The runner is a module-level
 * singleton shared across stores, so hand it a delegate to the current store's fake.
 */
const sandboxHttp = { current: undefined };

/**
 * One EmDash store with the built plugin in the sandbox, and people who sign in to it. `mount` is what a store that
 * mounts the package itself changes in its descriptor (id, allowedHosts, settingsSchema); `shipAt` is where its Ship answers.
 */
export async function emdashStore({ issuer, ship, dir, build = new URL("dist/", root), mount = {}, shipAt = SHIP }) {
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", build), "utf8")), url = `file:${join(dir, "store.db")}`;
  const plugin = mount.id ?? manifest.id, realFetch = globalThis.fetch, outside = [];
  const previousSandboxHttp = sandboxHttp.current;
  globalThis.fetch = async (input, init) => {
    const address = new URL(input instanceof Request ? input.url : String(input));
    if (address.hostname === "127.0.0.1") return realFetch(input, init);
    outside.push(address.origin);
    if (address.origin === shipAt) return ship.fetch(address.href, init);
    if (address.href === "https://dinkuskit.com/api/store-passes") return issuer.passes(init);
    // EmDash checks that the plugin's hosts are public before each call; the rest of DinkusKit.com has nothing to say here.
    if (address.hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: address.searchParams.get("type") === "A" ? [{ type: 1, data: "104.16.0.1" }] : [] });
    if (address.origin === "https://dinkuskit.com") return await issuer.connect?.(address.pathname, init) ?? Response.json({ error: "not_found" }, { status: 404 });
    throw new Error(`the store reached ${address.href}`);
  };
  sandboxHttp.current = globalThis.fetch;
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: `handoff-${randomBytes(4).toString("hex")}`, type: "sqlite", config: { url } } },
    siteInfo: { name: "Demo Shop", url: ORIGIN }, plugins: [], createDialect: () => createDialect({ url }), createStorage: null, createScheduler: null,
    sandboxEnabled: true, createSandboxRunner: options => new WorkerdSandboxRunner({ ...options, httpFetch: (...args) => sandboxHttp.current(...args) }),
    sandboxedPluginEntries: [{
      id: plugin, version: manifest.version, code: readFileSync(new URL("plugin.mjs", build), "utf8"), capabilities: manifest.capabilities, allowedHosts: mount.allowedHosts ?? manifest.allowedHosts,
      storage: manifest.storage, hooks: manifest.hooks, routes: manifest.routes, adminPages: manifest.admin.pages, settingsSchema: mount.settingsSchema ?? manifest.admin.settingsSchema,
    }],
  }).catch(error => { sandboxHttp.current = previousSandboxHttp; globalThis.fetch = realFetch; throw error; });
  const users = createKyselyAdapter(runtime.db), sessions = new Map();
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const address = new URL(incoming.url, ORIGIN), route = ROUTES.find(([pattern]) => pattern.test(address.pathname));
    const request = new Request(address, { method: incoming.method, headers: incoming.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    const session = sessions.get(/astro-session=([^;]+)/.exec(incoming.headers.cookie ?? "")?.[1]);
    const context = { url: address, request, locals: { emdash: runtime }, session: { get: async name => session?.[name] }, params: route ? { ...route[0].exec(address.pathname).groups } : {} };
    const answer = await auth(context, () => route[1][incoming.method]?.(context) ?? new Response(null, { status: 405 }));
    outgoing.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const base = `http://127.0.0.1:${server.address().port}/_emdash/api`;
  const store = {
    runtime,
    /** The origin of every address the store called, allowed or not. */
    outside,
    /** An HTTP request to the store: `who` is a signIn() or apiToken() answer, or nothing for an anonymous one. */
    async http(method, path, body, who = {}, headers = { "X-EmDash-Request": "1" }) {
      const answer = await realFetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", ...headers, ...who }, body: JSON.stringify(body) });
      return { status: answer.status, body: await answer.json() };
    },
    async signIn(email, role) {
      const user = await users.getUserByEmail(email) ?? await users.createUser({ email, name: "Demo", role, emailVerified: true });
      const id = randomBytes(16).toString("hex");
      sessions.set(id, { user: { id: user.id } });
      return { Cookie: `astro-session=${id}` };
    },
    /** A token an Administrator makes on EmDash's own API tokens page. */
    async apiToken(admin, scopes) {
      const made = await store.http("POST", "/admin/api-tokens", { name: "demo", scopes }, admin);
      if (made.status !== 201) throw new Error(`no API token: ${JSON.stringify(made)}`);
      return { Authorization: `Bearer ${made.body.data.token}` };
    },
    /** A save on EmDash's own settings form for the plugin. */
    saveSettings: (admin, values) => store.http("PUT", `/admin/plugins/${plugin}/settings`, { values }, admin),
    /** Saves the plugin's encrypted connection setting, as a finished Connect leaves it; null clears it. */
    async connect(admin, connection) {
      const saved = await store.saveSettings(admin, { connection });
      if (saved.status !== 200) throw new Error(`connection not saved: ${JSON.stringify(saved)}`);
    },
    /** The store's host Worker: EmDash's in-process dispatch, with nobody signed in. */
    async sync(input) {
      const answer = await runtime.handlePluginApiRoute(plugin, "POST", "/sync",
        new Request(`${ORIGIN}/_emdash/api/plugins/${plugin}/sync`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }));
      if (!answer.success) throw new Error(JSON.stringify(answer.error));
      return answer.data;
    },
    /** A press on the plugin's Shipments page. */
    press: (who, input) => store.http("POST", `/plugins/${plugin}/admin`, { page: "/shipping", ...input }, who),
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => { server.close(resolve); });
      await runtime.shutdown?.();
      await runtime.getSandboxRunner()?.terminateAll();
      try { await runtime.db.destroy(); } catch { /* already closed */ }
      sandboxHttp.current = previousSandboxHttp;
      globalThis.fetch = realFetch;
    },
  };
  return store;
}

/** What a finished Connect saves. */
export const connection = (siteId, storeKey) => JSON.stringify({ siteId, storeKey });

/** A store connected to hosted Ship, with an Administrator signed in: a new one with a box to pack in, or a saved one. */
export async function connectedStore(t, saved = null) {
  const siteId = saved?.siteId ?? `site_handoff_${randomBytes(4).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "ship-handoff-")), data = join(dir, "ship"), issuer = await dinkusKit();
  const undo = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const step of undo.reverse()) await step(); });
  if (saved) await restoreStore(data, issuer, saved);
  const ship = await hostedShip({ issuer, dir: data });
  undo.push(() => ship.stop());
  const store = await emdashStore({ issuer, ship, dir });
  undo.push(() => store.stop());
  const admin = await store.signIn("owner@example.test", 50), key = newStoreKey();
  issuer.keys.set(key, siteId);
  await store.connect(admin, saved ? saved.connection.replace("{store key}", key) : connection(siteId, key));
  const at = { issuer, ship, store, admin, key, siteId, data, kept: orderId => kept(ship, siteId, orderId) };
  if (!saved) await setUpShipping(at);
  return at;
}

/** Ship-from, reply-to and one box, saved through Ship's own admin routes. */
export async function setUpShipping({ issuer, ship, siteId }) {
  const save = async (path, body) => {
    const answer = await ship.fetch(`${SHIP}/v1/admin/settings/${path}`, { method: "POST", headers: { authorization: `Bearer ${await issuer.sign(siteId, "ship:admin")}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!answer.ok) throw new Error(`${path}: ${await answer.text()}`);
  };
  await save("ship-from", { name: "Demo Shop", line1: "2 Example Way", city: "Testville", region: "CA", postalCode: "90000" });
  await save("reply-to", { replyTo: "owner@example.test" });
  await save("boxes", { name: "Demo box", lengthIn: "6", widthIn: "4", heightIn: "3", weightOz: "1" });
  ship.calls.length = 0;
}

/** A paid order as Commerce offers it. */
export const order = (n, extra = {}) => ({
  orderId: `order:${n}`, number: 1000 + n, version: 1, status: "processing", test: true, storeName: "Demo Shop",
  shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "CA", postalCode: "90000", country: "US" },
  email: null, completed: null, lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 1, weightOz: 12.5, fulfillment: "physical" }], ...extra,
});

/** What Ship holds for an order, read from its Durable Object: the record, and the state of its shipping email. */
async function kept(ship, siteId, orderId) {
  const object = await ship.store(siteId), record = await object.getOrder(orderId);
  return record && { version: record.version, line1: record.shipTo.line1, status: record.status, email: record.email, mail: (await object.shippedEmailState(orderId))?.state ?? null };
}

/** Waits for Ship's alarm to settle something. */
export async function until(what, check) {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) if (await check()) return;
  throw new Error(`timed out waiting for ${what}`);
}

/** Calls hosted Ship's handoff routes with a pass, as the plugin or an older Commerce does. */
export async function handoffCall({ ship }, pass, method, path, body) {
  const answer = await ship.fetch(`${SHIP}${path}`, { method, headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: answer.status, body: await answer.json() };
}
/** The record an older Commerce sends to Ship itself, with the shopper's email. */
export const oldCommerceOrder = (n, extra) => ({ schema: "dinkuskit.commerce.ship-order/v1", ...order(n), email: SHOPPER, ...extra });

/** Makes a practice label on the Shipments page, as staff would: no postage, no call to Pitney Bowes. */
export async function buyLabel({ store, ship, siteId }, who, orderId, version) {
  const { boxes: [box] } = await (await ship.store(siteId)).getSettings();
  const page = await store.press(who, { type: "form_submit", action_id: `buy:${version}:${encodeURIComponent(orderId)}`, values: { boxId: box.boxId, weightOz: "13.5", service: "PM", kind: "practice" } });
  if (page.status !== 200) throw new Error(JSON.stringify(page));
  const label = (await (await ship.store(siteId)).orderSummary(orderId))?.labels.find(made => made.version === version && made.status === "bought");
  if (!label) throw new Error(`no label for ${orderId} v${version}: ${JSON.stringify(page.body)}`);
  return label;
}

/** Prints one line of the trace the pull request quotes. No key, pass, address or port is ever passed in. */
export const trace = (item, line) => console.log(`[${item}] ${line}`);
