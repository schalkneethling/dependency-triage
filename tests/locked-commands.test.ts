import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { readLockfile } from "../src/core/locked-commands.ts";

describe("pnpm", () => {
  /** `packages` has the lines of each entry. The project uses `a` in the given version. */
  const lock = ({
    lockfileVersion = "'9.0'",
    version = "1.0.0",
    importer = "importers:\n\n  .:\n    dependencies:\n      a:\n        specifier: x\n        version: ",
    packages = {},
  }: {
    lockfileVersion?: string;
    version?: string;
    importer?: string;
    packages?: Record<string, string[]>;
  }) =>
    [
      `lockfileVersion: ${lockfileVersion}\n`,
      `${importer}${version}\n`,
      "packages:\n",
      ...Object.entries({ "typescript@7.0.2": ["hasBin: true"], ...packages }).flatMap(
        ([key, lines]) => [
          `  ${key}:`,
          ...["resolution: {integrity: sha512-x}", ...lines].map((line) => `    ${line}`),
          "",
        ],
      ),
      "snapshots:\n\n  a@1.0.0: {}\n",
    ].join("\n");
  const commandsOf = (text: string) => readLockfile("pnpm-lock.yaml", text)(".", "a");
  const some = ["hasBin: true"];
  const a = (commands: string[] | null, version = "1.0.0") => ({ name: "a", version, commands });

  test.each([
    ["commands", { packages: { "a@1.0.0": some } }, a(null)],
    ["no commands", { packages: { "a@1.0.0": [] } }, a([])],
    [
      "the version of the project, and not another one",
      { packages: { "a@1.0.0": [], "a@2.0.0": some }, version: "1.0.0(b@2.0.0(c@3.0.0))" },
      a([]),
    ],
    [
      "another package under this name",
      { packages: { "a@1.0.0": [], "'@s/b@2.0.0'": some }, version: "'@s/b@2.0.0(c@1.0.0)'" },
      { name: "@s/b", version: "2.0.0", commands: null },
    ],
    [
      "version 6 with several projects",
      {
        lockfileVersion: "'6.0'",
        packages: { "/a@1.0.0(b@2.0.0)": some, "/a@1.0.0(b@3.0.0)": some },
        version: "1.0.0(b@2.0.0)",
      },
      a(null),
    ],
    [
      "version 6 with one project",
      {
        lockfileVersion: "'6.1'",
        packages: { "/a@1.0.0": some },
        importer: "devDependencies:\n  a:\n    specifier: x\n    version: ",
      },
      a(null),
    ],
    ["version 12", { lockfileVersion: "'12.0'", packages: { "a@1.0.0": [] } }, a([])],
    ["a nested field", { packages: { "a@1.0.0": ["engines:", "  hasBin: true"] } }, a([])],
    // Nothing is found for these.
    ["a local folder", { packages: { "a@file:b": [] }, version: "file:b" }, undefined],
    ["a link", { packages: { "a@1.0.0": [] }, version: "link:../a" }, undefined],
    [
      "a fork",
      { packages: { "a@1.0.0": [], "a@https://b.c/d": some }, version: "https://b.c/d" },
      undefined,
    ],
    ["a runtime", { packages: { "a@runtime:1.0.0": [] }, version: "runtime:1.0.0" }, undefined],
    [
      "an experimental format",
      { lockfileVersion: "'13.0'", packages: { "a@1.0.0": [] } },
      undefined,
    ],
    ["a later format", { lockfileVersion: "'16.0'", packages: { "a@1.0.0": [] } }, undefined],
    ["an old format", { lockfileVersion: "5.4", packages: { "/a/1.0.0": [] } }, undefined],
    ["no such package", {}, undefined],
    [
      "a section that is not for packages",
      {
        packages: { "a@1.0.0": [] },
        importer: "importers:\n\n  .:\n    dependenciesMeta:\n      a:\n        version: ",
      },
      undefined,
    ],
  ])("%s", (_name, options, expected) => {
    const text = lock(options);
    expect(commandsOf(text)).toEqual(expected);
    expect(commandsOf(text.replaceAll("\n", "\r\n"))).toEqual(expected);
  });

  test("a project that the lockfile does not have", () => {
    const find = readLockfile("b/pnpm-lock.yaml", lock({ packages: { "a@1.0.0": [] } }));
    expect(find("examples/demo", "a")).toBeUndefined();
    expect(find(".", "a")).toEqual(a([]));
  });

  test("the document of pnpm itself comes before the one of the project", () => {
    const boot =
      "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n\npackages:\n\n  pnpm@1.0.0:\n    hasBin: true\n\n---\n";
    expect(commandsOf(boot + lock({ packages: { "a@1.0.0": [] } }))).toEqual(a([]));
  });

  test("a file with a merge conflict, or without its version, says nothing", () => {
    const text = lock({ packages: { "a@1.0.0": [] } });
    const conflict = text.replace("  a@1.0.0:\n", "  a@1.0.0:\n<<<<<<< HEAD\n");
    for (const broken of [conflict, text.replace(/^lockfileVersion.*\n/, ""), ""]) {
      expect(commandsOf(broken)).toBeUndefined();
    }
  });

  test("a lockfile that leaves out commands does not say that a package has none", () => {
    const packages = { "a@1.0.0": [] };
    // eslint always has a command. express does not, so it proves nothing.
    expect(commandsOf(lock({ packages: { ...packages, "eslint@9.0.0": [] } }))).toEqual(a(null));
    expect(commandsOf(lock({ packages: { ...packages, "express@5.0.0": [] } }))).toEqual(a([]));
    const alone = lock({ packages }).replace("typescript@7.0.2", "other@1.0.0");
    expect(commandsOf(alone)).toEqual(a(null));
  });

  test("the lockfile of this project", () => {
    const find = readLockfile("pnpm-lock.yaml", readFileSync("pnpm-lock.yaml", "utf8"));
    expect(find(".", "typescript")).toMatchObject({ name: "typescript", commands: null });
    expect(find(".", "@types/node")).toMatchObject({ name: "@types/node", commands: [] });
  });
});

describe("npm", () => {
  const typescript = { version: "7.0.2", bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } };
  const read = (packages: object) =>
    readLockfile(
      "package-lock.json",
      JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }),
    );

  test.each([
    [typescript, ["tsc", "tsserver"]],
    [{ version: "1.0.0", bin: "cli.js" }, ["a"]],
    [{ version: "1.0.0", bin: "cli.js", name: "@s/real" }, ["real"]],
    [{ version: "1.0.0" }, []],
    [{ link: true, resolved: "packages/a" }, undefined],
    [{}, undefined],
    [null, undefined],
  ])("%j", (entry, commands) => {
    const find = read({ "node_modules/typescript": typescript, "node_modules/@s/a": entry });
    expect(find(".", "@s/a")?.commands).toEqual(commands);
    expect(find(".", "other")).toBeUndefined();
  });

  test("a project uses the nearest version", () => {
    const find = read({
      "packages/b": { name: "b" },
      "packages/c": { name: "c" },
      "node_modules/a": { version: "1.0.0", bin: { old: "a" } },
      "packages/b/node_modules/a": { version: "2.0.0", bin: { new: "a" } },
      "node_modules/other/node_modules/a": { version: "3.0.0", bin: { other: "a" } },
    });
    expect(find("packages/b", "a")).toEqual({ name: "a", version: "2.0.0", commands: ["new"] });
    expect(find("packages/c", "a")?.commands).toEqual(["old"]);
    // This folder is not a workspace, so npm did not install its packages.
    expect(find("examples/demo", "a")).toBeUndefined();
  });

  test("one known package without its commands is enough to doubt the lockfile", () => {
    const packages = {
      "node_modules/typescript": typescript,
      "node_modules/a": { version: "1.0.0" },
    };
    const eslint = { version: "9.0.0" };
    expect(read(packages)(".", "a")?.commands).toEqual([]);
    expect(read({ ...packages, "node_modules/eslint": eslint })(".", "a")?.commands).toBeNull();
    // Another package under the name of a known one.
    const alias = { ...eslint, name: "@s/other" };
    expect(read({ ...packages, "node_modules/eslint": alias })(".", "a")?.commands).toEqual([]);
  });

  test.each(['{ "lockfileVersion": 1, "dependencies": { "a": {} } }', "<<<<<<< HEAD", "null", "5"])(
    "%s says nothing",
    (text) => {
      expect(readLockfile("package-lock.json", text)(".", "a")).toBeUndefined();
    },
  );
});

test("the lockfiles of Yarn and Bun are not read", () => {
  const text = JSON.stringify({ packages: { "": {}, "node_modules/a": { version: "1.0.0" } } });
  for (const path of ["yarn.lock", "bun.lock"]) {
    expect(readLockfile(path, text)(".", "a")).toBeUndefined();
  }
});
