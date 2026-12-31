import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { checksDigest, toChecks } from "../src/core/checks.ts";
import { MAX_LENGTH } from "../src/core/report.ts";
import { outdatedBody, reportBody } from "../src/post.ts";
import { recordedCase } from "./support/recorded.ts";
import { Reply, REPO, runAction } from "./support/run.ts";

const passing = recordedCase("passing-checks");
const SHA = passing.pull.head.sha;
const OLD_SHA = `c3e07ef${"0".repeat(33)}`;
const NEW_SHA = `9ab41d2${"0".repeat(33)}`;
const DIGEST = checksDigest(toChecks(passing.checkRuns, passing.statuses));
const MARKER = "<!-- dependency-review:report -->";
const COMMENTS = "/issues/1457/comments";
const LIST = `${COMMENTS}?per_page=100`;

const bot = { login: "github-actions[bot]", type: "Bot" };
const report = (id: number, data: object = {}, user: object | null = bot) => ({
  id,
  user,
  body: `${MARKER}\n<!-- dependency-review:data ${JSON.stringify({
    schema: 1,
    headSha: OLD_SHA,
    checksDigest: DIGEST,
    modelReviews: 0,
    ...data,
  })} -->\n\n### Look further? No\n\n_This review is advisory._`,
});

const routes = (extra: Record<string, unknown> = {}) => ({
  "/pulls/1457": passing.pull,
  [`/commits/${SHA}/check-runs?per_page=100`]: { check_runs: passing.checkRuns },
  [`/commits/${SHA}/status?per_page=100`]: { statuses: passing.statuses },
  "/pulls/1457/commits?per_page=100": passing.commits,
  "/pulls/1457 as a diff": new Reply({ raw: passing.diff }),
  [LIST]: [],
  ...extra,
});

const workflowRun = (action: string, head_sha = SHA) => ({
  event: "workflow_run",
  payload: {
    action,
    repository: { id: 1 },
    workflow_run: { head_sha, pull_requests: [{ number: 1457, base: { repo: { id: 1 } } }] },
  },
});
const completed = workflowRun("completed");
const reviewWith = (extra?: Record<string, unknown>, inputs?: Record<string, string>) =>
  runAction({ ...completed, routes: routes(extra), inputs });
/** Without a model, a review that is not posted writes nothing. */
const NO_MODEL = { "subq-api-key": "" };

type Result = Awaited<ReturnType<typeof runAction>>;
const requestsOf = ({ writes }: Result) => writes.map(({ request }) => request);
const dataOf = (body: string) =>
  JSON.parse(/<!-- dependency-review:data (.*?) -->/.exec(body)?.[1] ?? "null");

/** Lets the time pass that a request waits before it is sent again. */
async function afterWaiting(running: Promise<Result>): Promise<Result> {
  let isDone = false;
  const done = running.finally(() => (isDone = true));
  while (!isDone) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return done;
}

/** A route that gives each answer once, and then repeats the last one. */
const inTurn = (...values: unknown[]) => {
  let calls = 0;
  return () => values[Math.min(calls++, values.length - 1)];
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("one comment for each pull request", () => {
  test("the first review posts a comment with the marker, the data, and the report", async () => {
    const result = await reviewWith();
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    const { body } = result.writes[0]!;
    expect(body.startsWith(`${MARKER}\n<!-- dependency-review:data {`)).toBe(true);
    expect(dataOf(body)).toEqual({
      schema: 1,
      headSha: SHA,
      checksDigest: DIGEST,
      readiness: "ready",
      engines: ["subq-snap-1.3"],
      tokens: { "subq-snap-1.3": { input: 1100, output: 0 } },
      modelReviews: 1,
    });
    // The comment has the result, and the job summary has the release notes behind it.
    expect(body).toContain("#### Checks\n\nPassed: 10\n\n#### Updates");
    expect(body).not.toContain("Lockfile changes");
    expect(result.summary).toContain("#### Lockfile changes");
    expect(result.outputs).toEqual({ readiness: "ready", reviewed: "true", "skipped-reason": "" });
  });

  test("a review that was posted is recognized by the next run", async () => {
    const { body } = (await reviewWith()).writes[0]!;
    const result = await reviewWith({ [LIST]: [{ id: 5, user: bot, body }] });
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
    expect(result.writes).toEqual([]);
    expect(result.requests).not.toContain(`/repos/${REPO}/pulls/1457/commits?per_page=100`);
  });

  test.each([
    ["another commit", {}],
    ["other check states", { headSha: SHA, checksDigest: "0123456789abcdef" }],
    ["an older schema", { headSha: SHA, schema: 0 }],
    ["the same commit, but marked as outdated since", { headSha: SHA, outdated: NEW_SHA }],
  ])("a report for %s is updated, and none is posted", async (_case, data) => {
    const result = await reviewWith({ [LIST]: [report(5, data)] });
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
    expect(dataOf(result.writes[0]!.body)).toMatchObject({ headSha: SHA, checksDigest: DIGEST });
    expect(result.writes[0]!.body).not.toContain("outdated");
  });

  test.each([
    ["a person", { login: "octocat", type: "User" }],
    ["a person named like the bot", { login: "github-actions[bot]", type: "User" }],
    ["another bot", { login: "dependabot[bot]", type: "Bot" }],
    ["a deleted account", null],
  ])("a comment with the marker by %s is left alone", async (_case, user) => {
    const result = await reviewWith({ [LIST]: [report(5, {}, user)] });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
  });

  test("a comment by the bot that only quotes the marker is left alone", async () => {
    const quoted = { ...report(5), body: `> ${report(5).body}` };
    const result = await reviewWith({ [LIST]: [quoted] });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
  });
});

describe("runs at the same time", () => {
  test("a report that another run posted meanwhile is updated", async () => {
    const result = await reviewWith({ [LIST]: inTurn([], [report(5)]) });
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
  });

  test("a report for the same review key that appeared meanwhile is kept", async () => {
    const result = await reviewWith(
      { [LIST]: inTurn([], [report(5, { headSha: SHA })]) },
      NO_MODEL,
    );
    expect(result.writes).toEqual([]);
    expect(result.outputs).toEqual({
      readiness: "",
      reviewed: "false",
      "skipped-reason": "already-reviewed",
    });
    expect(result.exitCode).toBe(0);
  });

  test("of two reports posted at the same moment, the older is deleted", async () => {
    const result = await reviewWith({ [LIST]: inTurn([], [], [report(5)]) });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`, "DELETE /issues/comments/5"]);
  });

  test("a newer report of another run stays, and this run's older one is deleted", async () => {
    // The fake API gives the comment of this run the ID 9000.
    const result = await reviewWith({ [LIST]: inTurn([], [], [report(9500)]) });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`, "DELETE /issues/comments/9000"]);
  });

  test("the newest of three reports is updated, and the others are deleted", async () => {
    const comments = [report(5), report(6), report(7, {}, null), report(8)];
    const result = await reviewWith({ [LIST]: comments });
    expect(requestsOf(result)).toEqual([
      "PATCH /issues/comments/8",
      "DELETE /issues/comments/5",
      "DELETE /issues/comments/6",
    ]);
  });

  test("an older report is also deleted when the newest one has the review key", async () => {
    const comments = [report(5), report(6, { headSha: SHA })];
    const result = await reviewWith({ [LIST]: comments });
    expect(requestsOf(result)).toEqual(["DELETE /issues/comments/5"]);
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
  });

  test("a report that is already deleted is not an error", async () => {
    const result = await reviewWith({
      [LIST]: [report(5), report(6)],
      "DELETE /issues/comments/5": new Reply({ status: 404 }),
    });
    expect(result.exitCode).toBe(0);
  });

  test("a report that disappears before the update is posted again, and the count starts at zero", async () => {
    const result = await afterWaiting(
      reviewWith({
        [LIST]: inTurn([report(5, { modelReviews: 3 })], [report(5, { modelReviews: 3 })], []),
        "PATCH /issues/comments/5": new Reply({ status: 404 }),
      }),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5", `POST ${COMMENTS}`]);
    expect(dataOf(result.writes[1]!.body).modelReviews).toBe(1);
    expect(result.exitCode).toBe(0);
  });

  test("when the newest report disappears, the one before it is updated", async () => {
    const result = await afterWaiting(
      reviewWith({
        [LIST]: inTurn([report(5), report(6)], [report(5), report(6)], [report(5)]),
        "PATCH /issues/comments/6": new Reply({ status: 404 }),
      }),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/6", "PATCH /issues/comments/5"]);
  });

  test("a report that disappears together with a push is not posted again", async () => {
    let sha = SHA;
    const result = await afterWaiting(
      reviewWith(
        {
          "/pulls/1457": () => ({ ...passing.pull, head: { ...passing.pull.head, sha } }),
          [LIST]: [report(5)],
          "PATCH /issues/comments/5": () => {
            sha = NEW_SHA;
            return new Reply({ status: 404 });
          },
        },
        NO_MODEL,
      ),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
    expect(result.outputs["skipped-reason"]).toBe("head-moved");
  });

  test("an update that answered 502 but was applied still deletes the older report", async () => {
    const before = [report(5), report(6)];
    const applied = [report(5), report(6, { headSha: SHA })];
    const result = await afterWaiting(
      reviewWith(
        {
          [LIST]: inTurn(before, before, applied),
          "PATCH /issues/comments/6": new Reply({ status: 502 }),
        },
        NO_MODEL,
      ),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/6", "DELETE /issues/comments/5"]);
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
    expect(result.exitCode).toBe(0);
  });

  test.each([
    ["head-moved", { head: { ...passing.pull.head, sha: NEW_SHA } }],
    ["not-open", { state: "closed" }],
  ])("a pull request that changed meanwhile gives %s", async (reason, change) => {
    const result = await reviewWith(
      {
        "/pulls/1457": inTurn(passing.pull, { ...passing.pull, ...change }),
        [LIST]: [report(5)],
      },
      NO_MODEL,
    );
    expect(result.writes).toEqual([]);
    expect(result.outputs).toEqual({ readiness: "", reviewed: "false", "skipped-reason": reason });
    expect(result.summary).not.toContain("### Look further?");
    expect(result.summary).toMatch(
      /(new commit arrived|pull request is closed).*\(`(head-moved|not-open)`\)/,
    );
    expect(result.exitCode).toBe(0);
  });
});

describe("a write that fails", () => {
  const failing = (answer: () => unknown) => reviewWith({ [`POST ${COMMENTS}`]: answer });

  test.each([
    ["502", () => new Reply({ status: 502 }), "answered 502"],
    ["403", () => new Reply({ status: 403 }), "answered 403"],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
      "fetch failed",
    ],
  ])("a POST that ends with %s is not sent again", async (_case, answer, message) => {
    const result = await failing(answer);
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("### Look further? No");
    expect(result.summary).toContain(message);
    expect(result.printed).toEqual([expect.stringContaining("The comment could not be written")]);
    expect(result.outputs.readiness).toBe("ready");
  });

  test("a POST that a rate limit refused is sent again", async () => {
    const refused = new Reply({ status: 403, headers: { "retry-after": "7" } });
    const result = await afterWaiting(failing(inTurn(refused, undefined)));
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`, `POST ${COMMENTS}`]);
    expect(result.exitCode).toBe(0);
  });

  test("an update is sent again after a 502, because it can be repeated", async () => {
    const result = await afterWaiting(
      reviewWith({
        [LIST]: [report(5)],
        "PATCH /issues/comments/5": inTurn(new Reply({ status: 502 }), undefined),
      }),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5", "PATCH /issues/comments/5"]);
    expect(result.exitCode).toBe(0);
  });

  test("the next review updates a comment whose POST answered 502 but was applied", async () => {
    const failed = await failing(() => new Reply({ status: 502 }));
    const applied = { id: 5, user: bot, body: failed.writes[0]!.body.replace(SHA, OLD_SHA) };
    expect(requestsOf(await reviewWith({ [LIST]: [applied] }))).toEqual([
      "PATCH /issues/comments/5",
    ]);
    expect(requestsOf(await reviewWith())).toEqual([`POST ${COMMENTS}`]); // it was not applied
  });

  test("a delete that is refused fails the run, and the report stays written", async () => {
    const result = await reviewWith({
      [LIST]: [report(5), report(6)],
      "DELETE /issues/comments/5": new Reply({ status: 403 }),
    });
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/6", "DELETE /issues/comments/5"]);
    expect(result.exitCode).toBe(1);
    expect(result.printed[0]).toContain("An older comment could not be deleted");
    expect(result.outputs.reviewed).toBe("true");
  });
});

describe("a pull request that changes while a refused write waits", () => {
  const refused = new Reply({ status: 403, headers: { "retry-after": "7" } });

  test.each([
    ["POST", [], `POST ${COMMENTS}`],
    ["PATCH", [report(5)], "PATCH /issues/comments/5"],
  ])("the %s is not sent again for an old commit", async (_method, comments, request) => {
    let sha = SHA;
    const result = await afterWaiting(
      reviewWith(
        {
          "/pulls/1457": () => ({ ...passing.pull, head: { ...passing.pull.head, sha } }),
          [LIST]: comments,
          [request]: () => {
            sha = NEW_SHA;
            return refused;
          },
        },
        NO_MODEL,
      ),
    );
    expect(requestsOf(result)).toEqual([request]);
    expect(result.outputs["skipped-reason"]).toBe("head-moved");
  });

  test.each([
    ["comments", LIST, []],
    ["checks", `/commits/${SHA}/check-runs?per_page=100`, { check_runs: passing.checkRuns }],
  ])("the head is read after the %s that waited", async (_name, route, answer) => {
    let sha = SHA;
    let calls = 0;
    const result = await afterWaiting(
      reviewWith({
        "/pulls/1457": () => ({ ...passing.pull, head: { ...passing.pull.head, sha } }),
        [route]: () => {
          calls++;
          if (calls === 2) {
            // The push arrives while the second read, the one before the write, waits.
            setTimeout(() => (sha = NEW_SHA), 3_000);
            return refused;
          }
          return answer;
        },
      }),
    );
    expect(result.writes).toEqual([]);
    expect(result.outputs["skipped-reason"]).toBe("head-moved");
  });

  test.each([
    ["moves", { head: { ...passing.pull.head, sha: NEW_SHA } }],
    ["closes", { state: "closed" }],
  ])("the outdated mark is not sent again when the pull request %s", async (_case, change) => {
    let pull: object = passing.pull;
    const result = await afterWaiting(
      runAction({
        ...workflowRun("requested"),
        routes: {
          "/pulls/1457": () => pull,
          [LIST]: [report(5)],
          "PATCH /issues/comments/5": () => {
            pull = { ...passing.pull, ...change };
            return refused;
          },
        },
      }),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
    expect(result.summary).not.toContain("marked as outdated");
  });

  test("a report that another run posted during the wait is updated", async () => {
    const comments: unknown[] = [];
    const result = await afterWaiting(
      reviewWith({
        [LIST]: () => comments,
        [`POST ${COMMENTS}`]: () => {
          comments.push(report(5));
          return refused;
        },
      }),
    );
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`, "PATCH /issues/comments/5"]);
  });

  test("the outdated mark does not replace a review that finished during the wait", async () => {
    let comments = [report(5)];
    const result = await afterWaiting(
      runAction({
        ...workflowRun("requested"),
        routes: {
          "/pulls/1457": passing.pull,
          [LIST]: () => comments,
          "PATCH /issues/comments/5": () => {
            comments = [report(5, { headSha: SHA })];
            return refused;
          },
        },
      }),
    );
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
  });
});

describe("checks that change while the review runs", () => {
  const CHECKS = `/commits/${SHA}/check-runs?per_page=100`;
  const [first, ...rest] = passing.checkRuns;

  test("the old result is not written", async () => {
    const result = await reviewWith({
      [CHECKS]: inTurn(
        { check_runs: passing.checkRuns },
        { check_runs: [{ ...first, conclusion: "failure" }, ...rest] },
      ),
    });
    expect(result.writes).toEqual([]);
    expect(result.outputs).toEqual({
      readiness: "",
      reviewed: "false",
      "skipped-reason": "checks-changed",
    });
  });

  test("checks that cannot be read again fail the run", async () => {
    const result = await reviewWith({
      [CHECKS]: inTurn({ check_runs: passing.checkRuns }, new Reply({ status: 403 })),
    });
    expect(result.writes).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain(
      "The comment could not be written: `api.github.com answered 403 for",
    );
  });

  test("a manual run whose checks can never be read still posts", async () => {
    const result = await runAction({
      event: "workflow_dispatch",
      inputs: { "pull-request": "1457" },
      routes: routes({ [CHECKS]: new Reply({ status: 403 }) }),
    });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    expect(dataOf(result.writes[0]!.body).readiness).toBe("unknown");
  });
});

describe("a request that ends without a review", () => {
  const request = (extra?: Record<string, unknown>) =>
    runAction({
      event: "workflow_dispatch",
      inputs: { "pull-request": "1457", ...NO_MODEL },
      routes: routes(extra),
    });
  const NOTICE = "<!-- dependency-review:notice -->";
  const url = `https://github.com/${REPO}/pull/1457#issuecomment-5`;
  const current = { ...report(5, { headSha: SHA }), html_url: url };
  const notice = (id: number, user: object | null = bot) => ({
    id,
    user,
    body: `${NOTICE}\n**Not reviewed.**`,
  });

  test("a reply links to the report of the same commit and says how to get a new one", async () => {
    const result = await request({ [LIST]: [current] });
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    expect(result.writes[0]!.body).toBe(
      `${NOTICE}\n**Not reviewed again.** The [report](${url}) is already about commit ${SHA.slice(0, 7)}, and no check has another result since then. To get a new report anyway, delete that comment and request the review again. The count for \`maxModelReviews\` then starts again at zero.`,
    );
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
    expect(result.exitCode).toBe(0);
  });

  test("the reply does not ask to delete a report that disappeared meanwhile", async () => {
    const result = await request({ [LIST]: inTurn([current], []) });
    expect(result.writes[0]!.body).toBe(
      `${NOTICE}\n**Not reviewed.** The report was deleted while this run looked at it. To get a new one, request the review again.`,
    );
  });

  test.each([
    [
      "head-moved",
      {
        "/pulls/1457": inTurn(passing.pull, {
          ...passing.pull,
          head: { ...passing.pull.head, sha: NEW_SHA },
        }),
      },
      "**Not reviewed.** A new commit arrived while the review ran. If no report about it follows by itself, request the review again.",
    ],
    [
      "checks-changed",
      {
        [`/commits/${SHA}/check-runs?per_page=100`]: inTurn(
          { check_runs: passing.checkRuns },
          { check_runs: passing.checkRuns.slice(1) },
        ),
      },
      "**Not reviewed.** A check got another result while the review ran. If no report with that result follows by itself, request the review again.",
    ],
    [
      "not-open",
      { "/pulls/1457": { ...passing.pull, state: "closed" } },
      "**Not reviewed.** The pull request was already closed.",
    ],
    [
      "not-open",
      { "/pulls/1457": inTurn(passing.pull, { ...passing.pull, state: "closed" }) },
      "**Not reviewed.** The pull request was already closed.",
    ],
  ])("a reply gives the reason %s", async (reason, extra, text) => {
    const result = await request(extra);
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    expect(result.writes[0]!.body).toBe(`${NOTICE}\n${text}`);
    expect(result.outputs["skipped-reason"]).toBe(reason);
  });

  test("a new reply replaces the older ones, but no comment by anyone else", async () => {
    const octocat = { login: "octocat", type: "User" };
    const result = await request({ [LIST]: [current, notice(6), notice(7, octocat), notice(8)] });
    expect(requestsOf(result)).toEqual([
      "DELETE /issues/comments/6",
      "DELETE /issues/comments/8",
      `POST ${COMMENTS}`,
    ]);
  });

  test("a new report removes the reply, and does not take it for a report", async () => {
    const result = await reviewWith({ [LIST]: [report(5), notice(6)] });
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5", "DELETE /issues/comments/6"]);
  });

  test("a report that appeared while the review ran is the answer, so there is no reply", async () => {
    const result = await request({ [LIST]: inTurn([notice(4)], [notice(4), current]) });
    expect(requestsOf(result)).toEqual(["DELETE /issues/comments/4"]);
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
  });

  test("an event that nobody asked for writes no reply, and leaves an earlier one", async () => {
    const result = await reviewWith({ [LIST]: [current, notice(6)] });
    expect(result.writes).toEqual([]);
  });

  test.each(["open", "closed"])("an %s pull request by a person gets no reply", async (state) => {
    const pull = { ...passing.pull, state, user: { login: "octocat", type: "User" } };
    const result = await request({ "/pulls/1457": pull });
    expect(result.writes).toEqual([]);
    expect(result.outputs["skipped-reason"]).toBe("not-reviewable");
  });

  test.each([403, 502])("a reply that GitHub answers with %i fails the run", async (status) => {
    const result = await request({
      [LIST]: [current],
      [`POST ${COMMENTS}`]: new Reply({ status }),
    });
    // After a 502, the reply can be there, so it is not sent again.
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`]);
    expect(result.exitCode).toBe(1);
    expect(result.outputs["skipped-reason"]).toBe("already-reviewed");
    expect(result.summary).toContain(
      `The reply could not be written: \`api.github.com answered ${status}`,
    );
  });

  test("a reply that a rate limit refused is sent again", async () => {
    const result = await afterWaiting(
      request({
        [LIST]: [current],
        [`POST ${COMMENTS}`]: inTurn(new Reply({ status: 429 }), undefined),
      }),
    );
    expect(requestsOf(result)).toEqual([`POST ${COMMENTS}`, `POST ${COMMENTS}`]);
    expect(result.exitCode).toBe(0);
  });
});

describe("checks that start on a new commit", () => {
  const start = (comments: unknown[], extra?: Record<string, unknown>, action = "requested") =>
    runAction({
      ...workflowRun(action),
      routes: { "/pulls/1457": passing.pull, [LIST]: comments, ...extra },
    });
  const short = SHA.slice(0, 7);

  test.each(["requested", "in_progress"])("%s marks the report as outdated", async (action) => {
    const result = await start([report(5, { modelReviews: 3 })], {}, action);
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
    const { body } = result.writes[0]!;
    expect(body.split("\n").slice(3)).toEqual([
      `outdated: commit ${short} is being checked`,
      "The review below is for commit c3e07ef.",
      "",
      "### Look further? No",
      "",
      "_This review is advisory._",
    ]);
    expect(dataOf(body)).toMatchObject({ headSha: OLD_SHA, modelReviews: 3, outdated: SHA });
    expect(result.outputs).toEqual({
      readiness: "",
      reviewed: "false",
      "skipped-reason": "checks-pending",
    });
    expect(result.summary).toContain("The comment is marked as outdated.");
    expect(result.requests).toHaveLength(4); // the pull request twice, the comments, and the update
    expect([...result.variablesRead].filter((name) => /KEY|ID_TOKEN|CONFIG/.test(name))).toEqual(
      [],
    );
  });

  test.each([
    ["there is no report", []],
    ["the report is for this commit", [report(5, { headSha: SHA })]],
    ["the report is marked for this commit", [report(5, { outdated: SHA })]],
    ["the comment is by a person", [report(5, {}, { login: "octocat", type: "User" })]],
    ["the data cannot be read", [{ ...report(5), body: `${MARKER}\n\nMerge readiness: ready` }]],
    ["the commit in the data is not a commit", [report(5, { headSha: "<img>" })]],
    ["the commit in the data has more before it", [report(5, { headSha: `<img>${OLD_SHA}` })]],
    ["the commit in the data has more after it", [report(5, { headSha: `${OLD_SHA}<img>` })]],
    [
      "the branch returned to the reviewed commit",
      [report(5, { headSha: SHA, outdated: NEW_SHA })],
    ],
  ])("nothing is written when %s", async (_case, comments) => {
    const result = await start(comments);
    expect(result.writes).toEqual([]);
    expect(result.outputs["skipped-reason"]).toBe("checks-pending");
    expect(result.summary).not.toContain("outdated");
    expect(result.exitCode).toBe(0);
  });

  test("only the newest report is marked", async () => {
    expect(requestsOf(await start([report(5), report(6)]))).toEqual(["PATCH /issues/comments/6"]);
  });

  test("a report that disappears meanwhile is not posted again", async () => {
    const gone = { "PATCH /issues/comments/5": new Reply({ status: 404 }) };
    const result = await start([report(5)], gone);
    expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
    expect(result.summary).not.toContain("outdated");
    expect(result.exitCode).toBe(0);
  });

  test.each([
    ["stale-event", workflowRun("requested", OLD_SHA), {}],
    ["not-reviewable", workflowRun("requested"), { user: { login: "octocat", type: "User" } }],
    ["not-open", workflowRun("requested"), { state: "closed" }],
  ])("%s stops before the comments are read", async (reason, event, change) => {
    const pull = { ...passing.pull, ...change };
    const result = await runAction({ ...event, routes: { "/pulls/1457": pull } });
    expect(result.outputs["skipped-reason"]).toBe(reason);
    expect(result.requests).toHaveLength(1);
  });

  test("an action that GitHub may add later starts nothing", async () => {
    const result = await runAction({ ...workflowRun("paused"), routes: {} });
    expect(result.outputs["skipped-reason"]).toBe("unsupported-event");
    expect(result.requests).toEqual([]);
  });
});

describe("the body of the comment", () => {
  const review = {
    headSha: OLD_SHA,
    checksDigest: DIGEST,
    readiness: "ready" as const,
    engines: [],
    tokens: {},
    modelReviews: 3,
  };
  const body = reportBody(review, "Verdict\n\nThe end");

  test("a second new commit replaces the first outdated lines", () => {
    const first = outdatedBody(body, SHA)!;
    const second = outdatedBody(first, NEW_SHA)!;
    expect(second).toBe(outdatedBody(body, NEW_SHA));
    expect(second).toContain("outdated: commit 9ab41d2 is being checked");
    expect(second.split("\n").at(-1)).toBe("The end");
    expect(dataOf(second)).toMatchObject({ modelReviews: 3, outdated: NEW_SHA });
  });

  test("a body that was edited on github.com has other line breaks", () => {
    const edited = body.replaceAll("\n", "\r\n");
    const marked = outdatedBody(outdatedBody(edited, SHA)!, NEW_SHA)!;
    expect(marked.match(/outdated: commit/g)).toHaveLength(1);
    expect(marked.split("\n").at(-1)).toBe("The end");
  });

  test("the longest report fits in a comment, also when it is outdated", () => {
    const used = { input: 400_000, output: 30_000, cacheRead: 300_000, cacheWrite: 90_000 };
    const engines = ["subq-snap-1.3", "claude-haiku-5-5", "claude-sonnet-5-5-with-a-long-name"];
    const tokens = Object.fromEntries(engines.map((engine) => [engine, used]));
    const large = { ...review, engines, tokens };
    const marked = outdatedBody(reportBody(large, "x".repeat(MAX_LENGTH)), SHA)!;
    expect(marked.length).toBeLessThanOrEqual(65_536);
  });
});

test("a review with a model is added to the count", async () => {
  const result = await reviewWith({
    [LIST]: [report(5, { modelReviews: 4 }), report(6, { modelReviews: 3 })],
  });
  expect(requestsOf(result)).toEqual(["PATCH /issues/comments/6", "DELETE /issues/comments/5"]);
  expect(dataOf(result.writes[0]!.body).modelReviews).toBe(5);
});

test.each([-1, 1.5, "3", null, "many"])("a count of %j is read as zero", async (modelReviews) => {
  const result = await reviewWith({ [LIST]: [report(5, { modelReviews })] });
  expect(requestsOf(result)).toEqual(["PATCH /issues/comments/5"]);
  expect(dataOf(result.writes[0]!.body).modelReviews).toBe(1);
});

test("no token, key, or header is in anything the run writes", async () => {
  const result = await reviewWith();
  const written = [result.summary, ...result.printed, ...result.writes.map(({ body }) => body)];
  expect(result.requests).toContain(`POST /repos/${REPO}${COMMENTS}`);
  expect(written.join()).not.toMatch(/test-token|test-subq-key|test-oidc-token|bearer|user-agent/i);
});
