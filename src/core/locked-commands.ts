import { posix } from "node:path";
import { alwaysHasCommands } from "./known-commands.ts";

/** The package that a project installs, and its commands, or null when the lockfile does not say. */
interface LockedPackage {
  name: string;
  version: string;
  commands: string[] | null;
}

/** Finds what a project installs for a name in its package.json. The folder of the root is `.`. */
export type FindLocked = (folder: string, name: string) => LockedPackage | undefined;

/**
 * Reads a lockfile of npm or pnpm. The lockfiles of Yarn and Bun are not read, so nothing is found in
 * them.
 */
export function readLockfile(path: string, text: string): FindLocked {
  const { packages, find } = path.endsWith("pnpm-lock.yaml")
    ? readPnpm(text)
    : path.endsWith(".json")
      ? readNpm(text)
      : { packages: [], find: () => undefined };
  // Some lockfiles of pnpm have packages with commands and do not say so. A package without commands
  // looks the same, so it counts only when the lockfile is right about the packages that are known.
  const known = packages.filter(({ name }) => alwaysHasCommands(name));
  const isComplete = known.length > 0 && known.every(({ commands }) => commands?.length !== 0);
  return (folder, name) => {
    const found = find(folder, name);
    return found?.commands?.length === 0 && !isComplete ? { ...found, commands: null } : found;
  };
}

// A line such as `  '@scope/name@1.2.3':` or `    version: 1.2.3`.
const YAML_ENTRY = /^( *)(?:'([^']*)'|([^\s'].*?)):(?: (.*))?$/;
const NAME_AND_VERSION = /^((?:@[^@/]+\/)?[^@/]+)@(\d.*)$/;
const PNPM_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];

/**
 * `importers` says which version each project uses, and `packages` has `hasBin: true` for a version
 * with commands. Version 6 has no `importers` when there is only one project. Only a version from a
 * registry is read, because pnpm leaves out `hasBin` for a local folder and for a runtime.
 * https://github.com/pnpm/pnpm/blob/main/pnpm/docs/lockfile-format.md
 */
function readPnpm(text: string) {
  const packages = new Map<string, LockedPackage>();
  const imported = new Map<string, string>();
  const nothing = { packages: [], find: () => undefined };
  let isKnownFormat = false;
  let path: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    // Such as the marker of a merge conflict.
    if (/^\S/.test(line) && !/^(?:[a-zA-Z]+:|---$)/.test(line)) return nothing;
    const [, indent = "", quoted, plain, value = ""] = YAML_ENTRY.exec(line) ?? [];
    const key = quoted ?? plain;
    if (!key) continue;
    path = [...path.slice(0, indent.length / 2), key];
    if (path.length === 1 && key === "lockfileVersion") {
      // Version 13 is an experiment that can still change. 12 is another name for 9.
      isKnownFormat = /^'?(?:6|9|12)\./.test(value);
      if (!isKnownFormat) return nothing;
    } else if (path[0] === "packages" && path.length === 2) {
      const [, name, version] = NAME_AND_VERSION.exec(withoutPeers(key)) ?? [];
      const id = `${name}@${version}`;
      if (name && version && !packages.has(id)) packages.set(id, { name, version, commands: [] });
    } else if (path[0] === "packages" && path.length === 3 && line.trim() === "hasBin: true") {
      const entry = packages.get(withoutPeers(path[1]!));
      if (entry) entry.commands = null;
    } else if (key === "version") {
      const place = path[0] === "importers" ? path.slice(1) : [".", ...path];
      const [folder, section, name] = place;
      if (place.length === 4 && PNPM_SECTIONS.includes(section!)) {
        imported.set(`${folder}\n${name}`, withoutPeers(value.replace(/^'(.*)'$/, "$1")));
      }
    }
  }
  if (!isKnownFormat) return nothing;
  return {
    packages: [...packages.values()],
    find: (folder: string, name: string) => {
      const version = imported.get(`${folder}\n${name}`) ?? "";
      // An alias has the name of the package before the version.
      return packages.get(/^\d/.test(version) ? `${name}@${version}` : version);
    },
  };
}

/** Changes `/name@1.2.3(peer@2.0.0)`, as version 6 writes it, to `name@1.2.3`. */
const withoutPeers = (key: string) => key.replace(/^\//, "").replace(/\(.*$/, "");

/**
 * npm copies the field `bin` of each package since version 2 of its lockfile. The keys are folders,
 * and a project uses the nearest `node_modules` that has the package.
 */
function readNpm(text: string) {
  const entries = new Map(Object.entries(readPackages(text)));
  const packageAt = (path: string): LockedPackage | undefined => {
    const [, alias] = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path) ?? [];
    const { bin, link, name, version } = (entries.get(path) ?? {}) as Record<string, unknown>;
    if (!alias || link || typeof version !== "string") return undefined;
    const realName = typeof name === "string" ? name : alias;
    const commands =
      typeof bin === "string" ? [realName.replace(/^@[^/]+\//, "")] : Object.keys(bin ?? {});
    return { name: realName, version, commands };
  };
  return {
    packages: [...entries.keys()].flatMap((path) => packageAt(path) ?? []),
    find: (folder: string, name: string) => {
      if (!entries.has(folder === "." ? "" : folder)) return undefined;
      for (let from = folder; ; from = posix.dirname(from)) {
        const path = posix.join(from, "node_modules", name);
        if (entries.has(path)) return packageAt(path);
        if (from === ".") return undefined;
      }
    },
  };
}

function readPackages(text: string): object {
  try {
    return JSON.parse(text).packages ?? {};
  } catch {
    return {}; // such as a lockfile with a merge conflict
  }
}
