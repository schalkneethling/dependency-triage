import { expect, test } from "vite-plus/test";
import { evaluateMarker } from "../src/core/markers.ts";

test.each([
  [">=2.0.0", ["2.1.0"], "removable"],
  [">=2.0.0", ["2.0.0"], "removable"],
  [">= v2", ["2.0.0"], "removable"],
  [">=2.0.0", ["v3"], "removable"],
  [">=2.0.0-beta.2", ["2.0.0-beta.10"], "removable"],
  [">=2.0.0", ["1.9.9"], "not yet"],
  [">=2.0.0", ["2.0.0-beta.1"], "not yet"],
  // Two folders get different versions, and the workaround is needed for the older one.
  [">=2.0.0", ["2.1.0", "1.9.9"], "not yet"],
  ["when upstream ships the fix", ["2.1.0"], "needs judgment"],
  [">=2.0.0 and Node 24", ["2.1.0"], "needs judgment"],
  ["<2.0.0", ["2.1.0"], "needs judgment"],
  ["2.0.0", ["2.1.0"], "needs judgment"],
  ["needs >=2.0.0", ["2.1.0"], "needs judgment"],
  [null, ["2.1.0"], "needs judgment"],
  [">=7.0.1", ["7"], "needs judgment"],
  [">=7.0.0", ["7"], "removable"],
  [">=8.0.0", ["7"], "not yet"],
  [">=2.0.0", ["2.1.0", "main"], "needs judgment"],
  [">=2.0.0", ["3d3c42e5aac5ba805825da76410c181273ba90b1"], "needs judgment"],
  [">=2.0.0", [""], "needs judgment"],
])("%s with %j is %s", (removeWhen, versions, result) => {
  expect(evaluateMarker(removeWhen, versions)).toBe(result);
});
