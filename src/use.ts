import { existsSync, globSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { buildMap, type DependencyMap } from "./core/dependency-map.ts";
import { evaluateMarker } from "./core/markers.ts";
import { dependentsOf, foldersOf, importedVersion, lockfilesOf } from "./core/lockfile.ts";
import { codeSpan, codeSpans } from "./core/text.ts";
import { applyHunks, type FileDiff } from "./core/diff.ts";
import { readUses, type Update, versionInUse } from "./core/updates.ts";

type Package = DependencyMap["packages"][number];
type Declaration = Package["declared"][number];

/** Where the project uses the updated packages, and which workarounds it has for them. */
export interface Use {
  /** The packages that a package.json of the project declares. */
  packages: Package[];
  /** The updated packages that none declares, with the packages in the lockfile that need them. */
  undeclared?: (Package & {
    /** Whether the pull request says that only other packages need it. */
    isIndirect: boolean;
    neededBy: string[];
  })[];
  /** The workflow files that use each updated action. */
  actions: { name: string; files: string[] }[];
  workarounds: (Package["markers"][number] & { isRemovable: boolean; versions: string[] })[];
  /** Every file of the project, except those in `skippedFolders`. */
  projectFiles?: string[];
  /** The folders whose files are not in `projectFiles`, for every ecosystem. */
  skippedFolders?: string[];
  /** Set when a part of the project was not searched, which `limits` names. */
  isPartial?: boolean;
  /** The files that belong to the project and could not be read. */
  unreadFiles?: string[];
  /** The folders that can hold code of the project and were not searched, such as vendor. */
  unreadFolders?: string[];
}

export const findPackage = ({ packages, undeclared = [] }: Use, name: string) =>
  [...packages, ...undeclared].find((entry) => entry.name === name);

/**
 * Whether the project does not use an npm package itself: nothing was found that does, and the
 * package only comes in through others. When a package.json declares it, somebody wanted it, and
 * another package can load it, as Next.js does with react-dom.
 */
export const hasNoUse = (use: Use, name: string) =>
  !use.isPartial &&
  isNotFound(use, name) &&
  Boolean(use.undeclared?.some((entry) => entry.name === name && entry.isIndirect));

/** Whether the search found nothing that uses an npm package, which proves nothing yet. */
export function isNotFound(use: Use, name: string): boolean {
  const entry = findPackage(use, name);
  // Code uses the types of `@types/node` without an import.
  return (
    entry !== undefined &&
    !name.startsWith("@types/") &&
    [
      entry.files,
      entry.opaqueFiles,
      entry.configFiles,
      entry.namedFiles,
      entry.scripts,
      entry.runFiles,
      entry.markers,
    ].every((places) => places.length === 0)
  );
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

  // Nobody can search a file that is not checked out, and the search then says so.
  const projectFiles = [...map.files, ...map.missingFiles];
  const actions = ecosystem === "github-actions" ? findActions(root, names) : [];
  const workarounds = map.packages.flatMap((entry) => {
    const { name, markers } = entry;
    const uses = actions.find((action) => action.name === name)?.files ?? [];
    const versions = updates.filter((update) => update.name === name).map(({ to }) => to);
    return markers.flatMap((marker) => {
      const isCertain = isConditionMet(marker, entry, { root, ecosystem, files, uses });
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
      projectFiles,
      skippedFolders: map.skippedFolders,
      workarounds,
      actions: actions.filter(({ files }) => files.length > 0),
      unreadFiles: map.skippedFiles.map(({ file }) => file).filter((file) => /\.ya?ml$/.test(file)),
      limits: limitsOf(map, []),
      notes: actions
        .filter(({ files }) => files.length === 0)
        .map(({ name }) =>
          unknown(name, "no workflow file that uses it was found in the checkout"),
        ),
    };
  }
  if (ecosystem !== "npm") {
    const limit = `Where the project uses a package is looked up only for npm and GitHub Actions, not for ${codeSpan(ecosystem)}.`;
    return {
      ...none,
      projectFiles,
      skippedFolders: map.skippedFolders,
      workarounds,
      limits: [limit, ...limitsOf(map, [])],
    };
  }
  const packages = map.packages.filter(({ declared }) => declared.length > 0);
  const direct = updates.filter(({ type }) => type !== "indirect").map(({ name }) => name);
  const lockfiles = files.flatMap(({ path }) => {
    if (posix.basename(path) !== "pnpm-lock.yaml") {
      return [];
    }
    try {
      return [readFileSync(join(root, path), "utf8")];
    } catch {
      return []; // the pull request adds the lockfile
    }
  });
  return {
    packages,
    projectFiles,
    skippedFolders: map.skippedFolders,
    undeclared: map.packages
      .filter(({ declared }) => declared.length === 0)
      .map((entry) => ({
        ...entry,
        isIndirect: !direct.includes(entry.name),
        neededBy: dependentsIn(lockfiles, entry.name, updates),
      })),
    actions: [],
    workarounds,
    isPartial: map.skippedFiles.length + map.skippedFolders.length > 0 || undefined,
    unreadFiles: map.skippedFiles.map(({ file }) => file),
    unreadFolders: map.skippedFolders,
    notes: map.packages
      .filter(({ name, declared }) => declared.length === 0 && direct.includes(name))
      .map(({ name }) => unknown(name, "no `package.json` in the checkout declares it")),
    limits: limitsOf(map, packages),
  };
}

/** Names what brings a package in, in the versions that the pull request replaces. */
function dependentsIn(lockfiles: string[], name: string, updates: Update[]): string[] {
  const versions = updates.filter((update) => update.name === name).map(({ from }) => from);
  return [...new Set(lockfiles.flatMap((text) => dependentsOf(text, name, versions)))].sort();
}

/**
 * Whether the package certainly meets the condition of a marker once the pull request is merged. The
 * change is applied to the checkout, and what the project then uses decides. It can have met the
 * condition before, because the workaround is no longer needed then either. When it is not clear,
 * the workaround can still be needed: another folder of the project can keep the old version, and an
 * indirect dependency can have several copies.
 */
function isConditionMet(
  { file, removeWhen }: { file: string; removeWhen: string | null },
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
  const merged = (path: string) => {
    const hunks = files.filter((changed) => changed.path === path).flatMap((entry) => entry.hunks);
    try {
      return applyHunks(readFileSync(join(root, path), "utf8"), hunks);
    } catch {
      return undefined; // a folder with the name of the file
    }
  };
  const isMet = (versions: (string | undefined)[]) =>
    evaluateMarker(
      removeWhen,
      versions.map((version) => version ?? ""),
    ) === "removable";

  if (ecosystem === "github-actions") {
    const own = uses.includes(file) ? [file] : uses;
    const isMetIn = (path: string) => {
      const steps = merged(path)
        ?.split(/\r?\n/)
        .flatMap((line) => readUses(line, name) ?? []);
      return steps !== undefined && isMet(steps.map(versionInUse));
    };
    return own.length > 0 && own.every(isMetIn);
  }
  if (ecosystem !== "npm") {
    return false;
  }

  const rangeOf = ({ manifest, section }: Declaration) => {
    try {
      const range: unknown = JSON.parse(merged(manifest) ?? "")[section]?.[name];
      return typeof range === "string" ? range.replace(/^[~^=]?v?/, "") : undefined;
    } catch {
      return undefined; // the change does not fit, or it leaves no JSON
    }
  };
  // A pull request can also change only the lockfile.
  const lockedVersionOf = ({ manifest }: Declaration) => {
    const [lockfile] = lockfilesOf(manifest, (path) => existsSync(join(root, path)));
    if (!lockfile?.endsWith("pnpm-lock.yaml")) {
      return undefined;
    }
    const folder = posix.relative(posix.dirname(lockfile), posix.dirname(manifest)) || ".";
    return importedVersion(merged(lockfile) ?? "", folder, name);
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
        .some((entry) => isMet([rangeOf(entry)]) || isMet([lockedVersionOf(entry)])),
    )
  );
}

function limitsOf({ mode, skippedFiles, skippedFolders }: DependencyMap, packages: Package[]) {
  const withoutBins = packages.filter(({ bins }) => bins && !bins.names);
  const skipped = [...skippedFolders, ...skippedFiles.map(({ file }) => file)];
  return [
    ...(withoutBins.length > 0
      ? [
          `Bin names were unavailable for ${codeSpans(withoutBins.map(({ name }) => name))}, because \`node_modules\` does not have the package, and the lockfile and the list of known commands do not settle them. A script that runs it under another name is not found.`,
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
    files: files
      .filter(({ lines }) => lines.some((line) => readUses(line, name)))
      .map(({ file }) => file),
  }));
}
