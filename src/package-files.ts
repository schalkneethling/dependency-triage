import { posix } from "node:path";
import { LOCKFILES } from "./core/lockfile.ts";
import { codeSpan } from "./core/text.ts";
import { findPackage, type Use } from "./use.ts";

// Files that often hold a token or a key. The name of a package can lead to them, because the
// configuration file of `npm` is `.npmrc`, and so can a configuration file that loads them.
const CAN_HOLD_SECRET = [
  /^\.(?:env|dev\.vars|npmrc|yarnrc|netrc|pypirc|git-credentials|clasprc|htpasswd|pgpass)/i,
  /[._-]env$/i,
  /\.(?:tfvars(?:\.json)?|tfstate(?:\.backup)?|pem|key|p12|pfx|jks|keystore)$/i,
  /(?:^|[._-])(?:secrets?|credentials?|service-?account)(?:[._-].*)?\.(?:json|ya?ml)$/i,
  // Code is left out only for the whole name, because rotate-secrets.ts is probably only code.
  /^(?:secrets?|credentials?)(?:\.\w+)?$/i,
];

// A tool wrote what is in these, so the source that the map reads has the same uses. The other
// folders that the map skips, such as vendor and build, can hold code that somebody wrote.
const IS_OUTPUT = /(?:^|\/)(?:dist|coverage|out|target|\.[^/]+)$/;

const withoutOutput = (folders: string[] = []) =>
  folders.filter((folder) => !IS_OUTPUT.test(folder));

const isSecret = (file: string) => CAN_HOLD_SECRET.some((name) => name.test(posix.basename(file)));

/**
 * Lists the rest of the project, which a model may not read, but code may search for a name. A file
 * that can hold a secret is `closed`, because a model that follows an injected instruction could find
 * out its content with one search after the other. A lockfile has names, but no use of them.
 */
export function otherFilesOf(use: Use, files: string[]) {
  const { projectFiles = [], unreadFiles = [] } = use;
  const listed = new Set(files);
  const others = [...new Set([...projectFiles, ...unreadFiles])].filter(
    (file) => !listed.has(file) && !LOCKFILES.includes(posix.basename(file)),
  );
  return {
    open: others.filter((file) => !isSecret(file)),
    closed: others.filter(isSecret),
    folders: withoutOutput(use.skippedFolders),
  };
}

/**
 * Lists the files that a model may read for one package: those that the dependency map names. `gaps`
 * are whole sentences about files that belong to the list and are not in it. With a gap, nobody can
 * say that an update does not affect the project. `typeFiles` export only types of the package again.
 * They are no gap, because a type does not exist when the code runs.
 */
export function filesOf(
  name: string,
  use: Use,
  /** With those that it stands for. */
  names = [name],
): { files: string[]; gaps: string[]; typeFiles: string[] } {
  const entry = findPackage(use, name);
  const entries = entry ? [entry] : [];
  const all = new Set([
    ...entries.flatMap(
      ({ declared, files, opaqueFiles, configFiles, configImports, namedFiles, runFiles }) => [
        ...declared.map(({ manifest }) => manifest),
        ...files,
        ...opaqueFiles,
        ...configFiles,
        ...configImports,
        ...namedFiles,
        ...runFiles,
      ],
    ),
    ...use.actions.filter((action) => action.name === name).flatMap(({ files }) => files),
    ...use.workarounds.filter((marker) => names.includes(marker.package)).map(({ file }) => file),
  ]);
  const unfollowed = entries.flatMap(({ unfollowedImports }) => unfollowedImports);
  const label = codeSpan(name);
  const isAction = use.actions.some((action) => action.name === name);
  const hidden: string[] = [];
  if (
    entries.some(
      ({ configFiles, scripts, runFiles }) =>
        configFiles.length + scripts.length + runFiles.length > 0,
    )
  ) {
    // Also when a file imports it. A script can import Vite, and the pages that Vite builds do not.
    hidden.push(
      `${label} has a configuration file or runs in a script or a workflow, as a test runner, a linter, or a bundler does, so it can work on files that do not name it.`,
    );
  } else if (entries.some(({ namedFiles }) => namedFiles.length > 0)) {
    // Such as a plugin that Stylelint loads.
    hidden.push(
      `The configuration of another tool names ${label}, so it can work on files that do not name it.`,
    );
  } else if (entries.every(({ files }) => files.length === 0)) {
    // The map does not know every name of a configuration file, such as tsconfig.json.
    hidden.push(`No file that imports or configures ${label} was found.`);
  }
  return {
    files: [...all].filter((file) => !isSecret(file)).sort(),
    gaps: [
      ...(isAction ? [] : hidden),
      ...entries
        .flatMap(({ unnamedFiles }) => unnamedFiles)
        .map(
          (file) =>
            `${codeSpan(file)} loads ${label} without a name, so its use in other files is not known.`,
        ),
      ...entries
        .flatMap(({ reexportFiles }) => reexportFiles)
        .map(
          (file) =>
            `${codeSpan(file)} exports a part of ${label} again, so its use in the files that import that is not known.`,
        ),
      ...(entries.some(({ bins }) => bins && !bins.names)
        ? [`The commands of ${label} are not known, so a package script can run it unnoticed.`]
        : []),
      ...(use.unreadFiles ?? []).map((file) => `${codeSpan(file)} could not be searched.`),
      ...withoutOutput(use.unreadFolders).map(
        (folder) => `The folder ${codeSpan(folder)} was not searched.`,
      ),
      ...unfollowed.map(({ file, path }) =>
        path
          ? `${codeSpan(file)} loads ${codeSpan(path)}, which was not followed.`
          : `${codeSpan(file)} loads a file that was not followed.`,
      ),
      ...[...all]
        .filter(isSecret)
        .sort()
        .map((file) => `${codeSpan(file)} was left out, because it can hold a secret.`),
    ],
    typeFiles: entries.flatMap(({ typeFiles }) => typeFiles),
  };
}
