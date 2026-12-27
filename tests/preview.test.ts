import { describe, expect, test } from "vite-plus/test";
import { preview } from "../scripts/preview.ts";
import { projectFolder } from "./support/project.ts";
import { recordedCase } from "./support/recorded.ts";
import { snapBody } from "./support/snap.ts";

const { pull, commits, diff, checkRuns, statuses } = recordedCase("passing-checks");
const REPO = "schalkneethling/schalkneethling.com";
const env = { GITHUB_TOKEN: "test-token", SUBQ_API_KEY: "test-subq-key" };

/** Answers what the preview reads, and records every request. */
function fakeApi() {
  const requests: { method: string; url: string; authorization: string | null }[] = [];
  const answers: Record<string, unknown> = {
    "/pulls/1457": pull,
    "/pulls/1457/commits?per_page=100": commits,
    [`/commits/${pull.head.sha}/check-runs?per_page=100`]: { check_runs: checkRuns },
    [`/commits/${pull.head.sha}/status?per_page=100`]: { statuses },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { url } = new Request(input);
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? "GET",
      url,
      authorization: headers.get("authorization"),
    });
    if (url === "https://api.subq.ai/v1/systemone") {
      return Response.json(snapBody(JSON.parse(init!.body as string), { breaking: 0.99 }));
    }
    if (headers.get("accept") === "application/vnd.github.diff") {
      return new Response(diff);
    }
    const answer = answers[url.replace(`https://api.github.com/repos/${REPO}`, "")];
    return answer ? Response.json(answer) : new Response("", { status: 404 });
  };
  return { fetch, requests };
}
const checkout = (config = "{}") =>
  projectFolder({
    "package.json": JSON.stringify({ devDependencies: { devalue: "^5.9.0" } }),
    ".github/dependency-triage.json": config,
  });

test("prints the comment, and writes nothing to GitHub", async () => {
  const { fetch, requests } = fakeApi();
  const report = await preview({ args: [REPO, "1457", checkout()], env, fetch });
  expect(report).toContain("(SubQ: breaking)");
  expect(report).toContain(
    "No release note was compared with the code of the project, because the preview does not ask Claude.",
  );
  expect(report.split("\n").at(-1)).toBe("Merge readiness: ready — 10 checks passed");
  const toGitHub = requests.filter(({ url }) => url.startsWith("https://api.github.com/"));
  expect(toGitHub.length).toBeGreaterThan(0);
  for (const { method, authorization } of toGitHub) {
    expect(method).toBe("GET");
    expect(authorization).toBe("Bearer test-token");
  }
  const others = requests.filter((request) => !toGitHub.includes(request));
  expect(new Set(others.map(({ url }) => url))).toEqual(
    new Set(["https://api.subq.ai/v1/systemone"]),
  );
  expect(others[0]!.authorization).toBe("Bearer test-subq-key");
});

test("does not ask Claude where its sign-in would work", async () => {
  const { fetch, requests } = fakeApi();
  const ids = Object.fromEntries(
    ["federation-rule-id", "organization-id", "service-account-id", "workspace-id"].map((name) => [
      `INPUT_ANTHROPIC-${name.toUpperCase()}`,
      "test-id",
    ]),
  );
  const job = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?a=b",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test",
  };
  await preview({ args: [REPO, "1457", checkout()], env: { ...env, ...ids, ...job }, fetch });
  const hosts = new Set(requests.map(({ url }) => new URL(url).host));
  expect(hosts).toEqual(new Set(["api.github.com", "api.subq.ai"]));
});

test("follows the configuration of the checkout", async () => {
  const { fetch, requests } = fakeApi();
  const report = await preview({
    args: [REPO, "1457", checkout('{"maxItems":0}')],
    env,
    fetch,
  });
  expect(report).toContain("the configuration allows no use of a model");
  expect(requests.map(({ url }) => url).join()).not.toContain("subq");
});

describe("sends nothing", () => {
  test.each<[string, string[], Record<string, string>, string]>([
    ["without arguments", [], env, "Usage"],
    ["without a checkout", [REPO, "1457"], env, "Usage"],
    ["when the repository has another form", ["x/../y", "1457", "."], env, "Usage"],
    ["when the number is none", [REPO, "1457x", "."], env, "Usage"],
    ["without a token", [REPO, "1457", "."], {}, "GITHUB_TOKEN is empty"],
  ])("%s", async (_case, args, variables, message) => {
    const { fetch, requests } = fakeApi();
    await expect(preview({ args, env: variables, fetch })).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });

  test("when the configuration has an error", async () => {
    const { fetch, requests } = fakeApi();
    const args = [REPO, "1457", checkout('{"maxItems":"x"}')];
    await expect(preview({ args, env, fetch })).rejects.toThrow("maxItems must be");
    expect(requests).toEqual([]);
  });
});
