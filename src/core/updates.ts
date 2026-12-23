import type { FileDiff } from "./diff.ts";
import { lockfileChanges, projectVersions } from "./lockfile.ts";
import { type Level, lastVersion, semverLevel } from "./semver.ts";
import { codeSpan } from "./text.ts";
import { type Tier, tier } from "./tiers.ts";

// The formats below are Dependabot's own. The sentences are written by `message_builder.rb` in
// https://github.com/dependabot/dependabot-core, and the `updated-dependencies` block is read the
// same way by `update_metadata.ts` in https://github.com/dependabot/fetch-metadata.

export interface Update {
  name: string;
  /** Empty when the old version is not known. */
  from: string;
  /** Empty when the package is removed. */
  to: string;
  level: Level | "removed";
  /** `direct:production`, `direct:development`, or `indirect`, as Dependabot writes it. */
  type: string;
  /** True only when Dependabot's own sentence says so. */
  security: boolean;
  tier: Tier;
}

/** `isRange` is true for a requirement such as `<3`, which is shown as it is written. */
type Versions = { from: string; to: string; isRange?: boolean };

/** An entry of the `updated-dependencies` block. */
interface Entry {
  name: string;
  version: string;
  type: string;
  updateType: string;
}

/**
 * Lists the updates in Dependabot's commit message. When the message and the diff disagree about a
 * new version, the diff decides, and a note says so.
 */
export function parseUpdates({
  message,
  body,
  files,
}: {
  message: string;
  body: string;
  files: FileDiff[];
}): { updates: Update[]; notes: string[] } {
  const entries = parseBlock(message);
  if (entries.length === 0) {
    return { updates: [], notes: ["The commit message has no list of updated dependencies."] };
  }

  const notes = new Set<string>();
  const updates = [...Map.groupBy(entries, ({ name }) => name)].flatMap(
    ([name, listed]): Update[] => {
      const security = hasSecuritySentence(body, name, entries.length === 1);
      if (listed.every(({ version }) => !version) && isRemoved(message, name)) {
        const { type } = listed[0]!;
        const locked = lockfileChanges(files).find((change) => change.name === name)?.removed ?? [];
        const from = locked.length === 1 ? locked[0]! : "";
        const level = "removed";
        return [
          { name, from, to: "", level, type, security, tier: tier({ type, level, security }) },
        ];
      }
      const pairs = matchVersions(listed, describedVersions(message, name, entries.length === 1));
      const targets = new Set(pairs.map(({ entry, told }) => told?.to || entry.version));
      return pairs.map(({ entry, told }) => {
        const added = versionsAddedByDiff(files, name, {
          from: told?.from ?? "",
          to: told?.to || entry.version,
        });
        const { to, note } = told?.isRange
          ? { to: told.to }
          : decideNewVersion(entry, told?.to, added, targets.size === 1);
        if (note) {
          notes.add(note);
        }
        const from = told?.from ?? "";
        const { type } = entry;
        const compared = told?.isRange
          ? semverLevel(lastVersion(from), lastVersion(to))
          : semverLevel(from, to);
        const level = compared === "unknown" ? statedLevel(entry.updateType) : compared;
        return { name, from, to, level, type, security, tier: tier({ type, level, security }) };
      });
    },
  );
  // Dependabot repeats an update for each folder that it changes.
  const unique = new Map(updates.map((update) => [JSON.stringify(update), update]));
  return { updates: [...unique.values()], notes: [...notes] };
}

/** Reads the package ecosystem from Dependabot's branch name. */
export function ecosystem(branch: string): string {
  const name =
    /^dependabot([/_-])(npm_and_yarn|github_actions|[a-z]+)\1/.exec(branch)?.[2] ??
    /^[^/]+\/([a-z_]+)\/./.exec(branch)?.[1] ??
    "unknown";
  return { npm_and_yarn: "npm", github_actions: "github-actions" }[name] ?? name;
}

/** Reads the `updated-dependencies` block, a list of flat entries in YAML. */
function parseBlock(message: string): Entry[] {
  const block = /^---\nupdated-dependencies:\n([\s\S]*?)\n\.\.\.$/m.exec(message)?.[1] ?? "";
  const entries: Record<string, string>[] = [];
  for (const line of block.split("\n")) {
    const [, dash, key, value] = /^(- | {2})([a-z-]+): (.*)$/.exec(line) ?? [];
    if (dash === "- ") {
      entries.push({});
    }
    const entry = entries.at(-1);
    if (entry && key && value) {
      entry[key] = value.replace(/^(["'])(.*)\1$/, "$2");
    }
  }
  return entries.map((entry) => ({
    name: entry["dependency-name"] ?? "",
    version: clean(entry["dependency-version"] ?? ""),
    type: entry["dependency-type"] ?? "",
    updateType: entry["update-type"] ?? "",
  }));
}

/**
 * Reads the versions of one package from the sentences: `Updates` in a message with several
 * updates, and otherwise `Bumps`, or the title of a change to a version range.
 */
function describedVersions(message: string, name: string, single: boolean): Versions[] {
  const updates = [...message.matchAll(/^Updates `(\S+)` (?:from (\S+) )?to (\S+)$/gm)]
    .filter((match) => match[1] === name)
    .map((match) => ({ from: clean(match[2] ?? ""), to: clean(match[3]!) }));
  if (updates.length > 0 || !single) {
    return updates;
  }
  const match = /^Bumps .*?(?: from (\S+))? to (\S+?)\.(?: .*)?$/m.exec(message);
  return match ? [{ from: clean(match[1] ?? ""), to: clean(match[2]!) }] : requirement(message);
}

/** Reads the title `Update x requirement from <2 to <3 in /folder`. */
function requirement(message: string): Versions[] {
  const title = message.slice(0, message.indexOf("\n"));
  const word = " requirement ";
  const start = title.lastIndexOf(word);
  if (start === -1) {
    return [];
  }
  const [range = ""] = title.slice(start + word.length).split(" in /");
  const [from, to] = range.startsWith("from ")
    ? range.slice("from ".length).split(" to ")
    : ["", range.replace(/^to /, "")];
  return from !== undefined && to ? [{ from, to, isRange: true }] : [];
}

const isRemoved = (message: string, name: string) =>
  message.split("\n").includes(`Removes \`${name}\``);

/**
 * Pairs the block's entries for one package with its sentences. A pull request for several folders
 * repeats both, in different orders and numbers, so equal versions are paired first and the rest in
 * order.
 */
function matchVersions(listed: Entry[], told: Versions[]): { entry: Entry; told?: Versions }[] {
  const left = [...new Map(told.map((versions) => [JSON.stringify(versions), versions])).values()];
  const pairs: { entry: Entry; told?: Versions }[] = [];
  const unmatched: Entry[] = [];
  const unique = new Map(listed.map((entry) => [JSON.stringify(entry), entry])).values();
  const isTold = ({ version }: Entry, { to }: Versions) =>
    to === version || isShortHashOf(to, version);
  for (const entry of unique) {
    const same = left.filter((versions) => isTold(entry, versions));
    pairs.push(...same.map((versions) => ({ entry, told: versions })));
    if (same.length === 0) {
      unmatched.push(entry);
    }
  }
  const rest = left.filter((versions) => !pairs.some((pair) => pair.told === versions));
  pairs.push(...unmatched.map((entry, index) => ({ entry, told: rest[index] })));
  return pairs;
}

/** Leaves out the backticks around a commit hash and the `v` before a number. */
const clean = (version: string) => version.replaceAll("`", "").replace(/^v(?=\d)/, "");

function decideNewVersion(
  { name, version: listed }: Entry,
  told: string | undefined,
  added: Set<string>,
  onlyTarget: boolean,
): { to: string; note?: string } {
  const agree = !told || !listed || told === listed || isShortHashOf(told, listed);
  const stated = told || listed;
  const [inDiff, ...others] = [...added];
  // A manifest can hold less than the full version: `^26` and `# v26` both agree with `26.6.12`.
  const confirms = (version: string) =>
    added.has(version) || [...added].some((part) => version.startsWith(`${part}.`));
  if (agree) {
    // When the message names several new versions, the diff can show another one of them.
    if (!inDiff || confirms(stated) || !onlyTarget) {
      return { to: stated };
    }
    return {
      to: others.length === 0 ? inDiff : stated,
      note: `The commit message lists ${codeSpan(name)} as ${codeSpan(stated)}, but the diff sets ${[...added].map(codeSpan).join(" and ")}.`,
    };
  }
  if (added.has(listed) && !added.has(told)) {
    return {
      to: listed,
      note: `The commit message describes ${codeSpan(name)} as ${codeSpan(told)}, but the diff sets ${codeSpan(listed)}.`,
    };
  }
  if (added.has(told)) {
    return {
      to: told,
      note: `The commit message lists ${codeSpan(name)} as ${codeSpan(listed)}, but the diff sets ${codeSpan(told)}.`,
    };
  }
  if (inDiff && others.length === 0 && onlyTarget && !confirms(told) && !confirms(listed)) {
    return {
      to: inDiff,
      note: `The commit message gives ${codeSpan(name)} as ${codeSpan(listed)} and ${codeSpan(told)}, but the diff sets ${codeSpan(inDiff)}.`,
    };
  }
  // Dependabot can leave an old version in the block when it updates the pull request.
  return {
    to: told,
    note: `The commit message gives two new versions of ${codeSpan(name)}, ${codeSpan(listed)} and ${codeSpan(told)}. The second one is shown, and the diff does not confirm it.`,
  };
}

const isShortHashOf = (short: string, hash: string) =>
  /^[0-9a-f]{40,}$/i.test(hash) && short.length >= 7 && hash.startsWith(short);

/**
 * The lockfile holds the version that is installed, so it goes before the manifests. The projects'
 * own entries in it say most, because another copy of the package can be there for some other
 * dependency. An indirect dependency has no such entry. For it, a version with another major number
 * than the message gives is taken for another copy, unless the only version that the lockfile
 * removes is the old one.
 */
function versionsAddedByDiff(files: FileDiff[], name: string, { from, to }: Versions): Set<string> {
  const direct = projectVersions(files, name);
  if (direct.size > 0) {
    return direct;
  }
  const { removed: replaced = [], added: installed = [] } =
    lockfileChanges(files).find((change) => change.name === name) ?? {};
  const replacesOld = replaced.length === 1 && replaced[0] === from;
  const locked = installed.filter((version) => replacesOld || semverLevel(to, version) !== "major");
  if (locked.length > 0) {
    return new Set(locked);
  }
  const removed = new Set<string>();
  const added = new Set<string>();
  for (const { path, hunks } of files) {
    const read = /(^|\/)package\.json$/.test(path)
      ? manifestVersion
      : /\.ya?ml$/.test(path)
        ? actionVersion
        : undefined;
    for (const line of read ? hunks.flatMap(({ lines }) => lines) : []) {
      const version = /^[-+]/.test(line) && read?.(line.slice(1), name);
      if (version) {
        (line.startsWith("-") ? removed : added).add(version);
      }
    }
  }
  // A version on both sides is a comment or an entry that did not change with the update.
  return added.difference(removed);
}

/** Reads `"name": "^1.2.3"`. A range that is not based on one version is left out. */
function manifestVersion(line: string, name: string): string | undefined {
  const [, key, version] = /^\s*"([^"]+)":\s*"[~^=]?v?(\d[^\s|"]*)",?$/.exec(line) ?? [];
  return key === name ? version : undefined;
}

/**
 * Reads `uses: owner/repo/path@<ref> # v1.2.3` when it names the action or a path in it. A step can
 * also be written as `{ uses: owner/repo@<ref> }`.
 */
export function readUses(line: string, name: string): { ref: string; comment: string } | undefined {
  const mark = /\s#/.exec(line)?.index ?? line.length;
  const step = line.slice(0, mark).replace(/^\s*(?:-\s+)?/, "");
  // In braces, a quoted value can hold a comma, or even text that looks like a use.
  const entries = step.startsWith("{")
    ? (step.match(/(?:"[^"]*"|'[^']*'|[^{},"'])+/g) ?? [])
    : [step];
  for (const entry of entries) {
    const [, action, ref] = /^\s*uses:\s*["']?([^\s"'@]+)@([^\s"'#]+)["']?\s*$/.exec(entry) ?? [];
    // GitHub does not tell upper case from lower case in the name of a repository.
    if (ref && `${action}/`.toLowerCase().startsWith(`${name}/`.toLowerCase())) {
      return { ref, comment: line.slice(mark + 2).trim() };
    }
  }
  return undefined;
}

/** A pinned commit has its version in the comment. */
function actionVersion(line: string, name: string): string | undefined {
  const uses = readUses(line, name);
  if (!uses) {
    return undefined;
  }
  return versionInComment(uses.comment) ?? versionOfRef(uses.ref);
}

/**
 * The version that a step runs. A comment counts only next to a pinned commit, because next to a tag
 * it can be about something else, as in `@v3 # 4.0 is needed`.
 */
export function versionInUse({ ref, comment }: { ref: string; comment: string }) {
  return isHash(ref) ? versionInComment(comment) : versionOfRef(ref);
}

const isHash = (ref: string) => /^[0-9a-f]{40,}$/i.test(ref);
const versionInComment = (comment: string) => /^(?:tag=)?v?(\d\S*)/.exec(comment)?.[1];
const versionOfRef = (ref: string) => (isHash(ref) ? undefined : /^v?(\d\S*)$/.exec(ref)?.[1]);

/**
 * Dependabot ends its own sentence with this flag. The rest of the body is release-note text, so
 * only lines in the exact form count. A copy in that text could only raise the tier.
 */
function hasSecuritySentence(body: string, name: string, single: boolean): boolean {
  return body.split("\n").some((line, index, lines) => {
    if (!/\*\*This update includes (?:a security fix|security fixes)\.\*\*$/.test(line.trimEnd())) {
      return false;
    }
    return (
      line.startsWith(`Updates \`${name}\` `) ||
      (single && line.startsWith("Bumps ")) ||
      // For a removed package, the flag is on a line of its own.
      (line.startsWith(" **") && lines[index - 1]?.trimEnd() === `Removes \`${name}\``)
    );
  });
}

function statedLevel(updateType = ""): Level {
  const level = /^version-update:semver-(major|minor|patch)$/.exec(updateType)?.[1];
  return (level as Level | undefined) ?? "unknown";
}
