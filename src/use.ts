import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildMap, type DependencyMap } from "./core/dependency-map.ts";
import { evaluateMarker } from "./core/markers.ts";
import { lockfileChanges } from "./core/lockfile.ts";
import { codeSpan, codeSpans } from "./core/text.ts";
import type { FileDiff } from "./core/diff.ts";
import { readUses, type Update, versionInUse } from "./core/updates.ts";

type Package = DependencyMap["packages"][number];
type Declaration = Package["declared"][number];
/** A workflow file, and how many of its steps use an action. */
type Uses = { file: string; count: number };

/** Where the project uses the updated packages, and which workarounds it has for them. */
export interface Use {
  /** The packages that a package.json of the project declares. */
  packages: Package[];
  /** The workflow files that use each updated action. */
  actions: { name: string; files: string[] }[];
  workarounds: (Package["markers"][number] & { isRemovable: boolean; versions: string[] })[];
}

/**
 * Reads the checkout, which is the default branch. `notes` are gaps in this pull request. `limits`
 * are gaps that every pull request of the project has, so they do not call for a closer look.
 */
export function gatherUse({
  root,
  ecosystem,
  updates,
  files,
}: {
  root: string;
  ecosystem: string;
  updates: Update[];
  /** The diff of the pull request. */
  files: FileDiff[];
}): Use & { notes: string[]; limits: string[] } {
  const none = { packages: [], actions: [], workarounds: [], notes: [], limits: [] };
  const names = [...new Set(updates.map(({ name }) => name))];
  if (names.length === 0) {
    return none;
  }
  let map: DependencyMap;
  try {
    map = buildMap({ root, packages: names });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...none, notes: [`The checkout could not be read: ${codeSpan(reason)}.`] };
  }

  const actions = ecosystem === "github-actions" ? findActions(root, names) : [];
  const workarounds = map.packages.flatMap((entry) => {
    const { name, markers } = entry;
    const uses = actions.find((action) => action.name === name)?.uses ?? [];
    const versions = updates.filter((update) => update.name === name).map(({ to }) => to);
    return markers.flatMap((marker) => {
      const isCertain = isUpdatedFor(marker.file, entry, {
        root,
        ecosystem,
        files,
        uses,
        versions,
        removeWhen: marker.removeWhen,
      });
      const result = evaluateMarker(marker.removeWhen, versions);
      return result === "not yet"
        ? []
        : [{ ...marker, isRemovable: isCertain && result === "removable", versions }];
    });
  });
  const unknown = (name: string, reason: string) =>
    `Where the project uses ${codeSpan(name)} is not known, because ${reason}.`;

  if (ecosystem === "github-actions") {
    return {
      ...none,
      workarounds,
      actions: actions
        .filter(({ uses }) => uses.length > 0)
        .map(({ name, uses }) => ({ name, files: uses.map(({ file }) => file) })),
      limits: limitsOf(map, []),
      notes: actions
        .filter(({ uses }) => uses.length === 0)
        .map(({ name }) =>
          unknown(name, "no workflow file that uses it was found in the checkout"),
        ),
    };
  }
  if (ecosystem !== "npm") {
    const limit = `Where the project uses a package is looked up only for npm and GitHub Actions, not for ${codeSpan(ecosystem)}.`;
    return { ...none, workarounds, limits: [limit, ...limitsOf(map, [])] };
  }
  const packages = map.packages.filter(({ declared }) => declared.length > 0);
  const direct = updates.filter(({ type }) => type !== "indirect").map(({ name }) => name);
  return {
    packages,
    actions: [],
    workarounds,
    notes: map.packages
      .filter(({ name, declared }) => declared.length === 0 && direct.includes(name))
      .map(({ name }) => unknown(name, "no `package.json` in the checkout declares it")),
    limits: limitsOf(map, packages),
  };
}

/**
 * Whether the diff shows that the old version is gone everywhere that this file can use it. Without
 * that evidence, a workaround can still be needed: another folder of the project can keep the old
 * version, and an indirect dependency can have several copies.
 */
function isUpdatedFor(
  file: string,
  { name, declared }: Package,
  {
    root,
    ecosystem,
    files,
    uses,
    versions,
    removeWhen,
  }: { root: string; ecosystem: string; versions: string[]; removeWhen: string | null } & {
    files: FileDiff[];
    /** The workflow files that use the package, when it is an action. */
    uses: Uses[];
  },
): boolean {
  const changed = (path: string) => files.filter((entry) => entry.path === path);
  const linesOf = (path: string, sign: string) =>
    changed(path)
      .flatMap(({ hunks }) => hunks.flatMap(({ lines }) => lines))
      .filter((line) => line.startsWith(sign))
      .map((line) => line.slice(1));

  if (ecosystem === "github-actions") {
    const own = uses.filter((entry) => entry.file === file);
    const all = own.length > 0 ? own : uses;
    const usesIn = (path: string, sign: string) =>
      linesOf(path, sign).flatMap((line) => readUses(line, name) ?? []);
    // A line can also change without a new version, so the steps that replace the old ones count too.
    const isGone = (use: Uses) =>
      usesIn(use.file, "-").length === use.count &&
      evaluateMarker(
        removeWhen,
        usesIn(use.file, "+").map((added) => versionInUse(added) ?? ""),
      ) === "removable";
    return all.length > 0 && all.every(isGone);
  }
  if (ecosystem !== "npm") {
    return false;
  }

  const hasNewRange = ({ manifest, range }: Declaration) => {
    const rangesIn = (sign: string) =>
      linesOf(manifest, sign)
        .flatMap((line) => [...line.matchAll(/"([^"\\]+)"\s*:\s*"([^"]*)"/g)])
        .flatMap(([, key, value]) => (key === name && value !== undefined ? [value] : []));
    const [before, after] = [rangesIn("-"), rangesIn("+")];
    const countOf = (ranges: string[]) => ranges.filter((value) => value === range).length;
    return (
      countOf(before) > countOf(after) &&
      after.some((value) => versions.includes(value.replace(/^[~^=]?v?/, "")))
    );
  };
  // A pull request can also change only the lockfile. Equal ranges have the same version in it.
  const hasNewLock = ({ manifest, range }: Declaration) => {
    const lockfile = lockfileOf(root, manifest);
    const change = lockfileChanges(lockfile ? changed(lockfile) : []).find(
      (entry) => entry.name === name,
    );
    return (
      change !== undefined &&
      change.removed.length > 0 &&
      versions.some((version) => change.added.includes(version)) &&
      declared.every(
        (other) => other.range === range || lockfileOf(root, other.manifest) !== lockfile,
      )
    );
  };
  const manifests = [...new Set(declared.map(({ manifest }) => manifest))];
  const nearest = foldersOf(file)
    .map((folder) => `${folder}package.json`)
    .find((path) => manifests.includes(path));
  return (
    manifests.length > 0 &&
    (nearest ? [nearest] : manifests).every((path) =>
      declared
        .filter(({ manifest }) => manifest === path)
        .some((entry) => hasNewRange(entry) || hasNewLock(entry)),
    )
  );
}

/** The folders of a file from the inside out, as `a/b/`, `a/`, and an empty text for the root. */
const foldersOf = (file: string) =>
  file
    .split("/")
    .map((_part, index, parts) =>
      parts
        .slice(0, index)
        .map((part) => `${part}/`)
        .join(""),
    )
    .toReversed();

const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];
const lockfileOf = (root: string, file: string) =>
  foldersOf(file)
    .flatMap((folder) => LOCKFILES.map((name) => folder + name))
    .find((path) => existsSync(join(root, path)));

function limitsOf({ mode, skippedFiles, skippedFolders }: DependencyMap, packages: Package[]) {
  const withoutBins = packages.filter(({ bins }) => bins && !bins.names);
  const skipped = [...skippedFolders, ...skippedFiles.map(({ file }) => file)];
  return [
    ...(withoutBins.length > 0
      ? [
          `Bin names were unavailable for ${codeSpans(withoutBins.map(({ name }) => name))}, because \`node_modules\` does not have the package. A script that runs it under another name is not found.`,
        ]
      : []),
    ...(skipped.length > 0
      ? [`Not searched for uses and workarounds: ${codeSpans(skipped)}.`]
      : []),
    ...(mode === "walk-git-failed"
      ? ["Git could not list the files, so files that it ignores were searched too."]
      : []),
  ];
}

/** Finds the workflows and the project's own actions that use an action. */
function findActions(root: string, names: string[]) {
  const patterns = [
    ".github/workflows/*.{yml,yaml}",
    ".github/actions/**/action.{yml,yaml}",
    "action.{yml,yaml}",
  ];
  const files = globSync(patterns, { cwd: root })
    .sort()
    .flatMap((file) => {
      try {
        return [{ file, lines: readFileSync(join(root, file), "utf8").split(/\r?\n/) }];
      } catch {
        return []; // a folder with the name of a workflow
      }
    });
  return names.map((name) => ({
    name,
    uses: files
      .map(({ file, lines }) => ({
        file,
        count: lines.filter((line) => readUses(line, name)).length,
      }))
      .filter(({ count }) => count > 0),
  }));
}
