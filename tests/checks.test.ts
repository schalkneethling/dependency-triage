import { describe, expect, test } from "vite-plus/test";
import {
  addMissingRequired,
  checkRunBucket,
  checksDigest,
  dropSuperseded,
  readiness,
  statusBucket,
  toChecks,
  type Bucket,
} from "../src/core/checks.ts";
import { recordedCase } from "./support/recorded.ts";

const checks = (...buckets: Bucket[]) =>
  buckets.map((bucket, index) => ({ name: `check-${index + 1}`, bucket }));

const recorded = (name: Parameters<typeof recordedCase>[0]) => {
  const { checkRuns, statuses } = recordedCase(name);
  return readiness(toChecks(checkRuns, statuses));
};

describe("buckets", () => {
  test.each([
    ["completed", "success", "pass"],
    ["completed", "skipped", "skipping"],
    ["completed", "neutral", "skipping"],
    ["completed", "failure", "fail"],
    ["completed", "timed_out", "fail"],
    ["completed", "action_required", "fail"],
    ["completed", "cancelled", "cancel"],
    ["queued", null, "pending"],
    ["in_progress", null, "pending"],
    ["waiting", null, "pending"],
    ["completed", "a_new_conclusion", "pending"],
    ["completed", "toString", "pending"],
    ["completed", null, "pending"],
    ["in_progress", "success", "pending"],
  ])("a check run with status %s and conclusion %s is %s", (status, conclusion, bucket) => {
    expect(checkRunBucket({ name: "x", status, conclusion, check_suite: null })).toBe(bucket);
  });

  test.each([
    ["success", "pass"],
    ["failure", "fail"],
    ["error", "fail"],
    ["pending", "pending"],
    ["a_new_state", "pending"],
  ])("a commit status with state %s is %s", (state, bucket) => {
    expect(statusBucket({ context: "x", state })).toBe(bucket);
  });
});

describe("readiness of the recorded cases", () => {
  test("failing checks on #1457", () => {
    expect(recorded("failing-checks")).toEqual({ value: "not ready", reason: "7 checks failed" });
  });

  test.each([
    ["unreadable-logs", "not ready"],
    ["passing-checks", "ready"],
    ["pending-checks", "unknown"],
    ["no-checks", "unknown"],
    ["multiple-prs/1458", "ready"],
    ["multiple-prs/1459", "unknown"],
  ] as const)("%s is %s", (name, value) => {
    expect(recorded(name).value).toBe(value);
  });
});

describe("readiness rules", () => {
  test.each([
    [["pass"], "ready", "1 check passed"],
    [["pass", "pass", "skipping"], "ready", "2 checks passed, 1 skipped"],
    [["skipping"], "ready", "1 check skipped"],
    [["fail", "pass"], "not ready", "1 check failed"],
    [["cancel", "pass"], "not ready", "1 check cancelled"],
    [["fail", "fail", "cancel"], "not ready", "2 failed, 1 cancelled"],
    [["fail", "pending"], "not ready", "1 failed, 1 still running"],
    [["cancel", "pending", "pending"], "not ready", "1 cancelled, 2 still running"],
    [["pending", "pass"], "unknown", "waiting for `check-1`"],
    [
      ["pending", "pending", "pending", "pending", "pending"],
      "unknown",
      "waiting for `check-1`, `check-2`, `check-3`, and 2 more",
    ],
    [[], "unknown", "no checks have reported"],
  ] as [Bucket[], string, string][])("%j is %s: %s", (buckets, value, reason) => {
    expect(readiness(checks(...buckets))).toEqual({ value, reason });
  });

  test("a check list that could not be read is unknown", () => {
    expect(readiness(null)).toEqual({ value: "unknown", reason: "checks could not be read" });
  });

  test("a check name cannot break out of the reason", () => {
    const { reason } = readiness([{ name: "a`b\n::error::boom", bucket: "pending" }]);
    expect(reason).toBe("waiting for `a'b ::error::boom`");
  });
});

describe("superseded workflow runs", () => {
  const check = (conclusion: string, suite: number) => ({
    name: "build",
    status: "completed",
    conclusion,
    check_suite: { id: suite },
  });
  const workflowRun = (id: number, workflow_id = 1, event = "pull_request") => ({
    id,
    workflow_id,
    path: ".github/workflows/ci.yml",
    event,
    check_suite_id: id * 10,
    status: "completed",
  });

  test("a cancelled check is dropped when its workflow ran again on the same commit", () => {
    const checkRuns = [check("cancelled", 10), check("success", 20)];
    expect(dropSuperseded(checkRuns, [workflowRun(2), workflowRun(1)])).toEqual([checkRuns[1]]);
  });

  // Each list also holds a passed check of the newer run, so only the named reason keeps the check.
  test.each([
    [
      "only another workflow ran later",
      check("cancelled", 10),
      [workflowRun(1), workflowRun(2, 2)],
    ],
    [
      "it ran later for another event",
      check("cancelled", 10),
      [workflowRun(1), workflowRun(2, 1, "push")],
    ],
    ["the check is from another app", check("cancelled", 99), [workflowRun(1), workflowRun(2)]],
    ["the older run failed", check("failure", 10), [workflowRun(1), workflowRun(2)]],
    ["the workflow runs are unknown", check("cancelled", 10), []],
  ])("a check stays when %s", (_case, older, workflowRuns) => {
    const checkRuns = [older, check("success", 20)];
    expect(dropSuperseded(checkRuns, workflowRuns)).toEqual(checkRuns);
  });

  test("a cancelled check of the newest run stays", () => {
    const checkRuns = [check("success", 10), check("cancelled", 20)];
    expect(dropSuperseded(checkRuns, [workflowRun(1), workflowRun(2)])).toEqual(checkRuns);
  });

  test("a cancelled check stays until the newer run has a check of its own", () => {
    const checkRuns = [check("cancelled", 10)];
    expect(dropSuperseded(checkRuns, [workflowRun(1), workflowRun(2)])).toEqual(checkRuns);
  });
});

describe("required checks", () => {
  test("a required name that has not reported is pending", () => {
    expect(addMissingRequired(checks("pass"), ["check-1", "e2e"])).toEqual([
      { name: "check-1", bucket: "pass" },
      { name: "e2e", bucket: "pending" },
    ]);
  });
});

describe("the digest of check states", () => {
  test("does not depend on the order the API lists checks in", () => {
    const list = checks("pass", "fail", "skipping");
    expect(checksDigest(list.toReversed())).toBe(checksDigest(list));
  });

  test("changes when one check changes state, is added, or the list is unreadable", () => {
    const digests = [
      checks("pass", "fail"),
      checks("pass", "pass"),
      checks("pass", "fail", "pass"),
      [],
      null,
    ].map((list) => checksDigest(list));
    expect(new Set(digests).size).toBe(digests.length);
  });
});

test("a check of a job has the IDs that its address names, and no other check has them", () => {
  const address = "https://github.com/o/r/actions/runs/12/job/34";
  const run = { status: "completed", conclusion: "success", check_suite: null };
  const urls = [address, `${address}?pr=1`, "https://example.com/runs/12", null];
  const checks = toChecks(
    urls.map((html_url, index) => ({ ...run, name: `c${index}`, html_url })),
    [],
  );
  expect(checks.map(({ jobId, runId }) => [jobId, runId])).toEqual([
    [34, 12],
    [undefined, undefined],
    [undefined, undefined],
    [undefined, undefined],
  ]);
});
