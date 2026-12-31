import { describe, expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";
import type { Update } from "../src/core/updates.ts";
import { gatherUse, hasNoUse, isNotFound } from "../src/use.ts";
import { projectFolder } from "./support/project.ts";
import { recordedProject } from "./support/recorded.ts";

const update = (name: string, to = "2.1.0", type = "direct:production"): Update => ({
  name,
  from: "1.0.0",
  to,
  level: "major",
  type,
  security: false,
  tier: "A",
});
const use = (files: Record<string, string>, updates: Update[], ecosystem = "npm", diff = "") =>
  gatherUse({ root: projectFolder(files), ecosystem, updates, files: parseDiff(diff) });
const manifest = (dependencies: Record<string, string>) => ({
  "package.json": JSON.stringify({ dependencies }),
});

/** The diff of a pull request that replaces a text in one file of the project. */
const edit = (files: Record<string, string>, path: string, from: string, to: string) => {
  const before = files[path]!.split("\n");
  const after = files[path]!.replaceAll(from, to).split("\n");
  return [
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}`,
    `@@ -1,${before.length} +1,${after.length} @@`,
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
    "",
  ].join("\n");
};

test("the recorded project imports parse in one file", () => {
  const { packages, notes, limits } = use(recordedProject(), [update("devalue")]);
  expect(packages).toMatchObject([
    {
      name: "devalue",
      files: ["scripts/generate-standard-site-records.ts"],
      symbols: { parse: 1 },
    },
  ]);
  expect(notes).toEqual([]);
  expect(limits).toEqual([
    "Bin names were unavailable for `devalue`, because `node_modules` does not have the package, and the lockfile and the list of known commands do not settle them. A script that runs it under another name is not found.",
  ]);
});

test("an installed package has its bin names, and @types packages need none", () => {
  const files = {
    ...manifest({ a: "1", "@types/node": "1" }),
    "node_modules/a/package.json": "{}",
  };
  expect(use(files, [update("a"), update("@types/node")]).limits).toEqual([]);
});

test("without a checkout, the use is not known", () => {
  const { packages, notes, limits } = use({}, [
    update("a"),
    update("a"),
    update("b", "1.0.0", "indirect"),
  ]);
  expect(packages).toEqual([]);
  expect(notes).toEqual([
    "Where the project uses `a` is not known, because no `package.json` in the checkout declares it.",
  ]);
  expect(limits).toEqual([]);
});

test("a folder that does not exist is a gap", () => {
  const { notes } = gatherUse({
    root: "/not/there",
    ecosystem: "npm",
    updates: [update("a")],
    files: [],
  });
  expect(notes).toEqual([
    "The checkout could not be read: `Root directory does not exist: /not/there`.",
  ]);
});

test("nothing is read when there are no updates", () => {
  expect(use(recordedProject(), []).packages).toEqual([]);
});

test("places that are not searched are named", () => {
  const files = {
    ...manifest({ a: "1" }),
    "node_modules/a/package.json": "{}",
    "dist/index.js": "",
    "vendor/x.js": "",
    "big.js": " ".repeat(1024 * 1024 + 1),
    ".git": "gitdir: nowhere",
  };
  expect(use(manifest({ a: "1" }), [update("a")]).isPartial).toBeUndefined();
  for (const skipped of ["dist/index.js", "big.js"] as const) {
    const some = { ...manifest({ a: "1" }), [skipped]: files[skipped] };
    expect(use(some, [update("a")]).isPartial).toBe(true);
  }
  expect(use(files, [update("a")]).limits).toEqual([
    "Not searched for uses and workarounds: `dist`, `vendor`, `big.js`.",
    "Git could not list the files, so files that it ignores were searched too.",
  ]);
});

test("the workflows and actions that use an action", () => {
  const uses = (name: string) => `jobs:\n  a:\n    steps:\n      - uses: ${name}\n`;
  const files = {
    ".github/workflows/a.yml": uses("Actions/Checkout@v5"),
    ".github/workflows/b.yaml": uses("actions/checkout/sub@abc # v5"),
    ".github/workflows/c.yml": `${uses("actions/checkout-more@v5")}# - uses: actions/checkout@v5`,
    ".github/workflows/folder.yml/x": "",
    ".github/actions/x/y/action.yml": uses('"actions/checkout@v5"'),
    "action.yml": uses("actions/setup-node@v5"),
    "docs/example.yml": uses("actions/checkout@v5"),
  };
  const updates = [update("actions/checkout"), update("actions/cache")];
  expect(use(files, updates, "github-actions")).toEqual({
    packages: [],
    projectFiles: Object.keys(files).sort(),
    skippedFolders: [],
    actions: [
      {
        name: "actions/checkout",
        files: [
          ".github/actions/x/y/action.yml",
          ".github/workflows/a.yml",
          ".github/workflows/b.yaml",
        ],
      },
    ],
    unreadFiles: [],
    workarounds: [],
    notes: [
      "Where the project uses `actions/cache` is not known, because no workflow file that uses it was found in the checkout.",
    ],
    limits: [],
  });
});

test("another ecosystem has no map, but its markers are read", () => {
  const files = { "x.py": "# WORKAROUND(requests): slow | remove-when: >=2.0.0\n" };
  expect(use(files, [update("requests")], "pip")).toMatchObject({
    packages: [],
    workarounds: [{ file: "x.py", line: 1, isRemovable: false }],
    notes: [],
    limits: [
      "Where the project uses a package is looked up only for npm and GitHub Actions, not for `pip`.",
    ],
  });
});

test("markers are compared with the new versions of their own package", () => {
  const files = {
    ...manifest({ a: "1", b: "1" }),
    "x.ts": [
      "// WORKAROUND(a): one | remove-when: >=2.0.0",
      "// WORKAROUND(a): two | remove-when: when upstream ships the fix",
      "// WORKAROUND(a): three | remove-when: >=3.0.0",
      "// WORKAROUND(b): four | remove-when: >=2.0.0",
      "// WORKAROUND(c): five | remove-when: >=2.0.0",
      "// WORKAROUND(a): six",
    ].join("\n"),
    ".github/workflows/a.yml":
      "# WORKAROUND(actions/cache): x | remove-when: >=2.0.0\n- uses: actions/cache@v1\n",
  };
  const change = edit(files, "package.json", '"1"', '"2.1.0"');
  const found = use(files, [update("a"), update("b", "1.9.0")], "npm", change).workarounds;
  expect(
    found.map(({ description, line, isRemovable }) => [description, line, isRemovable]),
  ).toEqual([
    ["one", 1, true],
    ["two", 2, false],
    ["six", 6, false],
  ]);
  const diff = edit(files, ".github/workflows/a.yml", "cache@v1", "cache@v2.1.0");
  expect(use(files, [update("actions/cache")], "github-actions", diff).workarounds).toMatchObject([
    { file: ".github/workflows/a.yml", isRemovable: true },
  ]);
});

const removableFiles = (...input: Parameters<typeof use>) =>
  use(...input)
    .workarounds.filter(({ isRemovable }) => isRemovable)
    .map(({ file }) => file)
    .sort();

describe("a workaround in a workspace", () => {
  const marker = "// WORKAROUND(x): y | remove-when: >=2.1.0\n";
  const declare = (x: string) => JSON.stringify({ dependencies: { x } });
  const project = (a: string, b: string): Record<string, string> => ({
    "package.json": "{}",
    "packages/a/package.json": declare(a),
    "packages/a/m.ts": marker,
    "packages/b/package.json": declare(b),
    "packages/b/m.ts": marker,
    "shared.ts": marker,
  });
  const removable = (files: Record<string, string>, diff: string, ecosystem = "npm") =>
    removableFiles(files, [update("x")], ecosystem, diff);
  const importer = (folder: string, version: string) =>
    `  ${folder}:\n    dependencies:\n      x:\n        specifier: ^2.0.0\n        version: ${version}\n`;
  const lock = (...importers: string[]) =>
    `lockfileVersion: '9.0'\n\nimporters:\n\n${importers.join("\n")}\npackages:\n\n  x@1.0.1:\n    resolution: {}\n`;
  const every = ["packages/a/m.ts", "packages/b/m.ts", "shared.ts"];

  test("only the folder that is updated can be cleaned up", () => {
    const files = project("^1.0.0", "^2.0.0");
    const a = edit(files, "packages/a/package.json", "^1.0.0", "^2.1.0");
    const b = edit(files, "packages/b/package.json", "^2.0.0", "^2.1.0");
    expect(removable(files, b)).toEqual(["packages/b/m.ts"]);
    expect(removable(files, a + b)).toEqual(every);
    expect(use(files, [update("x")], "npm", b).workarounds).toHaveLength(3);
    expect(removable(files, "")).toEqual([]);
  });

  test("a folder that met the condition before can be cleaned up too", () => {
    const files = project("^2.1.0", "^2.0.0");
    const b = edit(files, "packages/b/package.json", "^2.0.0", "^2.1.0");
    expect(removable(files, b)).toEqual(every);
    // Without a diff, the checkout alone says so.
    expect(removable(files, "")).toEqual(["packages/a/m.ts"]);
  });

  test("only the declaration counts, and not a name or a range elsewhere", () => {
    const path = "packages/a/package.json";
    const dependencies = { x: "^2.0.0", y: "1.0.0" };
    const files = {
      ...project("", "^2.0.0"),
      [path]: JSON.stringify({ dependencies, config: { x: "^2.0.0" } }),
    };
    const isEnough = (from: string, to: string) =>
      removable(files, edit(files, path, from, to)).includes("packages/a/m.ts");
    expect(isEnough('"y":"1.0.0"', '"y":"2.1.0"')).toBe(false);
    expect(isEnough('"config":{"x":"^2.0.0"', '"config":{"x":"guide"')).toBe(false);
    expect(isEnough('"config":{"x":"^2.0.0"', '"config":{"x":"^2.1.0"')).toBe(false);
    for (const range of ["^1.9.0", "*", ">=2.1.0 <3", "workspace:^2.1.0"]) {
      expect(isEnough('{"x":"^2.0.0",', `{"x":"${range}",`)).toBe(false);
    }
    expect(isEnough('{"x":"^2.0.0",', "{")).toBe(false);
    expect(isEnough(files[path], "no JSON")).toBe(false);
    for (const range of ["^2.1.0", "~2.1.0", "=2.1.0", "2.1.0"]) {
      expect(isEnough('{"x":"^2.0.0",', `{"x":"${range}",`)).toBe(true);
    }
  });

  test("a change that does not fit the checkout proves nothing", () => {
    const files = project("^2.0.0", "^2.0.0");
    const path = "packages/a/package.json";
    const diff = edit(files, path, "^2.0.0", "^2.1.0");
    expect(removable(files, diff)).toEqual(["packages/a/m.ts"]);
    expect(removable({ ...files, [path]: declare("^2.0.1") }, diff)).toEqual([]);
  });

  test("in the lockfile, only the version of the project itself counts", () => {
    const path = "pnpm-lock.yaml";
    const locked = (a: string, b: string) => ({
      ...project("^2.0.0", "^2.0.0"),
      [path]: lock(importer("packages/a", a), importer("packages/b", b)),
    });
    const files = locked("2.0.0", "2.0.0(y@1.0.0)");
    expect(removable(files, edit(files, path, "2.0.0", "2.1.0"))).toEqual(every);
    expect(removable(files, edit(files, path, "2.0.0(", "2.1.0("))).toEqual(["packages/b/m.ts"]);
    // Another package needs this copy.
    expect(removable(files, edit(files, path, "x@1.0.1", "x@2.1.0"))).toEqual([]);
    expect(removable(files, edit(files, path, "2.0.0", "link:../x-2.1.0"))).toEqual([]);
  });

  test("a folder with its own lockfile keeps its version, also for a shared file", () => {
    const files = {
      ...project("^2.0.0", "^2.0.0"),
      "pnpm-lock.yaml": lock(importer("packages/a", "2.0.0"), importer("packages/b", "2.0.0")),
      "packages/a/yarn.lock": "",
    };
    const root = edit(files, "pnpm-lock.yaml", "2.0.0", "2.1.0");
    expect(removable(files, root)).toEqual(["packages/b/m.ts"]);
    const own = { ...files, "packages/a/pnpm-lock.yaml": lock(importer(".", "2.0.0")) };
    expect(removable(own, root)).toEqual(["packages/b/m.ts"]);
    const both = root + edit(own, "packages/a/pnpm-lock.yaml", "2.0.0", "2.1.0");
    expect(removable(own, both)).toEqual(every);
    expect(removable({ ...files, "packages/a/pnpm-lock.yaml/x": "" }, root)).toEqual([
      "packages/b/m.ts",
    ]);
  });

  test("without a declaration, the workaround needs judgment", () => {
    const indirect = { "package.json": "{}", "pnpm-lock.yaml": lock(), "m.ts": marker };
    expect(removable(indirect, edit(indirect, "pnpm-lock.yaml", "1.0.1", "2.1.0"))).toEqual([]);
  });

  test("another ecosystem is never certain", () => {
    const files = project("^2.0.0", "^2.0.0");
    const diff = edit(files, "packages/a/package.json", "^2.0.0", "^2.1.0");
    expect(removable(files, diff, "docker")).toEqual([]);
  });
});

test("a workaround for an action can be removed only where every use is updated", () => {
  const marker = "# WORKAROUND(actions/cache): y | remove-when: >=4.0.0\n";
  const step = "      - uses: actions/cache@v3";
  const [a, s] = [".github/workflows/a.yml", ".github/actions/s/action.yml"];
  const files: Record<string, string> = {
    [a]: `${marker}${step} # one\n${step} # two\n`,
    [s]: `${marker}${step}\n`,
    "notes.yml": marker,
  };
  const removable = (diff: string) =>
    removableFiles(files, [update("actions/cache", "4")], "github-actions", diff);
  expect(removable(edit(files, a, "@v3", "@v4"))).toEqual([a]);
  expect(removable(edit(files, a, "@v3 # one", "@v4 # one"))).toEqual([]);
  const both = edit(files, a, "@v3", "@v4") + edit(files, s, "@v3", "@v4");
  expect(removable(both)).toEqual(Object.keys(files).sort());
  expect(removable("")).toEqual([]);
  const other = { ...files, [a]: `${marker}${step} # three\n` };
  const misfit = edit(files, a, "@v3", "@v4");
  expect(removableFiles(other, [update("actions/cache", "4")], "github-actions", misfit)).toEqual(
    [],
  );
  // What a step uses in the end decides, and not that its line changes.
  const hash = "a".repeat(40);
  const isEnough = (ref: string) => removable(edit(files, a, "@v3", `@${ref}`)).length > 0;
  expect(isEnough("v3 # 4.0 is needed")).toBe(false);
  expect(isEnough(hash)).toBe(false);
  expect(isEnough(`${hash} # v3.9.0`)).toBe(false);
  expect(isEnough("main")).toBe(false);
  expect(isEnough(`${hash} # v4.1.0`)).toBe(true);
  const unused = { "notes.yml": marker };
  expect(removableFiles(unused, [update("actions/cache", "4")], "github-actions")).toEqual([]);
});

test("what was not searched is a limit for every ecosystem", () => {
  const files = { "package.json": "{}", "vendor/x.js": "" };
  for (const name of ["github-actions", "pip"]) {
    expect(use(files, [update("a/b")], name).limits).toContain(
      "Not searched for uses and workarounds: `vendor`.",
    );
  }
});

describe("a package that no package.json declares", () => {
  const lockfile =
    "lockfileVersion: '9.0'\n\npackages:\n\n  a@1.0.0:\n\nsnapshots:\n\n  a@1.0.0: {}\n\n  b@1.0.0:\n    dependencies:\n      a: 1.0.0\n";
  const files = { ...manifest({ b: "1" }), "pnpm-lock.yaml": lockfile };
  const diff = edit(files, "pnpm-lock.yaml", "a@1.0.0", "a@2.1.0");
  const updates = [update("a", "2.1.0", "indirect")];

  test("has the packages that need it, from the lockfile that changes", () => {
    const found = use(files, updates, "npm", diff);
    expect(found.packages).toEqual([]);
    expect(found.undeclared).toMatchObject([{ name: "a", files: [], neededBy: ["b"] }]);
    expect(hasNoUse(found, "a")).toBe(true);
    expect(use(files, updates).undeclared).toMatchObject([{ neededBy: [] }]);
  });

  test("can still be in use", () => {
    const found = use({ ...files, "x.js": 'import "a";' }, updates, "npm", diff);
    expect(found.undeclared).toMatchObject([{ files: ["x.js"] }]);
    expect(hasNoUse(found, "a")).toBe(false);
  });

  test("is not called unused when the update is direct, or a folder was not searched", () => {
    const direct = use(files, [update("a")], "npm", diff);
    expect(direct.undeclared).toMatchObject([{ isIndirect: false }]);
    expect(hasNoUse(direct, "a")).toBe(false);
    expect(hasNoUse(use({ ...files, "vendor/x.js": "" }, updates, "npm", diff), "a")).toBe(false);
  });

  test("is in use when a script runs a known command of it", () => {
    const scripts = { "package.json": JSON.stringify({ scripts: { types: "tsc --noEmit" } }) };
    const found = use(scripts, [update("typescript", "2.1.0", "indirect")]);
    expect(found.undeclared).toMatchObject([{ isIndirect: true, scripts: ["types"] }]);
    expect(hasNoUse(found, "typescript")).toBe(false);
  });

  test("has nothing that needs another version of it", () => {
    const [other] = updates.map((entry) => ({ ...entry, from: "0.9.0" }));
    expect(use(files, [other!], "npm", diff).undeclared).toMatchObject([{ neededBy: [] }]);
  });

  test("a lockfile that the pull request adds is not in the checkout", () => {
    const { "pnpm-lock.yaml": _lockfile, ...rest } = files;
    expect(use(rest, updates, "npm", diff).undeclared).toMatchObject([{ neededBy: [] }]);
  });
});

test("a declared package can be in use although nothing was found", () => {
  const isUnfound = (files: Record<string, string>, name = "a") => {
    const found = use({ ...manifest({ [name]: "1" }), ...files }, [update(name)]);
    expect(hasNoUse(found, name)).toBe(false);
    return isNotFound(found, name);
  };
  expect(isUnfound({})).toBe(true);
  expect(isUnfound({ "x.js": 'import "a";' })).toBe(false);
  expect(isUnfound({ "x.js": "// WORKAROUND(a): slow" })).toBe(false);
  expect(isUnfound({ "a.config.js": "export default {}" })).toBe(false);
  expect(isUnfound({ ".github/workflows/ci.yml": "      - run: npx a" })).toBe(false);
  expect(isUnfound({}, "@types/a")).toBe(false);
  expect(isNotFound(use({}, [update("a")], "cargo"), "a")).toBe(false);
});
