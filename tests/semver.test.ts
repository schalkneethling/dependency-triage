import { expect, test } from "vite-plus/test";
import { semverLevel } from "../src/core/semver.ts";

test.each([
  ["5.9.0", "5.9.3", "patch"],
  ["4.13.0", "4.14.0", "minor"],
  ["1.9.0", "2.0.0", "major"],
  ["9.0.0", "10.0.0", "major"],
  ["2.0.0", "1.9.0", "major"], // a downgrade is as large as the upgrade
  ["v5.0.0", "7.0.1", "major"],
  ["4", "5", "major"],
  ["4.1", "4.2", "minor"],
  ["4", "4.1.0", "minor"],
  ["0.27.7", "0.28.1", "minor"], // as Dependabot labels it
  ["24.0.1+incompatible", "24.0.2+incompatible", "patch"],
  ["1.0.0-beta.1", "1.0.0-beta.2", "prerelease"],
  ["1.0.0-rc.1", "1.0.0", "prerelease"],
  ["1.0.0-rc.1", "1.0.1", "patch"],
  ["1.0.0", "1.0.0", "unknown"],
  ["1.0.0+a", "1.0.0+b", "unknown"],
  ["not-a-version", "1.0.0", "unknown"],
  ["1.0.0", "not-a-version", "unknown"],
  ["", "1.0.0", "unknown"],
  ["1.0.0.1", "1.0.0.2", "unknown"],
  [
    "08c6903cd8c0fde910a37f88322edcfb5dd907a8",
    "3d3c42e5aac5ba805825da76410c181273ba90b1",
    "unknown",
  ],
])("%s to %s is %s", (from, to, level) => {
  expect(semverLevel(from, to)).toBe(level);
});
