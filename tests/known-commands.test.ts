import { expect, test } from "vite-plus/test";
import { alwaysHasCommands, isCheckedVersion, knownCommands } from "../src/core/known-commands.ts";

test.each([
  ["typescript", ["tsc", "tsserver"]],
  ["vite-plus", ["oxfmt", "oxlint", "vp", "vpr", "vpx"]],
  ["@biomejs/biome", ["biome"]],
  ["devalue", undefined],
  ["constructor", undefined],
])("the commands of %s", (name, commands) => {
  expect(knownCommands(name)?.commands).toEqual(commands);
});

test.each([
  ["1.9.9", true],
  ["2.1.0", true],
  ["2.1.1", false],
  ["3.0.0", false],
  // A prerelease can have a command that no stable version has.
  ["2.0.0-beta.1", false],
  ["0.0.0-b1666489", false],
  ["latest", false],
])("a list made up to 2.1.0 is right for %s: %s", (version, expected) => {
  expect(isCheckedVersion(version, { checked: "2.1.0", commands: [] })).toBe(expected);
});

test("a package that had no command in some versions proves nothing", () => {
  expect(["typescript", "tailwindcss", "devalue"].map(alwaysHasCommands)).toEqual([
    true,
    false,
    false,
  ]);
});
