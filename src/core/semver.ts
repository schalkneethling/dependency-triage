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
