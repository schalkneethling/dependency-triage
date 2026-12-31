import type { Check } from "./core/checks.ts";
import { type FileDiff, parseDiff } from "./core/diff.ts";
import { type LockfileChange, lockfileChanges, lockfileOnlyChanges } from "./core/lockfile.ts";
import { type Excerpt, logExcerpt } from "./core/log-excerpt.ts";
import type { Release } from "./core/release-notes.ts";
import { codeSpan } from "./core/text.ts";
import { ecosystem, parseUpdates, type Update } from "./core/updates.ts";
import type { Commit, GitHub, PullRequest } from "./github.ts";
import { gatherReleaseNotes } from "./notes.ts";
import { markOtherPackages } from "./other-packages.ts";
import { mergeShared, type SharedBy } from "./shared-notes.ts";
import { gatherUse, type Use } from "./use.ts";

/** What plain code can say about the updates in a pull request. */
export interface Facts {
  ecosystem: string;
  updates: Update[];
  lockfileOnly: LockfileChange[];
  releases: Release[];
  /** The address of the repository of each package. */
  sources: Map<string, string>;
  use: Use;
  /** The packages without releases and use of their own, because another one stands for them. */
  sharedBy: SharedBy;
  /** Whole sentences about gaps that every reader must know, because the review misses a change. */
  warnings: string[];
  /** Whole sentences for the "Could not verify" section. */
  notes: string[];
  /** The same, for gaps that every pull request of the project has. */
  limits: string[];
}

/**
 * Reads the commit message and the diff, lists what they change, and adds the release notes and
 * where the checkout at `root` uses the packages.
 */
export async function gatherFacts(github: GitHub, pull: PullRequest, root: string): Promise<Facts> {
  const [commits, diff] = await Promise.all([
    github.commits(pull.number),
    github.diff(pull.number),
  ]);
  // A person can push to Dependabot's branch, and only Dependabot's own message lists the updates.
  const message =
    commits
      .filter(isByDependabot)
      .findLast(({ commit }) => commit.message.includes("\nupdated-dependencies:\n"))?.commit
      .message ?? "";

  const files = parseDiff(diff ?? "");
  const body = pull.body ?? "";
  const { updates, notes } = parseUpdates({ message, body, files });
  const project = { root, ecosystem: ecosystem(pull.head.ref), updates };
  const read = await gatherReleaseNotes({ github, ...project, message, body });
  const releases = await markOtherPackages({ github, root, files, message, ...read });
  const { notes: useNotes, limits, ...use } = gatherUse({ ...project, files });
  return {
    ecosystem: project.ecosystem,
    updates,
    lockfileOnly: lockfileOnlyChanges(lockfileChanges(files), updates),
    ...mergeShared({ updates, releases, sources: read.sources, use }),
    sources: read.sources,
    limits,
    warnings: foreignCommits(commits),
    notes: [
      ...notes,
      ...(diff === null
        ? [
            "The diff is too large for GitHub to send, so the versions come from the commit message.",
          ]
        : []),
      ...unreadLockfiles(files),
      ...read.notes,
      ...useNotes,
    ],
  };
}

export const UNVERIFIED =
  "A commit names Dependabot as its author, but GitHub could not verify its signature.";

const isByDependabot = ({ author }: Commit) =>
  author?.login === "dependabot[bot]" && author.type === "Bot";

/**
 * The author of a commit comes from an email address that anyone can write in it. GitHub signs the
 * commits that Dependabot makes, and a person cannot do that in its name.
 */
function foreignCommits(commits: Commit[]): string[] {
  const own = commits.filter(isByDependabot);
  return [
    ...(own.length < commits.length
      ? ["The pull request contains commits not authored by Dependabot."]
      : []),
    ...(own.some(({ commit }) => commit.verification?.verified === false) ? [UNVERIFIED] : []),
  ];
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

const MAX_LOGS = 10;

/** What the log of a failed check shows, or why it shows nothing. */
export type FailureLog =
  | { check: Check; excerpt: Excerpt; isCut: boolean; problem?: undefined }
  | { check: Check; excerpt?: undefined; problem: string };

/** The logs that were read. Those that differ only in dates and times are in one group. */
export const groupLogs = (logs: FailureLog[]) => [
  ...Map.groupBy(
    logs.filter((log) => log.excerpt !== undefined),
    ({ excerpt }) => excerpt.identity,
  ).values(),
];

/** Reads the logs of the failed checks. A log that cannot be read does not stop the review. */
export async function gatherLogs(github: GitHub, checks: Check[]): Promise<FailureLog[]> {
  const failed = checks.filter(({ bucket }) => bucket === "fail");
  const read = new Set(failed.filter(({ jobId }) => jobId !== undefined).slice(0, MAX_LOGS));
  return Promise.all(
    failed.map(async (check): Promise<FailureLog> => {
      if (check.jobId === undefined) {
        const problem = "Its log was not read, because it is not a GitHub Actions job.";
        return { check, problem };
      }
      if (!read.has(check)) {
        return { check, problem: `Its log was not read, because only the first ${MAX_LOGS} are.` };
      }
      try {
        const { body, isCut } = await github.jobLog(check.jobId);
        const excerpt = logExcerpt(body);
        if (excerpt) {
          return { check, excerpt, isCut };
        }
        const problem = isCut
          ? "Its log is too long to read in full, and the end of it shows no error."
          : "Its log shows no error.";
        return { check, problem };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { check, problem: `Its log could not be read: ${codeSpan(reason)}.` };
      }
    }),
  );
}
