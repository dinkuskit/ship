/**
 * Writes v0.5.0-plugin-store.json, what the Ship 0.5.0 plugin leaves in a store's own database, by running it: the
 * plugin is built from the v0.5.0 tag, connects through its own Connect, and hands an order to hosted Ship.
 *
 *   node tests/handoff/make-v0.5.0-plugin-store.mjs     (needs the v0.5.0 tag, both npm installs and service/dist)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dinkusKit, emdashStore, hostedShip, newStoreKey, order, PLUGIN, pluginSettings, setUpShipping } from "./harness.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url)), dir = mkdtempSync(join(tmpdir(), "ship-v0.5.0-")), old = join(dir, "source");
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
let ship, store;
try {
  run("sh", ["-c", 'mkdir "$1" && git archive v0.5.0 | tar -x -C "$1"', "sh", old], root);
  symlinkSync(join(root, "node_modules"), join(old, "node_modules"));
  run("npm", ["run", "build"], old);

  const siteId = "site_v050_store", key = newStoreKey(), issuer = await dinkusKit();
  issuer.keys.set(key, siteId);
  issuer.connect = async path => {
    if (path === "/api/store-connections") return Response.json({ protocol_version: 2, site_id: siteId, connection_id: "connect_demo", challenge: "demo", interval: 1, expires_at: Date.now() + 300_000,
      verification_uri: "https://dinkuskit.com/account/connect?connection_id=connect_demo" });
    if (path === "/api/store-connections/token") return Response.json({ site_id: siteId, store_key: key });
  };
  ship = await hostedShip({ issuer, dir: join(dir, "ship") });
  await setUpShipping({ issuer, ship, siteId });
  store = await emdashStore({ issuer, ship, dir, build: pathToFileURL(join(old, "dist/")) });
  const admin = await store.signIn("owner@example.test", 50);
  for (const action_id of ["connect", "check"]) await store.press(admin, { type: "block_action", action_id });
  assert.deepEqual((await store.sync({ orders: [order(1)] })).taken, [{ orderId: "order:1", version: 1 }]);
  assert.match(JSON.stringify((await store.press(admin, { type: "page_load" })).body), /#1001/);

  // Encrypted under a key made for this run, so the setting is saved as its text and encrypted again on restore.
  const connection = await pluginSettings(store.runtime.db, { connection: { type: "secret" } }).get("connection");
  const prefix = `plugin:${PLUGIN}:`, rows = await store.runtime.db.selectFrom("options").select(["name", "value"]).where("name", "like", `${prefix}%`).orderBy("name").execute();
  const settings = rows.filter(row => row.name.startsWith(`${prefix}settings:`)).map(row => row.name.slice(`${prefix}settings:`.length));
  assert.deepEqual(settings, ["connection"]);
  const kv = Object.fromEntries(rows.filter(row => !row.name.startsWith(`${prefix}settings:`)).map(row => [row.name.slice(prefix.length), JSON.parse(row.value)]));
  // No key or pass is committed, not even a made-up one: the test puts its own in.
  const text = JSON.stringify({ madeBy: "tests/handoff/make-v0.5.0-plugin-store.mjs, by running the Ship v0.5.0 plugin", siteId, settings: { connection }, kv }, null, 1)
    .replaceAll(key, "{store key}").replaceAll(createHash("sha256").update(key).digest("hex"), "{store key sha256}").replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "{pass}");
  writeFileSync(new URL("v0.5.0-plugin-store.json", import.meta.url), `${text}\n`);
} finally {
  await store?.stop();
  await ship?.stop();
  rmSync(dir, { recursive: true, force: true });
}
