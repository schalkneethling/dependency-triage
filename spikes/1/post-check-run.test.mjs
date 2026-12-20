// Runs post-check-run.mjs end to end against the local stub, with a throwaway RSA key,
// including the refusals the owner could meet: the app is not installed, and the commit
// SHA is unknown to the repository.

import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { run } from "./post-check-run.mjs";
import { startStub } from "./stub-server.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const INSTALLATION_TOKEN = "ghs_stubinstallationtoken";
const NOW_MS = Date.UTC(2026, 11, 15, 12, 0, 0);

let workDir;
let keyPath;
let publicKey;

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), "dt-spike-1-"));
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  publicKey = pair.publicKey;
  keyPath = join(workDir, "app.pem");
  await writeFile(keyPath, pair.privateKey.export({ type: "pkcs1", format: "pem" }));
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function verifyJwt(authorization) {
  const jwt = authorization.replace(/^Bearer /, "");
  const [header, payload, signature] = jwt.split(".");
  const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
  assert.ok(verifier.verify(publicKey, signature, "base64url"), "JWT signature verifies with the app's public key");
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString()),
    claims: JSON.parse(Buffer.from(payload, "base64url").toString()),
  };
}

function successRoutes() {
  return {
    "GET /repos/octo/scratch/installation": ({ headers }) => {
      const { header, claims } = verifyJwt(headers.authorization);
      assert.equal(header.alg, "RS256");
      assert.equal(claims.iss, "Iv1.stubclient");
      assert.equal(claims.iat, NOW_MS / 1000 - 60);
      assert.ok(claims.exp - NOW_MS / 1000 <= 600, "exp is at most 10 minutes ahead");
      return { status: 200, body: { id: 42 } };
    },
    "POST /app/installations/42/access_tokens": ({ headers, body }) => {
      verifyJwt(headers.authorization);
      assert.deepEqual(JSON.parse(body), { repositories: ["scratch"] });
      return { status: 201, body: { token: INSTALLATION_TOKEN, expires_at: "2026-12-15T13:00:00Z", permissions: { checks: "write" } } };
    },
    "POST /repos/octo/scratch/check-runs": ({ headers, body }) => {
      assert.equal(headers.authorization, `Bearer ${INSTALLATION_TOKEN}`);
      const sent = JSON.parse(body);
      assert.equal(sent.head_sha, SHA);
      assert.equal(sent.status, "completed");
      assert.equal(sent.conclusion, "success");
      assert.equal(sent.completed_at, "2026-12-15T12:00:00Z");
      return { status: 201, body: { id: 7, head_sha: SHA, html_url: "https://github.com/octo/scratch/runs/7" } };
    },
  };
}

function envFor(stub, fixturesDir) {
  return {
    GH_APP_CLIENT_ID: "Iv1.stubclient",
    GH_APP_PRIVATE_KEY_PATH: keyPath,
    TARGET_REPO: "octo/scratch",
    TARGET_SHA: SHA,
    GITHUB_API_URL: stub.url,
    FIXTURES_DIR: fixturesDir,
  };
}

describe("post-check-run against the stub", () => {
  test("creates a completed check run in three requests and records them without secrets", async () => {
    const stub = await startStub(successRoutes());
    const fixturesDir = join(workDir, "success");
    const lines = [];
    try {
      const { checkRun, requestCount } = await run({ env: envFor(stub, fixturesDir), log: (line) => lines.push(line), nowMs: NOW_MS });
      assert.equal(checkRun.id, 7);
      assert.equal(requestCount, 3);
      assert.equal(stub.requests.length, 3);
      assert.deepEqual(stub.errors, []);
    } finally {
      await stub.close();
    }
    const planIndex = lines.findIndex((line) => line.startsWith("Worst-case cost"));
    const firstResponseIndex = lines.findIndex((line) => line.includes("->"));
    assert.ok(planIndex >= 0 && planIndex < firstResponseIndex, "the plan and cost print before the first request");

    const files = (await readdir(fixturesDir)).sort();
    assert.equal(files.length, 3);
    const recorded = await Promise.all(files.map((file) => readFile(join(fixturesDir, file), "utf8")));
    for (const text of recorded) {
      assert.ok(!/authorization/i.test(text), "no Authorization header is recorded");
      assert.ok(!text.includes(INSTALLATION_TOKEN), "the installation token is not recorded");
      assert.ok(!text.includes("eyJ"), "no JWT is recorded");
    }
    assert.equal(JSON.parse(recorded[1]).response.body.token, "[redacted]");
    assert.ok(!lines.join("\n").includes(INSTALLATION_TOKEN), "the token is never logged");
  });

  test("stops after one request when the app is not installed, and keeps the cause", async () => {
    const stub = await startStub({
      "GET /repos/octo/scratch/installation": { status: 404, body: { message: "Not Found", status: "404" } },
    });
    const fixturesDir = join(workDir, "not-installed");
    try {
      await assert.rejects(
        run({ env: envFor(stub, fixturesDir), log: () => {}, nowMs: NOW_MS }),
        (error) => {
          assert.match(error.message, /GET \/repos\/octo\/scratch\/installation returned 404: Not Found/);
          assert.equal(error.cause.status, 404);
          return true;
        },
      );
      assert.equal(stub.requests.length, 1);
    } finally {
      await stub.close();
    }
    assert.equal((await readdir(fixturesDir)).length, 1);
  });

  test("records a redirect and stops instead of following it", async () => {
    const stub = await startStub({
      "GET /repos/octo/scratch/installation": {
        status: 307,
        headers: { location: "https://api.github.com/repositories/2002/installation" },
        body: { message: "Temporary Redirect" },
      },
    });
    const fixturesDir = join(workDir, "redirected");
    try {
      await assert.rejects(
        run({ env: envFor(stub, fixturesDir), log: () => {}, nowMs: NOW_MS }),
        /installation returned 307: redirect to https:\/\/api\.github\.com\/repositories\/2002\/installation, not followed/,
      );
      assert.equal(stub.requests.length, 1, "the redirect is not followed");
    } finally {
      await stub.close();
    }
    const [file] = await readdir(fixturesDir);
    const fixture = JSON.parse(await readFile(join(fixturesDir, file), "utf8"));
    assert.equal(fixture.response.status, 307);
    assert.equal(fixture.response.headers.location, "https://api.github.com/repositories/2002/installation");
  });

  test("reports a 422 for an unknown commit SHA", async () => {
    const routes = successRoutes();
    routes["POST /repos/octo/scratch/check-runs"] = { status: 422, body: { message: "No commit found for SHA: " + SHA } };
    const stub = await startStub(routes);
    try {
      await assert.rejects(
        run({ env: envFor(stub, join(workDir, "unknown-sha")), log: () => {}, nowMs: NOW_MS }),
        /check-runs returned 422: No commit found for SHA/,
      );
      assert.equal(stub.requests.length, 3);
    } finally {
      await stub.close();
    }
  });

  test("refuses to start without its inputs, before any request", async () => {
    await assert.rejects(run({ env: {}, log: () => {} }), /Missing environment variables: GH_APP_CLIENT_ID/);
    await assert.rejects(
      run({ env: { GH_APP_CLIENT_ID: "x", GH_APP_PRIVATE_KEY_PATH: keyPath, TARGET_REPO: "octo/scratch", TARGET_SHA: "main" }, log: () => {} }),
      /TARGET_SHA must be a full 40-character commit SHA/,
    );
  });
});
