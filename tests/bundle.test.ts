import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { expect, test } from "vite-plus/test";

// GitHub runs the committed dist/index.js with nothing installed beside it. `vp pack` refuses to
// bundle a package from node_modules, but it leaves an import it cannot resolve as an import, so
// this test reads the committed file and allows only Node.js built-ins. It fails closed: an
// import whose target is not a plain string, such as import(name) or a template literal, cannot
// be checked, so it is reported too.
const bundle = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");

const LITERAL_ARGUMENT = /^\s*(["'])([^"'\\]+)\1\s*[,)]/;

function importedModules(code: string): { modules: string[]; unchecked: string[] } {
  const modules = [
    /\bimport\s[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g, // import x from "a"
    /\bimport\s*["']([^"']+)["']/g, // import "a"
    /\bexport\s[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g, // export { x } from "a"
  ].flatMap((pattern) => [...code.matchAll(pattern)].map((match) => match[1]));
  const unchecked: string[] = [];

  // import("a"), import("a", { with: {} }), and require("a"); any other argument is unchecked.
  for (const call of code.matchAll(/\b(import|require)\s*\(/g)) {
    const rest = code.slice(call.index + call[0].length);
    const literal = LITERAL_ARGUMENT.exec(rest);
    if (literal) {
      modules.push(literal[2]);
    } else {
      unchecked.push(`${call[0]}${rest.slice(0, 40)}`);
    }
  }
  return { modules, unchecked };
}

function isBuiltin(name: string): boolean {
  return name.startsWith("node:") || builtinModules.includes(name);
}

test("the bundle imports only Node.js built-ins", () => {
  const { modules, unchecked } = importedModules(bundle);
  expect(modules.filter((name) => !isBuiltin(name))).toEqual([]);
  expect(unchecked).toEqual([]);
});

test("the import reader finds every literal form", () => {
  const sample = `import a from "pkg-a"; import "pkg-b"; await import("pkg-c"); require("pkg-d"); export { e } from "pkg-e"; import f from "node:fs"; await import("pkg-g", { with: { type: "json" } });`;
  const { modules, unchecked } = importedModules(sample);
  expect(modules.sort()).toEqual(["node:fs", "pkg-a", "pkg-b", "pkg-c", "pkg-d", "pkg-e", "pkg-g"]);
  expect(unchecked).toEqual([]);
});

test("the import reader reports imports it cannot check", () => {
  const sample =
    "await import(name); await import(`pkg-t`); require(variable); await import('a' + b);";
  expect(importedModules(sample).unchecked).toHaveLength(4);
});

test("package.json declares no runtime dependencies", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(manifest).not.toHaveProperty("dependencies");
});
