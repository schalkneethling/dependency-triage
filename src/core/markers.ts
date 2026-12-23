import { compareVersions } from "./semver.ts";

/**
 * Compares the `remove-when` field of a workaround marker with the new versions of the package.
 * Only `>=x.y.z`, the form that the marker convention gives, can be decided without judgment.
 */
export function evaluateMarker(removeWhen: string | null, versions: string[]) {
  const minimum = /^>=\s*(\S+)$/.exec(removeWhen ?? "")?.[1] ?? "";
  const orders = versions.map((version) => compareVersions(version, minimum));
  // A new version such as `7` can be 7.0.1, but it does not say so.
  const isOpen = versions.some(
    (version, index) => orders[index]! < 0 && compareVersions(minimum, version) === 0,
  );
  if (isOpen || orders.some((order) => order === null)) {
    return "needs judgment";
  }
  return orders.every((order) => order! >= 0) ? "removable" : "not yet";
}
