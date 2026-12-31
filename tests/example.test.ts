import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { describe, expect, test } from "vite-plus/test";
import { parse } from "yaml";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const load = (path: string) => ({ path, text: read(path), workflow: parse(read(path)) });
const automatic = load("examples/dependency-triage.yml");
const onRequest = load("examples/on-request.yml");
const examples = [automatic, onRequest];
const { workflow: example } = automatic;
const { review } = example.jobs;
const readme = read("README.md");

/** Evaluates the `if` of a job with GitHub's own expression library. */
function runs(job: { if: string }, github: object): boolean {
  // GitHub runs a job for every value that is not falsy, and not only for true.
  const { tokens } = new Lexer(`!!(${job.if})`).lex();
  const expression = new Parser(tokens, ["github"], []).parse();
  const context = JSON.parse(JSON.stringify({ github }), data.reviver);
  return new Evaluator(expression, context).evaluate().coerceString() === "true";
}
const starts = (event_name: string, event: object = {}) => runs(review, { event_name, event });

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

describe("the example workflow for reviews on request", () => {
  const { request, review } = onRequest.workflow.jobs;
  const comment = (body: string, issue: object = {}) => ({
    event_name: "issue_comment",
    ref: "refs/heads/main",
    event: {
      repository: { default_branch: "main" },
      comment: { body },
      issue: { pull_request: { url: "x" }, user: { login: "dependabot[bot]" }, ...issue },
    },
  });
  const byHand = (ref: string) => ({
    event_name: "workflow_dispatch",
    ref,
    event: { repository: { default_branch: "main" } },
  });

  test.each([
    ["the command", comment("dependency-triage review")],
    ["the command with text after it", comment("dependency-triage review\r\n\r\nThanks!")],
  ])("%s starts the request", (_name, github) => {
    expect(runs(request, github)).toBe(true);
    expect(runs(review, github)).toBe(false);
  });

  test.each([
    ["another comment", comment("Looks good")],
    ["a quoted command", comment("> dependency-triage review")],
    ["the command inside a sentence", comment("I like the dependency-triage review")],
    ["a comment on an issue", comment("dependency-triage review", { pull_request: undefined })],
    [
      "a pull request of a person",
      comment("dependency-triage review", { user: { login: "octocat" } }),
    ],
  ])("%s starts nothing", (_name, github) => {
    expect(runs(request, github)).toBe(false);
    expect(runs(review, github)).toBe(false);
  });

  test("a manual run reviews only from the default branch", () => {
    expect(runs(review, byHand("refs/heads/main"))).toBe(true);
    expect(runs(review, byHand("refs/heads/other"))).toBe(false);
    expect(runs(review, byHand("refs/tags/main"))).toBe(false);
    expect(runs(request, byHand("refs/heads/main"))).toBe(false);
  });

  test("only a new comment starts a run, and not one that was edited", () => {
    expect(onRequest.workflow.on.issue_comment).toEqual({ types: ["created"] });
  });

  test("the request holds no key, and cannot get a token for Anthropic", () => {
    expect(request.permissions).toEqual({ actions: "write", "pull-requests": "write" });
    expect(JSON.stringify(request)).not.toMatch(/secrets\.|vars\.|uses/);
    // The text of a comment or a name in the script itself could add commands to it.
    expect(request.steps).toHaveLength(1);
    expect(request.steps[0].run).not.toContain("${{");
  });

  describe("the script of the request", () => {
    /** Runs the script with a stand-in for `gh`, which writes down how it was called. */
    function runScript(permission: string, refused = "nothing") {
      const folder = mkdtempSync(join(tmpdir(), "dependency-triage-"));
      try {
        const log = join(folder, "calls");
        writeFileSync(log, "");
        const gh = `#!/usr/bin/env bash
echo "$*" >> "$LOG"
if [[ "$*" == *permission* ]]; then [[ "$PERMISSION" == error ]] && exit 1; echo "$PERMISSION"; fi
if [[ "$*" == *"$REFUSED"* ]]; then exit 1; fi
`;
        writeFileSync(join(folder, "gh"), gh);
        chmodSync(join(folder, "gh"), 0o755);
        // The runner starts bash with these options when the step names no shell of its own.
        const { status } = spawnSync("bash", ["-eo", "pipefail", "-c", request.steps[0].run], {
          env: {
            PATH: `${folder}${delimiter}${process.env.PATH}`,
            LOG: log,
            PERMISSION: permission,
            REFUSED: refused,
            GH_REPO: "octo-org/octo-repo",
            BRANCH: "main",
            AUTHOR: "octocat",
            COMMENT: "99",
            PULL_REQUEST: "1457",
          },
        });
        return { status, calls: readFileSync(log, "utf8").trim().split("\n") };
      } finally {
        rmSync(folder, { recursive: true });
      }
    }
    const question =
      "api repos/octo-org/octo-repo/collaborators/octocat/permission --jq .permission";

    test.each(["admin", "write"])("starts the review for the permission %s", (permission) => {
      expect(runScript(permission)).toEqual({
        status: 0,
        calls: [
          question,
          "workflow run dependency-triage.yml --ref main -f pull-request=1457",
          "api repos/octo-org/octo-repo/issues/comments/99/reactions -f content=eyes --silent",
        ],
      });
    });

    test.each(["read", "none", ""])("starts nothing for the permission '%s'", (permission) => {
      expect(runScript(permission)).toEqual({ status: 0, calls: [question] });
    });

    test("does not fail when only the reaction is refused", () => {
      const { status, calls } = runScript("write", "reactions");
      expect(status).toBe(0);
      expect(calls).toHaveLength(3);
    });

    test("fails without a reaction when the review could not be started", () => {
      const { status, calls } = runScript("write", "workflow run");
      expect(status).toBe(1);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatch(/^workflow run /);
    });

    test("fails and starts nothing when the permission cannot be read", () => {
      expect(runScript("error")).toEqual({ status: 1, calls: [question] });
    });
  });
});

describe.each(examples)("the example workflow $path", ({ text, workflow }) => {
  const { review } = workflow.jobs;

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
    expect(workflow.permissions).toEqual({});
    expect(Object.fromEntries(listed.map(([, name, level]) => [name, level]))).toEqual(
      review.permissions,
    );
    expect(review.permissions["id-token"]).toBe("write");
  });

  test("passes only inputs that the Action has", () => {
    const { inputs } = parse(read("action.yml"));
    const passed = Object.keys(review.steps[1].with);
    expect(passed.filter((name) => !Object.hasOwn(inputs, name))).toEqual([]);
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

  test("lets one run at a time work, and drops none that waits", () => {
    expect(review.concurrency).toEqual({ group: "dependency-triage", queue: "max" });
    expect(workflow.concurrency).toBeUndefined();
  });
});

test("the automatic example listens for the start and the end of each workflow", () => {
  expect(example.on.workflow_run.types).toEqual(["requested", "completed"]);
});

describe("the federation rules in the README", () => {
  const [rule, shared] = [...readme.matchAll(/```json\n(\s*\{\s*"name"[^]*?)```/g)].map(
    ([, json]) => JSON.parse(json!),
  );

  test("trusts one workflow file on the default branch of one repository", () => {
    expect(rule.match).toEqual({
      subject_prefix: "repo:octo-org@123456/octo-repo@456789:ref:refs/heads/main",
      audience: "https://api.anthropic.com",
      claims: {
        repository_id: "456789",
        repository_owner: "octo-org",
        repository_owner_id: "123456",
        workflow_ref: "octo-org/octo-repo/.github/workflows/dependency-triage.yml@refs/heads/main",
        ref: "refs/heads/main",
        runner_environment: "github-hosted",
        event_name: "workflow_dispatch",
      },
    });
    expect(rule).toMatchObject({ oauth_scope: "workspace:inference", token_lifetime_seconds: 600 });
  });

  test("keep every check when one rule is for several repositories", () => {
    const { repository_id, workflow_ref, ...claims } = rule.match.claims;
    expect(shared).toEqual({
      ...rule,
      match: {
        subject_prefix: "repo:octo-org*",
        audience: rule.match.audience,
        claims,
        condition: `claims.repository_id in ["${repository_id}", "567890"] && claims.workflow_ref.endsWith("${workflow_ref.replace("octo-org/octo-repo", "")}")`,
      },
    });
  });

  test("lists the events that start the automatic example", () => {
    const events = /`claims\.event_name in (\[.*?\])`/.exec(readme)![1]!;
    expect(JSON.parse(events).sort()).toEqual(Object.keys(example.on).sort());
  });
});

test("no Anthropic API key is asked for", () => {
  for (const path of ["README.md", "action.yml", ".env.schema", ...examples.map((e) => e.path)]) {
    expect(read(path)).not.toContain("ANTHROPIC_API_KEY");
  }
});
