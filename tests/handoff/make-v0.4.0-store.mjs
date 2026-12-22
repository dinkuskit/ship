/**
 * Writes v0.4.0-store.json, the saved state of a store that ran Ship 0.4.0, by running Ship 0.4.0: the plugin and
 * hosted Ship are built from the v0.4.0 tag, the plugin connects through its own Connect, an older Commerce hands
 * orders over with the shopper's email, staff make labels, and a mailbox that is down leaves emails waiting.
 *
 *   node tests/handoff/make-v0.4.0-store.mjs     (needs the v0.4.0 tag and both npm installs)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buyLabel, dinkusKit, emdashStore, handoffCall, hostedShip, newStoreKey, oldCommerceOrder, PLUGIN, readStoreFile, setUpShipping, until } from "./harness.mjs";

// After the harness, which answers for Astro's modules.
const { createSettingsAccess, OptionsRepository } = await import("emdash");
const root = fileURLToPath(new URL("../../", import.meta.url)), dir = mkdtempSync(join(tmpdir(), "ship-v0.4.0-")), old = join(dir, "source");
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
let ship, store;
try {
  run("sh", ["-c", 'mkdir "$1" && git archive v0.4.0 | tar -x -C "$1"', "sh", old], root);
  symlinkSync(join(root, "node_modules"), join(old, "node_modules"));
  symlinkSync(join(root, "service/node_modules"), join(old, "service/node_modules"));
  run("npm", ["run", "build"], old);
  run("npm", ["run", "build"], join(old, "service"));

  const siteId = "site_v040_store", key = newStoreKey(), issuer = await dinkusKit(), data = join(dir, "ship");
  issuer.keys.set(key, siteId);
  issuer.connect = async (path, init) => {
    if (path === "/api/store-connections") return Response.json({ protocol_version: 2, site_id: siteId, connection_id: "connect_demo", challenge: "demo", interval: 1, expires_at: Date.now() + 300_000,
      verification_uri: "https://dinkuskit.com/account/connect?connection_id=connect_demo" });
    if (path === "/api/store-connections/token") return Response.json({ site_id: siteId, store_key: key });
  };
  ship = await hostedShip({ issuer, dir: data, bundle: join(old, "service/dist/entry.js") });
  store = await emdashStore({ issuer, ship, dir, build: pathToFileURL(join(old, "dist/")) });
  const admin = await store.signIn("owner@example.test", 50), at = { issuer, ship, store, siteId };
  await store.press(admin, { type: "block_action", action_id: "connect" });
  await store.press(admin, { type: "block_action", action_id: "check" });
  const connection = await createSettingsAccess(new OptionsRepository(store.runtime.db), PLUGIN, { connection: { type: "secret" } }).get("connection");
  assert.equal(JSON.parse(connection).storeKey, key);

  /** An older Commerce calls Ship itself, with the shopper's email address. */
  const commerce = async (method, path, body) => {
    const answer = await handoffCall(at, await issuer.sign(siteId, "ship:orders"), method, path, body);
    assert.equal(answer.status, 200);
    return answer.body;
  };
  const completed = { status: "completed", version: 2, completed: { at: new Date().toISOString(), carrier: "USPS", tracking: "SANDBOX-TRACKING-0" } };
  await setUpShipping(at);
  for (const n of [1, 2, 5]) await commerce("POST", "/v1/orders", oldCommerceOrder(n));
  await buyLabel(at, admin, "order:2", 1);
  const [{ eventId }] = await commerce("GET", "/v1/labels");
  await commerce("POST", "/v1/labels/ack", { eventId });
  await commerce("POST", "/v1/orders", oldCommerceOrder(2, completed));
  await until("the first email", () => ship.mail.length === 1);
  await buyLabel(at, admin, "order:1", 1);
  ship.mailbox = "down";
  for (const n of [3, 4]) await commerce("POST", "/v1/orders", oldCommerceOrder(n, { ...completed, test: false }));
  await until("both emails to fail once", () => ship.refused === 2);
  await store.stop();
  store = null;
  await ship.stop();

  const { schema, rows } = readStoreFile(data);
  assert.deepEqual(rows.shipped_emails.map(row => [row.state, row.attempts]), [["'sent'", "0"], ["'pending'", "1"], ["'pending'", "1"]]);
  writeFileSync(new URL("v0.4.0-store.json", import.meta.url), `${JSON.stringify({
    madeBy: "tests/handoff/make-v0.4.0-store.mjs, by running Ship v0.4.0", madeAt: Date.now(), siteId, connection: connection.replace(key, "{store key}"), schema, rows,
  }, null, 1)}\n`);
} finally {
  await store?.stop();
  await ship?.stop();
  rmSync(dir, { recursive: true, force: true });
}
