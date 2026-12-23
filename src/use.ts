import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildMap, type DependencyMap } from "./core/dependency-map.ts";
import { evaluateMarker } from "./core/markers.ts";
import { codeSpan, codeSpans } from "./core/text.ts";
import type { FileDiff } from "./core/diff.ts";
import { readUses, type Update } from "./core/updates.ts";

type Package = DependencyMap["packages"][number];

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
    const uses = actions.find((action) => action.name === name)?.files ?? [];
    const versions = updates.filter((update) => update.name === name).map(({ to }) => to);
    return markers.flatMap((marker) => {
      const isCertain = isUpdatedFor(marker.file, entry, { root, ecosystem, files, uses });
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
      actions: actions.filter(({ files }) => files.length > 0),
      notes: actions
        .filter(({ files }) => files.length === 0)
        .map(({ name }) =>
          unknown(name, "no workflow file that uses it was found in the checkout"),
        ),
    };
  }
  if (ecosystem !== "npm") {
    const limit = `Where the project uses a package is looked up only for npm and GitHub Actions, not for ${codeSpan(ecosystem)}.`;
    return { ...none, workarounds, limits: [limit] };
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
 * Whether the pull request certainly updates the package for this file. Another folder of the
 * project can keep the old version, and then its workaround is still needed.
 */
function isUpdatedFor(
  file: string,
  { name, declared }: Package,
  {
    root,
    ecosystem,
    files,
    uses,
  }: { root: string; ecosystem: string } & {
    files: FileDiff[];
    /** The workflow files that use the package, when it is an action. */
    uses: string[];
  },
): boolean {
  const isChanged = (path: string, isUse: (line: string) => unknown) =>
    files
      .filter((changed) => changed.path === path)
      .flatMap(({ hunks }) => hunks.flatMap(({ lines }) => lines))
      .some((line) => line.startsWith("+") && isUse(line.slice(1)));

  if (ecosystem === "github-actions") {
    const own = uses.includes(file) ? [file] : uses;
    return own.length > 0 && own.every((path) => isChanged(path, (line) => readUses(line, name)));
  }
  if (ecosystem !== "npm") {
    // When an npm package has the same name, the marker can mean either.
    return declared.length === 0;
  }
  if (declared.length <= 1) {
    return true;
  }
  const isDeclared = (path: string) => isChanged(path, (line) => line.includes(`"${name}"`));
  const manifests = declared.map(({ manifest }) => manifest);
  if (!manifests.some(isDeclared)) {
    // Only a lockfile changes. Equal ranges have the same version in the same lockfile.
    const isOneRange = new Set(declared.map(({ range }) => range)).size === 1;
    const lockfile = lockfileOf(root, file);
    return isOneRange && files.some(({ path }) => path === lockfile);
  }
  const nearest = foldersOf(file)
    .map((folder) => `${folder}package.json`)
    .find((path) => manifests.includes(path));
  return (nearest ? [nearest] : manifests).every(isDeclared);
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
    ...(skipped.length > 0 ? [`Not searched for uses: ${codeSpans(skipped)}.`] : []),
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
    files: files
      .filter(({ lines }) => lines.some((line) => readUses(line, name)))
      .map(({ file }) => file),
  }));
}
