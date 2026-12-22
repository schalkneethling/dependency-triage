import { expect, test } from "vite-plus/test";
import { tier } from "../src/core/tiers.ts";

test.each([
  ["direct:production", "patch", false, "A"],
  ["direct:production", "patch", true, "A"],
  ["direct:development", "patch", false, "B"],
  ["direct:development", "unknown", false, "B"],
  ["direct:development", "major", false, "A"],
  ["direct:development", "patch", true, "A"],
  ["indirect", "minor", false, "C"],
  ["indirect", "major", false, "A"],
  ["indirect", "patch", true, "A"],
  ["", "patch", false, "A"], // an unknown type gets the most attention
] as const)("%s, %s, security fix %s is tier %s", (type, level, security, expected) => {
  expect(tier({ type, level, security })).toBe(expected);
});
