// Runs oidc-claims.mjs end to end against the local stub, which stands in for GitHub's OIDC
// token endpoint and answers with a fake JWT. Every test that prints or records anything
// scans the output for the fake token, its signature, and the request token.

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AUDIENCE, assertNoSecrets, decodeClaims, describeSubject, run, safeErrorText } from "./oidc-claims.mjs";
import { startStub } from "./stub-server.mjs";

const REQUEST_TOKEN = "stub-request-token-0f1e2d3c4b5a";
const SIGNATURE = "c3R1Yi1zaWduYXR1cmUtbmV2ZXItcHJpbnQtbWU";

// Claim names and formats from GitHub's OIDC reference; the values are invented.
const CLAIMS = {
  iss: "https://token.actions.githubusercontent.com",
  aud: AUDIENCE,
  sub: "repo:octo@1001/scratch@2002:ref:refs/heads/main",
  ref: "refs/heads/main",
  ref_type: "branch",
  event_name: "workflow_run",
  repository: "octo/scratch",
  repository_id: "2002",
  repository_owner: "octo",
  repository_owner_id: "1001",
  repository_visibility: "public",
  runner_environment: "github-hosted",
  workflow: "Probe",
  workflow_ref: "octo/scratch/.github/workflows/probe.yml@refs/heads/main",
  workflow_sha: "0123456789abcdef0123456789abcdef01234567",
  jti: "00000000-0000-0000-0000-000000000000",
  iat: 1797422400,
  nbf: 1797422100,
  exp: 1797422700,
};

function fakeJwt(claims, signature = SIGNATURE) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256", typ: "JWT", kid: "stub" })}.${encode(claims)}.${signature}`;
}

function capture() {
  let text = "";
  return {
    stream: {
      write: (chunk) => {
        text += chunk;
      },
    },
    text: () => text,
  };
}

function envFor(stub) {
  return {
    ACTIONS_ID_TOKEN_REQUEST_URL: `${stub.url}/idtoken?api-version=2.0`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
  };
}

function assertNothingSecret(text, jwt) {
  assert.ok(!text.includes(jwt), "the token does not appear");
  assert.ok(!text.includes(SIGNATURE), "the token's signature does not appear");
  assert.ok(!text.includes(REQUEST_TOKEN), "the request token does not appear");
}

let workDir;

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "dt-spike-1-oidc-"));
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("oidc-claims.mjs against the stub token endpoint", () => {
  test("prints and records the claims, and neither the token nor its signature", async () => {
    const jwt = fakeJwt(CLAIMS);
    const stub = await startStub({
      "GET /idtoken": ({ headers, query }) => {
        assert.equal(headers.authorization, `Bearer ${REQUEST_TOKEN}`);
        assert.equal(query.get("api-version"), "2.0", "the request URL's own query is kept");
        assert.equal(query.get("audience"), AUDIENCE);
        return { status: 200, body: { count: 1, value: jwt } };
      },
    });
    const out = capture();
    const outPath = join(workDir, "success.json");
    try {
      const code = await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream });
      assert.equal(code, 0);
      assert.deepEqual(stub.errors, []);
      assert.equal(stub.requests.length, 1, "exactly one request");
    } finally {
      await stub.close();
    }

    const printed = out.text();
    assert.match(printed, /OIDC token for audience https:\/\/api\.anthropic\.com: succeeded/);
    assert.match(printed, /request host: 127\.0\.0\.1:\d+, HTTP 200/);
    assert.match(printed, /sub format: immutable \(repo:OWNER@OWNER-ID\/REPO@REPO-ID:CONTEXT\)/);
    assert.match(printed, /"workflow_ref": "octo\/scratch\/\.github\/workflows\/probe\.yml@refs\/heads\/main"/);
    assert.match(printed, /  repository_id = "2002" \[string\]/);
    assert.match(printed, /  runner_environment = "github-hosted" \[string\]/);
    assertNothingSecret(printed, jwt);

    const recordedText = await readFile(outPath, "utf8");
    assertNothingSecret(recordedText, jwt);
    const recorded = JSON.parse(recordedText);
    assert.equal(recorded.outcome, "succeeded");
    assert.deepEqual(recorded.claims, CLAIMS);
    assert.deepEqual(recorded.rule_inputs.workflow_ref, { value: CLAIMS.workflow_ref, type: "string" });
    assert.deepEqual(recorded.subject, {
      format: "immutable",
      pattern: "repo:OWNER@OWNER-ID/REPO@REPO-ID:CONTEXT",
      owner: "octo",
      ownerId: "1001",
      repo: "scratch",
      repoId: "2002",
      context: "ref:refs/heads/main",
    });
  });

  test("records a refusal with the status and the error text, and exits 1", async () => {
    const stub = await startStub({
      "GET /idtoken": { status: 403, body: { message: "Can't issue ID_TOKEN for audience" } },
    });
    const out = capture();
    const outPath = join(workDir, "refused.json");
    try {
      const code = await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream });
      assert.equal(code, 1);
    } finally {
      await stub.close();
    }
    assert.match(out.text(), /: refused\n/);
    assert.match(out.text(), /HTTP 403/);
    assert.match(out.text(), /error: Can't issue ID_TOKEN for audience/);
    const recorded = JSON.parse(await readFile(outPath, "utf8"));
    assert.equal(recorded.outcome, "refused");
    assert.equal(recorded.http_status, 403);
    assert.equal(recorded.claims, undefined);
    assert.ok(!out.text().includes(REQUEST_TOKEN));
  });

  test("makes no request when the request variables are missing, and says which are missing", async () => {
    let called = false;
    const out = capture();
    const outPath = join(workDir, "not-requested.json");
    const code = await run({
      env: {},
      argv: ["--out", outPath],
      stdout: out.stream,
      fetchImpl: async () => {
        called = true;
        throw new Error("must not be called");
      },
    });
    assert.equal(code, 1);
    assert.equal(called, false);
    assert.match(out.text(), /: not requested\n/);
    const recorded = JSON.parse(await readFile(outPath, "utf8"));
    assert.deepEqual(recorded.request_variables_present, {
      ACTIONS_ID_TOKEN_REQUEST_URL: false,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: false,
    });
  });

  test("does not print the body of a 200 response that has no token", async () => {
    const stub = await startStub({
      "GET /idtoken": { status: 200, body: { unexpected: `leak-${REQUEST_TOKEN}` } },
    });
    const out = capture();
    try {
      assert.equal(await run({ env: envFor(stub), argv: [], stdout: out.stream }), 1);
    } finally {
      await stub.close();
    }
    assert.match(out.text(), /: malformed response\n/);
    assert.ok(!out.text().includes("leak-"));
  });

  test("records a request that throws, with its message, and exits 1", async () => {
    const out = capture();
    const outPath = join(workDir, "request-failed.json");
    const code = await run({
      env: { ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:9/idtoken?api-version=2.0", ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN },
      argv: ["--out", outPath],
      stdout: out.stream,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.equal(code, 1);
    assert.match(out.text(), /: request failed\nrequest host: 127\.0\.0\.1:9\nerror: fetch failed\n/);
    const recorded = JSON.parse(await readFile(outPath, "utf8"));
    assert.equal(recorded.outcome, "request failed");
    assert.equal(recorded.http_status, undefined);
    assert.ok(!out.text().includes(REQUEST_TOKEN));
  });

  test("cannot inject a workflow command through a refusal's error text", async () => {
    const stub = await startStub({
      "GET /idtoken": { status: 400, body: { message: "::stop-commands::x\n::add-mask::anything\r\n  ::warning::forged" } },
    });
    const out = capture();
    try {
      assert.equal(await run({ env: envFor(stub), argv: [], stdout: out.stream }), 1);
    } finally {
      await stub.close();
    }
    for (const line of out.text().split("\n")) {
      assert.ok(!line.startsWith("::"), `no printed line starts a workflow command: ${JSON.stringify(line)}`);
    }
    assert.match(out.text(), /\nerror: stop-commands::x ::add-mask::anything ::warning::forged\n/);
  });

  test("cannot inject a legacy ##[ command through a refusal, and the recording keeps the text", async () => {
    const stub = await startStub({
      "GET /idtoken": { status: 400, body: { message: "bad ##[warning]forged and ##[add-mask]x" } },
    });
    const out = capture();
    const outPath = join(workDir, "legacy-refusal.json");
    try {
      assert.equal(await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream }), 1);
    } finally {
      await stub.close();
    }
    for (const line of out.text().split("\n")) {
      assert.ok(!line.includes("##["), `no printed line holds a legacy command: ${JSON.stringify(line)}`);
    }
    const recordedText = await readFile(outPath, "utf8");
    assert.ok(!recordedText.includes("##["), "the recording holds no legacy command either");
    assert.equal(JSON.parse(recordedText).error, "bad ##[warning]forged and ##[add-mask]x");
  });

  test("cannot inject a legacy ##[ command through a claim, and the recording keeps the claim", async () => {
    const claims = { ...CLAIMS, workflow: "Probe ##[error]forged" };
    const stub = await startStub({ "GET /idtoken": { status: 200, body: { value: fakeJwt(claims) } } });
    const out = capture();
    const outPath = join(workDir, "legacy-claim.json");
    try {
      assert.equal(await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream }), 0);
    } finally {
      await stub.close();
    }
    for (const line of out.text().split("\n")) {
      assert.ok(!line.includes("##["), `no printed line holds a legacy command: ${JSON.stringify(line)}`);
    }
    assert.deepEqual(JSON.parse(await readFile(outPath, "utf8")).claims, claims);
  });

  test("records a body that fails to arrive, with the HTTP status, and exits 1", async () => {
    const out = capture();
    const outPath = join(workDir, "body-failed.json");
    const code = await run({
      env: { ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:9/idtoken?api-version=2.0", ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN },
      argv: ["--out", outPath],
      stdout: out.stream,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        text: async () => {
          throw new TypeError("terminated");
        },
      }),
    });
    assert.equal(code, 1);
    const recorded = JSON.parse(await readFile(outPath, "utf8"));
    assert.equal(recorded.outcome, "request failed");
    assert.equal(recorded.http_status, 200);
    assert.equal(recorded.error, "terminated");
  });

  test("refuses to print or record a refusal whose body echoes the request token", async () => {
    const stub = await startStub({
      "GET /idtoken": { status: 401, body: { message: `bad token ${REQUEST_TOKEN}` } },
    });
    const out = capture();
    const outPath = join(workDir, "echoed-request-token.json");
    try {
      assert.equal(await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream }), 2);
    } finally {
      await stub.close();
    }
    assert.ok(!out.text().includes(REQUEST_TOKEN), "the request token is not printed");
    assert.match(out.text(), /because it contains the request token\n$/);
    assert.ok(!(await readdir(workDir)).includes("echoed-request-token.json"), "no recording is written");
  });

  test("refuses to print or record anything when a claim would carry the signature", async () => {
    // A claim that repeats the signature stands in for any path by which the token or its
    // signature could reach the output. The guard must stop it before the first write.
    const jwt = fakeJwt({ ...CLAIMS, jti: SIGNATURE });
    const stub = await startStub({ "GET /idtoken": { status: 200, body: { value: jwt } } });
    const out = capture();
    const outPath = join(workDir, "guarded.json");
    try {
      const code = await run({ env: envFor(stub), argv: ["--out", outPath], stdout: out.stream });
      assert.equal(code, 2);
    } finally {
      await stub.close();
    }
    assert.match(out.text(), /not recorded\nerror: refusing to print or record the output, because it contains the token signature/);
    assertNothingSecret(out.text(), jwt);
    assert.ok(!(await readdir(workDir)).includes("guarded.json"), "no recording is written");
  });
});

describe("oidc-claims.mjs helpers", () => {
  test("describeSubject reads the immutable, name-based, and pull_request forms", () => {
    assert.equal(describeSubject("repo:octo-org@123456/octo-repo@456789:ref:refs/heads/main").format, "immutable");
    assert.deepEqual(describeSubject("repo:octo-org/octo-repo:pull_request"), {
      format: "name-based",
      pattern: "repo:OWNER/REPO:CONTEXT",
      owner: "octo-org",
      repo: "octo-repo",
      context: "pull_request",
    });
    assert.equal(describeSubject("repo:octo-org@1/octo-repo@2:pull_request").context, "pull_request");
    assert.equal(describeSubject("repository_owner:monalisa").format, "unrecognized");
    assert.equal(describeSubject(undefined).format, "missing");
  });

  test("decodeClaims rejects anything that is not a three-segment JWT", () => {
    assert.throws(() => decodeClaims("a.b"), /three-segment JWT/);
    assert.throws(() => decodeClaims(`x.${Buffer.from("[1]").toString("base64url")}.y`), /not a JSON object/);
  });

  test("safeErrorText collapses whitespace and removes leading colons", () => {
    assert.equal(safeErrorText("  ::error::a\n\n b\t c  "), "error::a b c");
    assert.equal(safeErrorText(":::x"), "x");
    assert.equal(safeErrorText("x".repeat(600)).length, 500);
  });

  test("assertNoSecrets fails on any secret in the text and skips empty values", () => {
    assert.throws(() => assertNoSecrets(`token=${REQUEST_TOKEN}`, { "request token": REQUEST_TOKEN }), /request token/);
    assert.doesNotThrow(() => assertNoSecrets("anything", { token: undefined, "token signature": "" }));
  });
});
