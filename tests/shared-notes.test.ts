import { expect, test } from "vite-plus/test";
import type { Update } from "../src/core/updates.ts";
import { mergeShared, namesOf, ownNames, withOthers } from "../src/shared-notes.ts";

type Input = Parameters<typeof mergeShared>[0];
type Package = Input["use"]["packages"][number];
type Undeclared = NonNullable<Input["use"]["undeclared"]>[number];

const update = (name: string, more: Partial<Update> = {}): Update => ({
  name,
  from: "1.0.0",
  to: "1.1.0",
  level: "minor",
  type: "direct:development",
  tier: "B",
  security: false,
  ...more,
});
const release = (name: string, text = "x", version = "1.1.0") => ({
  package: name,
  version,
  items: text ? [{ id: name, heading: "", text }] : [],
  isElsewhere: false,
});
const entry = (name: string, more: Partial<Package> = {}): Package => ({
  name,
  declared: [{ manifest: "package.json", section: "dependencies", range: "1" }],
  files: [],
  symbols: {},
  opaqueFiles: [],
  subpaths: [],
  configFiles: [],
  namedFiles: [],
  configImports: [],
  unfollowedImports: [],
  unnamedFiles: [],
  reexportFiles: [],
  typeFiles: [],
  scripts: [],
  bins: null,
  commandNames: [],
  runFiles: [],
  fingerprint: "",
  markers: [],
  ...more,
});
const SOURCE = "https://github.com/x/a";
const merge = (more: Partial<Input> = {}) =>
  mergeShared({
    updates: [update("a"), update("@x/a")],
    releases: [release("a"), release("@x/a")],
    sources: new Map([
      ["a", SOURCE],
      ["@x/a", SOURCE],
    ]),
    use: { packages: [], actions: [], workarounds: [] },
    ...more,
  });

test("one package stands for another with the same releases", () => {
  const { releases, sharedBy } = merge();
  expect(releases).toEqual([release("a")]);
  expect(sharedBy).toEqual(new Map([["a", ["@x/a"]]]));
});

test("another package of the repository does not count", () => {
  const { sharedBy } = merge({
    updates: [update("a"), update("b", { from: "0.9.0" }), update("@x/a")],
    releases: [release("a"), release("b", "y"), release("@x/a")],
    sources: new Map(["a", "b", "@x/a"].map((name) => [name, SOURCE])),
  });
  expect(sharedBy).toEqual(new Map([["a", ["@x/a"]]]));
});

test("a release without notes keeps nothing apart", () => {
  const releases = ["a", "@x/a"].flatMap((name) => [release(name, "", "1.0.1"), release(name)]);
  expect(merge({ releases }).sharedBy.size).toBe(1);
});

test("the one with the best tier stands for the others", () => {
  const updates = [update("a"), update("@x/a", { tier: "A" })];
  expect(merge({ updates }).sharedBy).toEqual(new Map([["@x/a", ["a"]]]));
});

test.each<[string, Partial<Input>]>([
  ["other notes", { releases: [release("a"), release("@x/a", "y")] }],
  ["another number of releases", { releases: [release("a"), release("a"), release("@x/a")] }],
  ["another version", { releases: [release("a"), release("@x/a", "x", "1.2.0")] }],
  ["another old version", { updates: [update("a"), update("@x/a", { from: "0.9.0" })] }],
  ["no notes", { releases: [release("a", ""), release("@x/a", "")] }],
  [
    "another repository",
    {
      sources: new Map([
        ["a", SOURCE],
        ["@x/a", "https://github.com/x/b"],
      ]),
    },
  ],
  ["no known repository", { sources: new Map() }],
])("packages with %s stay apart", (_name, more) => {
  const { releases, sharedBy, use } = merge(more);
  expect(sharedBy.size).toBe(0);
  expect(releases).toEqual(more.releases ?? [release("a"), release("@x/a")]);
  expect(use).toEqual({ packages: [], actions: [], workarounds: [] });
});

test("the use of all of them counts", () => {
  const marker = (name: string) => ({
    package: name,
    description: "",
    upstream: null,
    removeWhen: null,
    file: "x.ts",
    line: 1,
    isRemovable: false,
    versions: [],
  });
  const { use } = merge({
    use: {
      packages: [
        entry("a", { files: ["1.ts", "2.ts"], symbols: { x: 1, y: 1 }, scripts: ["go"] }),
        entry("b"),
        entry("@x/a", {
          files: ["2.ts", "3.ts"],
          symbols: { x: 2 },
          configFiles: ["a.config.ts"],
          bins: { source: "", names: null } as unknown as Package["bins"],
        }),
      ],
      actions: [
        { name: "a", files: ["ci.yml"] },
        { name: "@x/a", files: ["ci.yml", "e2e.yml"] },
        { name: "b", files: [] },
      ],
      workarounds: [marker("@x/a"), marker("b")],
    },
  });
  expect(use.packages.map(({ name }) => name)).toEqual(["b", "a"]);
  expect(use.packages[1]).toMatchObject({
    files: ["1.ts", "2.ts", "3.ts"],
    symbols: { x: 3, y: 1 },
    scripts: ["go"],
    configFiles: ["a.config.ts"],
    bins: { names: null },
  });
  expect(use.packages[1]!.declared).toHaveLength(2);
  expect(use.actions).toEqual([
    { name: "b", files: [] },
    { name: "a", files: ["ci.yml", "e2e.yml"] },
  ]);
  expect(use.workarounds.map((workaround) => workaround.package)).toEqual(["@x/a", "b"]);
  expect(use).not.toHaveProperty("undeclared");

  const packages = [entry("@x/a", { files: ["1.ts"] })];
  const actions = [{ name: "b", files: [] }];
  const alone = merge({ use: { packages, actions, workarounds: [] } }).use;
  expect(alone).toEqual({
    packages: [entry("a", { files: ["1.ts"] })],
    actions,
    workarounds: [],
  });
});

test("imported names that every object has are counted like the others", () => {
  const symbols = Object.fromEntries([
    ["__proto__", 1],
    ["constructor", 1],
    ["parse", 1],
  ]);
  const packages = [entry("a", { symbols }), entry("@x/a", { symbols })];
  const [merged] = merge({ use: { packages, actions: [], workarounds: [] } }).use.packages;
  expect(Object.entries(merged!.symbols)).toEqual([
    ["__proto__", 2],
    ["constructor", 2],
    ["parse", 2],
  ]);
});

test("nothing that is known about one of them gets lost", () => {
  const lists = [
    "files",
    "opaqueFiles",
    "subpaths",
    "configFiles",
    "namedFiles",
    "configImports",
    "unfollowedImports",
    "unnamedFiles",
    "reexportFiles",
    "typeFiles",
    "scripts",
    "commandNames",
    "runFiles",
    "markers",
  ] as const;
  const filled = (name: string) =>
    entry(name, Object.fromEntries(lists.map((list) => [list, [`${list} of ${name}`]])));
  const [merged] = merge({
    use: { packages: [filled("a"), filled("@x/a")], actions: [], workarounds: [] },
  }).use.packages;
  for (const list of lists) {
    expect(merged![list]).toEqual([`${list} of a`, `${list} of @x/a`]);
  }
});

test("one that nothing uses stays apart from one that is in use", () => {
  const unused = { ...entry("a", { declared: [] }), isIndirect: true, neededBy: [] };
  const use = {
    packages: [entry("@x/a", { files: ["a.ts"] })],
    undeclared: [unused],
    actions: [],
    workarounds: [],
  };
  expect(merge({ use })).toMatchObject({ use, sharedBy: new Map() });
});

test("one that a package.json declares makes them all declared", () => {
  const indirect = (name: string, neededBy: string[], isIndirect = true): Undeclared => ({
    ...entry(name, { declared: [], files: ["1.ts"] }),
    isIndirect,
    neededBy,
  });
  const base = { actions: [], workarounds: [] };
  const other = { ...indirect("b", []), files: ["b.ts"] };
  const mixed = merge({
    use: {
      ...base,
      packages: [entry("@x/a")],
      undeclared: [indirect("a", ["c"]), other],
    },
  }).use;
  expect(mixed.packages).toEqual([entry("a", { files: ["1.ts"] })]);
  expect(mixed.undeclared).toEqual([other]);

  const undeclared = [indirect("a", ["c", "d"]), indirect("@x/a", ["d", "e"], false)];
  const both = merge({ use: { ...base, packages: [], undeclared } }).use;
  expect(both.packages).toEqual([]);
  expect(both.undeclared).toEqual([indirect("a", ["c", "d", "e"], false)]);
  const unused = [indirect("a", []), indirect("@x/a", [])];
  expect(merge({ use: { ...base, packages: [], undeclared: unused } }).use.undeclared).toEqual([
    indirect("a", []),
  ]);
});

test("the names of a group", () => {
  const facts = {
    updates: [update("a"), update("@x/a"), update("b"), update("b")],
    sharedBy: new Map([["a", ["@x/a"]]]),
  };
  expect(ownNames(facts)).toEqual(["a", "b"]);
  expect(withOthers("a", facts)).toEqual(["a", "@x/a"]);
  expect(withOthers("b", facts)).toEqual(["b"]);
  expect(namesOf("a", facts)).toBe("`a`, `@x/a`");
});
