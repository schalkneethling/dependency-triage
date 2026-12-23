import { expect, test } from "vite-plus/test";
import { compareVersions, isUpgrade, semverLevel } from "../src/core/semver.ts";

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

test.each([
  ["1.0.1", "1.0.5", true],
  ["1.9.0", "1.10.0", true],
  ["1.0.9", "1.1.0", true],
  ["4", "4.1", true],
  ["v5.0.0", "7.0.1", true],
  ["1.0.0-rc.1", "1.0.1", true],
  ["~1.1.0", "~1.2.0", true],
  [">=1.0,<3", ">=1.0,<4", true],
  ["1.0.5", "1.0.1", false],
  ["2.0.0", "1.9.9", false],
  ["4.1", "4", false],
  ["~1.2.0", "~1.1.0", false],
  ["1.0.0", "1.0.0", false],
  // Only the prerelease part differs, in either direction.
  ["1.0.0-beta.2", "1.0.0-beta.1", false],
  ["1.0.0-beta.1", "1.0.0", false],
  ["main", "1.0.0", false],
  ["", "1.0.0", false],
  ["1.0.0", "", false],
])("%s to %s is clearly an upgrade: %s", (from, to, expected) => {
  expect(isUpgrade(from, to)).toBe(expected);
});

test.each([
  ["1.10.0", "1.9.0", 1],
  ["1.0.0", "v1.0.0", 0],
  ["7", "7.0.1", -1],
  ["1.0.0+a", "1.0.0+b", 0],
  // Parts that the second one leaves out do not count.
  ["7.0.1", "7", 0],
  ["7.0.1", "7.1", -1],
  ["8.0.0", "7", 1],
  // The order of prereleases, from https://semver.org/#spec-item-11.
  ["1.0.0-alpha", "1.0.0-alpha.1", -1],
  ["1.0.0-alpha.1", "1.0.0-alpha.beta", -1],
  ["1.0.0-beta.2", "1.0.0-beta.11", -1],
  ["1.0.0-alpha", "1.0.0-beta", -1],
  ["1.0.0-alpha.99", "1.0.0-alpha.1a", -1],
  ["1.0.0-alpha.1a", "1.0.0-alpha.a1", -1],
  ["1.0.0-beta.99.1", "1.0.0-beta.99", 1],
  ["1.0.0-rc.1", "1.0.0", -1],
  ["1.0.0-rc.1", "1.0.0-rc.1", 0],
  ["7.0.0-rc.1", "7", -1],
  ["7.1.0-rc.1", "7", 0],
  ["abc", "1.0.0", null],
  ["1.0.0", "", null],
])("%s compared with %s gives %s", (version, reference, order) => {
  const result = compareVersions(version, reference);
  expect(result && Math.sign(result)).toBe(order);
  if (order && version.split(".").length === reference.split(".").length) {
    expect(Math.sign(compareVersions(reference, version)!)).toBe(-order);
  }
});
