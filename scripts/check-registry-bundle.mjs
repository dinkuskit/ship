import { bundlePlugin } from "@emdash-cms/plugin-cli";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { assertNoReact } from "./registry-no-react.mjs";

// Runs the official Registry packaging on this repository's root plugin, so a
// backend over the 128 KiB per-file cap (RFC 0001) fails the build instead of a
// later install. bundlePlugin enforces the limit; this reports the headroom.
const REGISTRY_FILE_LIMIT_BYTES = 128 * 1024;
const directory = resolve(".tmp/registry-bundle");
await rm(directory, { recursive: true, force: true });
const extracted = resolve(directory, "extracted");
await mkdir(extracted, { recursive: true });
const artifact = await bundlePlugin({ dir: resolve("."), outDir: resolve(directory, "build") });
execFileSync("tar", ["-xf", artifact.tarballPath, "-C", extracted]);
const backend = await readFile(resolve(extracted, "backend.js"));
const manifest = JSON.parse(await readFile(resolve(extracted, "manifest.json"), "utf8"));
if (manifest.id !== "dinkus-ship") throw new Error(`unexpected plugin id ${manifest.id}`);
// The one public route opens a single label's PDF, for whoever holds its signed five-minute link.
if (manifest.routes.some(route => route.public && route.name !== "label")) throw new Error("the Ship plugin's only public route is label");
if (/dinkuskit\.com/.test(`${backend} ${manifest.allowedHosts}`)) throw new Error("the Ship plugin must not know any dinkuskit.com address");
await assertNoReact({ backend: backend.toString("utf8"), sourceDir: resolve("src") });
// Room for the next fix: the backend stays 8 KiB under the cap.
if (backend.byteLength > REGISTRY_FILE_LIMIT_BYTES - 8 * 1024) throw new Error(`backend.js is ${backend.byteLength} bytes, over the 120 KiB Ship allows itself`);
console.log([
  "registry_bundle=pass",
  `backend_bytes=${backend.byteLength}`,
  `headroom_bytes=${REGISTRY_FILE_LIMIT_BYTES - backend.byteLength}`,
  `backend_sha256=${createHash("sha256").update(backend).digest("hex")}`,
  "react=none",
  "kumo=none",
  `hosts=${manifest.allowedHosts.join(",")}`,
].join(" "));
