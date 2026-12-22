import type { FileDiff } from "./diff.ts";
import { semverLevel } from "./semver.ts";

/** The versions of one package that a diff removes from and adds to the lockfile. */
export interface LockfileChange {
  name: string;
  removed: string[];
  added: string[];
}

/** One line of the report: a package, or several that made the same change. */
export interface Family {
  label: string;
  count: number;
  removed: string[];
  added: string[];
}

// A key of the `packages` section, such as `  '@scope/name@1.2.3':`. Lockfile version 6 starts it
// with a slash and adds the peer dependencies in parentheses.
const PACKAGE_KEY = /^([-+]) {2}'?\/?((?:@[^@'\s/]+\/)?[^@'\s/]+)@([^('\s]+)(?:\(.*\))?'?:$/;

/**
 * Reads every pnpm lockfile in a diff. The versions are copied from the `-` and `+` lines, and a
 * package that several lockfiles change has one entry.
 */
export function lockfileChanges(files: FileDiff[]): LockfileChange[] {
  const lockfiles = files.filter(({ path }) => /(^|\/)pnpm-lock\.yaml$/.test(path));
  return [...Map.groupBy(lockfiles.flatMap(changesInFile), ({ name }) => name)]
    .map(([name, changes]) => ({
      name,
      removed: [...new Set(changes.flatMap(({ removed }) => removed))],
      added: [...new Set(changes.flatMap(({ added }) => added))],
    }))
    .toSorted(byName);
}

function changesInFile({ hunks }: FileDiff): LockfileChange[] {
  const packages = new Map<string, { removed: Set<string>; added: Set<string> }>();
  for (const { heading, lines } of hunks) {
    let section = heading;
    for (const line of lines) {
      section = /^[-+ ]([a-zA-Z]+:)/.exec(line)?.[1] ?? section;
      const [, sign, name, version] = PACKAGE_KEY.exec(line) ?? [];
      // `snapshots` repeats the keys, and `overrides` holds keys that are not packages.
      if (section === "packages:" && name && version) {
        const change = packages.get(name) ?? { removed: new Set(), added: new Set() };
        packages.set(name, change);
        change[sign === "-" ? "removed" : "added"].add(version);
      }
    }
  }
  return [...packages]
    .map(([name, { removed, added }]) => ({
      name,
      // A key that the diff removes in one place and adds in another only moved.
      removed: [...removed.difference(added)],
      added: [...added.difference(removed)],
    }))
    .filter(hasVersions);
}

/** Leaves out the versions of the updates that the pull request names. */
export function lockfileOnlyChanges(
  changes: LockfileChange[],
  updates: { name: string; from: string; to: string }[],
): LockfileChange[] {
  return changes
    .map(({ name, removed, added }) => {
      const named = updates.filter((update) => update.name === name);
      return {
        name,
        removed: removed.filter((version) => !named.some(({ from }) => from === version)),
        added: added.filter((version) => !named.some(({ to }) => to === version)),
      };
    })
    .filter(hasVersions);
}

/**
 * Puts packages with the same change and the same scope, or the same first word, on one line, such
 * as `@rolldown/binding-*`. A major bump always gets its own line.
 */
export function groupFamilies(changes: LockfileChange[]): Family[] {
  const groups = Map.groupBy(changes, ({ name, removed, added }) => {
    const major =
      removed.length > 0 && added.some((to) => semverLevel(removed[0]!, to) === "major");
    const family = /^@[^/]+\/|^[^-]+-/.exec(name)?.[0];
    return JSON.stringify(major || !family ? [name] : [family, removed, added]);
  });
  return [...groups.values()].map((group) => ({
    label: group.length > 1 ? `${commonPrefix(group.map(({ name }) => name))}*` : group[0]!.name,
    count: group.length,
    removed: group[0]!.removed,
    added: group[0]!.added,
  }));
}

/** The start that all names share, up to the last `/` or `-` in it. */
function commonPrefix(names: string[]): string {
  const [first = "", ...others] = names;
  let length = 0;
  while (length < first.length && others.every((name) => name[length] === first[length])) {
    length++;
  }
  return /^.*[/-]/.exec(first.slice(0, length))?.[0] ?? "";
}

const hasVersions = ({ removed, added }: LockfileChange) => removed.length + added.length > 0;

/** Compares character codes, so the order does not depend on the runner's locale. */
const byName = (a: LockfileChange, b: LockfileChange) =>
  a.name < b.name ? -1 : Number(a.name > b.name);
