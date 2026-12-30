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

/** The folders of a file from the inside out, as `a/b/`, `a/`, and an empty text for the root. */
export const foldersOf = (file: string) =>
  file
    .split("/")
    .map((_part, index, parts) =>
      parts
        .slice(0, index)
        .map((part) => `${part}/`)
        .join(""),
    )
    .toReversed();

export const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];
/** The lockfiles in the nearest folder that has one. More than one means that some are not in use. */
export const lockfilesOf = (file: string, exists: (path: string) => boolean) =>
  foldersOf(file)
    .map((folder) => LOCKFILES.map((name) => folder + name).filter(exists))
    .find((paths) => paths.length > 0) ?? [];

const isLockfile = ({ path }: FileDiff) => /(^|\/)pnpm-lock\.yaml$/.test(path);

/**
 * Reads every pnpm lockfile in a diff. The versions are copied from the `-` and `+` lines, and a
 * package that several lockfiles change has one entry.
 */
export function lockfileChanges(files: FileDiff[]): LockfileChange[] {
  return [...Map.groupBy(files.filter(isLockfile).flatMap(changesInFile), ({ name }) => name)]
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

/**
 * Lists the new versions of a package that the projects depend on directly. Each project has an
 * entry with the package's name, and one level deeper its `specifier` and `version`, which can end
 * in peer dependencies: `version: 1.2.3(peer@2.0.0)`.
 */
export function projectVersions(files: FileDiff[], name: string): Set<string> {
  const added = new Set<string>();
  for (const { lines } of files.filter(isLockfile).flatMap(({ hunks }) => hunks)) {
    let entryIndent: number | undefined;
    let removed = "";
    for (const line of lines) {
      const [, sign, { length: indent } = "", key, value = ""] =
        /^([-+ ])( *)'?([^'\s:]+)'?:(?: (.*))?$/.exec(line) ?? [];
      if (key === name && !value) {
        entryIndent = indent;
        removed = "";
      } else if (key && entryIndent !== undefined && indent <= entryIndent) {
        entryIndent = undefined;
      } else if (key === "version" && entryIndent !== undefined && indent === entryIndent + 2) {
        const version = /^\d[^\s(]*/.exec(value)?.[0] ?? "";
        if (sign === "-") {
          removed = version;
        } else if (sign === "+" && version && version !== removed) {
          added.add(version);
        }
      }
    }
  }
  return added;
}

/**
 * Reads the version that one project of a pnpm lockfile uses. The `importers` section names a project
 * by its folder. Lockfile version 6 leaves that section out when there is only one project.
 */
export function importedVersion(lockfile: string, folder: string, name: string) {
  const entries = ["dependencies", "devDependencies", "optionalDependencies"].flatMap((section) => [
    ["importers", folder, section, name, "version"].join("\n"),
    ...(folder === "." ? [[section, name, "version"].join("\n")] : []),
  ]);
  let path: string[] = [];
  for (const line of lockfile.split(/\r?\n/)) {
    const [, indent = "", key, value = ""] = /^( *)'?([^':]+)'?:(?: (.*))?$/.exec(line) ?? [];
    if (key) {
      path = [...path.slice(0, indent.length / 2), key];
      if (value && entries.includes(path.join("\n"))) {
        return /^\d[^\s(]*/.exec(value)?.[0];
      }
    }
  }
  return undefined;
}

/**
 * Lists the packages in a pnpm lockfile that depend on a package. Lockfile version 9 has their
 * dependencies in `snapshots`, and earlier versions in `packages`. `packages` also has the ranges of
 * peer dependencies, which name no package that brings another one in. Only the versions in
 * `versions` count, because a lockfile can have several copies.
 */
export function dependentsOf(lockfile: string, name: string, versions: string[]): string[] {
  const found = new Set<string>();
  let [section, dependent, list] = ["", "", ""];
  for (const line of lockfile.split(/\r?\n/)) {
    const [, indent = "", key = "", value = ""] = /^( *)'?([^':]+)'?:(?: (.*))?$/.exec(line) ?? [];
    if (!key) {
      continue;
    }
    switch (indent.length) {
      case 0:
        section = key;
        break;
      case 2:
        dependent = PACKAGE_KEY.exec(`+${line.replace(/ \{\}$/, "")}`)?.[2] ?? "";
        break;
      case 4:
        list = key;
        break;
      case 6:
        if (
          key === name &&
          versions.includes(value.replace(/[(\s].*$/, "")) &&
          dependent &&
          ["snapshots", "packages"].includes(section) &&
          ["dependencies", "optionalDependencies"].includes(list)
        ) {
          found.add(dependent);
        }
    }
  }
  return [...found].sort();
}

/** Lists every package in a pnpm lockfile. One of version 5 gives none, because it has other keys. */
export function packageNames(lockfile: string): string[] {
  let section = "";
  return lockfile.split(/\r?\n/).flatMap((line) => {
    section = /^(\w+):/.exec(line)?.[1] ?? section;
    const name = PACKAGE_KEY.exec(`+${line.replace(/ \{\}$/, "")}`)?.[2];
    return name && ["packages", "snapshots"].includes(section) ? [name] : [];
  });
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
  const groups = Map.groupBy(changes, (change) => {
    const { name, removed, added } = change;
    const family = /^@[^/]+\/|^[^-]+-/.exec(name)?.[0];
    return JSON.stringify(hasMajorBump(change) || !family ? [name] : [family, removed, added]);
  });
  return [...groups.values()].map((group) => ({
    label: group.length > 1 ? `${commonPrefix(group.map(({ name }) => name))}*` : group[0]!.name,
    count: group.length,
    removed: group[0]!.removed,
    added: group[0]!.added,
  }));
}

/**
 * Whether a new version has another major version than every old one, or the reverse. Several
 * lockfiles or copies can change one package, and their order must not matter.
 */
export function hasMajorBump({ removed, added }: LockfileChange): boolean {
  const isMajor = (from: string, to: string) => semverLevel(from, to) === "major";
  return (
    removed.length > 0 &&
    added.length > 0 &&
    (added.some((to) => removed.every((from) => isMajor(from, to))) ||
      removed.some((from) => added.every((to) => isMajor(from, to))))
  );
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
