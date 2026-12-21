// Runs the shell functions that scratch-repo/.github/workflows/probe.yml defines in its
// top-level env against the local stub, with the same shell flags GitHub uses for bash
// steps (bash --noprofile --norc -eo pipefail). It needs bash, curl, and jq, which the
// ubuntu-latest runner image lists.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { startStub } from "./stub-server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOKEN = "ghs_stubworkflowtoken";
let workDir;
let functions;

// Reads a block scalar such as "  PROBE_CALL_FUNCTION: |" from the workflow's env map:
// every following line indented by at least four spaces, or blank, belongs to it.
function blockScalar(yaml, name) {
  const lines = yaml.split("\n");
  const start = lines.indexOf(`  ${name}: |`);
  assert.ok(start >= 0, `${name} is defined in probe.yml`);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith("    ")) break;
    body.push(line.slice(4));
  }
  return body.join("\n").trimEnd();
}

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "dt-spike-1-probe-"));
  const yaml = await readFile(join(here, "scratch-repo/.github/workflows/probe.yml"), "utf8");
  functions = {
    PROBE_CALL_FUNCTION: blockScalar(yaml, "PROBE_CALL_FUNCTION"),
    PROBE_COMMENT_FUNCTION: blockScalar(yaml, "PROBE_COMMENT_FUNCTION"),
  };
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

// Asynchronous on purpose: the stub server lives in this process, so a synchronous spawn
// would block the event loop and curl would never get an answer.
function runStep(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: workDir,
      env: { PATH: process.env.PATH, ...functions, ...env },
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

const commentStep = 'eval "$PROBE_CALL_FUNCTION"\neval "$PROBE_COMMENT_FUNCTION"\ncomment_round_trip\n';

function commentEnv(stub, overrides = {}) {
  return {
    GITHUB_API_URL: stub.url,
    GH_TOKEN: TOKEN,
    REPO: "octo/scratch",
    OWNER: "octo",
    PAYLOAD_PR: "5",
    HEAD_BRANCH: "dependabot/github_actions/actions/checkout-7.0.1",
    RUN_ATTEMPT: "1",
    MARKER: "dt-spike-1 pull-requests-write",
    ...overrides,
  };
}

// The pull request as GET /repos/{owner}/{repo}/pulls/{pull_number} returns it, trimmed to
// the two fields the provenance check reads: user.login and head.repo.full_name.
function pullFrom(login, headRepo = "octo/scratch") {
  return { status: 200, body: { user: { login }, head: { repo: { full_name: headRepo } } } };
}

describe("probe.yml shell functions against the stub", () => {
  test("lists, creates, and updates a comment, and never prints the token", async () => {
    const stub = await startStub({
      "GET /repos/octo/scratch/pulls/5": pullFrom("dependabot[bot]"),
      "GET /repos/octo/scratch/issues/5/comments": { status: 200, body: [] },
      "POST /repos/octo/scratch/issues/5/comments": ({ body }) => {
        assert.match(JSON.parse(body).body, /^<!-- dt-spike-1 pull-requests-write -->\n/);
        return { status: 201, body: { id: 99 } };
      },
      "PATCH /repos/octo/scratch/issues/comments/99": ({ body }) => {
        assert.match(JSON.parse(body).body, /updated in place/);
        return { status: 200, body: { id: 99 } };
      },
    });
    try {
      const { status, output } = await runStep(commentStep, commentEnv(stub));
      assert.equal(status, 0, output);
      assert.match(output, /GET \/repos\/octo\/scratch\/issues\/5\/comments\?per_page=100 -> 200/);
      assert.match(output, /POST \/repos\/octo\/scratch\/issues\/5\/comments -> 201/);
      assert.match(output, /PATCH \/repos\/octo\/scratch\/issues\/comments\/99 -> 200/);
      assert.ok(!output.includes(TOKEN), "the token is never printed");
      assert.deepEqual(stub.errors, []);
      assert.ok(stub.requests.every((request) => request.headers.authorization === `Bearer ${TOKEN}`));
    } finally {
      await stub.close();
    }
  });

  test("records a refused create with the permission header, and skips the update", async () => {
    const stub = await startStub({
      "GET /repos/octo/scratch/pulls/5": pullFrom("dependabot[bot]"),
      "GET /repos/octo/scratch/issues/5/comments": { status: 200, body: [] },
      "POST /repos/octo/scratch/issues/5/comments": {
        status: 403,
        headers: { "x-accepted-github-permissions": "issues=write; pull_requests=write" },
        body: { message: "Resource not accessible by integration", status: "403" },
      },
    });
    try {
      const { status, output } = await runStep(commentStep, commentEnv(stub));
      assert.equal(status, 0, output);
      assert.match(output, /POST \/repos\/octo\/scratch\/issues\/5\/comments -> 403/);
      assert.match(output, /x-accepted-github-permissions: issues=write; pull_requests=write/i);
      assert.match(output, /Creating the comment failed, so updating it was not attempted\./);
      assert.ok(!stub.requests.some((request) => request.method === "PATCH"));
    } finally {
      await stub.close();
    }
  });

  for (const [label, login, headRepo] of [
    ["a pull request another author opened from a dependabot/ branch", "mallory", "octo/scratch"],
    ["a fork's pull request whose branch is named dependabot/", "dependabot[bot]", "mallory/scratch"],
  ]) {
    test(`writes no comment on ${label}`, async () => {
      const stub = await startStub({ "GET /repos/octo/scratch/pulls/5": pullFrom(login, headRepo) });
      try {
        const { status, output } = await runStep(commentStep, commentEnv(stub));
        assert.equal(status, 0, output);
        assert.match(output, new RegExp(`author=${login.replace(/[[\]]/g, "\\$&")} head_repo=${headRepo}`));
        assert.match(output, /Not a Dependabot pull request from this repository, so no comment is written\./);
        assert.deepEqual(
          stub.requests.map((request) => `${request.method} ${request.path}`),
          ["GET /repos/octo/scratch/pulls/5"],
          "only the provenance check is sent",
        );
      } finally {
        await stub.close();
      }
    });
  }

  test("finds the pull request by head branch when the payload's pull_requests is empty", async () => {
    const stub = await startStub({
      "GET /repos/octo/scratch/pulls": ({ query }) => {
        assert.equal(query.get("head"), "octo:dependabot/github_actions/actions/checkout-7.0.1");
        assert.equal(query.get("state"), "open");
        return { status: 200, body: [{ number: 8 }] };
      },
      "GET /repos/octo/scratch/pulls/8": pullFrom("dependabot[bot]"),
      "GET /repos/octo/scratch/issues/8/comments": { status: 200, body: [] },
      "POST /repos/octo/scratch/issues/8/comments": { status: 201, body: { id: 3 } },
      "PATCH /repos/octo/scratch/issues/comments/3": { status: 200, body: { id: 3 } },
    });
    try {
      const { status, output } = await runStep(commentStep, commentEnv(stub, { PAYLOAD_PR: "" }));
      assert.equal(status, 0, output);
      assert.match(output, /pull_requests array is empty/);
      assert.match(output, /pull request #8/);
      assert.deepEqual(stub.errors, []);
    } finally {
      await stub.close();
    }
  });

  test("sends no Authorization header when the step has no token, and prints the rate limit", async () => {
    const stub = await startStub({
      "GET /repos/tauri-apps/tauri/releases": {
        status: 200,
        headers: { "x-ratelimit-limit": "60", "x-ratelimit-resource": "core" },
        body: [{ tag_name: "tauri-v2.0.0" }],
      },
    });
    try {
      const script = 'eval "$PROBE_CALL_FUNCTION"\ncall GET "${GITHUB_API_URL}/repos/tauri-apps/tauri/releases?per_page=3"\n';
      const { status, output } = await runStep(script, { GITHUB_API_URL: stub.url });
      assert.equal(status, 0, output);
      assert.match(output, /GET \/repos\/tauri-apps\/tauri\/releases\?per_page=3 -> 200/);
      assert.match(output, /x-ratelimit-limit: 60/i);
      assert.equal(stub.requests[0].headers.authorization, undefined);
    } finally {
      await stub.close();
    }
  });
});
