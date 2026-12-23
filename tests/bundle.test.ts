import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { type ESTree, parseSync, Visitor } from "vite-plus";
import { expect, test } from "vite-plus/test";

// GitHub runs the committed dist/index.js with nothing installed beside it. `vp pack` refuses to
// bundle a package from node_modules, but it leaves an import it cannot resolve as an import, so
// this test reads the committed file and allows only Node.js built-ins. It fails closed: an
// import whose target is not a plain string, such as import(name) or a template literal, cannot
// be checked, so it is reported too. A parser finds the imports, because the bundle holds the
// dependency map, whose own strings and patterns look like imports.
const bundle = readFileSync(new URL("../dist/index.js", import.meta.url), "utf8");

function importedModules(code: string): { modules: string[]; unchecked: string[] } {
  const { program, errors } = parseSync("bundle.js", code);
  expect(errors).toEqual([]);
  const modules: string[] = [];
  const unchecked: string[] = [];
  const add = (source: ESTree.Node | null | undefined, whole: ESTree.Node) => {
    if (source?.type === "Literal" && typeof source.value === "string") {
      modules.push(source.value);
    } else {
      unchecked.push(code.slice(whole.start, whole.end).slice(0, 60));
    }
  };
  new Visitor({
    ImportDeclaration: (node) => add(node.source, node),
    ImportExpression: (node) => add(node.source, node),
    ExportAllDeclaration: (node) => add(node.source, node),
    ExportNamedDeclaration: (node) => {
      if (node.source) {
        add(node.source, node);
      }
    },
    CallExpression: (node) => {
      if (node.callee.type === "Identifier" && node.callee.name === "require") {
        add(node.arguments[0], node);
      }
    },
  }).visit(program);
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
  const sample = `import a from "pkg-a"; import "pkg-b"; await import("pkg-c"); require("pkg-d"); export { e } from "pkg-e"; export * from "pkg-f"; import f from "node:fs"; await import("pkg-g", { with: { type: "json" } });`;
  const { modules, unchecked } = importedModules(sample);
  expect(modules.sort()).toEqual([
    "node:fs",
    "pkg-a",
    "pkg-b",
    "pkg-c",
    "pkg-d",
    "pkg-e",
    "pkg-f",
    "pkg-g",
  ]);
  expect(unchecked).toEqual([]);
});

test("the import reader ignores text that looks like an import", () => {
  const sample = `const a = 'import "pkg-a"'; /* import("pkg-b") */ export { a }; /require("pkg-c")/;`;
  expect(importedModules(sample)).toEqual({ modules: [], unchecked: [] });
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
