import { type FileDiff, parseDiff } from "./core/diff.ts";
import {
  type Family,
  groupFamilies,
  lockfileChanges,
  lockfileOnlyChanges,
} from "./core/lockfile.ts";
import { codeSpan } from "./core/text.ts";
import { ecosystem, parseUpdates, type Update } from "./core/updates.ts";
import type { GitHub, PullRequest } from "./github.ts";

/** What plain code can say about the updates in a pull request. */
export interface Facts {
  ecosystem: string;
  updates: Update[];
  lockfileOnly: Family[];
  /** Whole sentences for the "Could not verify" section. */
  notes: string[];
}

/** Reads the commit message and the diff, and lists what they change. */
export async function gatherFacts(github: GitHub, pull: PullRequest): Promise<Facts> {
  const [commits, diff] = await Promise.all([
    github.commits(pull.number),
    github.diff(pull.number),
  ]);
  // A person can push to Dependabot's branch, and only Dependabot's own message lists the updates.
  const message =
    commits
      .filter(({ author }) => author?.login === "dependabot[bot]" && author.type === "Bot")
      .findLast(({ commit }) => commit.message.includes("\nupdated-dependencies:\n"))?.commit
      .message ?? "";

  const files = parseDiff(diff ?? "");
  const { updates, notes } = parseUpdates({ message, body: pull.body ?? "", files });
  return {
    ecosystem: ecosystem(pull.head.ref),
    updates,
    lockfileOnly: groupFamilies(lockfileOnlyChanges(lockfileChanges(files), updates)),
    notes: [
      ...notes,
      ...(diff === null
        ? [
            "The diff is too large for GitHub to send, so the versions come from the commit message.",
          ]
        : []),
      ...unreadLockfiles(files),
    ],
  };
}

function unreadLockfiles(files: FileDiff[]): string[] {
  const other = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;
  // A key such as `  /name/1.2.3:`. Since version 6, an `@` goes before the version.
  const oldKey = /^[-+ ] {2}\/(?:@[^/\s]+\/)?[^/@\s]+\/\d/;
  return files.flatMap(({ path, hunks }) => {
    const notListed = `The changes in ${codeSpan(path)} are not listed:`;
    if (other.test(path)) {
      return [`${notListed} only pnpm lockfiles are read.`];
    }
    const isOld =
      /(^|\/)pnpm-lock\.yaml$/.test(path) &&
      hunks.some(({ lines }) => lines.some((line) => oldKey.test(line)));
    return isOld ? [`${notListed} its lockfile version is older than 6.`] : [];
  });
}

// Dependabot itself changes from a sentence to a table at five updates.
const LARGE_GROUP = 5;

/** The Markdown sections of the report. A section without content is left out. */
export function updateSections({ ecosystem, updates, lockfileOnly, notes }: Facts): string[] {
  const isRoutine = ({ level, tier }: Update) =>
    updates.length >= LARGE_GROUP && level === "patch" && tier !== "A";
  const routine = updates.filter(isRoutine);
  const listed = updates.filter((update) => !isRoutine(update));

  const table = [
    "| Package | From | To | Level | Type | Tier |",
    "| --- | --- | --- | --- | --- | --- |",
    ...listed.map(({ name, from, to, level, type, tier, security }) => {
      const newVersion = level === "removed" ? "none" : tableCell(to || "unknown");
      const cells = [tableCell(name), tableCell(from || "unknown"), newVersion];
      const kind = security ? `${level}, security fix` : level;
      return `| ${[...cells, kind, types[type] ?? "unknown", tier].join(" | ")} |`;
    }),
  ].join("\n");
  const routineLine = `Routine patch bumps (${routine.length}): ${routine
    .map(({ name, from, to }) => `${codeSpan(name)} ${versions([from], [to])}`)
    .join(", ")}`;
  const lockfileList = lockfileOnly.map(({ label, count, removed, added }) => {
    const packages = count > 1 ? ` (${count} packages)` : "";
    return `- ${codeSpan(label)}${packages}: ${versions(removed, added)}`;
  });

  return [
    ...(updates.length > 0 ? [`### Updates (${ecosystem})`] : []),
    ...(listed.length > 0 ? [table] : []),
    ...(routine.length > 0 ? [routineLine] : []),
    ...(lockfileList.length > 0
      ? ["### Lockfile changes the pull request does not name", lockfileList.join("\n")]
      : []),
    ...(notes.length > 0
      ? ["### Could not verify", notes.map((note) => `- ${note}`).join("\n")]
      : []),
  ];
}

const types: Record<string, string> = {
  "direct:production": "production",
  "direct:development": "development",
  indirect: "indirect",
};

/** A pipe ends a table cell, even inside a code span. */
const tableCell = (text: string) => codeSpan(text).replaceAll("|", "\\|");

function versions(removed: string[], added: string[]): string {
  const [from, to] = [removed, added].map((list) => list.map(codeSpan).join(" and "));
  if (!from || !to) {
    return from ? `removed ${from}` : `added ${to}`;
  }
  return `${from} to ${to}`;
}
