import type { Check } from "./core/checks.ts";
import { addMissingRequired, dropSuperseded, toChecks } from "./core/checks.ts";
import type { GitHub, PullRequest } from "./github.ts";

// The gate decides whether this run reviews a pull request. The workflow's own filter tests only
// the branch name and the event, which a fork can imitate, so the checks on the author and the
// head repository here are what protect the credentials: code that reads a key or requests a token
// must run after the gate has passed.

export type SkipReason =
  | "unsupported-event"
  | "not-reviewable"
  | "not-open"
  | "stale-event"
  | "checks-pending"
  | "head-moved"
  | "checks-changed"
  | "already-reviewed";

export type Trigger =
  | { kind: "manual"; number: number }
  // A schedule looks at every open pull request, for the ones whose last event never came.
  | { kind: "sweep" }
  // `strict` means the event must be for the head commit of an open pull request. GitHub sends
  // check_run and status events for every commit, so any other commit is not this Action's
  // business. A workflow_run names its pull request, so an older commit there is a stale event.
  // `isStart` means the checks have only started, so there is nothing to review yet. `finished` is
  // the workflow run that ended.
  | {
      kind: "commit";
      sha: string;
      numbers: number[];
      strict: boolean;
      isStart: boolean;
      finished?: number;
    };

interface EventPayload {
  action: string;
  repository: { id: number };
  workflow_run: {
    id: number;
    head_sha: string;
    pull_requests: { number: number; base: { repo: { id: number } } }[];
  };
  check_run: { head_sha: string };
  sha: string;
}

/** Returns null for an event that does not start a review. */
export function readTrigger(event: string, payload: EventPayload, pullRequestInput: string) {
  // When a run is only requested or in progress, most checks do not exist yet, so the ones that do
  // could all have passed.
  const isStart = event === "workflow_run" && ["requested", "in_progress"].includes(payload.action);
  const isRun = event === "workflow_run" || event === "check_run";
  if (isRun && !isStart && payload.action !== "completed") {
    return null;
  }
  switch (event) {
    case "workflow_dispatch":
      if (!/^[1-9]\d*$/.test(pullRequestInput)) {
        throw new Error("A manual run needs the pull-request input: a pull request number.");
      }
      return { kind: "manual", number: Number(pullRequestInput) } satisfies Trigger;
    case "schedule":
      return { kind: "sweep" } satisfies Trigger;
    case "workflow_run":
      return {
        kind: "commit",
        sha: payload.workflow_run.head_sha,
        // In a fork, the list can name a pull request of the upstream repository, whose number
        // means something else here.
        numbers: payload.workflow_run.pull_requests
          .filter((pull) => pull.base.repo.id === payload.repository.id)
          .map((pull) => pull.number),
        strict: false,
        isStart,
        finished: payload.workflow_run.id,
      } satisfies Trigger;
    case "check_run":
      return {
        kind: "commit",
        sha: payload.check_run.head_sha,
        numbers: [],
        strict: true,
        isStart,
      } satisfies Trigger;
    case "status":
      return {
        kind: "commit",
        sha: payload.sha,
        numbers: [],
        strict: true,
        isStart,
      } satisfies Trigger;
    default:
      return null;
  }
}

/** Finds the pull request and says why it is not reviewed, before any check or key is read. */
export async function findPullRequest(
  github: GitHub,
  trigger: Exclude<Trigger, { kind: "sweep" }>,
): Promise<{ skip: SkipReason } | { pull: PullRequest }> {
  let candidates: PullRequest[];
  if (trigger.kind === "manual") {
    candidates = [await github.pullRequest(trigger.number)];
  } else if (trigger.numbers.length > 0) {
    candidates = await Promise.all(trigger.numbers.map((number) => github.pullRequest(number)));
  } else {
    candidates = await github.pullRequestsForCommit(trigger.sha);
  }
  const isCurrent = (pull: PullRequest) =>
    trigger.kind === "manual" || pull.head.sha === trigger.sha;
  if (trigger.kind === "commit" && trigger.strict) {
    candidates = candidates.filter((pull) => pull.state === "open" && isCurrent(pull));
  }

  const fromDependabot = candidates.filter((pull) => isFromDependabot(github, pull));
  const pull = fromDependabot.find(isCurrent) ?? fromDependabot[0];
  if (!pull) {
    return { skip: "not-reviewable" };
  }
  if (pull.state !== "open") {
    return { skip: "not-open" };
  }
  return isCurrent(pull) ? { pull } : { skip: "stale-event" };
}

/** Lists the open pull requests that Dependabot opened, before any check or key is read. */
export async function openPullRequests(github: GitHub): Promise<PullRequest[]> {
  const pulls = await github.openPullRequests();
  return pulls.filter((pull) => isFromDependabot(github, pull));
}

/** True when Dependabot itself opened the pull request, from a branch of this repository. */
function isFromDependabot({ repository }: GitHub, { user, head, base }: PullRequest): boolean {
  return (
    base.repo.full_name === repository &&
    user?.login === "dependabot[bot]" &&
    user.type === "Bot" &&
    head.repo?.full_name === base.repo.full_name
  );
}

/**
 * True when GitHub Actions still works on the commit. The checks alone do not show that: GitHub
 * creates the check of a job only when the jobs that it `needs` have finished, and a run that just
 * started has no check yet. `finished` is a run that is known to have ended, because the list can
 * still show its state from a moment ago.
 */
export async function isStillRunning(github: GitHub, sha: string, finished?: number) {
  const runs = await github.workflowRuns(sha);
  return runs.some((run) => run.status !== "completed" && run.id !== finished);
}

/** Reads every check on the head commit, or null when the list cannot be read. */
export async function readChecks(
  github: GitHub,
  sha: string,
  requiredChecks: string[],
): Promise<{ checks: Check[]; error?: undefined } | { checks: null; error: unknown }> {
  try {
    const [checkRuns, statuses] = await Promise.all([github.checkRuns(sha), github.statuses(sha)]);
    // Only the workflow runs tell a replaced run from one that a person cancelled. When they cannot
    // be read, every cancelled check counts, so the result is too strict rather than too lax.
    const current = checkRuns.some((run) => run.conclusion === "cancelled")
      ? dropSuperseded(checkRuns, await github.workflowRuns(sha).catch(() => []))
      : checkRuns;
    return { checks: addMissingRequired(toChecks(current, statuses), requiredChecks) };
  } catch (error) {
    return { checks: null, error };
  }
}
