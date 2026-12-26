import { posix } from "node:path";
import { codeSpan } from "./core/text.ts";
import type { Use } from "./use.ts";

// Files that often hold a token or a key. The name of a package can lead to them, because the
// configuration file of `npm` is `.npmrc`, and so can a configuration file that loads them.
const CAN_HOLD_SECRET = [
  /^\.(?:env|dev\.vars|npmrc|yarnrc|netrc|pypirc|git-credentials|clasprc)/i,
  /(?:^|[._-])(?:secrets?|credentials?|service-?account)(?:[._-].*)?\.(?:json|ya?ml)$/i,
  // Code is left out only for the whole name, because rotate-secrets.ts is probably only code.
  /^(?:secrets?|credentials?)\.\w+$/i,
];

/**
 * Lists the files that a model may read for one package: those that the dependency map names. `gaps`
 * are whole sentences about files that belong to the list and are not in it. With a gap, nobody can
 * say that an update does not affect the project.
 */
export function filesOf(name: string, use: Use): { files: string[]; gaps: string[] } {
  const entries = use.packages.filter((entry) => entry.name === name);
  const all = new Set([
    ...entries.flatMap(({ declared, files, opaqueFiles, configFiles, configImports }) => [
      ...declared.map(({ manifest }) => manifest),
      ...files,
      ...opaqueFiles,
      ...configFiles,
      ...configImports,
    ]),
    ...use.actions.filter((action) => action.name === name).flatMap(({ files }) => files),
    ...use.workarounds.filter((marker) => marker.package === name).map(({ file }) => file),
  ]);
  const isSecret = (file: string) =>
    CAN_HOLD_SECRET.some((name) => name.test(posix.basename(file)));
  const unfollowed = entries.flatMap(({ unfollowedImports }) => unfollowedImports);
  // The map does not know every name of a configuration file, such as tsconfig.json.
  const hasUse =
    entries.some(
      (entry) => entry.files.length + entry.opaqueFiles.length + entry.configFiles.length > 0,
    ) || use.actions.some((action) => action.name === name);
  return {
    files: [...all].filter((file) => !isSecret(file)).sort(),
    gaps: [
      ...(hasUse ? [] : [`No file that imports or configures ${codeSpan(name)} was found.`]),
      ...(use.unreadFiles ?? []).map((file) => `${codeSpan(file)} could not be searched.`),
      ...unfollowed.map(({ file, path }) =>
        path
          ? `${codeSpan(file)} loads ${codeSpan(path)}, which could not be followed.`
          : `${codeSpan(file)} loads a file that could not be followed.`,
      ),
      ...[...all]
        .filter(isSecret)
        .sort()
        .map((file) => `${codeSpan(file)} was left out, because it can hold a secret.`),
    ],
  };
}
