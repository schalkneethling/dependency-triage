import { describe, expect, test } from "vite-plus/test";
import { buildMap, hasComputedImport } from "../src/core/dependency-map.ts";
import type { Update } from "../src/core/updates.ts";
import { filesOf } from "../src/package-files.ts";
import { createTools } from "../src/tools.ts";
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
  const root = projectFolder({ ...manifest(name), ...files });
  const use = gatherUse({ root, ecosystem, updates: [update(name)], files: [] });
  const { files: found, gaps } = filesOf(name, use);
  // Most cases look at one configuration file, and `isHidden` leaves the gap for that out of `gaps`.
  const isHidden = gaps.includes(onlyConfigured(name));
  return { root, files: found, isHidden, gaps: gaps.filter((gap) => gap !== onlyConfigured(name)) };
}
const onlyConfigured = (name: string) =>
  `Only the configuration names \`${name}\`, so the files that it works on are not known.`;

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
  expect(filesOf("x/a", none)).toEqual({ files: ["a.yml"], gaps: [] });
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
  ])("has a gap when only its configuration names it: %s with %j", (name, files) => {
    expect(list(name, files).isHidden).toBe(true);
  });

  test("has no such gap when another file imports it", () => {
    const files = { "vitest.config.ts": "", "a.test.ts": 'import { test } from "vitest";' };
    expect(list("vitest", files)).toMatchObject({ isHidden: false, gaps: [] });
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
    ["import(name)", "`eslint.config.js` loads a file that could not be followed."],
    ["import(`./rules/${name}.js`)", "`eslint.config.js` loads a file that could not be followed."],
    ['require("./rules/" + name)', "`eslint.config.js` loads a file that could not be followed."],
    ['import "./gone.js"', "`eslint.config.js` loads `./gone.js`, which could not be followed."],
    [
      'import "../outside.js"',
      "`eslint.config.js` loads `../outside.js`, which could not be followed.",
    ],
    ['import "#rules"', "`eslint.config.js` loads `#rules`, which could not be followed."],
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
