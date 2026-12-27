import list from "./known-commands.json" with { type: "json" };
import { compareVersions } from "./semver.ts";

/**
 * The commands of a common package, from all its stable versions up to `checked`. `varies` is there
 * when some of these have no command. `pnpm commands:update` writes the list.
 */
export interface KnownCommands {
  checked: string;
  commands: string[];
  varies?: boolean;
}

const known = new Map<string, KnownCommands>(Object.entries(list));

/** Returns null for a package that is not in the list. */
export const knownCommands = (name: string) => known.get(name) ?? null;

/** Whether the list was made from this version. A newer one, or a prerelease, can have more commands. */
export function isCheckedVersion(version: string, { checked }: KnownCommands): boolean {
  const difference = version.includes("-") ? null : compareVersions(version, checked);
  return difference !== null && difference <= 0;
}

/** Such as typescript. A lockfile that shows it without commands leaves them out. */
export const alwaysHasCommands = (name: string) => known.has(name) && !known.get(name)!.varies;
