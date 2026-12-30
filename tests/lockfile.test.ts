import { expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";
import {
  dependentsOf,
  groupFamilies,
  hasMajorBump,
  importedVersion,
  lockfileChanges,
  lockfilesOf,
  lockfileOnlyChanges,
  projectVersions,
} from "../src/core/lockfile.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";

const devalue = parseDiff(recordedCase("failing-checks").diff);
const named = [{ name: "devalue", from: "5.9.0", to: "5.9.3" }];

/** A pnpm-lock.yaml diff with one hunk. */
const lock = (heading: string, lines: string[], path = "pnpm-lock.yaml") => [
  { path, hunks: [{ start: 1, heading, lines }] },
];

test("the recorded diff of #1457 gives the changes the pull request does not name", () => {
  expect(groupFamilies(lockfileOnlyChanges(lockfileChanges(devalue), named))).toEqual([
    { label: "@napi-rs/wasm-runtime", count: 1, removed: [], added: ["1.2.5"] },
    { label: "@oxc-project/types", count: 1, removed: ["0.148.0"], added: ["0.154.0"] },
    { label: "@rolldown/binding-*", count: 15, removed: ["1.2.7"], added: ["1.2.14"] },
    { label: "@shikijs/*", count: 7, removed: [], added: ["4.5.0"] },
    { label: "@tybys/wasm-util", count: 1, removed: [], added: ["0.10.4"] },
    { label: "nanoid", count: 1, removed: ["3.3.18"], added: ["3.3.20"] },
    { label: "postcss", count: 1, removed: ["8.5.28"], added: ["8.5.31"] },
    { label: "rolldown", count: 1, removed: ["1.2.7"], added: ["1.2.14"] },
    { label: "shiki", count: 1, removed: [], added: ["4.5.0"] },
    { label: "smol-toml", count: 1, removed: [], added: ["1.9.1"] },
    { label: "source-map-js", count: 1, removed: [], added: ["1.2.2"] },
  ]);
});

test("the grouped tauri update brings one family that it does not name", () => {
  const changes = lockfileChanges(parseDiff(recordedPull("grouped-update").diff));
  const updates = [
    { name: "@tauri-apps/api", from: "2.12.4", to: "2.12.5" },
    { name: "@tauri-apps/cli", from: "2.12.4", to: "2.12.6" },
    { name: "@tauri-apps/plugin-notification", from: "2.8.0", to: "2.8.1" },
  ];
  expect(groupFamilies(lockfileOnlyChanges(changes, updates))).toEqual([
    { label: "@tauri-apps/cli-*", count: 11, removed: ["2.12.4"], added: ["2.12.6"] },
  ]);
});

test("the projects' own entries give the versions that they install", () => {
  const lines = [
    "       '@s/a':",
    "-        specifier: ^1.0.0",
    "-        version: 1.0.0(peer@2.0.0)",
    "+        specifier: 1.1.x",
    "+        version: 1.1.0(peer@2.0.0)",
    "       '@s/b':",
    "         specifier: ^3.0.0",
    "-        version: 3.0.0",
    "+        version: 3.0.1",
    "       c:",
    "         specifier: ^4.0.0",
    "-        version: 4.0.0(peer@2.0.0)",
    "+        version: 4.0.0(peer@2.1.0)",
    "       d:",
    "         specifier: workspace:*",
    "+        version: link:../d",
  ];
  const versions = (name: string, path?: string) => [
    ...projectVersions(lock("importers:", lines, path), name),
  ];
  expect(versions("@s/a")).toEqual(["1.1.0"]);
  expect(versions("@s/b")).toEqual(["3.0.1"]);
  // Only its peer dependency changed.
  expect(versions("c")).toEqual([]);
  expect(versions("d")).toEqual([]);
  expect(versions("@s/a", "other.yaml")).toEqual([]);
});

test("a folder with the name of a package is not its entry", () => {
  const lines = [
    "   a:",
    "     dependencies:",
    "       b:",
    "         specifier: ^1.0.0",
    "-        version: 1.0.0",
    "+        version: 1.1.0",
  ];
  expect([...projectVersions(lock("importers:", lines), "a")]).toEqual([]);
  expect([...projectVersions(lock("importers:", lines), "b")]).toEqual(["1.1.0"]);
});

test("only the packages section counts, also when it starts inside a hunk", () => {
  const lines = [
    "+  overridden@1.0.0:",
    " packages:",
    " ",
    "-  a@1.0.0:",
    "+  a@1.1.0:",
    "+    resolution: {integrity: sha512-x}",
    " snapshots:",
    "+  b@2.0.0:",
  ];
  expect(lockfileChanges(lock("importers:", lines))).toEqual([
    { name: "a", removed: ["1.0.0"], added: ["1.1.0"] },
  ]);
});

test("keys of lockfile version 6, quotes, peers, and URL versions are read", () => {
  const lines = [
    "+  /old@1.0.0(peer@2.0.0):",
    "+  /@scope/old@1.0.0:",
    "+  'quoted@https://codeload.github.com/a/b/tar.gz/123':",
  ];
  expect(lockfileChanges(lock("packages:", lines))).toEqual([
    { name: "@scope/old", removed: [], added: ["1.0.0"] },
    { name: "old", removed: [], added: ["1.0.0"] },
    { name: "quoted", removed: [], added: ["https://codeload.github.com/a/b/tar.gz/123"] },
  ]);
});

test("a package that only moved is not a change, and other files are not read", () => {
  const lines = ["-  a@1.0.0:", "+  a@1.0.0:"];
  expect(lockfileChanges(lock("packages:", lines))).toEqual([]);
  expect(lockfileChanges(lock("packages:", ["+  a@1.0.0:"], "docs/notes.yaml"))).toEqual([]);
  expect(lockfileChanges(lock("packages:", ["+  a@1.0.0:"], "apps/web/pnpm-lock.yaml"))).toEqual([
    { name: "a", removed: [], added: ["1.0.0"] },
  ]);
});

test("another version of an updated package is still listed", () => {
  const changes = [{ name: "a", removed: ["1.0.0", "2.0.0"], added: ["1.0.1", "2.0.1"] }];
  expect(lockfileOnlyChanges(changes, [{ name: "a", from: "1.0.0", to: "1.0.1" }])).toEqual([
    { name: "a", removed: ["2.0.0"], added: ["2.0.1"] },
  ]);
});

test("major bumps are named in full, and unrelated packages are not a family", () => {
  const change = (name: string, from: string, to: string) => ({
    name,
    removed: [from],
    added: [to],
  });
  const labels = (changes: ReturnType<typeof change>[]) =>
    groupFamilies(changes).map(({ label }) => label);
  expect(labels([change("@a/x", "1.0.0", "2.0.0"), change("@a/y", "1.0.0", "2.0.0")])).toEqual([
    "@a/x",
    "@a/y",
  ]);
  expect(labels([change("left", "1.0.0", "1.0.1"), change("right", "1.0.0", "1.0.1")])).toEqual([
    "left",
    "right",
  ]);
  expect(
    labels([
      change("lightningcss", "1.0.0", "1.0.1"),
      change("lightningcss-darwin-arm64", "1.0.0", "1.0.1"),
      change("lightningcss-darwin-x64", "1.0.0", "1.0.1"),
    ]),
  ).toEqual(["lightningcss", "lightningcss-darwin-*"]);
});

test("two lockfiles that move through the same version keep both changes", () => {
  const file = (path: string, from: string, to: string) =>
    `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@ packages:\n-  a@${from}:\n+  a@${to}:\n`;
  const files = parseDiff(
    file("x/pnpm-lock.yaml", "1.0.0", "1.1.0") + file("y/pnpm-lock.yaml", "1.1.0", "1.2.0"),
  );
  const changes = lockfileChanges(files);
  expect(changes).toEqual([{ name: "a", removed: ["1.0.0", "1.1.0"], added: ["1.1.0", "1.2.0"] }]);
  expect(lockfileOnlyChanges(changes, [{ name: "a", from: "1.0.0", to: "1.1.0" }])).toEqual([
    { name: "a", removed: ["1.1.0"], added: ["1.2.0"] },
  ]);
});

test.each([
  [["1.0.0"], ["2.0.0"], true],
  [["1.0.0"], ["1.1.0"], false],
  [["2.0.0", "1.0.0"], ["2.0.1"], true],
  [["1.0.0", "2.0.0"], ["2.0.1"], true],
  [["1.0.0", "2.0.0"], ["1.0.1", "2.0.1"], false],
  [["2.0.0", "1.0.0"], ["1.0.1", "2.0.1"], false],
  [["1.0.0"], ["1.0.1", "2.0.0"], true],
  [[], ["2.0.0"], false],
  [["1.0.0"], [], false],
])("%j to %j has a major bump: %s", (removed, added, expected) => {
  expect(hasMajorBump({ name: "a", removed, added })).toBe(expected);
});

test("the version that a project of the lockfile uses", () => {
  const entry = (indent: string, version: string) =>
    `${indent}devDependencies:\n${indent}  '@a/b':\n${indent}    specifier: ^1.0.0\n${indent}    version: ${version}\n`;
  const own =
    "importers:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      '@a/b':\n        version: 9.0.0\n---\n";
  const several = `${own}importers:\n\n  .:\n${entry("    ", "1.0.0(c@2.0.0)")}\n  apps/my app:\n${entry("    ", "1.2.0")}`;
  expect(importedVersion(several, ".", "@a/b")).toBe("1.0.0");
  expect(importedVersion(several.replaceAll("\n", "\r\n"), "apps/my app", "@a/b")).toBe("1.2.0");
  expect(importedVersion(several, "apps", "@a/b")).toBeUndefined();
  expect(importedVersion(several, ".", "b")).toBeUndefined();
  // Lockfile version 6, with one project.
  expect(importedVersion(entry("", "1.3.0"), ".", "@a/b")).toBe("1.3.0");
  expect(importedVersion(entry("", "1.3.0"), "apps", "@a/b")).toBeUndefined();
  expect(importedVersion(entry("", "link:../b"), ".", "@a/b")).toBeUndefined();
});

test("the lockfile of a project is in the nearest folder that has one", () => {
  const find = (...paths: string[]) =>
    lockfilesOf("a/b/package.json", (path) => paths.includes(path));
  expect(find("pnpm-lock.yaml", "a/yarn.lock")).toEqual(["a/yarn.lock"]);
  expect(find("a/b/package-lock.json", "a/yarn.lock")).toEqual(["a/b/package-lock.json"]);
  expect(find("a/package-lock.json", "a/pnpm-lock.yaml")).toEqual([
    "a/pnpm-lock.yaml",
    "a/package-lock.json",
  ]);
  expect(find("c/yarn.lock")).toEqual([]);
});

test.each([
  ["9.0", "packages:\n\n  c@1.0.0:\n    peerDependencies:\n      a: ^1\n\nsnapshots:"],
  ["6.0", "packages:"],
])("the packages that need another one, in lockfile version %s", (version, sections) => {
  const lockfile = `lockfileVersion: '${version}'

importers:

  .:
    dependencies:
      a:
        specifier: ^1
        version: 1.0.0

${sections}

  a@1.0.0: {}

  '@x/b@2.0.0(a@1.0.0)':
    dependencies:
      a: 1.0.0

  '@x/b@3.0.0':
    dependencies:
      a: 1.1.0

  d@1.0.0:
    dependencies:
      a-b: 1.0.0
    optionalDependencies:
      a: 1.0.0(c@1.0.0)

  old@1.0.0:
    dependencies:
      a: 0.9.0

  e@1.0.0:
    dependencies:
      '@x/a': 1.0.0
    transitivePeerDependencies:
      - a
`;
  expect(dependentsOf(lockfile, "a", ["1.0.0", "1.1.0"])).toEqual(["@x/b", "d"]);
  expect(dependentsOf(lockfile, "@x/a", ["1.0.0"])).toEqual(["e"]);
  expect(dependentsOf(lockfile.replaceAll("\n", "\r\n"), "a", ["1.0.0"])).toEqual(["@x/b", "d"]);
  expect(dependentsOf(lockfile, "z", ["1.0.0"])).toEqual([]);
});
