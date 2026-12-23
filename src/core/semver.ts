export type Level = "major" | "minor" | "patch" | "prerelease" | "unknown";

// One to three numbers, then an optional prerelease and build. Dependabot also updates tags such as
// `v4`, which are not complete semantic versions.
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[\w.-]+)?(?:\+[\w.-]+)?$/;

/**
 * Names the first part that differs between two versions. A part that only one of them has counts
 * as different, so `4` to `4.1` is `minor`. Equal or unreadable versions give `unknown`.
 */
export function semverLevel(from: string, to: string): Level {
  const old = VERSION.exec(from);
  const next = VERSION.exec(to);
  if (!old || !next) {
    return "unknown";
  }
  const parts = ["major", "minor", "patch", "prerelease"] as const;
  return parts.find((_part, index) => old[index + 1] !== next[index + 1]) ?? "unknown";
}

/** The upper end of a range: `3` in `>=1.0,<3`. A plain version stays as it is. */
export const lastVersion = (range: string) => range.match(/\d[\w.+-]*/g)?.at(-1) ?? "";

/**
 * Whether the numbers of a version or range are higher than before. A change of only the prerelease
 * part, a version that cannot be read, and a downgrade, which Dependabot makes when a version was
 * withdrawn, all give false.
 */
export function isUpgrade(from: string, to: string): boolean {
  const [old, next] = [from, to].map((version) =>
    VERSION.exec(lastVersion(version))
      ?.slice(1, 4)
      .map((part) => Number(part ?? 0)),
  );
  const index = old && next ? old.findIndex((part, position) => part !== next[position]) : -1;
  return index !== -1 && old![index]! < next![index]!;
}

/**
 * Compares two versions in the order of https://semver.org/#spec-item-11: below zero when the first
 * is lower, and null when one cannot be read. Parts that the reference leaves out do not count, so
 * `7.0.1` equals `7`.
 */
export function compareVersions(version: string, reference: string): number | null {
  const [left, right] = [version, reference].map((text) => VERSION.exec(text));
  if (!left || !right) {
    return null;
  }
  const numbers = left.slice(1, 4).map((part) => Number(part ?? 0));
  const stated = right.slice(1, 4).filter((part) => part !== undefined);
  const differences = stated.map((part, index) => numbers[index]! - Number(part));
  const first = differences.find((difference) => difference !== 0);
  if (first !== undefined) {
    return first;
  }
  const isLater = numbers.slice(stated.length).some((part) => part > 0);
  return isLater ? 0 : comparePrereleases(left[4], right[4]);
}

function comparePrereleases(left: string | undefined, right: string | undefined): number {
  if (!left || !right) {
    return Number(Boolean(right)) - Number(Boolean(left));
  }
  const [parts, others] = [left, right].map((text) => text.slice(1).split("."));
  for (const [index, part] of parts!.entries()) {
    const other = others![index];
    if (other === undefined) {
      return 1;
    }
    if (part !== other) {
      const [a, b] = [part, other].map((text) => (/^\d+$/.test(text) ? Number(text) : Infinity));
      return a === b ? (part < other ? -1 : 1) : a! < b! ? -1 : 1;
    }
  }
  return parts!.length - others!.length;
}
