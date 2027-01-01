import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoReact, reactImports, reactReferences } from "../scripts/registry-no-react.mjs";

// The build's gate (scripts/check-registry-bundle.mjs): no React and no Kumo in the Registry plugin.

test("every way of importing React or Kumo is found, and nothing else is", () => {
  for (const [source, name] of [
    ['import React from "react";', "react"], ['import type { ReactNode } from "react";', "react"], ['import "react-dom/client";', "react-dom/client"],
    ['import { jsx } from "react/jsx-runtime";', "react/jsx-runtime"], ['export { Button } from "@cloudflare/kumo";', "@cloudflare/kumo"],
    ['const kumo = await import("@cloudflare/kumo/components/button");', "@cloudflare/kumo/components/button"], ['const dom = require("react-dom");', "react-dom"],
    ['import { Truck } from "@phosphor-icons/react";', "@phosphor-icons/react"], ['/// <reference types="react" />', "react"],
  ]) assert.deepEqual(reactImports(source), [name], source);
  assert.deepEqual(reactImports('import { x } from "./reactions.js"; import "emdash/plugin"; // from "react"'), []);
});

test("React or Kumo inside a built backend is found, bundled or left as an import", async () => {
  for (const bundle of ['import{jsx as a}from"react/jsx-runtime";', 'var b=Symbol.for("react.transitional.element");', 'import{Button}from"@cloudflare/kumo";', "//#region node_modules/react-dom/index.js"]) {
    assert.ok(reactReferences(bundle).length, bundle);
  }
  assert.ok(reactReferences(await readFile(fileURLToPath(import.meta.resolve("react/jsx-runtime")).replace(/jsx-runtime\.js$/, "cjs/react-jsx-runtime.production.js"), "utf8")).length, "React's own production build");
  assert.deepEqual(reactReferences('const message = "Ship reacted to the order";'), []);
});

test("the gate refuses a bad backend, a bad source file or an empty source directory, and passes this plugin", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ship-no-react-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(assertNoReact({ backend: "", sourceDir: dir }), /no source files/);
  await mkdir(join(dir, "ui"));
  await writeFile(join(dir, "plugin.ts"), 'import "emdash/plugin";');
  await assertNoReact({ backend: "export default {};", sourceDir: dir });
  await assert.rejects(assertNoReact({ backend: 'import "react";', sourceDir: dir }), /must not use React or Kumo[^]*backend\.js/);
  // A type-only import leaves no trace in the bundle, so the source is read as well.
  await writeFile(join(dir, "ui/page.tsx"), 'import type { ReactNode } from "react";');
  await assert.rejects(assertNoReact({ backend: "export default {};", sourceDir: dir }), /page\.tsx imports react/);
  await assertNoReact({ backend: await readFile(new URL("../dist/plugin.mjs", import.meta.url), "utf8"), sourceDir: fileURLToPath(new URL("../src", import.meta.url)) });
});
