import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { checksDigest, toChecks } from "../src/core/checks.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";
import { Reply, REPO, runAction } from "./support/run.ts";

const passing = recordedCase("passing-checks");
const SHA = passing.pull.head.sha;
const OLD_SHA = "0".repeat(40);

type Overrides = {
  pull?: object;
  checkRuns?: unknown;
  statuses?: unknown;
  comments?: unknown;
  commits?: unknown;
  diff?: unknown;
  extra?: Record<string, unknown>;
};

/** The API of a repository whose pull request #1457 is the recorded passing case. */
function routes({ pull, checkRuns, statuses, comments, commits, diff, extra }: Overrides = {}) {
  const current = { ...passing.pull, ...pull };
  return {
    "/pulls/1457": current,
    [`/commits/${SHA}/pulls?per_page=100`]: [current],
    [`/commits/${SHA}/check-runs?per_page=100`]: checkRuns ?? { check_runs: passing.checkRuns },
    [`/commits/${SHA}/status?per_page=100`]: statuses ?? {
      state: "failure", // the combined state must never be read
      statuses: passing.statuses,
    },
    "/issues/1457/comments?per_page=100": comments ?? [],
    "/pulls/1457/commits?per_page=100": commits ?? passing.commits,
    "/pulls/1457 as a diff": diff ?? new Reply({ raw: passing.diff }),
    ...extra,
  };
}

const repository = { id: 1 };
const workflowRun = (head_sha: string, pull_requests: unknown[] = [pullEntry(1457)]) => ({
  event: "workflow_run",
  payload: { action: "completed", repository, workflow_run: { id: 7, head_sha, pull_requests } },
});
const pullEntry = (number: number, repoId = 1) => ({ number, base: { repo: { id: repoId } } });
const checkRunEvent = (head_sha: string) => ({
  event: "check_run",
  payload: {
    action: "completed",
    repository,
    check_run: { head_sha, pull_requests: [pullEntry(1457)] },
  },
});
const manual = { event: "workflow_dispatch", inputs: { "pull-request": "1457" } };
const run = (name: string, status: string, conclusion: string | null = null) => ({
  name,
  status,
  conclusion,
  check_suite: { id: 10 },
});
const skipped = (reason: string) => ({
  readiness: "",
  reviewed: "false",
  "skipped-reason": reason,
});

// The variables a run may read before the gate has passed. A key, a token request, or any other
// variable read too early is not on the list, whatever its name is.
const readableBeforeTheGate = [
  "GITHUB_API_URL",
  "GITHUB_EVENT_NAME",
  "GITHUB_EVENT_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_REPOSITORY",
  "GITHUB_STEP_SUMMARY",
  "INPUT_GITHUB-TOKEN",
  "INPUT_PULL-REQUEST",
  "INPUT_TEXT-PROVIDER",
  "INPUT_TRIAGE-PROVIDER",
];

function expectNoKeyRead(result: Awaited<ReturnType<typeof runAction>>) {
  expect([...result.variablesRead].toSorted()).toEqual(readableBeforeTheGate);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("which pull request is reviewed", () => {
  test("a workflow run on the head commit of a Dependabot pull request is reviewed", async () => {
    const result = await runAction({ ...workflowRun(SHA), routes: routes() });
    expect(result.outputs).toEqual({ readiness: "ready", reviewed: "true", "skipped-reason": "" });
    expect(result.summary).toContain("#### Checks\n\nPassed: 10");
    expect(result.printed).toEqual([
      `Reviewed pull request #1457 at commit ${SHA.slice(0, 7)}: ready. The pull request's comment has the result, and the job summary has the full report.`,
    ]);
    expect(result.exitCode).toBe(0);
  });

  test.each(["check_run", "status"])(
    "a %s event finds the pull request by commit",
    async (event) => {
      const payload = event === "status" ? { repository, sha: SHA } : checkRunEvent(SHA).payload;
      const result = await runAction({ event, payload, routes: routes() });
      expect(result.outputs.reviewed).toBe("true");
    },
  );

  test("a workflow run for an older commit stops without another request", async () => {
    const result = await runAction({ ...workflowRun(OLD_SHA), routes: routes() });
    expect(result.outputs).toEqual(skipped("stale-event"));
    expect(result.requests).toEqual([`/repos/${REPO}/pulls/1457`]);
    expect(result.exitCode).toBe(0);
  });

  test.each([
    ["the author is octocat", { user: { login: "octocat", type: "User" } }],
    ["a user is named like the bot", { user: { login: "dependabot[bot]", type: "User" } }],
    ["the author's account is gone", { user: null }],
    ["the head is in a fork", { head: { sha: SHA, repo: { full_name: "fork/repo" } } }],
    ["the fork is gone", { head: { sha: SHA, repo: null } }],
  ])("not reviewable: %s", async (_case, pull) => {
    for (const trigger of [workflowRun(SHA), workflowRun(SHA, []), checkRunEvent(SHA), manual]) {
      const result = await runAction({ ...trigger, routes: routes({ pull }) });
      expect(result.outputs).toEqual(skipped("not-reviewable"));
      expect(result.requests).toHaveLength(1);
      expect(result.exitCode).toBe(0);
      expectNoKeyRead(result);
    }
  });

  test("a fork branch named dependabot/… is stopped by the gate, not the prefilter", async () => {
    // GitHub sends an empty pull_requests list for a run on a fork's branch.
    const payload = {
      action: "completed",
      repository,
      workflow_run: {
        head_sha: SHA,
        head_branch: "dependabot/npm_and_yarn/x",
        event: "pull_request",
        pull_requests: [],
      },
    };
    const pull = { head: { sha: SHA, repo: { full_name: "fork/repo" } } };
    const result = await runAction({ event: "workflow_run", payload, routes: routes({ pull }) });
    expect(result.outputs).toEqual(skipped("not-reviewable"));
    expectNoKeyRead(result);
  });

  test.each([
    ["belongs to no pull request", []],
    ["is not the pull request's head", [passing.pull]],
    [
      "belongs to a merged pull request",
      [{ ...passing.pull, state: "closed", head: { ...passing.pull.head, sha: OLD_SHA } }],
    ],
  ])("a check run whose commit %s is not reviewable", async (_case, pulls) => {
    const result = await runAction({
      ...checkRunEvent(OLD_SHA),
      routes: { [`/commits/${OLD_SHA}/pulls?per_page=100`]: pulls },
    });
    expect(result.outputs).toEqual(skipped("not-reviewable"));
    expect(result.requests).toHaveLength(1);
    expectNoKeyRead(result);
  });

  test("a status event for a commit that is not the head is not reviewable", async () => {
    const result = await runAction({
      event: "status",
      payload: { repository, sha: OLD_SHA },
      routes: { [`/commits/${OLD_SHA}/pulls?per_page=100`]: [passing.pull] },
    });
    expect(result.outputs).toEqual(skipped("not-reviewable"));
  });

  test("a pull request in another repository is never looked up by its number here", async () => {
    const result = await runAction({
      ...workflowRun(SHA, [pullEntry(1457, 2)]),
      routes: routes({ extra: { [`/commits/${SHA}/pulls?per_page=100`]: [] } }),
    });
    expect(result.outputs).toEqual(skipped("not-reviewable"));
    expect(result.requests).toEqual([`/repos/${REPO}/commits/${SHA}/pulls?per_page=100`]);
  });

  test("Dependabot's pull request is found next to a person's from the same commit", async () => {
    const person = { ...passing.pull, number: 9, user: { login: "octocat", type: "User" } };
    const result = await runAction({
      ...checkRunEvent(SHA),
      routes: routes({ extra: { [`/commits/${SHA}/pulls?per_page=100`]: [person, passing.pull] } }),
    });
    expect(result.outputs.reviewed).toBe("true");
  });

  test("a closed pull request is not open", async () => {
    const pull = { state: "closed" };
    for (const trigger of [workflowRun(SHA), manual]) {
      const result = await runAction({ ...trigger, routes: routes({ pull }) });
      expect(result.outputs).toEqual(skipped("not-open"));
    }
  });

  test("a check run that is only created does not start a review", async () => {
    const { event, payload } = checkRunEvent(SHA);
    const created = { ...payload, action: "created" };
    const result = await runAction({ event, payload: created, routes: routes() });
    expect(result.outputs).toEqual(skipped("unsupported-event"));
  });

  test("a pull request of the upstream repository is not reviewed from a fork", async () => {
    const upstream = { full_name: "upstream/repo" };
    const pull = { head: { sha: SHA, repo: upstream }, base: { repo: upstream } };
    const result = await runAction({ ...checkRunEvent(SHA), routes: routes({ pull }) });
    expect(result.outputs).toEqual(skipped("not-reviewable"));
  });

  test.each(["push", "pull_request"])("%s is not supported", async (event) => {
    const result = await runAction({ event, routes: {} });
    expect(result.outputs).toEqual(skipped("unsupported-event"));
    expect(result.requests).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  test.each(["", "0", "-1", "1e3", "14 57", "../../user"])(
    "a manual run with the pull request %j fails",
    async (number) => {
      const inputs = { "pull-request": number };
      const result = await runAction({ ...manual, inputs, routes: routes() });
      expect(result.exitCode).toBe(1);
      expect(result.requests).toEqual([]);
      expect(result.outputs).toEqual(skipped(""));
    },
  );
});

describe("whether every check has finished", () => {
  const running = { check_runs: [run("build", "completed", "success"), run("e2e", "in_progress")] };

  test("one running check stops the review", async () => {
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({ checkRuns: running, statuses: { statuses: [] } }),
    });
    expect(result.outputs).toEqual(skipped("checks-pending"));
    expect(result.exitCode).toBe(0);
  });

  test("one pending commit status stops the review", async () => {
    const statuses = { statuses: [{ context: "deploy/netlify", state: "pending" }] };
    const result = await runAction({ ...workflowRun(SHA), routes: routes({ statuses }) });
    expect(result.outputs).toEqual(skipped("checks-pending"));
  });

  test("a required check that has not reported stops the review", async () => {
    const config = '{"requiredChecks":["never-reported"]}';
    const result = await runAction({ ...workflowRun(SHA), config, routes: routes() });
    expect(result.outputs).toEqual(skipped("checks-pending"));
  });

  test("a manual run reviews anyway, and the reason names the running check", async () => {
    const result = await runAction({
      ...manual,
      routes: routes({ checkRuns: running, statuses: { statuses: [] } }),
    });
    expect(result.outputs).toEqual({
      readiness: "unknown",
      reviewed: "true",
      "skipped-reason": "",
    });
    expect(result.summary).toContain("nothing found. Waiting for `e2e`.");
  });

  test("a manual run with a failed and a running check is not ready", async () => {
    const checkRuns = { check_runs: [run("a", "completed", "failure"), run("b", "queued")] };
    const result = await runAction({
      ...manual,
      routes: routes({ checkRuns, statuses: { statuses: [] } }),
    });
    expect(result.outputs.readiness).toBe("not ready");
    expect(result.summary).toContain("Failed (1): `a`\n\nNot finished (1): `b`");
  });

  test("all 130 check runs on two pages are counted", async () => {
    const page = (count: number) => ({
      total_count: 130,
      check_runs: Array.from({ length: count }, (_, i) => run(`job ${i}`, "completed", "success")),
    });
    // The recorded Link header names the repository by its ID, so the URL must be followed as is.
    const next = `/repositories/10270250/commits/${SHA}/check-runs?per_page=100&page=2`;
    const nextUrl = `https://api.github.com${next}`;
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({
        checkRuns: new Reply({
          body: page(100),
          link: `<${nextUrl}>; rel="next", <${nextUrl}>; rel="last"`,
        }),
        statuses: { statuses: [] },
        extra: {
          [next]: new Reply({
            body: page(30),
            link: `<${nextUrl.replace("page=2", "page=1")}>; rel="first"`,
          }),
        },
      }),
    });
    expect(result.summary).toContain("Passed: 130");
  });

  describe("a cancelled check beside a passed one", () => {
    const checkRuns = {
      check_runs: [
        run("build", "completed", "cancelled"),
        { ...run("build", "completed", "success"), check_suite: { id: 20 } },
      ],
    };
    const workflowRuns = [1, 2].map((id) => ({
      id,
      workflow_id: 5,
      event: "pull_request",
      check_suite_id: id * 10,
      status: "completed",
    }));

    test.each([
      ["was replaced by a newer run of its workflow", { workflow_runs: workflowRuns }, "ready"],
      [
        "was replaced by a run that has no checks yet",
        {
          workflow_runs: [...workflowRuns.slice(0, 1), { ...workflowRuns[1], check_suite_id: 30 }],
        },
        "not ready",
      ],
      ["was cancelled by a person", { workflow_runs: workflowRuns.slice(0, 1) }, "not ready"],
      ["cannot be explained", new Reply({ status: 403 }), "not ready"],
    ])("that %s", async (_case, runs, value) => {
      const result = await runAction({
        ...manual,
        routes: routes({
          checkRuns,
          statuses: { statuses: [] },
          extra: { [`/actions/runs?head_sha=${SHA}&per_page=100`]: runs },
        }),
      });
      expect(result.outputs.readiness).toBe(value);
    });
  });

  describe("a workflow run that has no unfinished check", () => {
    const runs = (...list: object[]) => ({
      extra: { [`/actions/runs?head_sha=${SHA}&per_page=100`]: { workflow_runs: list } },
    });
    // Between two jobs, or right after its start.
    const working = { id: 8, status: "in_progress" };

    test.each([
      ["workflow_run", workflowRun(SHA)],
      ["check_run", checkRunEvent(SHA)],
    ])("is waited for on %s", async (_event, trigger) => {
      const result = await runAction({ ...trigger, routes: routes(runs(working)) });
      expect(result.outputs).toEqual(skipped("checks-pending"));
      expect(result.writes).toEqual([]);
    });

    test("does not count when it is the run that just ended", async () => {
      const ended = { id: 7, status: "in_progress" }; // the list is a moment behind the event
      const other = { id: 8, status: "completed" };
      const trigger = workflowRun(SHA);
      const result = await runAction({ ...trigger, routes: routes(runs(ended, other)) });
      expect(result.outputs.reviewed).toBe("true");
    });

    test("does not stop a manual run", async () => {
      const result = await runAction({ ...manual, routes: routes(runs(working)) });
      expect(result.outputs.reviewed).toBe("true");
    });

    test("fails the run when the list cannot be read", async () => {
      const extra = { [`/actions/runs?head_sha=${SHA}&per_page=100`]: new Reply({ status: 403 }) };
      const result = await runAction({ ...workflowRun(SHA), routes: routes({ extra }) });
      expect(result.exitCode).toBe(1);
      expect(result.outputs.reviewed).toBe("false");
    });
  });

  describe.each(["checkRuns", "statuses"])("%s that cannot be read", (list) => {
    const unreadable = {
      config: '{"requiredChecks":["build"]}',
      routes: routes({ [list]: new Reply({ status: 403 }) }),
    };

    test("fail a run that an event started, because a check could still be running", async () => {
      for (const trigger of [workflowRun(SHA), checkRunEvent(SHA)]) {
        const result = await runAction({ ...trigger, ...unreadable });
        expect(result.exitCode).toBe(1);
        expect(result.outputs).toEqual({ readiness: "", reviewed: "false", "skipped-reason": "" });
        expect(result.summary).toContain("checks could not be read");
        expect(result.summary).toContain("answered 403");
      }
    });

    test("make a manual run review with readiness unknown", async () => {
      const result = await runAction({ ...manual, ...unreadable });
      expect(result.exitCode).toBe(0);
      expect(result.outputs).toEqual({
        readiness: "unknown",
        reviewed: "true",
        "skipped-reason": "",
      });
      expect(result.summary).toContain("checks could not be read");
      expect(result.summary).toContain("answered 403");
    });
  });
});

describe("one review per review key", () => {
  const digest = checksDigest(toChecks(passing.checkRuns, passing.statuses));
  const comment = (data: string, user: object = { login: "github-actions[bot]", type: "Bot" }) => ({
    id: 5,
    user,
    body: `<!-- dependency-review:report -->\n${data}\n\nMerge readiness: ready`,
  });
  const data = (headSha: string, checksDigest: string) =>
    `<!-- dependency-review:data ${JSON.stringify({ schema: 1, headSha, checksDigest })} -->`;

  test("the same commit with the same check states is not reviewed again", async () => {
    for (const trigger of [workflowRun(SHA), manual]) {
      const comments = [comment(data(SHA, digest))];
      const result = await runAction({ ...trigger, routes: routes({ comments }) });
      expect(result.outputs).toEqual(skipped("already-reviewed"));
    }
  });

  test.each([
    ["another commit", [comment(data(OLD_SHA, digest))]],
    ["other check states", [comment(data(SHA, "0123456789abcdef"))]],
    ["a data block that is not JSON", [comment("<!-- dependency-review:data {oops -->")]],
    ["a data block that holds null", [comment("<!-- dependency-review:data null -->")]],
    ["no data block", [comment("")]],
    ["a comment from a person", [comment(data(SHA, digest), { login: "octocat", type: "User" })]],
    ["a comment from a deleted account", [{ ...comment(data(SHA, digest)), user: null }]],
    ["a quoted report", [{ ...comment(""), body: `> ${comment(data(SHA, digest)).body}` }]],
    ["a newer report", [comment(data(SHA, digest)), comment(data(OLD_SHA, digest))]],
  ])("%s does not count as this review", async (_case, comments) => {
    const result = await runAction({ ...workflowRun(SHA), routes: routes({ comments }) });
    expect(result.outputs.reviewed).toBe("true");
  });

  test("the report is found on a later page of comments", async () => {
    const next = "/repositories/1/issues/1457/comments?per_page=100&page=2";
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({
        comments: new Reply({ body: [], link: `<https://api.github.com${next}>; rel="next"` }),
        extra: { [next]: [comment(data(SHA, digest))] },
      }),
    });
    expect(result.outputs).toEqual(skipped("already-reviewed"));
  });

  test("comments that cannot be read fail the run, because the review could be a repeat", async () => {
    const comments = new Reply({ status: 403 });
    const result = await runAction({ ...workflowRun(SHA), routes: routes({ comments }) });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual(skipped(""));
  });
});

describe("what the run reports", () => {
  test("an invalid config uses the default, shows the error, and exits 1", async () => {
    const config = '{"maxModelReviews":"five"}';
    const result = await runAction({ ...workflowRun(SHA), config, routes: routes() });
    expect(result.exitCode).toBe(1);
    expect(result.outputs.reviewed).toBe("true");
    expect(result.summary).toContain(
      "Configuration error: `maxModelReviews must be a whole number",
    );
    expect(result.printed.some((line) => line.startsWith("::error::"))).toBe(true);
  });

  test("an unknown config key is a warning and does not fail the run", async () => {
    const config = '{"requiredCheck":["e2e"]}';
    const result = await runAction({ ...workflowRun(SHA), config, routes: routes() });
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("Configuration warning");
  });

  test("the outputs are set even when the job summary cannot be written", async () => {
    const env = { GITHUB_STEP_SUMMARY: import.meta.dirname }; // a folder, so appending fails
    const result = await runAction({ ...workflowRun(SHA), env, routes: routes() });
    expect(result.outputs).toEqual({ readiness: "ready", reviewed: "true", "skipped-reason": "" });
    expect(result.exitCode).toBe(1);
    expect(result.printed).toEqual([
      expect.stringMatching(/^::error::The job summary could not be written/),
    ]);
  });

  test("a failed pull request lookup exits 1 with every output set", async () => {
    const result = await runAction({ ...workflowRun(SHA), routes: {} });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual(skipped(""));
    expect(result.summary).toContain("404");
  });

  test("check names cannot run workflow commands or inject Markdown", async () => {
    const names = [
      "::set-output name=x::y",
      "::error::boom",
      "##[error]boom",
      "ok\n::error::boom",
      "`</details><img src=x> @someone",
    ];
    const check_runs = names.map((name) => run(name, "completed", "failure"));
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({ checkRuns: { check_runs } }),
    });
    const lines = [...result.printed, ...result.summary.split("\n")];
    expect(lines.filter((line) => /^\s*::/.test(line))).toEqual([]);
    // Only the Action's own words are printed.
    expect(result.printed).toEqual([expect.stringMatching(/^Reviewed pull request #1457 /)]);
    expect(result.summary).toContain("`'</details><img src=x> @\u200csomeone`");
  });

  test("a log line cannot run a workflow command", async () => {
    const html_url = "https://github.com/o/r/actions/runs/1/job/7";
    const check_runs = [
      { ...run("::add-mask::abc", "completed", "failure"), html_url },
      run("test", "completed", "success"),
    ];
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({
        checkRuns: { check_runs },
        extra: { "/actions/jobs/7/logs": "::error::boom\n##[error]::stop-commands::x\n" },
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.summary).toContain("```text\n::error::boom\n::stop-commands::x\n```");
    expect(result.printed.join("\n")).not.toMatch(/::|boom|add-mask/);
    expect(result.requests).toContain(
      "https://productionresultssa0.blob.core.windows.net/actions/jobs/7/logs",
    );
  });

  test.each([
    "evil.example/productionresultssa0.blob.core.windows.net",
    "xproductionresultssa0.blob.core.windows.net",
    "productionresultssa0.blob.core.windows.net.evil.example",
    "productionresultssaevil.blob.core.windows.net",
  ])("a log is not read from %s", async (address) => {
    const html_url = "https://github.com/o/r/actions/runs/1/job/7";
    const check_runs = [{ ...run("test", "completed", "failure"), html_url }];
    const location = `https://${address}/log`;
    const elsewhere = new Reply({ status: 302, headers: { location } });
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({ checkRuns: { check_runs }, extra: { "/actions/jobs/7/logs": elsewhere } }),
    });
    expect(result.summary).toContain("Its log could not be read: `Request refused");
    expect(result.requests).not.toContain(location);
  });

  test("a log that cannot be read does not fail the run", async () => {
    const html_url = "https://github.com/o/r/actions/runs/1/job/7";
    const check_runs = [{ ...run("test", "completed", "failure"), html_url }];
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({ checkRuns: { check_runs } }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.outputs.readiness).toBe("not ready");
    expect(result.summary).toContain("Its log could not be read: `api.github.com answered 404");
  });

  test("neither the token nor a key appears in anything the run writes", async () => {
    const result = await runAction({ ...workflowRun(SHA), routes: {} });
    const written = [result.summary, ...result.printed, ...Object.values(result.outputs)].join();
    expect(written).not.toContain("test-token");
    expect(written).not.toContain("test-subq-key");
  });

  test.each(["", "ghp_SECRET\nX", "ghp_SECRET X"])("the token %j is refused", async (token) => {
    const inputs = { "github-token": token };
    const result = await runAction({ ...workflowRun(SHA), inputs, routes: routes() });
    expect(result.exitCode).toBe(1);
    expect(result.requests).toEqual([]);
    expect(result.summary + result.printed.join()).not.toContain("SECRET");
  });

  test("an answer that is not JSON is reported without its text", async () => {
    const pull = new Reply({ raw: "<html>secret page" });
    const result = await runAction({
      ...workflowRun(SHA),
      routes: { "/pulls/1457": pull },
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("not valid JSON");
    expect(result.summary).not.toContain("html");
  });
});

describe("the updates in the report", () => {
  const grouped = recordedPull("grouped-update");

  test("the recorded pull request lists its update and the other lockfile changes", async () => {
    const check_runs = [run("test", "completed", "failure")];
    const { summary } = await runAction({
      ...workflowRun(SHA),
      routes: routes({ checkRuns: { check_runs } }),
    });
    expect(summary).toContain(
      "### Updates\n\nEcosystem: npm\n\n| Package | From | To | Level | Type | Tier |",
    );
    expect(summary).toContain("| `devalue` | `5.9.0` | `5.9.3` | patch | development | B |");
    expect(summary).toContain("### Lockfile changes");
    expect(summary).toContain("- `postcss`: `8.5.28` to `8.5.31`\n");
    expect(summary).toContain("- `@rolldown/binding-*` (15 packages): `1.2.7` to `1.2.14`\n");
    expect(summary).toContain("- `shiki`: added `4.5.0`\n");
    expect(summary).toMatch(/### Could not verify\n\n- Bin names were unavailable .*\n\n---\n/);
  });

  test("a disagreement between the commit message and the diff is reported", async () => {
    const { summary } = await runAction({
      ...workflowRun(SHA),
      routes: routes({
        commits: grouped.commits,
        diff: new Reply({ raw: grouped.diff }),
      }),
    });
    expect(summary).toContain("| `@tauri-apps/cli` | `2.12.4` | `2.12.6` | patch |");
    expect(summary).toContain(
      "### Could not verify\n\n- The commit message lists `@tauri-apps/cli` as `2.12.5`, but the diff sets `2.12.6`.",
    );
  });

  test("a diff that is too large leaves the commit message as the only source", async () => {
    const { summary, outputs } = await runAction({
      ...workflowRun(SHA),
      routes: routes({ diff: new Reply({ status: 406 }) }),
    });
    expect(outputs.reviewed).toBe("true");
    expect(summary).toContain("| `devalue` | `5.9.0` | `5.9.3` |");
    expect(summary).not.toContain("### Lockfile changes");
    expect(summary).toContain("- The diff is too large for GitHub to send");
  });

  test.each(["commits", "diff"])("%s that cannot be read fail the run", async (part) => {
    const result = await runAction({
      ...workflowRun(SHA),
      routes: routes({ [part]: new Reply({ status: 403 }) }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.outputs).toEqual({ readiness: "", reviewed: "false", "skipped-reason": "" });
  });

  test("a new commit that arrives while the facts are read stops the review", async () => {
    let sha = SHA;
    const changing = routes();
    Object.defineProperty(changing, "/pulls/1457", {
      get: () => ({ ...passing.pull, head: { ...passing.pull.head, sha } }),
    });
    Object.defineProperty(changing, "/pulls/1457/commits?per_page=100", {
      get: () => {
        sha = OLD_SHA;
        return passing.commits;
      },
    });
    const result = await runAction({ ...manual, routes: changing });
    expect(result.exitCode).toBe(0);
    expect(result.outputs).toEqual(skipped("head-moved"));
    // The only thing written is the reply to the person who asked, which has no report.
    expect(result.writes).toHaveLength(1);
    expect(result.writes[0]!.body).toContain("**Not reviewed.** A new commit arrived");
    expect(result.summary).not.toContain("### Updates");
    expect(sha).toBe(OLD_SHA); // the commits were read
  });

  test("only a commit by Dependabot is read", async () => {
    const message = passing.commits[0]!.commit.message.replaceAll("devalue", "forged");
    const forged = { author: { login: "octocat", type: "User" }, commit: { message } };
    const { summary } = await runAction({
      ...workflowRun(SHA),
      routes: routes({ commits: [...passing.commits, forged, { ...forged, author: null }] }),
    });
    expect(summary).toContain("`devalue`");
    expect(summary).not.toContain("forged");
  });
});
