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
