import { createHash } from "node:crypto";
import { codeSpan } from "./text.ts";

// Merge readiness, computed from the checks alone. The tables are in decision 4 of
// docs/adr/0001-setup-and-design.md. No model output reaches this file.

export type Bucket = "pass" | "skipping" | "fail" | "cancel" | "pending";

export interface Check {
  name: string;
  bucket: Bucket;
  /** The page of the check. An app or a token with write access chose it. */
  url?: string | null;
  /** Set for a job of GitHub Actions, whose log can be read. */
  jobId?: number;
  /** The workflow run of that job. */
  runId?: number;
}

/** The fields read from an entry of `check_runs[]` in the REST API. */
export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  check_suite: { id: number } | null;
  html_url?: string | null;
  details_url?: string | null;
}

/** The fields read from an entry of `workflow_runs[]` in the REST API. */
export interface WorkflowRun {
  id: number;
  workflow_id: number;
  /** The path of the workflow file. */
  path: string;
  event: string;
  check_suite_id: number;
  status: string | null;
}

/** The fields read from an entry of `statuses[]` in the REST API. */
export interface CommitStatus {
  context: string;
  state: string;
  target_url?: string | null;
}

const conclusionBuckets = new Map<string | null, Bucket>([
  ["success", "pass"],
  ["skipped", "skipping"],
  ["neutral", "skipping"],
  ["failure", "fail"],
  ["timed_out", "fail"],
  ["action_required", "fail"],
  ["cancelled", "cancel"],
]);

const stateBuckets = new Map<string, Bucket>([
  ["success", "pass"],
  ["failure", "fail"],
  ["error", "fail"],
  ["pending", "pending"],
]);

// A value this file does not know is pending, never pass, so a new GitHub value can delay a
// review but cannot make a pull request look ready.
export function checkRunBucket(run: CheckRun): Bucket {
  return (run.status === "completed" && conclusionBuckets.get(run.conclusion)) || "pending";
}

export function statusBucket(status: CommitStatus): Bucket {
  return stateBuckets.get(status.state) ?? "pending";
}

/**
 * Leaves out the checks of a cancelled workflow run when the same workflow ran again for the same
 * event on the same commit. That happens when Dependabot opens a pull request and labels it: both
 * events start each workflow, and `cancel-in-progress` cancels the first run. A cancelled check
 * whose workflow did not run again stays, because nothing replaced it. So does one whose newer run
 * has no check in the list yet, because nothing is known about that run.
 */
export function dropSuperseded(checkRuns: CheckRun[], workflowRuns: WorkflowRun[]): CheckRun[] {
  const suites = new Set(checkRuns.map((run) => run.check_suite?.id));
  const superseded = new Set(
    workflowRuns
      .filter((run) =>
        workflowRuns.some(
          (other) =>
            other.workflow_id === run.workflow_id &&
            other.event === run.event &&
            other.id > run.id &&
            suites.has(other.check_suite_id),
        ),
      )
      .map((run) => run.check_suite_id),
  );
  return checkRuns.filter(
    (run) => run.conclusion !== "cancelled" || !superseded.has(run.check_suite?.id ?? 0),
  );
}

export function toChecks(checkRuns: CheckRun[], statuses: CommitStatus[]): Check[] {
  return [
    ...checkRuns.map((run) => ({
      name: run.name,
      bucket: checkRunBucket(run),
      url: run.details_url || run.html_url,
      ...jobOf(run),
    })),
    ...statuses.map((status) => ({
      name: status.context,
      bucket: statusBucket(status),
      url: status.target_url,
    })),
  ];
}

/** GitHub itself writes `html_url`, and only a job of GitHub Actions has an address of this form. */
function jobOf({ html_url }: CheckRun): Pick<Check, "jobId" | "runId"> {
  const [, run, job] = /\/actions\/runs\/(\d+)\/job\/(\d+)$/.exec(html_url ?? "") ?? [];
  return run && job ? { jobId: Number(job), runId: Number(run) } : {};
}

/** Adds each required name that no check has reported yet, as a pending check. */
export function addMissingRequired(checks: Check[], requiredChecks: string[]): Check[] {
  const reported = new Set(checks.map((check) => check.name));
  const missing = requiredChecks.filter((name) => !reported.has(name));
  return [...checks, ...missing.map((name) => ({ name, bucket: "pending" as const }))];
}

/** `null` stands for a check list that could not be read. */
export function readiness(checks: Check[] | null) {
  if (checks === null) {
    return { value: "unknown", reason: "checks could not be read" } as const;
  }
  if (checks.length === 0) {
    return { value: "unknown", reason: "no checks have reported" } as const;
  }

  const count = (bucket: Bucket) => checks.filter((check) => check.bucket === bucket).length;
  // A failure is already a fact, and a check that is still running cannot undo it, so this comes
  // before the pending rule. A cancelled check counts as failed.
  if (count("fail") + count("cancel") > 0) {
    const reason = countList([
      [count("fail"), "failed"],
      [count("cancel"), "cancelled"],
      [count("pending"), "still running"],
    ]);
    return { value: "not ready", reason } as const;
  }

  const pending = checks.filter((check) => check.bucket === "pending");
  if (pending.length > 0) {
    return { value: "unknown", reason: `waiting for ${nameList(pending)}` } as const;
  }

  const passed = count("pass");
  const skipped = count("skipping");
  const reason =
    passed > 0 && skipped > 0
      ? `${checksText(passed)} passed, ${skipped} skipped`
      : countList([
          [passed, "passed"],
          [skipped, "skipped"],
        ]);
  return { value: "ready", reason } as const;
}

export type Readiness = ReturnType<typeof readiness>;

/**
 * Identifies the state of every check, so a review can tell whether anything changed since the
 * last one. It does not depend on the order in which the API lists the checks.
 */
export function checksDigest(checks: Check[] | null): string {
  const states = checks?.map((check) => JSON.stringify([check.name, check.bucket])).toSorted();
  return createHash("sha256")
    .update(JSON.stringify(states ?? null))
    .digest("hex")
    .slice(0, 16);
}

const checksText = (count: number) => `${count} ${count === 1 ? "check" : "checks"}`;

/** "7 checks failed" for one kind, or "1 failed, 1 still running" for several. */
function countList(counts: [number, string][]): string {
  const present = counts.filter(([count]) => count > 0);
  return present.length === 1
    ? `${checksText(present[0][0])} ${present[0][1]}`
    : present.map(([count, word]) => `${count} ${word}`).join(", ");
}

/** Names the first three checks, and counts the rest. */
function nameList(checks: Check[]): string {
  const names = checks.slice(0, 3).map((check) => codeSpan(check.name));
  const rest = checks.length - names.length;
  return rest > 0 ? `${names.join(", ")}, and ${rest} more` : names.join(", ");
}
