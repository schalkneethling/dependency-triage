import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { TriageProvider } from "../src/providers/triage/types.ts";
import thresholds from "../src/thresholds.json" with { type: "json" };
import { recordedCase } from "./support/recorded.ts";
import { Reply, runAction } from "./support/run.ts";
import { type Said, snapBody, type SnapRequest } from "./support/snap.ts";

// The whole Action with a fake SubQ, for the recorded pull request #1457 and its 11 release notes.

const passing = recordedCase("passing-checks");
const SHA = passing.pull.head.sha;
const LIST = "/issues/1457/comments?per_page=100";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const saying = (said: Said) => (request: SnapRequest) => snapBody(request, said);
const earlier = (modelReviews: number) => ({
  id: 5,
  user: { login: "github-actions[bot]", type: "Bot" },
  body: `<!-- dependency-review:report -->\n<!-- dependency-review:data ${JSON.stringify({ schema: 1, headSha: "0".repeat(40), modelReviews })} -->\n\nx`,
});

async function reviewWith({
  comments = [],
  ...more
}: Partial<Parameters<typeof runAction>[0]> & { comments?: unknown[] } = {}) {
  let isDone = false;
  const running = runAction({
    event: "workflow_dispatch",
    ...more,
    inputs: { "pull-request": "1457", ...more.inputs },
    routes: {
      "/pulls/1457": passing.pull,
      [`/commits/${SHA}/check-runs?per_page=100`]: { check_runs: passing.checkRuns },
      [`/commits/${SHA}/status?per_page=100`]: { statuses: passing.statuses },
      [LIST]: comments,
      "/pulls/1457/commits?per_page=100": passing.commits,
      "/pulls/1457 as a diff": new Reply({ raw: passing.diff }),
      ...more.routes,
    },
  }).finally(() => (isDone = true));
  while (!isDone) {
    await vi.advanceTimersByTimeAsync(1_000); // the waits between retries
  }
  const result = await running;
  const comment = result.writes[0]?.body ?? "";
  const data = JSON.parse(/dependency-review:data (.*?) -->/.exec(comment)?.[1] ?? "{}");
  return { ...result, comment, full: result.summary, data };
}
const LINK = "[`devalue`](https://redirect.github.com/sveltejs/devalue/releases)";

test("only routine changes need no closer look, and no other service is asked", async () => {
  const { comment, full, data, asked, requests, exitCode } = await reviewWith();
  expect(asked).toHaveLength(11);
  expect(comment).toContain(
    "### Look further? No\n\n**Before merging:** nothing found.\n\n#### Checks\n\nPassed: 10\n\n#### Updates",
  );
  expect(full).toContain("SubQ found only routine changes in the 11 release notes that it read.\n");
  // The stub answers 404 for every other host, and it records the request.
  expect(requests.filter((request) => !/^(?:POST )?\/repos\//.test(request))).toEqual([]);
  expect(data).toMatchObject({
    engines: ["subq-snap-1.3"],
    tokens: { "subq-snap-1.3": { input: 1100, output: 0 } },
    modelReviews: 1,
  });
  expect(exitCode).toBe(0);
});

test("what SubQ found is in the comment", async () => {
  const { comment, full } = await reviewWith({ subq: saying({ breaking: 0.93 }) });
  expect(comment).toContain("- **Breaking:** The release note says: ");
  expect(full).toContain("Of the 11 release notes that SubQ read, 11 need a closer look.");
  expect(full.split("### Breaking changes")[1]).toMatch(
    /^\n\nNo use of `devalue` was found, but another package can load it, .+\n\n- `devalue` `5\.9\.3`, under "Patch Changes": .+ \(SubQ: breaking\)\.\n/,
  );
});

test("without a key, the comment says so, and has everything else", async () => {
  const result = await reviewWith({ inputs: { "subq-api-key": "" } });
  const { comment, full, data, asked, exitCode } = result;
  expect(asked).toEqual([]);
  expect(full).toContain("What the release notes say was not analyzed");
  expect(comment).toContain(
    "The release notes were not analyzed, because no SubQ key reached this run. Store the key in the Actions secrets of the repository, and pass it to the input `subq-api-key`.",
  );
  expect(comment).toContain("| `devalue` | `5.9.0` | `5.9.3` | patch | development | B |");
  expect(full).toContain("- `devalue`: 11 release notes for");
  expect(data).toMatchObject({ engines: [], tokens: {}, modelReviews: 0 });
  expect(exitCode).toBe(0);
});

test.each([
  [401, "authentication_error"],
  [402, "insufficient_credits"],
  [403, "permission_error"],
])("a key that SubQ rejects with %i is tried once", async (status, error_type) => {
  const { comment, data, asked } = await reviewWith({
    subq: () => new Reply({ status, body: { detail: { error_type, message: "no" } } }),
  });
  expect(asked).toHaveLength(1);
  expect(comment).toContain(
    `- ${LINK}: 11 items could not be triaged, because SubQ rejected the key (${status}, \`${error_type}\`).`,
  );
  expect(data).toMatchObject({ engines: [], modelReviews: 0 });
});

test("when SubQ is down, the comment links to the release notes", async () => {
  const { comment, asked, requests } = await reviewWith({ subq: () => new Reply({ status: 503 }) });
  expect(asked).toHaveLength(5);
  expect(comment).toContain(
    `- ${LINK}: 11 items could not be triaged, because SubQ did not answer (503).`,
  );
  expect(requests.filter((request) => !/^(?:POST )?\/repos\//.test(request))).toEqual([]);
});

test("the limit of reviews with a model stops the requests, and stays reached", async () => {
  const { comment, data, asked } = await reviewWith({
    comments: [earlier(5)],
    config: '{"maxModelReviews":5}',
  });
  expect(asked).toEqual([]);
  expect(comment).toContain("reached its limit of 5 reviews with a model (`maxModelReviews`).");
  expect(data).toMatchObject({ engines: [], modelReviews: 5 });
});

test("the last review below the limit still uses the model", async () => {
  const { data, asked } = await reviewWith({ comments: [earlier(4)] });
  expect(asked).toHaveLength(11);
  expect(data.modelReviews).toBe(5);
});

describe("a review with a model that is not posted", () => {
  const moved = { ...passing.pull, head: { ...passing.pull.head, sha: "1".repeat(40) } };
  const meanwhile = (more: object) => {
    let reads = 0;
    return { "/pulls/1457": () => (reads++ === 0 ? passing.pull : moved), ...more };
  };
  /** Without the reply to the person who asked, which is not about the count. */
  const reportWrites = ({ writes }: Awaited<ReturnType<typeof runAction>>) =>
    writes.filter(({ body }) => !body.startsWith("<!-- dependency-review:notice -->"));

  test("counts in the report, whose text stays", async () => {
    const result = await reviewWith({ comments: [earlier(4)], routes: meanwhile({}) });
    const { data, exitCode, outputs } = result;
    const writes = reportWrites(result);
    expect(outputs["skipped-reason"]).toBe("head-moved");
    expect(writes.map(({ request }) => request)).toEqual(["PATCH /issues/comments/5"]);
    expect(writes[0]!.body).toBe(earlier(5).body);
    expect(data.modelReviews).toBe(5);
    expect(exitCode).toBe(0);
  });

  test("counts when the checks cannot be read again", async () => {
    let reads = 0;
    const { writes, exitCode, printed } = await reviewWith({
      comments: [earlier(4)],
      routes: {
        [`/commits/${SHA}/check-runs?per_page=100`]: () =>
          reads++ === 0 ? { check_runs: passing.checkRuns } : new Reply({ status: 403 }),
      },
    });
    expect(writes).toEqual([{ request: "PATCH /issues/comments/5", body: earlier(5).body }]);
    expect(printed.join("\n")).toContain("The comment could not be written");
    expect(exitCode).toBe(1);
  });

  test("is not sent when GitHub refused the report itself", async () => {
    const { writes } = await reviewWith({
      comments: [earlier(4)],
      routes: { "PATCH /issues/comments/5": new Reply({ status: 403 }) },
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.body).toContain("### Look further?");
  });

  test("does not count when no model answered", async () => {
    const result = await reviewWith({
      comments: [earlier(4)],
      inputs: { "subq-api-key": "" },
      routes: meanwhile({}),
    });
    expect(reportWrites(result)).toEqual([]);
  });

  test("posts no report when there is none", async () => {
    const result = await reviewWith({ routes: meanwhile({}) });
    expect([reportWrites(result), result.exitCode]).toEqual([[], 0]);
  });

  test("is counted once when the update answered 502 but was applied", async () => {
    let isApplied = false;
    const result = await reviewWith({
      routes: meanwhile({
        [LIST]: () => [earlier(isApplied ? 5 : 4)],
        "PATCH /issues/comments/5": () => {
          isApplied = true;
          return new Reply({ status: 502 });
        },
      }),
    });
    expect(reportWrites(result)).toHaveLength(1);
  });

  test("fails the run when it cannot be counted", async () => {
    const { printed, exitCode } = await reviewWith({
      comments: [earlier(4)],
      routes: meanwhile({ "PATCH /issues/comments/5": new Reply({ status: 403 }) }),
    });
    expect(exitCode).toBe(1);
    expect(printed.join("\n")).toContain("The use of a model could not be counted");
  });
});

describe("the provider", () => {
  test.each(["haiku", ""])("%j is not known", async (id) => {
    const result = await reviewWith({ inputs: { "triage-provider": id } });
    expect(result.exitCode).toBe(1);
    expect(result.printed).toEqual([
      "::error::Configuration error: triage-provider must be one of these: subq",
    ]);
    expect([result.requests, result.asked]).toEqual([[], []]);
    expect([...result.variablesRead].filter((name) => /KEY|TOKEN/.test(name))).toEqual([]);
    expect(result.outputs).toEqual({ readiness: "", reviewed: "false", "skipped-reason": "" });
  });

  test("with thresholds decides in the same way as SubQ", async () => {
    // The comments have the time of the review, and a minute can end between the two.
    vi.setSystemTime("2026-12-30T09:12:34Z");
    onTestFinished(() => void vi.useRealTimers());
    const said: Said = { breaking: 0.3, security: 0.9 };
    const fake: TriageProvider = {
      id: "fake",
      name: "Fake",
      model: "fake-1",
      keyInput: "fake-key",
      connect: () => async (_state, questions) => ({
        answers: snapBody({ model: "", questions } as unknown as SnapRequest, said)
          .answers as never,
        tokens: { input: 100, output: 0 },
      }),
    };
    Object.assign(thresholds, { fake: { "fake-1": thresholds.subq["subq-snap-1.3"] } });
    onTestFinished(() => void Reflect.deleteProperty(thresholds, "fake"));
    const viaFake = await reviewWith({
      inputs: { "triage-provider": "fake", "fake-key": "x" },
      providers: [fake],
    });
    const viaSubq = await reviewWith({ subq: saying(said) });
    expect(viaFake.asked).toEqual([]);
    expect(viaFake.data).toMatchObject({ engines: ["fake-1"], modelReviews: 1 });
    expect(viaFake.comment.replaceAll("Fake", "SubQ").replaceAll("fake-1", "subq-snap-1.3")).toBe(
      viaSubq.comment,
    );
  });

  test("without thresholds is not used", async () => {
    const connect = vi.fn();
    const other: TriageProvider = {
      id: "other",
      name: "Other",
      model: "other-1",
      keyInput: "other-key",
      connect,
    };
    const { comment, variablesRead } = await reviewWith({
      inputs: { "triage-provider": "other" },
      providers: [other],
    });
    expect(connect).not.toHaveBeenCalled();
    expect(variablesRead).not.toContain("INPUT_OTHER-KEY");
    expect(comment).toContain("triage is not calibrated for `other` with the model `other-1`.");
    expect(comment).toContain("| `devalue` | `5.9.0` | `5.9.3` | patch | development | B |");
  });
});
