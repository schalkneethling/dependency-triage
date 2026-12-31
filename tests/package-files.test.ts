import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { buildMap, hasComputedImport } from "../src/core/dependency-map.ts";
import type { Update } from "../src/core/updates.ts";
import { filesOf, otherFilesOf } from "../src/package-files.ts";
import { createProjectSearch, createTools } from "../src/tools.ts";
import { gatherUse } from "../src/use.ts";
import { projectFolder } from "./support/project.ts";

const manifest = (...names: string[]) => ({
  "package.json": JSON.stringify({
    name: "app",
    dependencies: Object.fromEntries(names.map((name) => [name, "1"])),
  }),
});
const update = (name: string): Update => ({
  name,
  from: "1.0.0",
  to: "2.0.0",
  level: "major",
  type: "direct:production",
  security: false,
  tier: "A",
});

function list(name: string, files: Record<string, string>, ecosystem = "npm") {
  // An installed package without commands, because most cases are about other gaps.
  const installed = { [`node_modules/${name}/package.json`]: "{}" };
  const root = projectFolder({ ...manifest(name), ...installed, ...files });
  const use = gatherUse({ root, ecosystem, updates: [update(name)], files: [] });
  const { files: found, gaps, typeFiles } = filesOf(name, use);
  // Every package with a configuration file has this gap, and most cases are about the others.
  const isHidden = gaps.includes(worksOnFiles(name));
  return {
    root,
    files: found,
    isHidden,
    gaps: gaps.filter((gap) => gap !== worksOnFiles(name)),
    typeFiles,
  };
}
const worksOnFiles = (name: string) =>
  `\`${name}\` has a configuration file or runs in a script or a workflow, as a test runner, a linter, or a bundler does, so it can work on files that do not name it.`;

test("the list has the files that the map names, and no other", () => {
  const { files, gaps } = list("eslint", {
    "a.js": 'import { Linter } from "eslint";',
    "b.js": 'import * as eslint from "eslint";',
    "c.js": "// WORKAROUND(eslint): it is slow",
    "d.js": 'import other from "other";',
    "eslint.config.js": "export default [];",
    ".env": "TOKEN=1",
  });
  expect(files).toEqual(["a.js", "b.js", "c.js", "eslint.config.js", "package.json"]);
  expect(gaps).toEqual([]);
});

describe("the commands of a package that is not installed", () => {
  const gap = "The commands of `devalue` are not known, so a package script can run it unnoticed.";
  const lockfile = (field: string) =>
    [
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      devalue:",
      "        specifier: 1\n        version: 1.0.0\n\npackages:\n",
      "  typescript@7.0.2:\n    hasBin: true\n",
      `  devalue@1.0.0:\n    resolution: {}\n${field}`,
    ].join("\n");

  test.each([
    ["no lockfile", {}, [gap]],
    ["a lockfile that says it has none", { "pnpm-lock.yaml": lockfile("") }, []],
    [
      "a lockfile that says it has some",
      { "pnpm-lock.yaml": lockfile("    hasBin: true\n") },
      [gap],
    ],
  ])("%s", (_name, files, expected) => {
    const { gaps } = list("devalue", {
      "a.js": 'import { parse } from "devalue";',
      "node_modules/devalue/package.json": "",
      ...files,
    });
    expect(gaps).toEqual(expected);
  });

  test("a script that runs the package under a known name", () => {
    const { gaps, isHidden } = list("typescript", {
      "package.json": JSON.stringify({
        scripts: { build: "tsc" },
        devDependencies: { typescript: "7" },
      }),
      "node_modules/typescript/package.json": "",
      "a.js": 'import ts from "typescript";',
    });
    // Without a lockfile, the version is not known, so it can have other commands too.
    expect({ gaps, isHidden }).toEqual({
      gaps: [gap.replace("devalue", "typescript")],
      isHidden: true,
    });
  });
});

describe("a file that exports the package again", () => {
  test.each([
    'export * from "devalue";',
    'export * as all from "devalue";',
    'export { parse } from "devalue";',
    'import { parse } from "devalue";\nexport { parse };',
    'export { read as load };\nimport { parse as read } from "devalue";',
    'import * as all from "devalue";\nexport default all;',
    'import devalue from "devalue";\nexport default devalue\nconst x = 1;',
    'module.exports = require("devalue");',
    'exports.devalue = 1; module.exports = require("devalue");',
    'exports.parse = require("devalue").parse;',
    'exports.parse = require("devalue");',
    'module.exports = { x: 1, ...require("devalue") };',
    'const devalue = require("devalue");\nmodule.exports = devalue;',
    'const { parse } = require("devalue");\nmodule.exports = { parse };',
    'const { parse: read } = require("devalue");\nmodule.exports.read = read;',
    'import devalue = require("devalue");\nexport = devalue;',
    'import devalue from "devalue";\nexport const parse = devalue.parse;',
    'import devalue from "devalue";\nexport const parse: Parse = devalue.parse;',
    'import devalue from "devalue";\nexport const { parse } = devalue;',
    'import { parse } from "devalue";\nexport default { parse };',
    'import { parse } from "devalue";\nexport const all = [1, parse];',
    'import { parse } from "devalue";\nconst read = parse;\nconst load = read;\nexport { load };',
    'export const read = parse;\nimport { parse } from "devalue";',
    'import type from "devalue";\nexport { type };',
    'import { type as kind } from "devalue";\nexport { kind };',
    'import all, { type Options } from "devalue";\nexport { x, all };',
    'var devalue = require("devalue");\nmodule.exports = devalue;',
    'import devalue from "devalue";\nlet { a, parse } = devalue;\nexport { parse };',
    'import devalue from "devalue";\nconst [first] = devalue;\nexport { first };',
    'import devalue from "devalue";\nexport const parse = devalue?.parse, x = 1;',
    'import { parse } from "devalue";\nexport default { a: [1], b: f(1), c, d: parse };',
    'import { parse } from "devalue";\nexport default { a: f({ b: [1] }), parse };',
    // Several values in one declaration
    'import { parse } from "devalue";\nexport const x = 1, read = parse;',
    'import { parse } from "devalue";\nexport const x: Map<a, b> = f({ a }), read: Parse = parse;',
    'import { parse } from "devalue";\nexport let x, read = parse;',
    'import { parse } from "devalue";\nexport const x = [1] as const, read = parse;',
    'import { parse } from "devalue";\nexport const x = await import("y"), read = parse;',
    'import { parse } from "devalue";\nexport const x = (a) => a.b, read = parse;',
    'import { parse } from "devalue";\nexport const x = function (a) { return 1; }, read = parse;',
    'import { parse } from "devalue";\nexport const x = new Map<string, b>(), read = parse;',
    'import { parse } from "devalue";\nexport const x = {} as Record<a, b[]>, read = parse;',
    'import { parse } from "devalue";\nexport const x = function <T, U>(a: T) {}, read = parse;',
    // Other ways to write a name or a member
    'import { parse } from "devalue";\nexport const read = parse!;',
    'import devalue from "devalue";\nexport const read = devalue.a!.parse;',
    'import devalue from "devalue";\nexport const read = devalue["parse"];',
    'export const all = await import("devalue");',
    'export const all = import("devalue");',
    'const { parse } = await import("devalue");\nexport { parse };',
    'export import all = require("devalue");',
    'import * as all from "devalue";\nexport import parse = all.parse;',
    // A member of a function or a class
    'import { parse } from "devalue";\nexport function f() {}\nf.parse = parse;',
    'import { parse } from "devalue";\nexport default function f() {}\nf.parse = parse;',
    'import { parse } from "devalue";\nexport async function* f() {}\nf.parse = parse;',
    'import { parse } from "devalue";\nexport abstract class A {}\nA.parse = parse;',
    `import { parse } from "devalue";\nexport { ${"a, ".repeat(600)}parse };`,
    // A value that comes after the declaration
    'import { parse } from "devalue";\nlet read;\nread = parse;\nexport { read };',
    'import { parse } from "devalue";\nexport let read;\nread = parse;',
    'import { parse } from "devalue";\nexport { read };\nlet read;\nif (a) read = parse;',
    'import { parse } from "devalue";\nlet read;\nread ??= parse;\nexport default read;',
    'import { parse } from "devalue";\nlet a, b;\na = b = parse;\nexport { a };',
    'import all from "devalue";\nlet read;\n({ parse: read } = all);\nexport { read };',
    'import { parse } from "devalue";\nconst api = {};\napi.read = parse;\nexport default api;',
    'import { parse } from "devalue";\nconst api = {};\napi["read"] = parse;\nexport { api };',
    'const { parse } = require("devalue");\nexports["read"] = parse;',
    'const { parse } = require("devalue");\nmodule.exports = exports = { parse };',
    // Lists inside a list
    'import { parse } from "devalue";\nexport const api = { codec: { parse } };',
    'import { parse } from "devalue";\nexport default { a: [1, { b: [parse] }] };',
    'import { parse } from "devalue";\nconst codec = { parse };\nexport const api = { v1: { codec } };',
    'import { Button } from "devalue";\nexport default { name: "A", components: { Button } };',
    'import { parse } from "devalue";\nexport const x = a < b, read = parse;',
    'import { parse } from "devalue";\nexport default [parse];',
    'import { parse } from "devalue";\nexport const x = [1], read = parse;',
    'import { parse } from "devalue";\nexport const x = (1), read = parse;',
    'import { parse } from "devalue";\nexport const x = { a: 1 }, read = parse;',
    'import { parse } from "devalue";\nexport const x = import.meta.env, read = parse;',
    'import { parse } from "devalue";\nexport const x = a.return, read = parse;',
    'import { parse } from "devalue";\nexport const x = a?.let, read = parse;',
    'import { parse } from "devalue";\nexport const x = (a < b), read = parse;',
    'import { parse } from "devalue";\nexport const x = [a < b], y = c > d, read = parse;',
    'import { parse } from "devalue";\nexport const x = { a: b < c }, read = parse, y = d > e;',
    'import { parse } from "devalue";\nexport const x = f<{ a: 1, b: 2 }, (a: 1, b: 2) => 1>(), read = parse;',
    'import { parse } from "devalue";\nexport const x = new Map<a, Map<b, c>>(), read = parse;',
    'import { parse } from "devalue";\nexport let x!: Map<a, b>, y: { a: 1, b: 2 }, z: [a, b], read = parse;',
    'import { parse } from "devalue";\nexport let x: (a: 1, b: 2) => 1, read = parse;',
    'import { parse } from "devalue";\nexport const x = (a) => (a, 1), read = parse;',
    'import { parse } from "devalue";\nexport const x = (a) => { return 1, 2; }, read = parse;',
    'import { parse } from "devalue";\nexport default { x: [(a) => a], parse };',
    'import { parse } from "devalue";\nexport default { x: { y: (a) => a }, parse };',
    'import { parse } from "devalue";\nexport default { x: f((a) => a), parse };',
    'import { parse } from "devalue";\nlet a, read;\n[a, read] = parse;\nexport { read };',
    'import { parse } from "devalue";\nlet read;\nread ||= parse;\nexport { read };',
    'import { parse } from "devalue";\nlet read;\nread &&= parse;\nexport { read };',
    'import { parse } from "devalue";\nconst api = {};\napi?.a.b["c"].d = parse;\nexport { api };',
    'import { parse } from "devalue";\nexport const read = own && parse;',
    'import { parse } from "devalue";\nexport const read = parse ?? own;',
    'import { parse } from "devalue";\nexport const read = parse && own;',
    // Types
    'import { parse } from "devalue";\nexport const x = { run(): { a: 1 } { return 1; }, parse };',
    'import { parse } from "devalue";\nexport const x = { run: (): a | { b: 1 } => 1, parse };',
    'import { parse } from "devalue";\nexport const x = { run: (): a & { b: 1 } => 1, parse };',
    'import { parse } from "devalue";\nexport const x = { run: (): A<{ b: 1 }, c> => 1, parse };',
    'import { parse } from "devalue";\nexport const x = { run: (): [a, b] => 1, parse };',
    'import { parse } from "devalue";\nexport const x = { run: (): ((a: 1) => { b: 1 }) => 1, parse };',
    'import { parse } from "devalue";\nexport abstract class A { run(): b; }\nA.parse = parse;',
    'import { parse } from "devalue";\nexport const api = { run(a): Map<b, c> { return a; }, parse };',
    'import { parse } from "devalue";\nexport const api = { run: (a): b => a, parse };',
    // A choice between values
    'import { parse } from "devalue";\nexport const read = fast ? own(1) : parse;',
    'import { parse } from "devalue";\nexport const read = fast ? (own) : parse;',
    'import { parse } from "devalue";\nexport const read = a ? b ? 1 : f(2) : parse;',
    'import { parse } from "devalue";\nexport const read = own ?? parse;',
    'import { parse } from "devalue";\nexport const read = parse || own;',
    'import { parse } from "devalue";\nexport const read = fast ? parse : own;',
    'import { parse } from "devalue";\nexport const read = (parse);',
  ])("hides its use in other files: %s", (source) => {
    const { gaps } = list("devalue", { "all.js": source });
    expect(gaps).toEqual([
      "`all.js` exports a part of `devalue` again, so its use in the files that import that is not known.",
    ]);
  });

  test.each([
    'import { parse } from "devalue";\nexport const read = (text) => parse(text);',
    'import { parse } from "devalue";\nexport default parse("[1]");',
    'import devalue from "devalue";\nexport default devalue.parse("[1]");',
    'import { parse } from "devalue";\nconst x = parse("[1]");\nexport { x };',
    'import { parse } from "devalue";\nexport { x } from "other";\nparse("[1]");',
    'const devalue = require("devalue");\nmodule.exports = { x: devalue.parse("[1]") };',
    'import { parse } from "devalue";\nexport default',
    'import * as all from "devalue";\nconst helper = 1;\nexport { helper as other };',
    'import { parse as read } from "devalue";\nconst parse = 1;\nexport { parse, x as read };',
    'import type { Options } from "devalue";\ntype Own = number;\nexport { type Own };',
    'import { from } from "devalue";\nexport { x as from };',
    'import { parse } from "devalue";\nexport const x = parse + 1;',
    'import { parse } from "devalue";\nexport default { x: parse("[1]"), y: [parse("[2]")] };',
    'import { parse } from "devalue";\nlet x;\nx = 1;\nexport { x };',
    'import { parse } from "devalue";\nconst exports = parse;',
    'import { parse } from "devalue";\napp.settings = parse;',
    'import { parse } from "devalue";\nexport default { parse: 1, a: { parse: 2 } };',
    'import type { Options } from "devalue";\nexport const x = (a: Options, b: 1) => 1;',
    'import type { Options } from "devalue";\nexport const x = (a: 1): Options | null => null;',
    'import type { Options } from "devalue";\nexport const x = <T>(a: Options): Options | T => a;',
    'import type { Options } from "devalue";\nexport const x = { run(a: Options): Options | null { return a; } };',
    'import type { Options } from "devalue";\nexport const x = { run: (a?: Options): { b: Options } => a };',
    'import { parse } from "devalue";\nexport const x = parse ? 1 : 2;',
    'import { parse } from "devalue";\nexport const x = { a: 1, parse: 2 };',
    'import { parse } from "devalue";\nexport const x = [parse("[1]"), f(parse)];',
    'import { parse } from "devalue";\nexport const x = a ? { parse: 1 } : 2;',
    'import { parse } from "devalue";\nexport const x = a ?? { parse: 1 };',
    'import { parse } from "devalue";\nexport const x = parse[a + 1];',
    'import { parse } from "devalue";\nexport const { x } = a;\nconst { y } = parse;',
    'import { parse } from "devalue";\nlet x;\nif (x == parse) x = 1;\nexport { x };',
    'import { parse } from "devalue";\nlet exports = parse;',
    'import { parse } from "devalue";\nvar exports = parse;',
    'import { parse } from "devalue";\nlet module = parse;',
    'import { parse } from "devalue";\nexport const x = a ? 1 : 2, y = { run(b: parse): parse | null { return 1; } };',
    'import { parse } from "devalue";\nexport const x = a ?? 1, y = { run(b: parse): parse | null { return 1; } };',
    'import { parse } from "devalue";\nexport { x as parse };',
    'import { parse } from "devalue";\nexport const x = (a?: 1): parse | null => null;',
    'import { parse } from "devalue";\nexport const x = { [parse]: 1 };',
    'import { parse } from "devalue";\nexport const x = (a) => (a ? 1 : parse);',
    'import { parse } from "devalue";\nexport const x = (a) => a ? 1 : parse;',
    'import { parse } from "devalue";\nexport const x = { run: (a) => a ?? parse };',
    'import { parse } from "devalue";\nexport const x = 1\nlet y, read = parse',
    'import { parse } from "devalue";\nexport const x = (a) => a\nlet y, read = parse',
    'import { parse } from "devalue";\nexport const x = { a: b ? 1 : 2, run(c): parse | null { return 1; } };',
    'import { parse } from "devalue";\nexport const x = { a: b ?? 2, run(c): parse | null { return 1; } };',
    'import { parse } from "devalue";\nexport const x = { run(a?: 1): parse | null { return 1; } };',
    'import { parse } from "devalue";\nexport const x = parse?.("[1]");',
    'import { parse } from "devalue";\nexport const x = parse != null;',
    'import { parse } from "devalue";\nexport const x = await parse("[1]");',
    'export const load = () => import("devalue");',
    'import { parse } from "devalue";\nexport function f() { return parse("[1]"); }',
    'import { parse } from "devalue";\nexport const x = parse === 1;',
    'import { parse } from "devalue";\nexport default { run() { const a = { parse }; return a.b; } };',
    'import { parse } from "devalue";\nexport default { run: (x) => [x, parse], y: 1 };',
    'import { parse } from "devalue";\nexport const x = (a) => a\nconst y = 1, read = parse',
    'import { parse } from "devalue";\nexport const x = 1\nlet y = 1, read = parse',
    'import { parse } from "devalue";\nlet x;\nx += parse;\nexport { x };',
    'import { parse } from "devalue";\nexport default { run: wrap(1, parse) };',
    'import { parse } from "devalue";\nmodule.exports.parse;',
    'import { parse } from "devalue";\nexport default {}; const x = [parse];',
    'import { parse } from "devalue";\nexport default [f(1)]; g({ parse });',
    'import { parse } from "devalue";\nlet x; x = 1; let y = parse;\nexport { x };',
    'import { parse } from "devalue";\nconst x: parse = 1;\nexport { x };',
    'import { parse } from "devalue";\nexport { x };\nconst y = { parse };',
  ])("is not one that only uses it: %s", (source) => {
    expect(list("devalue", { "a.js": source }).gaps).toEqual([]);
  });

  test.each([
    'import type { Options } from "devalue";\nexport type { Options };',
    'import { type Options } from "devalue";\nexport { Options as Own };',
    'import devalue from "devalue";\nexport type Own = { a: devalue.Options };',
    'import type { Options } from "devalue";\nexport type Own = Options | null;',
    'import { Options } from "devalue";\nexport type Own = Options;',
    'export type { Options } from "devalue";',
    'export { type Options } from "devalue";',
    'export { type Options as Own, type Other } from "devalue";',
    'export type * from "devalue";',
    'export type * as all from "devalue";',
    'import type all from "devalue";\nexport { all };',
    'import type * as all from "devalue";\nexport default all;',
    'import all, { type Options } from "devalue";\nexport { x, Options };',
    'import { Options } from "devalue";\nexport { type Options };',
    'import { Options } from "devalue";\nexport { x, type Options as Own };',
    'import { Options } from "devalue";\nexport type { Options as Own };',
    'import { Options } from "devalue";\ntype Own = Options;\nexport { Own };',
    'import { Options } from "devalue";\ntype A = Options;\ntype B = { a: A };\nexport type C = B[] | A;',
    'import { Options } from "devalue";\nexport declare type Own = Options;',
    'export type Own = Options;\nimport { Options } from "devalue";',
    'import type all = require("devalue");\nexport type Own = all.Options;',
    'import typeof all from "devalue";\nexport { all };',
    'export { type as as Own } from "devalue";',
    'import { Options } from "devalue";\ntype Own =\n  Options;\nexport { Own };',
    // The name of a type before a value, which is the default of a parameter
    'import { parse } from "devalue";\nexport type Own = typeof parse;\nfunction f(a: Own = parse) {}',
    // The same import, with a value that stays inside
    'import { parse, Options } from "devalue";\nexport type Own = Options;\nexport const x = parse("[1]");',
  ])("names a file that exports only types of it: %s", (source) => {
    const { gaps, typeFiles } = list("devalue", { "all.ts": source });
    expect({ gaps, typeFiles }).toEqual({ gaps: [], typeFiles: ["all.ts"] });
  });

  test.each([
    'import { parse, Options } from "devalue";\nexport type Own = Options;\nexport { parse };',
    'export { type Options, parse } from "devalue";',
    'export { type } from "devalue";',
    'export { type as kind } from "devalue";',
    'import { type Options, parse } from "devalue";\nexport { type Options, parse };',
    // One name for a type and a value
    'import { Options, parse } from "devalue";\ntype Own = Options;\nconst Own = parse;\nexport { Own };',
    // Not a type, because a line ends after the word type
    'import { parse } from "devalue";\nlet read, type\nread = parse;\nexport { read };',
    'import { parse } from "devalue";\nlet type;\ntype = parse;\nexport { type };',
    'import all from "devalue";\nlet type;\n({ type } = all);\nexport { type };',
    'import type from "devalue";\nexport { type };',
    'import all, { type Options } from "devalue";\nexport { all };',
    // With type arguments, but not called
    'import { parse, type Options } from "devalue";\nexport type { Options };\nexport const read = parse<string>;',
  ])("keeps the gap when it exports more than types: %s", (source) => {
    const { gaps, typeFiles } = list("devalue", { "all.ts": source });
    expect({ gaps, typeFiles }).toEqual({
      gaps: [expect.stringContaining("exports a part of `devalue` again")],
      typeFiles: [],
    });
  });

  test("each package that one name holds has the gap", () => {
    for (const members of ["parse, merge", "merge, parse"]) {
      const source = `import { parse } from "devalue";\nimport { merge } from "other";\nconst api = { ${members} };\nexport { api };`;
      const root = projectFolder({
        ...manifest("devalue", "other"),
        "node_modules/devalue/package.json": "{}",
        "node_modules/other/package.json": "{}",
        "a.js": source,
      });
      const updates = ["devalue", "other"].map(update);
      const use = gatherUse({ root, ecosystem: "npm", updates, files: [] });
      for (const { name } of updates) {
        expect(filesOf(name, use).gaps).toEqual([expect.stringContaining("exports a part of")]);
      }
    }
  });

  test("a component file does not pass on the components that it uses", () => {
    const gapsOf = (code: string) =>
      list("devalue", {
        "A.vue": `<script>\nimport { Button } from "devalue";\n${code}\n</script>`,
      }).gaps;
    expect(gapsOf('export default { name: "A", components: { Button }, data() {} };')).toEqual([]);
    expect(gapsOf("export default { mixins: [Button], directives: { Button } };")).toEqual([]);
    // Another file can use these, as in A.parts.Button.
    expect(gapsOf("export default { parts: { Button } };")).toHaveLength(1);
    expect(gapsOf("export default { parts: { components: { Button } } };")).toHaveLength(1);
    expect(gapsOf("export const components = { all: { Button } };")).toHaveLength(1);
    expect(gapsOf("export const parts = { all: { Button } };")).toHaveLength(1);
    expect(gapsOf("export default { Button };")).toHaveLength(1);
    expect(gapsOf("export default { a: [1], Button };")).toHaveLength(1);
  });

  test("a folder that was not searched is named", () => {
    const { gaps } = list("devalue", {
      "a.js": 'import { parse } from "devalue";',
      "vendor/b.js": "",
      "packages/a/dist/b.js": "",
    });
    // The source that dist was built from is searched.
    expect(gaps).toEqual(["The folder `vendor` was not searched."]);
  });
});

test("a workspace file of Vitest does not replace the configuration of Vite", () => {
  const files = {
    "vitest.workspace.js": "export default [];",
    "vite.config.js": "export default {};",
  };
  expect(list("vitest", files).files).toEqual([
    "package.json",
    "vite.config.js",
    "vitest.workspace.js",
  ]);
});

test("an action has the workflow files that use it", () => {
  const workflow = "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n";
  const files = { ".github/workflows/ci.yml": workflow };
  const { files: found, gaps } = list("actions/checkout", files, "github-actions");
  expect(found).toContain(".github/workflows/ci.yml");
  expect(gaps).toEqual([]);
});

test("a package whose use nobody looked up has a gap, so nothing can be called not affected", () => {
  expect(list("requests", {}, "pip")).toMatchObject({
    files: [],
    gaps: ["No file that imports or configures `requests` was found."],
  });
});

describe("a file whose name says that it can hold a secret", () => {
  test("is left out, and the gap says so", () => {
    const { files, gaps } = list("npm", { ".npmrc": "//registry.npmjs.org/:_authToken=x" });
    expect(files).toEqual(["package.json"]);
    expect(gaps).toEqual(["`.npmrc` was left out, because it can hold a secret."]);
  });

  test.each([
    ".env.ts",
    ".clasprc.json",
    "service-account.json",
    "serviceAccount.json",
    "my-credentials.json",
    "secrets.ts",
    "config/app.secret.json",
  ])("is left out when a configuration file loads it: %s", (path) => {
    const code = `import x from "./${path}";`;
    const { files, gaps } = list("vite", { "vite.config.ts": code, [path]: "{}" });
    expect(files).toEqual(["package.json", "vite.config.ts"]);
    expect(gaps).toEqual([`\`${path}\` was left out, because it can hold a secret.`]);
  });

  test.each(["design-tokens.ts", "environment.ts", "secretary.json", "local-secrets.ts"])(
    "is not %s",
    (path) => {
      const code = `import x from "./${path}";`;
      expect(list("vite", { "vite.config.ts": code, [path]: "" }).files).toContain(path);
    },
  );
});

test("the files of another package, action, or workaround are not on the list", () => {
  const root = projectFolder({
    ...manifest("a", "b"),
    "a.js": 'import "a"; // WORKAROUND(a): x',
    "b.js": 'import "b"; // WORKAROUND(b): x',
    "c.js": "// WORKAROUND(b): x",
  });
  const updates = [update("a"), update("b")];
  const use = gatherUse({ root, ecosystem: "npm", updates, files: [] });
  expect(filesOf("a", use).files).toEqual(["a.js", "package.json"]);
  expect(filesOf("b", use).files).toEqual(["b.js", "c.js", "package.json"]);
  const actions = [
    { name: "x/a", files: ["a.yml"] },
    { name: "x/b", files: ["b.yml"] },
  ];
  const none = { packages: [], workarounds: [], actions };
  expect(filesOf("x/a", none)).toEqual({
    files: ["a.yml"],
    gaps: [],
    typeFiles: [],
  });
  expect(filesOf("x/c", none).gaps).toHaveLength(1);
});

test("a package that no known file imports or configures has a gap", () => {
  // The map does not know tsconfig.json as a configuration file.
  const { files, gaps } = list("typescript", { "tsconfig.json": "{}" });
  expect(files).toEqual(["package.json"]);
  expect(gaps).toEqual(["No file that imports or configures `typescript` was found."]);
});

describe("a package that works on files which do not name it", () => {
  test.each([
    ["jest", { "jest.config.js": "", "a.test.js": "jest.fn();" }],
    ["eslint", { ".eslintrc.json": "{}", "a.js": "" }],
    ["vite", { "vite.config.ts": 'import { defineConfig } from "vite";', "a.js": "" }],
    ["vite", { "vite.config.ts": 'import "./x.js";', "x.js": 'import { a } from "vite";' }],
    // Another file imports it too, but the test files or pages that it works on do not.
    ["vitest", { "vitest.config.ts": "", "a.test.ts": 'import { test } from "vitest";' }],
    ["vite", { "vite.config.ts": "", "scripts/build.js": 'import { build } from "vite";' }],
  ])("has a gap when it has a configuration file: %s with %j", (name, files) => {
    expect(list(name, files).isHidden).toBe(true);
  });

  test("has a gap when a package script runs it", () => {
    const manifests = (scripts: object) => ({
      "package.json": JSON.stringify({ dependencies: { vitest: "1" }, scripts }),
      "a.test.js": 'import { test } from "vitest";',
    });
    expect(list("vitest", manifests({ test: "vitest run --globals" })).isHidden).toBe(true);
    expect(list("vitest", manifests({ test: "node --test" }))).toMatchObject({
      isHidden: false,
      gaps: [],
    });
  });

  test.each([
    ["a.js", 'import "x";'],
    ["a.css", '@import "x";'],
    ["a.js", 'import "x/register"; import { helper } from "x";'],
  ])("has a gap when %s loads it with %s", (file, code) => {
    const files = { [file]: code, "b.js": 'import { b } from "x";' };
    expect(list("x", files).gaps).toEqual([
      `\`${file}\` loads \`x\` without a name, so its use in other files is not known.`,
    ]);
  });
});

test("a file that is too large to search is a gap", () => {
  const { gaps } = list("eslint", {
    "a.js": 'import { ESLint } from "eslint";',
    "big.js": `import "eslint"; // ${"x".repeat(1024 * 1024)}`,
  });
  expect(gaps).toEqual(["`big.js` could not be searched."]);
});

describe("the local files of a configuration file", () => {
  const rule = "export default { create() {} };";

  test("can be read by the tools, with the same limits", () => {
    const { root, files, gaps } = list("eslint", {
      "eslint.config.js": 'import noFoo from "./rules/no-foo.js";\nexport default [noFoo];',
      "rules/no-foo.js": 'import { helper } from "./helper";\nexport default helper;',
      "rules/helper.ts": rule,
      "rules/unused.js": rule,
    });
    expect(files).toEqual([
      "eslint.config.js",
      "package.json",
      "rules/helper.ts",
      "rules/no-foo.js",
    ]);
    expect(gaps).toEqual([]);
    const tools = createTools({ root, files, releases: [] });
    const read = (path: string, end: number) =>
      tools.run("read_file", { path, start_line: 1, end_line: end });
    expect(read("rules/helper.ts", 1).text).toBe(`1: ${rule}`);
    expect(read("rules/helper.ts", 81).isError).toBe(true);
    expect(read("rules/unused.js", 1).isError).toBe(true);
    const found = tools.run("search_code", { text: "create", paths: [], ignore_case: false });
    expect(found.text).toBe(`rules/helper.ts:1: ${rule}`);
  });

  test.each([
    ["a folder", 'import x from "./rules";', "rules/index.js"],
    ["a TypeScript file by its later name", 'import x from "./rules/x.js";', "rules/x.ts"],
    ["require", 'const x = require("./rules/x");', "rules/x.cjs"],
    ["a dynamic import", 'const x = await import("./rules/x.mjs");', "rules/x.mjs"],
    ["a re-export", 'export { default } from "./rules/x.js";', "rules/x.js"],
    ["a path with a query", 'import x from "./rules/x.js?raw";', "rules/x.js"],
  ])("are found through %s", (_case, code, path) => {
    const { files, gaps } = list("eslint", { "eslint.config.js": code, [path]: rule });
    expect(files).toContain(path);
    expect(gaps).toEqual([]);
  });

  test("are found through extends in JSON", () => {
    const { files, gaps } = list("eslint", {
      ".eslintrc.json": '{ "extends": ["eslint:recommended", "./config/base.json"] }',
      "config/base.json": '{ "rules": {} }',
    });
    expect(files).toContain("config/base.json");
    expect(gaps).toEqual([]);
  });

  test.each([
    ["eslint", ".eslintrc.cjs", 'module.exports = { extends: [require.resolve("./x/a.js")] };'],
    ["eslint", "eslint.config.mjs", 'const url = import.meta.resolve("./x/a.js");'],
    ["stylelint", "stylelint.config.js", 'export default { plugins: ["./x/a.js"] };'],
    ["vitest", "vitest.config.ts", 'export default { test: { setupFiles: "./x/a.js" } };'],
    ["jest", ".jestrc.json", '{ "transform": { "x": "./x/a" } }'],
    ["eslint", ".eslintrc.yml", "extends:\n  - ./x/a.js\n"],
  ])("are found when %s names them as a text in %s", (name, config, code) => {
    const { files, gaps } = list(name, { [config]: code, "x/a.js": rule });
    expect(files).toEqual([config, "package.json", "x/a.js"].toSorted());
    expect(gaps).toEqual([]);
    expect(list(name, { [config]: code.replace("./x/a", "./x/gone.js") }).gaps).toHaveLength(1);
  });

  test.each([
    ['setupFiles: ["test/setup.ts"]', ["test/setup.ts"]],
    ['setupFiles: ["<rootDir>/test/setup.ts"]', ["test/setup.ts"]],
    ['setupFiles: "<rootDir>/test/setup"', ["test/setup.ts"]],
    ['setupFiles: path.resolve(__dirname, "test/setup.ts")', ["test/setup.ts"]],
    ['setupFiles: path.join(__dirname, "test", "other.ts")', ["test/other.ts"]],
    ['setupFiles: ["setup.ts"]', ["setup.ts"]],
    ['alias: { "@": "./src", fs: "./test/setup.ts" }', ["test/setup.ts"]],
    ['alias: { "@": path.resolve(__dirname, "./src") }, setupFiles: "./setup.ts"', ["setup.ts"]],
    ['alias: [{ find: "@", replacement: "./src" }]', []],
    ['ignores: ["./src/index.ts"], x: "./setup.ts"', ["setup.ts"]],
    ['"exclude": ["src/index.ts", ["setup.ts"]]', []],
    ['x: globalIgnores(["./src/index.ts"])', []],
    ['ignore: "./src/index.ts", x: "./setup.ts"', ["setup.ts"]],
    ['"testPathIgnorePatterns": ["./src/index.ts"], x: "./setup.ts"', ["setup.ts"]],
    ['x: withIgnores(["./setup.ts"])', ["setup.ts"]],
    ['root: "src"', []],
    ['output: "./dist/a.js", x: "./node_modules/x/a.js"', []],
    ['name: "test/nothing", x: ["a", "b.ts"].join("/"), y: ")"', []],
  ])("are found with %s", (option, expected) => {
    const code = `export default { ${option} };`;
    const others = {
      "test/setup.ts": "",
      "test/other.ts": "",
      "setup.ts": "",
      "src/index.ts": 'import "@/gone";',
    };
    const { files, gaps } = list("vitest", { "vitest.config.ts": code, ...others });
    expect(files).toEqual(["package.json", ...expected, "vitest.config.ts"]);
    expect(gaps).toEqual([]);
  });

  test("are found from the root for a configuration in a folder", () => {
    const files = { "config/jest.config.js": 'x = "<rootDir>/test/a.js";', "test/a.js": "" };
    expect(list("jest", files).files).toContain("test/a.js");
  });

  test("are followed from a JSON file that is data for one file and a configuration for another", () => {
    const { files } = list("eslint", {
      ".eslintrc.js": 'module.exports = require("./base.json");',
      ".eslintrc.json": '{ "extends": "./base.json" }',
      "base.json": '{ "extends": "./more.json" }',
      "more.json": "{}",
    });
    expect(files).toContain("more.json");
  });

  describe("that a configuration only names", () => {
    const app = {
      "vite.config.ts": 'export default { build: { lib: { entry: "src/index.ts" } } };',
      "src/more.ts": "",
    };
    const gap = "`src/index.ts` loads a file that was not followed.";

    test("are on the list, but the files that they import are not", () => {
      const code = 'import "./more.ts"; import { a } from "./more.ts";';
      const { files, gaps } = list("vite", { ...app, "src/index.ts": code });
      expect(files).toEqual(["package.json", "src/index.ts", "vite.config.ts"]);
      expect(gaps).toEqual([gap]);
    });

    test.each([
      ["import(name);", [gap]],
      ['import "./gone.ts";', [gap]],
      ['import { a } from "vite"; import "node:fs"; const path = "./more.ts";', []],
      ['import "../vite.config.ts";', []],
    ])("leave a gap only for what is not on the list: %s", (code, expected) => {
      expect(list("vite", { ...app, "src/index.ts": code }).gaps).toEqual(expected);
    });

    test("are followed when a configuration also imports them", () => {
      const { files, gaps } = list("vite", {
        ...app,
        "vite.config.ts": `import "./plugin.ts"; ${app["vite.config.ts"]}`,
        "plugin.ts": 'import "./src/index.ts";',
        "src/index.ts": 'import "./more.ts";',
      });
      expect(files).toContain("src/more.ts");
      expect(gaps).toEqual([]);
    });

    test("leave a gap when code names a YAML configuration that names another file", () => {
      const files = { "eslint.config.js": 'x = "./a.yml";', "a.yml": "x: ./b.js", "b.js": "" };
      const { files: found, gaps } = list("eslint", files);
      expect(found).toEqual(["a.yml", "eslint.config.js", "package.json"]);
      expect(gaps).toEqual(["`a.yml` loads a file that was not followed."]);
      expect(list("eslint", { ...files, "a.yml": "x: ./gone" }).gaps).toEqual([]);
    });
  });

  test("leave no gap for a path into a declared package", () => {
    const files = { "jest.config.js": 'x = "jest/presets/a.js";' };
    expect(list("jest", files).gaps).toEqual([]);
  });

  test("are not all known when a workflow could not be read", () => {
    const root = projectFolder({
      ".github/workflows/a.yml": "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/b.yml": `# ${"x".repeat(1024 * 1024)}`,
      "big.js": `// ${"x".repeat(1024 * 1024)}`,
    });
    const updates = [update("actions/checkout")];
    const use = gatherUse({ root, ecosystem: "github-actions", updates, files: [] });
    expect(filesOf("actions/checkout", use).gaps).toEqual([
      "`.github/workflows/b.yml` could not be searched.",
    ]);
  });

  test.each([
    '"<rootDir>/gone.js"',
    '"./gone.json"',
    '"test/gone.ts"',
    'path.join(__dirname, "test", "gone.js")',
  ])("leave a gap when no file has the path %s", (code) => {
    expect(list("jest", { "jest.config.js": `x = ${code};` }).gaps).toHaveLength(1);
  });

  test.each([
    ["ignorePatterns:\n  - ./no.js\n\n  - ./no.js\nextends: ./yes.js\n"],
    ["ignorePatterns:\n- ./no.js\nextends:\n- ./yes.js\n"],
    ["ignorePatterns: ./no.js\nextends: ./yes.js\n"],
    ["ignorePatterns: [./no.js,\n  ./no.js]\nextends: ./yes.js\n"],
    ["overrides:\n  - excludedFiles: ./no.js\n    extends: ./yes.js\n"],
    ["overrides:\n  - excludedFiles:\n      - ./no.js\n  - extends: ./yes.js\n"],
    ["overrides: [{ excludedFiles: [./no.js], extends: ./yes.js }]\n"],
    ["overrides: [{ excludedFiles: ./no.js, extends: ./yes.js }]\n"],
    ['"ignorePatterns":\n  - "./no.js"\n"extends": "./yes.js"\n'],
  ])("are not those that YAML excludes: %j", (yaml) => {
    const { files } = list("eslint", { ".eslintrc.yml": yaml, "no.js": "", "yes.js": "" });
    expect(files).toEqual([".eslintrc.yml", "package.json", "yes.js"]);
  });

  test.each(["exclude: [", "a", "-", " ", "- ", "exclude:\n", "a: ", '"'])(
    "are found in seconds in YAML that repeats %j",
    (part) => {
      const yaml = part.repeat(Math.floor(900_000 / part.length));
      const start = performance.now();
      list("eslint", { ".eslintrc.yml": yaml });
      expect(performance.now() - start).toBeLessThan(4_000);
    },
  );

  test("are found in a folder above the configuration file", () => {
    const { files } = list("stylelint", {
      "app/stylelint.config.js": 'export default { plugins: ["../rules/x.js"] };',
      "rules/x.js": rule,
    });
    expect(files).toContain("rules/x.js");
  });

  test("are found through a chain of JSON files, but not through JSON that code loads", () => {
    const { files, gaps } = list("eslint", {
      ".eslintrc.json": '{ "extends": "./a.json" }',
      "a.json": '{ "extends": "./b.json" }',
      "b.json": "{}",
      "eslint.config.js": 'import data from "./data.json";',
      "data.json": '{ "main": "./lib.js" }',
    });
    expect(files).toEqual([
      ".eslintrc.json",
      "a.json",
      "b.json",
      "data.json",
      "eslint.config.js",
      "package.json",
    ]);
    expect(gaps).toEqual([]);
  });

  test.each([
    [
      "oxlint",
      ".oxlintrc.json",
      '{ "$schema": "./node_modules/oxlint/configuration_schema.json" }',
    ],
    ["oxlint", ".oxlintrc.json", '{ "ignorePatterns": ["./dist", "./dist/a.js", "./gone"] }'],
    ["oxlint", ".oxlintrc.json", '{ // see ./gone.js\n "rules": {} }'],
    ["eslint", ".eslintrc.yml", "# see ./gone.js\nrules: {}\n"],
    ["vite", "vite.config.ts", 'import "bun:sqlite"; export default { outDir: "./out" };'],
    ["vite", "vite.config.ts", 'const files = "./src/*.js";'],
    ["eslint", "eslint.config.cjs", 'const require = module.createRequire("x");'],
    ["eslint", "eslint.config.ts", "const require: NodeRequire = createRequire(import.meta.url);"],
  ])("leave no gap for what %s does not load: %s with %s", (name, config, code) => {
    expect(list(name, { [config]: code }).gaps).toEqual([]);
  });

  test("have a known type, so a key or an image is not one of them", () => {
    const { files, gaps } = list("http-server", {
      ".http-serverrc.json": '{ "key": "./server-key.pem", "logo": "./logo.svg" }',
      "server-key.pem": "x",
      "logo.svg": "x",
    });
    expect(files).toEqual([".http-serverrc.json", "package.json"]);
    expect(gaps).toEqual([]);
  });

  test("may import each other", () => {
    const { files } = list("eslint", {
      "eslint.config.js": 'import "./a.js";',
      "a.js": 'import "./b.js";',
      "b.js": 'import "./a.js"; import "./eslint.config.js";',
    });
    expect(files).toEqual(["a.js", "b.js", "eslint.config.js", "package.json"]);
  });

  test("need no gap for packages, Node.js modules, and addresses", () => {
    const code =
      'import "node:fs"; import "fs"; import "typescript-eslint"; import "https://x.test/a.js";';
    expect(list("eslint", { "eslint.config.js": code }).gaps).toEqual([]);
  });

  test.each([
    ["import(name)", "`eslint.config.js` loads a file that was not followed."],
    ["import(`./rules/${name}.js`)", "`eslint.config.js` loads a file that was not followed."],
    ['require("./rules/" + name)', "`eslint.config.js` loads a file that was not followed."],
    ['import "./gone.js"', "`eslint.config.js` loads `./gone.js`, which was not followed."],
    ['import "../outside.js"', "`eslint.config.js` loads `../outside.js`, which was not followed."],
    ['import "#rules"', "`eslint.config.js` loads `#rules`, which was not followed."],
  ])("leave a gap for %s", (code, gap) => {
    expect(list("eslint", { "eslint.config.js": code }).gaps).toEqual([gap]);
  });

  test("are not followed without an end", () => {
    const files = Object.fromEntries(
      Array.from({ length: 150 }, (_, index) => [`f${index}.js`, `import "./f${index + 1}.js";`]),
    );
    const { files: found, gaps } = list("eslint", {
      "eslint.config.js": 'import "./f0.js";',
      ...files,
    });
    expect(found).toHaveLength(101); // with package.json
    expect(gaps).toHaveLength(1);
  });

  test("are followed when one is first named, and imported later", () => {
    const { files, gaps } = list("eslint", {
      "eslint.config.js": 'import "./z.js";\nexport default { plugin: "./x.js" };',
      "z.js": 'import "./w.js";',
      "w.js": 'import "./x.js";',
      "x.js": 'import "./y.js";',
      "y.js": "export const y = 1;",
    });
    expect(files).toEqual(["eslint.config.js", "package.json", "w.js", "x.js", "y.js", "z.js"]);
    expect(gaps).toEqual([]);
  });

  test("that are too large to read are a gap", () => {
    const { gaps } = list("eslint", {
      "eslint.config.js": 'import "./big.js";',
      "big.js": `// ${"x".repeat(1024 * 1024)}`,
    });
    expect(gaps).toContain("`big.js` loads a file that was not followed.");
  });

  test("do not count as configuration files of the package", () => {
    const root = projectFolder({
      ...manifest("eslint"),
      "eslint.config.js": 'import "./rule.js";',
      "rule.js": rule,
    });
    expect(buildMap({ root, packages: ["eslint"] }).packages[0]).toMatchObject({
      configFiles: ["eslint.config.js"],
      configImports: ["rule.js"],
      unfollowedImports: [],
      unnamedFiles: [],
    });
  });
});

describe("hasComputedImport", () => {
  test.each([
    "import(name)",
    "await import(`./${name}.js`)",
    'import("./" + name)',
    "require(name)",
    "require.resolve(name)",
    'import.meta.glob("./*.js")',
    "import.meta.resolve(name)",
    "const load = createRequire(import.meta.url);",
    "createRequire(import.meta.url)(name);",
    "const require = createRequire(a), load = createRequire(a); load(name);",
    "const require = 1; load(createRequire(import.meta.url));",
    "const load = createRequire(import.meta.url); const require = 1;",
    "import()",
  ])("is true for %s", (code) => {
    expect(hasComputedImport(code)).toBe(true);
  });

  test.each([
    'import a from "a";',
    'import("./a.js")',
    'import("./a.json", { with: { type: "json" } })',
    'require("./a.js")',
    'require.resolve("./a.js")',
    "import.meta.url",
    "import.meta.dirname + name",
    "const require = createRequire(import.meta.url);",
    'import { createRequire } from "node:module";',
    "tools.require(name)",
    '"import(name)"',
    "function f(require) {}",
  ])("is false for %s", (code) => {
    expect(hasComputedImport(code)).toBe(false);
  });
});

describe("a package that the configuration of another tool names", () => {
  const gap =
    "The configuration of another tool names `a-plugin`, so it can work on files that do not name it.";

  test.each([
    [".stylelintrc.json", '{ "plugins": ["a-plugin"] }'],
    [".stylelintrc", "plugins:\n  - a-plugin # sorts"],
    [".stylelintrc.yml", "extends: a-plugin/recommended"],
    [".stylelintrc", '\n{ "plugins": ["a-plugin"] }'],
    [".babelrc.json", '// comment\n{ "presets": ["a-plugin"] }'],
    ["stryker.config.json", '{ // names\n "plugins": ["a-plugin"] }'],
    ["tsconfig.build.json", '{ "compilerOptions": { "types": ["a-plugin/client"] } }'],
    ["vitest.config.ts", 'export default { test: { environment: "a-plugin" } };'],
    ["postcss.config.js", 'module.exports = { plugins: { "a-plugin": {} } };'],
    ["wdio.conf.ts", 'export const config = { services: [["a-plugin", {}]] };'],
    ["postcss.config.mjs", "export default { plugins: { 'a-plugin': false } };"],
    [".stylelintrc.yaml", "'plugins':\n- 'a-plugin'\nrules: {}"],
    [".prettierrc.toml", '# "b"\nplugins = [\n  "a-plugin",\n]'],
    ["x.config.json", '{ "external": ["a-plugin"] }'],
    [".storybook/preview.ts", 'export default { addons: [{ name: "a-plugin", options: {} }] };'],
    [".storybook/main.ts", 'export default { addons: ["a-plugin"] };'],
    ["packages/x/.changeset/config.json", '{ "changelog": ["a-plugin", {}] }'],
  ])("%s", (file, text) => {
    const { files, gaps } = list("a-plugin", { [file]: text });
    expect(files).toEqual([file, "package.json"].sort());
    expect(gaps).toEqual([gap]);
  });

  test.each([
    ["the name of a rule", ".eslintrc.json", '{ "rules": { "a-plugin/key": "error" } }'],
    ["the name of a rule in YAML", ".eslintrc.yml", "rules:\n  a-plugin/key: error"],
    ["the quoted name of a rule in YAML", ".eslintrc.yml", 'rules:\n  "a-plugin/key": error'],
    ["a rule in one line of YAML", ".eslintrc.yml", 'rules: { "a-plugin/key": error }'],
    ["an ignored package in TOML", ".kniprc.toml", 'ignoreDependencies = [\n  "a-plugin",\n]'],
    ["a longer name", ".eslintrc.json", '{ "plugins": ["a-plugin-b", "@x/a-plugin"] }'],
    ["a comment", "eslint.config.js", '// "a-plugin"\nexport default [];'],
    [
      "an ignored package",
      "knip.config.ts",
      'export default { ignoreDependencies: ["a-plugin"] };',
    ],
    ["an ignored package in YAML", ".kniprc.yml", "ignoreDependencies:\n  - a-plugin"],
    ["data", "data.json", '["a-plugin"]'],
    ["the output of a tool", "tsconfig.tsbuildinfo", '{ "a": ["a-plugin"] }'],
    [
      "a file that can hold a token",
      ".sentryclirc",
      '[auth]\ntoken=1\n[defaults]\nproject="a-plugin"',
    ],
    ["the configuration of Docker", ".docker/config.json", '{ "credsStore": "a-plugin" }'],
  ])("%s does not count", (_case, file, text) => {
    const { files, gaps } = list("a-plugin", { [file]: text });
    expect(files).toEqual(["package.json"]);
    expect(gaps).toEqual(["No file that imports or configures `a-plugin` was found."]);
  });

  test.each([
    ["react", ".oxlintrc.json", '{ "plugins": ["react"] }'],
    ["react", ".eslintrc.json", '{ "settings": { "react": { "version": "detect" } } }'],
    ["react", ".eslintrc.yml", "plugins:\n  - react"],
    ["zod", "vite.config.ts", 'export default { external: ["zod"], plugins: [] };'],
    [
      "zod",
      "vite.config.js",
      'export default { plugins: [{ a: (id) => id.startsWith("zod/") }] };',
    ],
    [
      "a-b",
      "vite.config.js",
      'export default { plugins: [{ a: (id) => id.startsWith("a-b/") }] };',
    ],
    ["a-b", "vite.config.js", 'export default { plugins: [x((id) => id === "a-b")] };'],
    ["a-b", ".babelrc.json", '{ "plugins": [["x-y", { "from": "a-b" }]] }'],
    ["a-b", "x.config.yml", 'external: ["a-b"]\nplugins:\n  - x-y'],
    ["a-b", "x.config.yml", "plugins:\n  - x-y:\n      from: a-b\nother:\n  - a-b"],
    ["a-b", ".releaserc.yml", "plugins:\n  - - x-y\n    - things:\n        - a-b"],
    ["a-b", ".releaserc.yml", "plugins:\n- - x-y\n  - things:\n    - a-b\n    more: a-b"],
    ["a-b", ".postcssrc.yml", "plugins:\n  x-y:\n    a-b: c\n    d: a-b"],
    ["react", "eslint.config.js", "export default [{ plugins: { react: other } }];"],
    ["debug", "postcss.config.js", "export default { plugins: { 'x-y': { debug: {} } } };"],
    [
      "typescript",
      ".prettierrc.json",
      '{ "overrides": [{ "options": { "parser": "typescript" } }] }',
    ],
    ["vue", "vite.config.ts", 'export default { plugins: [] }; export const NAMES = ["vue"];'],
    ["a-b", "tsconfig.json", '{ "paths": { "a-b": ["./src/index.ts"] } }'],
  ])("%s, which code imports, is not loaded by %s: %s", (name, file, text) => {
    const { files, gaps } = list(name, { [file]: text, "a.ts": `import { a } from "${name}";` });
    expect(files).toEqual(["a.ts", "package.json"]);
    expect(gaps).toEqual([]);
  });

  test.each([
    ["@x/a-plugin", ".stylelintrc.json", '{ "rules": {}, "plugins": [["@x/a-plugin", {}]] }'],
    ["stylelint-order", ".stylelintrc.yml", "plugins:\n  - stylelint-order"],
    ["autoprefixer", "postcss.config.mjs", 'export default { plugins: ["autoprefixer"] };'],
    ["autoprefixer", ".postcssrc.yml", "plugins:\n  x-y:\n    a: b\n  autoprefixer: {}"],
    ["a-b", ".stylelintrc.yml", '{ "plugins": ["a-b"] }'],
    ["a-b", ".releaserc.yml", 'plugins:\n- - x-y\n  - things:\n    - z\n- - "a-b"\n  - c: d'],
    ["@x/y", ".babelrc.json", '{ "presets": [["x-y", { "importSource": "@x/y" }]] }'],
    ["@x/y", ".storybook/main.ts", 'export default { framework: { name: "@x/y", options: {} } };'],
    ["autoprefixer", "postcss.config.js", "export default { plugins: { autoprefixer: {} } };"],
    ["@x/addon", ".storybook/main.ts", 'export default { addons: [getAbsolutePath("@x/addon")] };'],
    ["prettier-plugin-x", ".prettierrc.toml", 'plugins = ["prettier-plugin-x"]'],
    ["preact", "tsconfig.json", '{ "compilerOptions": { "jsxImportSource": "preact" } }'],
    ["jsdom", "vitest.config.ts", 'export default { test: { environment: "jsdom" } };'],
  ])("%s, which code imports, is loaded by %s", (name, file, text) => {
    const { files, gaps } = list(name, { [file]: text, "a.ts": `import { a } from "${name}";` });
    expect(files).toEqual([file, "a.ts", "package.json"].sort());
    expect(gaps).toEqual([gap.replace("a-plugin", name)]);
  });

  test("a short name of a plugin does not name the package react", () => {
    for (const [file, text] of [
      [".eslintrc.json", '{ "plugins": ["react"] }'],
      [".eslintrc.yml", "plugins:\n  - react"],
      ["tsconfig.json", '{ "compilerOptions": { "types": ["react"] } }'],
    ] as const) {
      expect(list("react", { [file]: text }).files).toEqual(["package.json"]);
    }
  });

  test("a configuration that also imports the package still loads it", () => {
    const { files, gaps } = list("jsdom", {
      "vitest.config.ts": 'import { JSDOM } from "jsdom"; export default { environment: "jsdom" };',
    });
    expect(files).toEqual(["package.json", "vitest.config.ts"]);
    expect(gaps).toEqual([gap.replace("a-plugin", "jsdom")]);
  });

  test("a configuration that is too large is named as not searched", () => {
    const text = `{ "plugins": ["a-plugin"] }${" ".repeat(1_100_000)}`;
    const { gaps } = list("a-plugin", {
      ".xrc.json": text,
      "a.ts": 'import { a } from "a-plugin";',
    });
    expect(gaps).toEqual(["`.xrc.json` could not be searched."]);
  });

  test("an option with the name of a package does not count", () => {
    const { files } = list("debug", { "a.config.js": "export default { debug: true, a: debug };" });
    expect(files).toEqual(["package.json"]);
  });

  test("its own configuration, an import, and types do not count again", () => {
    const named = (name: string, files: Record<string, string>) => {
      const root = projectFolder({ ...manifest(name), ...files });
      return buildMap({ root, packages: [name] }).packages[0]!.namedFiles;
    };
    expect(named("eslint", { "eslint.config.js": 'export default ["eslint"];' })).toEqual([]);
    expect(named("a", { "b.config.js": 'import a from "a"; export default ["a"];' })).toEqual([]);
    expect(named("@types/node", { "x.config.json": '["@types/node"]' })).toEqual([]);
  });
});

describe("the other files of the project", () => {
  test("are all except the listed ones, the lockfiles, and those that can hold a secret", () => {
    const root = projectFolder({
      ...manifest("a"),
      "a.js": 'import "a";',
      "b.js": "",
      "docs/c.md": "",
      ".env": "",
      "x/credentials.json": "{}",
      "pnpm-lock.yaml": "",
      "x/package-lock.json": "{}",
    });
    const use = gatherUse({ root, ecosystem: "npm", updates: [update("a")], files: [] });
    expect(otherFilesOf(use, ["a.js", "package.json"])).toEqual({
      open: ["b.js", "docs/c.md"],
      closed: [".env", "x/credentials.json"],
      folders: [],
    });
  });

  test("can also be in a folder that was not searched, but not in one that a tool writes", () => {
    const root = projectFolder({
      ...manifest("a"),
      "vendor/a.js": "",
      "dist/a.js": "",
    });
    for (const ecosystem of ["npm", "github-actions", "pip"]) {
      const use = gatherUse({ root, ecosystem, updates: [update("a")], files: [] });
      expect(otherFilesOf(use, []).folders).toEqual(["vendor"]);
    }
  });

  test.each([
    "main.tfvars",
    "x.tfvars.json",
    "terraform.tfstate",
    "terraform.tfstate.backup",
    "production.env",
    "docker/app.env",
    "deploy/master.key",
    "cert.pem",
    ".htpasswd",
    "aws/credentials",
    "secrets.py",
  ])("%s can hold a secret", (name) => {
    const use = { packages: [], actions: [], workarounds: [], projectFiles: [name, "a.js"] };
    expect(otherFilesOf(use, [])).toEqual({ open: ["a.js"], closed: [name], folders: [] });
  });

  test.each(["environment.ts", "src/env.d.ts", "env.js", "key.ts", "tfstate.md"])(
    "%s holds none",
    (name) => {
      const use = { packages: [], actions: [], workarounds: [], projectFiles: [name] };
      expect(otherFilesOf(use, [])).toEqual({ open: [name], closed: [], folders: [] });
    },
  );

  test.each(["npm", "github-actions", "pip"])(
    "that Git tracks and the checkout does not have are named for %s",
    (ecosystem) => {
      const root = projectFolder({ ...manifest("a"), "b.hbs": "", "c.hbs": "" });
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      rmSync(join(root, "c.hbs"));
      const use = gatherUse({ root, ecosystem, updates: [update("a")], files: [] });
      const { open } = otherFilesOf(use, ["package.json"]);
      expect(open).toEqual(["b.hbs", "c.hbs"]);
      expect(createProjectSearch(root)(open, "a", false).unread).toEqual(["c.hbs"]);
    },
  );

  test("that could not be read are named", () => {
    const use = {
      packages: [],
      actions: [],
      workarounds: [],
      projectFiles: ["a.js"],
      unreadFiles: ["a.js", "big.js"],
    };
    expect(otherFilesOf(use, []).open).toEqual(["a.js", "big.js"]);
  });

  test.each(["github-actions", "pip"])("are known for %s too", (ecosystem) => {
    const root = projectFolder({ "a.yml": "" });
    const use = gatherUse({ root, ecosystem, updates: [update("a")], files: [] });
    expect(otherFilesOf(use, []).open).toEqual(["a.yml"]);
  });

  test("are none when the checkout could not be read", () => {
    expect(otherFilesOf({ packages: [], actions: [], workarounds: [] }, [])).toEqual({
      open: [],
      closed: [],
      folders: [],
    });
  });
});
