import type { Check } from "./core/checks.ts";
import { type FileDiff, parseDiff } from "./core/diff.ts";
import { type LockfileChange, lockfileChanges, lockfileOnlyChanges } from "./core/lockfile.ts";
import { type Excerpt, logExcerpt } from "./core/log-excerpt.ts";
import { codeSpan } from "./core/text.ts";
import { ecosystem, parseUpdates, type Update } from "./core/updates.ts";
import type { GitHub, PullRequest } from "./github.ts";

/** What plain code can say about the updates in a pull request. */
export interface Facts {
  ecosystem: string;
  updates: Update[];
  lockfileOnly: LockfileChange[];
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
    lockfileOnly: lockfileOnlyChanges(lockfileChanges(files), updates),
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

const MAX_LOGS = 10;

/** What the log of a failed check shows, or why it shows nothing. */
export type FailureLog =
  | { check: Check; excerpt: Excerpt; isCut: boolean; problem?: undefined }
  | { check: Check; excerpt?: undefined; problem: string };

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
