import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";

/*
 * A Registry plugin draws Block Kit and runs in EmDash's sandbox, so React and Kumo (EmDash's own React components)
 * have no place in it: they would spend the 128 KiB cap on code that can never render.
 */

/** react, react-dom, react/jsx-runtime, @cloudflare/kumo, and packages built on them (react-aria, @phosphor-icons/react). */
const PACKAGE = /(?:^|[/@-])(?:react|preact|kumo)(?:[/@-]|$)/i;
/** What either leaves in a bundle: an import, a package path, or React's own Symbol.for("react.element") and friends. */
const REFERENCE = /\b(?:react|kumo)\b|\breact(?:DOM|JSX)|\bjsx-?(?:dev-?)?runtime\b/gi;

/** Every React or Kumo import in one source file: static, type-only, re-exported, dynamic or required. */
export function reactImports(source) {
  const { importedFiles, typeReferenceDirectives } = ts.preProcessFile(source, true, true);
  return [...importedFiles, ...typeReferenceDirectives].map(({ fileName }) => fileName).filter(name => PACKAGE.test(name));
}

/** Every trace of React or Kumo in a built backend, with the code around it. */
export const reactReferences = bundle =>
  [...bundle.matchAll(REFERENCE)].map(({ index }) => bundle.slice(Math.max(0, index - 30), index + 40).replace(/\s+/g, " "));

/** Refuses a backend, or a file under the source directory, that uses React or Kumo. */
export async function assertNoReact({ backend, sourceDir }) {
  const files = (await readdir(sourceDir, { recursive: true })).filter(name => /\.[cm]?[jt]sx?$/.test(name));
  if (!files.length) throw new Error(`no source files under ${sourceDir}`);
  const found = reactReferences(backend).map(near => `backend.js: …${near}…`);
  for (const file of files) found.push(...reactImports(await readFile(join(sourceDir, file), "utf8")).map(name => `${file} imports ${name}`));
  if (found.length) throw new Error(`the Ship plugin must not use React or Kumo (found ${found.length}):\n${found.slice(0, 10).join("\n")}`);
}
