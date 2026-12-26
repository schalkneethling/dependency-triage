import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { investigationLimits } from "../src/investigate.ts";
import { textProviders } from "../src/providers/index.ts";
import { ids, job, TOKEN_HOST } from "./support/claude.ts";
import { recordedCase } from "./support/recorded.ts";
import { Reply, runAction } from "./support/run.ts";
import { snapBody } from "./support/snap.ts";

// Until #15, no review asks a text model. These tests run the whole Action.

const passing = recordedCase("passing-checks");
const SHA = passing.pull.head.sha;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const untriaged = {
  provider: "SubQ",
  model: "m",
  total: 1,
  items: [],
  isUsed: false,
  tokens: { input: 0, output: 0 },
  notes: [],
  limits: [],
};

/** Reviews the recorded pull request #1457. By default, each release note needs a closer look. */
async function reviewWith(more: Partial<Parameters<typeof runAction>[0]> = {}) {
  let isDone = false;
  const running = runAction({
    event: "workflow_dispatch",
    subq: (request) => snapBody(request, { breaking: 0.99 }),
    ...more,
    inputs: { "pull-request": "1457", ...more.inputs },
    routes: {
      "/pulls/1457": passing.pull,
      [`/commits/${SHA}/check-runs?per_page=100`]: { check_runs: passing.checkRuns },
      [`/commits/${SHA}/status?per_page=100`]: { statuses: passing.statuses },
      "/issues/1457/comments?per_page=100": [],
      "/pulls/1457/commits?per_page=100": passing.commits,
      "/pulls/1457 as a diff": new Reply({ raw: passing.diff }),
      ...more.routes,
    },
  }).finally(() => (isDone = true));
  while (!isDone) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  const result = await running;
  return { ...result, comment: result.writes[0]?.body ?? "" };
}

const foreign = ({ requests }: { requests: string[] }) =>
  requests.filter((path) => path.includes(TOKEN_HOST) || path.includes("anthropic"));
const LIMIT = "No release note was compared with the code of the project, because";

describe("federation that is not configured", () => {
  test("leaves the other sections, and the comment says what is missing", async () => {
    const result = await reviewWith({ env: job });
    const { comment, exitCode } = result;
    expect(exitCode).toBe(0);
    expect(comment).toContain("Merge readiness: ready");
    expect(comment).toContain(
      `${LIMIT} Anthropic federation is not configured. The [setup guide](https://github.com/schalkneethling/dependency-triage#step-2-`,
    );
    expect(comment.indexOf(LIMIT)).toBeGreaterThan(comment.indexOf("Could not verify"));
    expect(foreign(result)).toEqual([]);
  });

  test("is not mentioned when no release note needs a closer look", async () => {
    const { comment } = await reviewWith({ subq: undefined });
    expect(comment).toContain("Merge readiness: ready");
    expect(comment).not.toContain(LIMIT);
  });

  test("is mentioned when one of many release notes needs a closer look", async () => {
    let count = 0;
    const { comment } = await reviewWith({
      subq: (request) => snapBody(request, count++ === 0 ? { breaking: 0.99 } : {}),
    });
    expect(comment).toContain(LIMIT);
  });

  test("is mentioned when SubQ sorted nothing", async () => {
    const { comment } = await reviewWith({ inputs: { "subq-api-key": "" } });
    expect(comment).toContain(LIMIT);
  });
});

test.each([
  ["turned off", { isAllowed: false }, []],
  ["allowed", { isAllowed: true }, [expect.stringContaining(LIMIT)]],
])("the setup is mentioned only when models may work: %s", (_case, more, expected) => {
  const triage = { ...untriaged, ...more };
  expect(investigationLimits(triage, textProviders[0]!, {})).toEqual(expected);
});

test("a job without the permission for tokens is told so", async () => {
  const { comment } = await reviewWith({ env: ids });
  expect(comment).toContain(`${LIMIT} the job does not have the permission \`id-token: write\``);
});

test("federation that is configured asks for no token yet", async () => {
  const result = await reviewWith({ env: { ...ids, ...job } });
  expect(result.comment).not.toContain(LIMIT);
  expect(foreign(result)).toEqual([]);
  expect(result.printed.join("\n")).not.toContain("add-mask");
});

const byAnotherAuthor = { ...passing.pull, user: { login: "octocat", type: "User" } };
const unfinished = passing.checkRuns.map((run) => ({
  ...run,
  status: "in_progress",
  conclusion: null,
}));
test.each<[string, Partial<Parameters<typeof runAction>[0]>]>([
  ["the author is not Dependabot", { routes: { "/pulls/1457": byAnotherAuthor } }],
  [
    "a check is not finished",
    {
      event: "schedule",
      inputs: { "pull-request": "" },
      routes: {
        "/pulls?state=open&per_page=100": [passing.pull],
        [`/commits/${SHA}/check-runs?per_page=100`]: { check_runs: unfinished },
      },
    },
  ],
])("a run that ends because %s reads nothing about tokens", async (_case, more) => {
  const result = await reviewWith({ ...more, env: { ...ids, ...job } });
  expect(result.writes).toEqual([]);
  expect(result.requests).not.toEqual([]);
  expect(foreign(result)).toEqual([]);
  for (const name of [...Object.keys(ids), ...Object.keys(job)]) {
    expect(result.variablesRead).not.toContain(name);
  }
});

test("an unknown text-provider fails the run before any request", async () => {
  const result = await reviewWith({ inputs: { "text-provider": "openai" } });
  expect(result.exitCode).toBe(1);
  expect(result.requests).toEqual([]);
  expect(result.summary).toContain("text-provider must be one of these: anthropic");
});
