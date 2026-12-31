import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { checksDigest, toChecks } from "../src/core/checks.ts";
import { recordedCase } from "./support/recorded.ts";
import { Reply, runAction } from "./support/run.ts";

const { pull: recorded, checkRuns, statuses, commits, diff } = recordedCase("passing-checks");
const digest = checksDigest(toChecks(checkRuns, statuses));
const shaOf = (number: number) => String(number).repeat(40).slice(0, 40);
const schedule = { event: "schedule", payload: { schedule: "7,37 * * * *" } };

/** The recorded pull request under another number, with its own commit. */
const pull = (number: number, other: object = {}) => ({
  ...recorded,
  number,
  head: { ...recorded.head, sha: shaOf(number) },
  ...other,
});
/** What GitHub answers about one pull request. */
const answers = (item: ReturnType<typeof pull>, checks: unknown = { check_runs: checkRuns }) => ({
  [`/pulls/${item.number}`]: item,
  [`/commits/${item.head.sha}/check-runs?per_page=100`]: checks,
  [`/commits/${item.head.sha}/status?per_page=100`]: { statuses },
  [`/issues/${item.number}/comments?per_page=100`]: [],
  [`/pulls/${item.number}/commits?per_page=100`]: commits,
  [`/pulls/${item.number} as a diff`]: new Reply({ raw: diff }),
});
const list = (...pulls: object[]) => ({ "/pulls?state=open&per_page=100": pulls });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a scheduled run", () => {
  test("reviews the pull requests of Dependabot, and never looks at another", async () => {
    const others = [
      pull(3, { user: { login: "octocat", type: "User" } }),
      pull(4, { head: { ...recorded.head, sha: shaOf(4), repo: { full_name: "fork/repo" } } }),
    ];
    const routes = {
      ...list(pull(1), others[0]!, pull(2), others[1]!),
      ...answers(pull(1)),
      ...answers(pull(2)),
      ...answers(others[0]!),
      ...answers(others[1]!),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes.map(({ request }) => request)).toEqual([
      "POST /issues/1/comments",
      "POST /issues/2/comments",
    ]);
    expect(
      result.requests.filter((path) => /\/(?:pulls|issues)\/[34]\b|3{40}|4{40}/.test(path)),
    ).toEqual([]);
    expect(result.outputs).toEqual({ readiness: "", reviewed: "true", "skipped-reason": "" });
    expect(result.printed).toEqual([
      "Open pull requests by Dependabot: 2.",
      "Reviewed pull request #1: ready.",
      "Reviewed pull request #2: ready.",
    ]);
    expect(result.summary).toMatch(/### Pull request #2\n\n<picture>.+\n\n### Look further\? No/);
    expect(result.summary).toContain("Open pull requests by Dependabot: 2.");
    expect(result.exitCode).toBe(0);
  });

  test("leaves out the reports that do not fit into a job summary", async () => {
    const pulls = Array.from({ length: 12 }, (_, index) => pull(index + 1));
    const failing = {
      check_runs: Array.from({ length: 100 }, (_, index) => ({
        ...checkRuns[0],
        id: index,
        name: `${index}`.padEnd(200, "日"),
        conclusion: "failure",
      })),
    };
    const routes = {
      ...list(...pulls),
      ...Object.assign({}, ...pulls.map((each) => answers(each, failing))),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes).toHaveLength(12);
    expect(Buffer.byteLength(result.summary)).toBeGreaterThan(500_000);
    expect(Buffer.byteLength(result.summary)).toBeLessThan(1_000_000);
    expect(result.summary).toContain(
      "### Pull request #12\n\nThe full report does not fit into this job summary. To see it, delete the comment with the report on the pull request,",
    );
  });

  test("finds a pull request on the second page of the list", async () => {
    const next = "https://api.github.com/repositories/1/pulls?state=open&per_page=100&page=2";
    const routes = {
      "/pulls?state=open&per_page=100": new Reply({ body: [], link: `<${next}>; rel="next"` }),
      "/repositories/1/pulls?state=open&per_page=100&page=2": [pull(1)],
      ...answers(pull(1)),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.outputs.reviewed).toBe("true");
  });

  test("writes nothing when the comment already holds this state", async () => {
    const data = { schema: 1, headSha: shaOf(1), checksDigest: digest };
    const comment = {
      id: 5,
      user: { login: "github-actions[bot]", type: "Bot" },
      body: `<!-- dependency-review:report -->\n<!-- dependency-review:data ${JSON.stringify(data)} -->\n`,
    };
    const routes = {
      ...list(pull(1)),
      ...answers(pull(1)),
      "/issues/1/comments?per_page=100": [comment],
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes).toEqual([]);
    expect(result.outputs).toEqual({ readiness: "", reviewed: "false", "skipped-reason": "" });
    expect(result.summary).toContain("(`already-reviewed`)");
  });

  test("waits for a running check, and goes on with the next pull request", async () => {
    const running = { check_runs: [{ ...checkRuns[0], status: "in_progress", conclusion: null }] };
    const routes = {
      ...list(pull(1), pull(2)),
      ...answers(pull(1), running),
      ...answers(pull(2)),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes.map(({ request }) => request)).toEqual(["POST /issues/2/comments"]);
    expect(result.printed[1]).toMatch(/^Pull request #1: .*`checks-pending`/);
  });

  test("waits for a workflow that is between two jobs", async () => {
    const routes = {
      ...list(pull(1)),
      ...answers(pull(1)),
      [`/actions/runs?head_sha=${shaOf(1)}&per_page=100`]: {
        workflow_runs: [{ id: 8, status: "in_progress" }],
      },
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes).toEqual([]);
    expect(result.summary).toContain("`checks-pending`");
  });

  test("goes on after a problem, and fails at the end", async () => {
    const routes = {
      ...list(pull(1), pull(2)),
      ...answers(pull(1), new Reply({ status: 403 })),
      ...answers(pull(2)),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes.map(({ request }) => request)).toEqual(["POST /issues/2/comments"]);
    expect(result.exitCode).toBe(1);
    expect(result.printed.join("\n")).toMatch(
      /::error::Pull request #1 could not be reviewed: the checks could not/,
    );
  });

  test("reviews the newest commit, and not a pull request that was closed in the meantime", async () => {
    const pushed = pull(1, { head: { ...recorded.head, sha: shaOf(9) } });
    const routes = {
      ...list(pull(1), pull(2)),
      ...answers(pushed),
      ...answers(pull(2)),
      "/pulls/2": pull(2, { state: "closed" }),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.writes.map(({ request }) => request)).toEqual(["POST /issues/1/comments"]);
    expect(result.writes[0]!.body).toContain(shaOf(9));
    expect(result.summary).toContain("`not-open`");
  });

  test("keeps a report in the job summary when its comment cannot be written", async () => {
    const routes = {
      ...list(pull(1)),
      ...answers(pull(1)),
      "POST /issues/1/comments": new Reply({ status: 403 }),
    };
    const result = await runAction({ ...schedule, routes });
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("### Look further? No");
  });

  test("reads the configuration from the checkout", async () => {
    const routes = { ...list(pull(1)), ...answers(pull(1)) };
    const waiting = await runAction({
      ...schedule,
      routes,
      config: JSON.stringify({ requiredChecks: ["late"] }),
    });
    expect(waiting.writes).toEqual([]);
    expect(waiting.summary).toContain("`checks-pending`");
    const wrong = await runAction({
      ...schedule,
      routes,
      config: JSON.stringify({ requiredChecks: "late" }),
    });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.outputs.reviewed).toBe("true");
    expect(wrong.summary.match(/Configuration error/g)).toHaveLength(1);
  });

  test("touches no credential when there is nothing to review", async () => {
    const routes = { ...list(pull(1)), ...answers(pull(1), { check_runs: [] }) };
    const config = JSON.stringify({ requiredChecks: ["late"] });
    const { variablesRead } = await runAction({ ...schedule, routes, config });
    expect([...variablesRead].filter((name) => /SUBQ|ANTHROPIC|ID_TOKEN/.test(name))).toEqual([]);
  });

  test("writes the job summary for each pull request before it starts the next", async () => {
    let atSecond = "";
    const folder = mkdtempSync(join(tmpdir(), "dependency-triage-test-"));
    const file = join(folder, "summary");
    writeFileSync(file, "");
    const routes = {
      ...list(pull(1), pull(2)),
      ...answers(pull(1)),
      ...answers(pull(2)),
      "POST /issues/1/comments": new Reply({ status: 403 }),
      "/pulls/2": () => {
        atSecond ||= readFileSync(file, "utf8");
        return pull(2);
      },
    };
    const env = { GITHUB_STEP_SUMMARY: file };
    await runAction({ ...schedule, routes, env });
    const all = readFileSync(file, "utf8");
    rmSync(folder, { recursive: true });
    expect(atSecond).toContain("### Look further? No");
    expect(all.startsWith(atSecond)).toBe(true);
    expect(all.match(/### Pull request/g)).toHaveLength(2);
  });

  test("ends quietly without a pull request, and fails when the list cannot be read", async () => {
    const none = await runAction({ ...schedule, routes: list() });
    expect(none).toMatchObject({ exitCode: 0, outputs: { reviewed: "false" } });
    expect(none.requests).toHaveLength(1);
    const unreadable = await runAction({ ...schedule, routes: {} });
    expect(unreadable.exitCode).toBe(1);
  });
});
