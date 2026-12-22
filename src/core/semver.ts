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

/** Dependabot goes back to an older version when a newer one was withdrawn. */
export function isDowngrade(from: string, to: string): boolean {
  const [old, next] = [from, to].map((version) =>
    VERSION.exec(version)
      ?.slice(1, 4)
      .map((part) => Number(part ?? 0)),
  );
  const index = old && next ? old.findIndex((part, position) => part !== next[position]) : -1;
  return index !== -1 && old![index]! > next![index]!;
}
