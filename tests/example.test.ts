import { readFileSync } from "node:fs";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { describe, expect, test } from "vite-plus/test";
import { parse } from "yaml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const text = read("examples/dependency-triage.yml");
const example = parse(text);
const { review } = example.jobs;
const readme = read("README.md");

/** Evaluates the `if` of the job with GitHub's own expression library. */
function starts(event_name: string, event: object = {}): boolean {
  const { tokens } = new Lexer(review.if).lex();
  const expression = new Parser(tokens, ["github"], []).parse();
  const context = JSON.parse(JSON.stringify({ github: { event_name, event } }), data.reviver);
  return new Evaluator(expression, context).evaluate().coerceString() === "true";
}

describe("the filter of the example workflow", () => {
  const DEPENDABOT = "dependabot/npm_and_yarn/devalue-5.9.3";
  const workflowRun = (event: string, head_branch: string) => ({
    workflow_run: { event, head_branch },
  });
  const checkRun = (head_branch: string | null) => ({
    check_run: { check_suite: { head_branch } },
  });
  const status = (...names: string[]) => ({
    state: "success",
    branches: names.map((name) => ({ name })),
  });

  test.each([
    ["schedule", {}],
    ["workflow_dispatch", { inputs: { "pull-request": "1457" } }],
    ["workflow_run", workflowRun("pull_request", DEPENDABOT)],
    ["workflow_run", workflowRun("pull_request_target", DEPENDABOT)],
    ["check_run", checkRun(DEPENDABOT)],
    ["status", status(DEPENDABOT)],
    // A commit of main that a Dependabot branch contains. The Action's gate stops this one.
    ["status", status("main", DEPENDABOT)],
  ])("%s %j starts the review", (name, event) => {
    expect(starts(name, event)).toBe(true);
  });

  test.each([
    ["workflow_run", workflowRun("push", "main")],
    ["workflow_run", workflowRun("push", DEPENDABOT)],
    ["workflow_run", workflowRun("pull_request", "feature/x")],
    ["check_run", checkRun("main")],
    ["check_run", checkRun(null)],
    ["status", status("main")],
    ["status", { ...status(DEPENDABOT), state: "pending" }],
    ["status", status("feature/dependabot/x")],
    ["status", status()],
  ])("%s %j is skipped", (name, event) => {
    expect(starts(name, event)).toBe(false);
  });
});

describe("the example workflow", () => {
  test("pins every action to a commit, with the version in a comment", () => {
    const uses = text.split("\n").filter((line) => /^\s*(?:- )?uses:/.test(line));
    expect(uses).toHaveLength(2);
    for (const line of uses) {
      expect(line).toMatch(/uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  test("checks out the default branch, and runs nothing but the Action", () => {
    const [checkout, action] = review.steps;
    expect(review.steps).toHaveLength(2);
    expect(checkout.with).toEqual({
      ref: "${{ github.event.repository.default_branch }}",
      "persist-credentials": false,
    });
    expect(action.uses).toMatch(/^schalkneethling\/dependency-triage@/);
  });

  test("has the permissions of the README, and no others", () => {
    const listed = [...readme.matchAll(/^\| `([a-z-]+): (read|write)` /gm)];
    expect(example.permissions).toEqual({});
    expect(Object.fromEntries(listed.map(([, name, level]) => [name, level]))).toEqual(
      review.permissions,
    );
    expect(review.permissions["id-token"]).toBe("write");
  });

  test("passes only inputs that the Action has, or that #12 and #14 add", () => {
    const { inputs } = parse(read("action.yml"));
    // Take a name off this list when action.yml declares it.
    const planned = [
      "subq-api-key",
      "anthropic-federation-rule-id",
      "anthropic-organization-id",
      "anthropic-service-account-id",
      "anthropic-workspace-id",
    ];
    const passed = Object.keys(review.steps[1].with);
    expect(passed.filter((name) => !Object.hasOwn(inputs, name))).toEqual(planned);
  });

  test("reads the Anthropic IDs from repository variables", () => {
    const ids = Object.entries(review.steps[1].with).filter(([name]) =>
      name.startsWith("anthropic-"),
    );
    expect(ids).toHaveLength(4);
    for (const [name, value] of ids) {
      const variable = name.replaceAll("-", "_").toUpperCase();
      expect(value).toBe(`\${{ vars.${variable} }}`);
      expect(readme).toContain(`gh variable set ${variable} `);
    }
  });

  test("listens for the start and the end of each workflow", () => {
    expect(example.on.workflow_run.types).toEqual(["requested", "completed"]);
  });

  test("lets one run at a time work, and drops none that waits", () => {
    expect(review.concurrency).toEqual({ group: "dependency-triage", queue: "max" });
  });
});

describe("the federation rule in the README", () => {
  const rule = JSON.parse(/```json\n(\s*\{\s*"name"[^]*?)```/.exec(readme)![1]!);

  test("trusts one workflow file on the default branch of one repository", () => {
    expect(rule.match).toEqual({
      subject_prefix: "repo:octo-org@123456/octo-repo@456789:ref:refs/heads/main",
      audience: "https://api.anthropic.com",
      claims: {
        repository_id: "456789",
        repository_owner_id: "123456",
        workflow_ref: "octo-org/octo-repo/.github/workflows/dependency-triage.yml@refs/heads/main",
        ref: "refs/heads/main",
        runner_environment: "github-hosted",
      },
      condition: expect.any(String),
    });
    expect(rule).toMatchObject({ oauth_scope: "workspace:inference", token_lifetime_seconds: 600 });
  });

  test("lists the events that start the example workflow", () => {
    const events = /^claims\.event_name in (\[.*\])$/.exec(rule.match.condition)![1]!;
    expect(JSON.parse(events).sort()).toEqual(Object.keys(example.on).sort());
  });
});

test("no Anthropic API key is asked for", () => {
  for (const path of ["README.md", "action.yml", "examples/dependency-triage.yml", ".env.schema"]) {
    expect(read(path)).not.toContain("ANTHROPIC_API_KEY");
  }
});
