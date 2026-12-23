import { describe, expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";
import type { Update } from "../src/core/updates.ts";
import { gatherUse } from "../src/use.ts";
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

/** A diff that replaces lines of one file. */
const diffOf = (path: string, before: string[], after: string[]) =>
  [
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}`,
    `@@ -1,${before.length} +1,${after.length} @@`,
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
    "",
  ].join("\n");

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
    "Bin names were unavailable for `devalue`, because `node_modules` does not have the package. A script that runs it under another name is not found.",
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
  const change = diffOf("package.json", ['"a": "1"', '"b": "1"'], ['"a": "2.1.0"', '"b": "1.9.0"']);
  const found = use(files, [update("a"), update("b", "1.9.0")], "npm", change).workarounds;
  expect(
    found.map(({ description, line, isRemovable }) => [description, line, isRemovable]),
  ).toEqual([
    ["one", 1, true],
    ["two", 2, false],
    ["six", 6, false],
  ]);
  const diff = diffOf(
    ".github/workflows/a.yml",
    ["- uses: actions/cache@v1"],
    ["- uses: actions/cache@v2.1.0"],
  );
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
  const marker = "// WORKAROUND(x): y | remove-when: >=2.0.0\n";
  const project = (a: string, b: string) => ({
    "package.json": "{}",
    "packages/a/package.json": JSON.stringify({ dependencies: { x: a } }),
    "packages/a/m.ts": marker,
    "packages/b/package.json": JSON.stringify({ dependencies: { x: b } }),
    "packages/b/m.ts": marker,
    "shared.ts": marker,
  });
  const removable = (files: Record<string, string>, diff: string, ecosystem = "npm") =>
    removableFiles(files, [update("x")], ecosystem, diff);
  const change = (folder: string, from: string) =>
    diffOf(`packages/${folder}/package.json`, [`"x": "${from}"`], ['"x": "^2.1.0"']);
  const lock = (path = "pnpm-lock.yaml", name = "x") =>
    diffOf(path, ["packages:", `  ${name}@2.0.0:`], ["packages:", `  ${name}@2.1.0:`]);
  const every = ["packages/a/m.ts", "packages/b/m.ts", "shared.ts"];

  test("only the folder that is updated can be cleaned up", () => {
    const files = project("^1.0.0", "^2.0.0");
    const [a, b] = [change("a", "^1.0.0"), change("b", "^2.0.0")];
    expect(removable(files, b)).toEqual(["packages/b/m.ts"]);
    expect(removable(files, a + b)).toEqual(every);
    expect(use(files, [update("x")], "npm", b).workarounds).toHaveLength(3);
    expect(removable(files, "")).toEqual([]);
  });

  test("the declaration itself must change", () => {
    const files = project("^2.0.0", "^2.0.0");
    const path = "packages/a/package.json";
    const compact = (x: string, y: string) => `{"dependencies":{"x":"${x}","y":"${y}"}}`;
    const other = diffOf(path, [compact("^2.0.0", "1")], [compact("^2.0.0", "2")]);
    expect(removable(files, other)).toEqual([]);
    const both = diffOf(path, [compact("^2.0.0", "1")], [compact("^2.1.0", "2")]);
    expect(removable(files, both)).toEqual(["packages/a/m.ts"]);
    // The new range must be the one of the update.
    expect(removable(files, diffOf(path, ['"x": "^2.0.0"'], ['"x": "^1.9.0"']))).toEqual([]);
    expect(removable(files, diffOf(path, ['"x": "^2.0.0"'], []))).toEqual([]);
    // The declaration stays, although another field gets the new version.
    expect(removable(files, diffOf(path, [], ['"x": "2.1.0"']))).toEqual([]);
    // Another package can have the same range.
    expect(removable(files, diffOf(path, ['"y": "^2.0.0"'], ['"y": "^2.1.0"']))).toEqual([]);
    // In another field, the name does not say which version is installed.
    expect(removable(files, diffOf(path, ['"x": "docs"'], ['"x": "guide"']))).toEqual([]);
  });

  test("a change of the lockfile alone is certain only for equal ranges", () => {
    const locked = (a: string, b: string) => ({ ...project(a, b), "pnpm-lock.yaml": "" });
    expect(removable(locked("^2.0.0", "^2.0.0"), lock())).toEqual(every);
    expect(removable(locked("^1.0.0", "^2.0.0"), lock())).toEqual([]);
    expect(removable(locked("^2.0.0", "^2.0.0"), lock("pnpm-lock.yaml", "y"))).toEqual([]);
    const added = diffOf("pnpm-lock.yaml", ["packages:"], ["packages:", "  x@2.1.0:"]);
    expect(removable(locked("^2.0.0", "^2.0.0"), added)).toEqual([]);
  });

  test("a folder with its own lockfile keeps its version, also for a shared file", () => {
    const files = {
      ...project("^2.0.0", "^2.0.0"),
      "pnpm-lock.yaml": "",
      "packages/a/yarn.lock": "",
    };
    expect(removable(files, lock())).toEqual(["packages/b/m.ts"]);
    const own = { ...files, "packages/a/pnpm-lock.yaml": "" };
    expect(removable(own, lock() + lock("packages/a/pnpm-lock.yaml"))).toEqual(every);
  });

  test("one declaration, and none, need the same evidence", () => {
    const one = { ...manifest({ x: "^2.0.0" }), "m.ts": marker };
    expect(removable(one, "")).toEqual([]);
    expect(removable(one, diffOf("package.json", ['"x": "^2.0.0"'], ['"x": "^2.1.0"']))).toEqual([
      "m.ts",
    ]);
    const indirect = { "package.json": "{}", "pnpm-lock.yaml": "", "m.ts": marker };
    expect(removable(indirect, lock())).toEqual([]);
  });

  test("another ecosystem is never certain", () => {
    expect(removable(project("^2.0.0", "^2.0.0"), change("a", "^2.0.0"), "docker")).toEqual([]);
  });
});

test("a workaround for an action can be removed only where every use is updated", () => {
  const marker = "# WORKAROUND(actions/cache): y | remove-when: >=4.0.0\n";
  const step = "      - uses: actions/cache@v3";
  const files = {
    ".github/workflows/a.yml": `${marker}${step}\n${step}\n`,
    ".github/actions/s/action.yml": `${marker}${step}\n`,
    "notes.yml": marker,
  };
  const change = (path: string, count: number) =>
    diffOf(path, Array(count).fill(step), Array(count).fill(step.replace("v3", "v4")));
  const [a, s] = Object.keys(files);
  const removable = (diff: string) =>
    removableFiles(files, [update("actions/cache", "4")], "github-actions", diff);
  expect(removable(change(a!, 2))).toEqual([a]);
  expect(removable(change(a!, 1))).toEqual([]);
  expect(removable(change(a!, 2) + change(s!, 1))).toEqual(Object.keys(files).sort());
  expect(removable("")).toEqual([]);
  expect(removable(diffOf(s!, ["name: x"], ["name: y"]))).toEqual([]);
  // What replaces the old step decides, and not that its line changes.
  const pinned = `      - uses: actions/cache@${"a".repeat(40)}`;
  const isEnough = (after: string) =>
    removable(diffOf(a!, [step, `${step} # old`], [step.replace("v3", "v4"), after])).length > 0;
  expect(isEnough(`${step} # new`)).toBe(false);
  expect(isEnough(`${step} # 4.0 is needed`)).toBe(false);
  expect(isEnough(pinned)).toBe(false);
  expect(isEnough(`${pinned} # v3.9.0`)).toBe(false);
  expect(isEnough(step.replace("v3", "main"))).toBe(false);
  expect(isEnough(`${pinned} # v4.1.0`)).toBe(true);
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
