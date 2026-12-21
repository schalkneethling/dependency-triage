import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { expect, test } from "vite-plus/test";

// GitHub runs the committed dist/index.js with nothing installed beside it. `vp pack` refuses to
// bundle a package from node_modules, but it leaves an import it cannot resolve as an import, so
// this test reads the committed file and allows only Node.js built-ins.
const bundle = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");

function importedModules(code: string): string[] {
  const patterns = [
    /\bimport\s[^"'`]*?\bfrom\s*["']([^"']+)["']/g, // import x from "a"
    /\bimport\s*["']([^"']+)["']/g, // import "a"
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // import("a")
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, // require("a")
    /\bexport\s[^"'`;]*?\bfrom\s*["']([^"']+)["']/g, // export { x } from "a"
  ];
  return patterns.flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1]));
}

function isBuiltin(name: string): boolean {
  return name.startsWith("node:") || builtinModules.includes(name);
}

test("the bundle imports only Node.js built-ins", () => {
  expect(importedModules(bundle).filter((name) => !isBuiltin(name))).toEqual([]);
});

test("the import reader finds every form it looks for", () => {
  const sample = `import a from "pkg-a"; import "pkg-b"; await import("pkg-c"); require("pkg-d"); export { e } from "pkg-e"; import f from "node:fs";`;
  expect(importedModules(sample).sort()).toEqual([
    "node:fs",
    "pkg-a",
    "pkg-b",
    "pkg-c",
    "pkg-d",
    "pkg-e",
  ]);
});

test("package.json declares no runtime dependencies", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(manifest).not.toHaveProperty("dependencies");
});
