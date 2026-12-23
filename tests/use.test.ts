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
    "Not searched for uses: `dist`, `vendor`, `big.js`.",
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
    workarounds: [{ file: "x.py", line: 1, isRemovable: true }],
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
  const found = use(files, [update("a"), update("b", "1.9.0")]).workarounds;
  expect(
    found.map(({ description, line, isRemovable }) => [description, line, isRemovable]),
  ).toEqual([
    ["one", 1, true],
    ["two", 2, false],
    ["six", 6, false],
  ]);
  const diff =
    "--- a/.github/workflows/a.yml\n+++ b/.github/workflows/a.yml\n@@ -1 +1 @@\n-x\n+- uses: actions/cache@v2.1.0\n";
  expect(use(files, [update("actions/cache")], "github-actions", diff).workarounds).toMatchObject([
    { file: ".github/workflows/a.yml", isRemovable: true },
  ]);
});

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
  const change = (folder: string, line = '"x": "^2.1.0"') =>
    `diff --git a/${folder}/package.json b/${folder}/package.json\n--- a/${folder}/package.json\n+++ b/${folder}/package.json\n@@ -1 +1 @@\n-old\n+${line}\n`;
  const removable = (files: Record<string, string>, diff: string, ecosystem = "npm") =>
    use(files, [update("x")], ecosystem, diff)
      .workarounds.filter(({ isRemovable }) => isRemovable)
      .map(({ file }) => file)
      .sort();
  const every = ["packages/a/m.ts", "packages/b/m.ts", "shared.ts"];

  test("only the folder that is updated can be cleaned up", () => {
    const files = project("^1.0.0", "^2.0.0");
    expect(removable(files, change("packages/b"))).toEqual(["packages/b/m.ts"]);
    expect(removable(files, change("packages/a") + change("packages/b"))).toEqual(every);
    expect(use(files, [update("x")], "npm", change("packages/b")).workarounds).toHaveLength(3);
  });

  test("a change of the lockfile alone is certain only for equal ranges", () => {
    const locked = (a: string, b: string) => ({ ...project(a, b), "pnpm-lock.yaml": "" });
    const lock = change("").replaceAll("/package.json", "pnpm-lock.yaml");
    expect(removable(locked("^2.0.0", "^2.0.0"), lock)).toEqual(every);
    expect(removable(locked("^1.0.0", "^2.0.0"), lock)).toEqual([]);
    // A folder with its own lockfile keeps its version.
    const own = { ...locked("^2.0.0", "^2.0.0"), "packages/a/yarn.lock": "" };
    expect(removable(own, lock)).toEqual(["packages/b/m.ts", "shared.ts"]);
    expect(removable(project("^2.0.0", "^2.0.0"), "")).toEqual([]);
    expect(removable(project("^1.0.0", "^2.0.0"), change("packages/b", '"y": "1"'))).toEqual([]);
    const removed = change("packages/b", '"y": "1"').replace("-old", '-"x": "^2.0.0"');
    expect(removable(project("^1.0.0", "^2.0.0"), removed)).toEqual([]);
  });

  test("a package of another ecosystem can be another one with the same name", () => {
    expect(removable(project("^2.0.0", "^2.0.0"), "", "docker")).toEqual([]);
  });
});

test("a workaround for an action can be removed only where the action is updated", () => {
  const marker = "# WORKAROUND(actions/cache): y | remove-when: >=4.0.0\n";
  const files = {
    ".github/workflows/a.yml": `${marker}      - uses: actions/cache@v3\n`,
    ".github/actions/s/action.yml": `${marker}    - uses: actions/cache@v3\n`,
    "notes.yml": marker,
  };
  const change = (path: string) =>
    `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-      - uses: actions/cache@v3\n+      - uses: actions/cache@v4\n`;
  const [a, s] = Object.keys(files).map(change);
  const removable = (diff: string) =>
    use(files, [update("actions/cache", "4")], "github-actions", diff)
      .workarounds.filter(({ isRemovable }) => isRemovable)
      .map(({ file }) => file)
      .sort();
  expect(removable(a!)).toEqual([".github/workflows/a.yml"]);
  expect(removable(a! + s!)).toEqual(Object.keys(files).sort());
  expect(removable("")).toEqual([]);
});
