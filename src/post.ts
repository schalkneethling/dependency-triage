import type { Readiness } from "./core/checks.ts";
import type { SkipReason } from "./gate.ts";
import type { Comment, GitHub } from "./github.ts";
import { withRetries } from "./http.ts";
import type { Tokens } from "./providers/types.ts";

// The one report that the Action keeps on a pull request. It starts with a marker and a data
// block, both invisible on the page. The data block is the only memory between two runs, so a
// person who deletes the report also resets the count of model reviews for that pull request. A
// notice is a second comment, which answers a request that ended without a report.

const MARKER = "<!-- dependency-review:report -->";
const NOTICE = "<!-- dependency-review:notice -->";
const SCHEMA = 1;
const FORM = /^<!-- dependency-review:report -->\s*<!-- dependency-review:data (.*?) -->\s*/;

/** The review key is the head commit plus the state of every check on it. */
export interface ReviewKey {
  headSha: string;
  checksDigest: string;
}

/** True when the newest report has this review key, and no newer commit made it outdated. */
export function isAlreadyReviewed(comments: Comment[], key: ReviewKey): boolean {
  const data = readData(reportsIn(comments).at(-1));
  return (
    data.schema === SCHEMA &&
    data.headSha === key.headSha &&
    data.checksDigest === key.checksDigest &&
    data.outdated === undefined
  );
}

/** How many reviews of this pull request used a model, from the highest count in its reports. */
export function countModelReviews(comments: Comment[]): number {
  const counts = reportsIn(comments).map((report) => readData(report).modelReviews);
  return Math.max(0, ...counts.filter((count): count is number => Number.isInteger(count)));
}

export function reportBody(
  review: ReviewKey & {
    readiness: Readiness["value"];
    /** The models that took part, and what each one used. */
    engines: string[];
    tokens: Record<string, Tokens>;
    modelReviews: number;
  },
  report: string,
): string {
  const { headSha, checksDigest, readiness, engines, tokens, modelReviews } = review;
  return withData(
    { schema: SCHEMA, headSha, checksDigest, readiness, engines, tokens, modelReviews },
    report,
  );
}

const withData = (data: object, text: string) =>
  `${MARKER}\n<!-- dependency-review:data ${JSON.stringify(data)} -->\n\n${text}`;

/**
 * Updates the newest report, or posts one when there is none. `comments` must have been read just
 * before, because another run can post at any time.
 */
export async function writeReport(
  github: GitHub,
  number: number,
  comments: Comment[],
  render: (modelReviews: number) => string,
): Promise<void> {
  const body = render(countModelReviews(comments));
  const newest = reportsIn(comments).at(-1);
  if (!newest) {
    return github.createComment(number, body);
  }
  if (!(await github.updateComment(newest.id, body))) {
    // The caller looks at the pull request and its comments again before it writes another one.
    throw new Error("someone deleted the comment while it was updated");
  }
}

/**
 * Raises the count of model reviews in the newest report, for a review that used a model and was
 * not posted. Nothing else in the report changes. Without a report, there is no place for the count.
 */
export function recordModelReviews(github: GitHub, number: number, count: number): Promise<void> {
  return withRetries(async () => {
    const comments = await github.comments(number);
    const report = reportsIn(comments).at(-1);
    const body = report?.body ?? "";
    if (report && FORM.test(body) && countModelReviews(comments) < count) {
      const data = { ...readData(report), modelReviews: count };
      await github.updateComment(report.id, withData(data, body.replace(FORM, "")));
    }
  });
}

/**
 * Two runs that both found no report each post one. Every run that ends with a report calls this,
 * so an older one does not stay when the run that posted it was stopped.
 */
export async function deleteOlderReports(github: GitHub, comments: Comment[]): Promise<void> {
  for (const { id } of reportsIn(comments).slice(0, -1)) {
    await github.deleteComment(id);
  }
}

/**
 * Tells the person who asked for a review why there is none, because a run that writes nothing looks
 * like one that failed.
 */
export function writeNotice(github: GitHub, number: number, reason: SkipReason): Promise<void> {
  return withRetries(async () => {
    const comments = await github.comments(number);
    const text = noticeText(reason, reportsIn(comments).at(-1));
    if (text) {
      await deleteNotices(github, comments);
      await github.createComment(number, `${NOTICE}\n${text}`);
    }
  });
}

function noticeText(reason: SkipReason, report?: Comment): string | null {
  switch (reason) {
    case "already-reviewed":
      return report
        ? `**Not reviewed again.** The [report](${report.html_url}) is already about commit ${String(readData(report).headSha).slice(0, 7)}, and no check has another result since then. To get a new report anyway, delete that comment and request the review again. The count for \`maxModelReviews\` then starts again at zero.`
        : "**Not reviewed.** The report was deleted while this run looked at it. To get a new one, request the review again.";
    // With the automatic workflow, the next two start their own review.
    case "head-moved":
      return "**Not reviewed.** A new commit arrived while the review ran. If no report about it follows by itself, request the review again.";
    case "checks-changed":
      return "**Not reviewed.** A check got another result while the review ran. If no report with that result follows by itself, request the review again.";
    case "not-open":
      return "**Not reviewed.** The pull request was already closed.";
    default:
      return null; // A run that somebody requested never ends with the other reasons after the gate.
  }
}

/** Deletes the replies to earlier requests, which a new report or a new reply replaces. */
export async function deleteNotices(github: GitHub, comments: Comment[]): Promise<void> {
  for (const { id } of ownComments(comments, NOTICE)) {
    await github.deleteComment(id);
  }
}

/** Says in the newest report that the checks of a newer commit have started. */
export function markOutdated(github: GitHub, number: number, sha: string): Promise<boolean> {
  return withRetries(async () => {
    const report = reportsIn(await github.comments(number)).at(-1);
    const body = report && outdatedBody(report.body ?? "", sha);
    if (!body) {
      return false;
    }
    // Read last, because the reads and an earlier try can have waited for a rate limit.
    const { head, state } = await github.pullRequest(number);
    return head.sha === sha && state === "open" && github.updateComment(report.id, body);
  });
}

/** Returns null when the report is for this commit, or already says that the commit is checked. */
export function outdatedBody(body: string, sha: string): string | null {
  const data = readData({ body });
  const reviewed = data.headSha;
  if (typeof reviewed !== "string" || !/^[0-9a-f]{40,64}$/.test(reviewed)) {
    return null;
  }
  if (reviewed === sha || data.outdated === sha) {
    return null;
  }
  const commit = reviewed.slice(0, 7);
  const report = body
    .replace(FORM, "")
    .replace(/^outdated: commit \S+ is being checked\r?\nThe review below is for commit \S+\s+/, "")
    .trimEnd();
  return withData(
    { ...data, outdated: sha },
    `outdated: commit ${sha.slice(0, 7)} is being checked\nThe review below is for commit ${commit}.\n\n${report}`,
  );
}

/** The Action's own comments, oldest first, as the API lists them. Anyone can paste a marker. */
const ownComments = (comments: Comment[], marker: string) =>
  comments.filter(
    ({ user, body }) =>
      user?.login === "github-actions[bot]" && user.type === "Bot" && body?.startsWith(marker),
  );
const reportsIn = (comments: Comment[]) => ownComments(comments, MARKER);

function readData(comment?: { body?: string }): Record<string, unknown> {
  try {
    return JSON.parse(FORM.exec(comment?.body ?? "")?.[1] ?? "") ?? {};
  } catch {
    return {};
  }
}
