#!/usr/bin/env node
// Spike #1 owner step: creates one completed check run on a commit as a GitHub App, so the
// scratch repository can show whether an external check run starts a check_run workflow.
// A GitHub App is required because "To create a check run, you must use a GitHub App"
// (REST OpenAPI description, operation checks/create).
//
// It makes at most three requests, prints them before sending the first, and records every
// request and response in recorded/check-run/ with the JWT, the installation token, and
// every Authorization header removed.

import { createSign } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_REQUESTS = 3;
const REDACTED = "[redacted]";
const CHECK_RUN_NAME = "dt-spike-1 external check";
const DEFAULT_FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "recorded", "check-run");

// The claims and the RS256 algorithm come from GitHub's "Generating a JSON Web Token (JWT)
// for a GitHub App": iat 60 seconds in the past, exp no more than 10 minutes ahead, iss the
// client ID. exp stays 9 minutes ahead so clock drift cannot push it past the maximum.
export function createAppJwt({ clientId, privateKeyPem, nowMs = Date.now() }) {
  const seconds = Math.floor(nowMs / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: clientId })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKeyPem, "base64url");
  return `${unsigned}.${signature}`;
}

export function readConfig(env) {
  const missing = ["GH_APP_CLIENT_ID", "GH_APP_PRIVATE_KEY_PATH", "TARGET_REPO", "TARGET_SHA"].filter(
    (name) => !env[name],
  );
  if (missing.length > 0) {
    throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  }
  const [owner, repo, ...rest] = env.TARGET_REPO.split("/");
  if (!owner || !repo || rest.length > 0) {
    throw new Error(`TARGET_REPO must look like owner/repo, got "${env.TARGET_REPO}"`);
  }
  if (!/^[0-9a-f]{40}$/.test(env.TARGET_SHA)) {
    throw new Error(`TARGET_SHA must be a full 40-character commit SHA, got "${env.TARGET_SHA}"`);
  }
  return {
    clientId: env.GH_APP_CLIENT_ID,
    privateKeyPath: env.GH_APP_PRIVATE_KEY_PATH,
    owner,
    repo,
    sha: env.TARGET_SHA,
    apiUrl: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
    fixturesDir: env.FIXTURES_DIR || DEFAULT_FIXTURES_DIR,
  };
}

function plannedRequests(config) {
  return [
    { method: "GET", path: `/repos/${config.owner}/${config.repo}/installation`, auth: "app JWT" },
    {
      method: "POST",
      path: "/app/installations/{installation_id}/access_tokens",
      auth: "app JWT",
      body: { repositories: [config.repo] },
    },
    {
      method: "POST",
      path: `/repos/${config.owner}/${config.repo}/check-runs`,
      auth: "installation token",
      body: { name: CHECK_RUN_NAME, head_sha: config.sha, status: "completed", conclusion: "success", completed_at: "<now>" },
    },
  ];
}

function redactBody(body) {
  if (body && typeof body === "object" && !Array.isArray(body) && "token" in body) {
    return { ...body, token: REDACTED };
  }
  return body;
}

export async function run({ env = process.env, log = console.log, fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const config = readConfig(env);
  const privateKeyPem = await readFile(config.privateKeyPath, "utf8");

  log(`Target: ${config.owner}/${config.repo} at ${config.sha}`);
  log(`API: ${config.apiUrl}`);
  log(`At most ${MAX_REQUESTS} requests, in this order:`);
  for (const request of plannedRequests(config)) {
    log(`  ${request.method} ${request.path} (${request.auth})${request.body ? ` body=${JSON.stringify(request.body)}` : ""}`);
  }
  log("Worst-case cost: none. These are GitHub REST API calls, which GitHub does not bill.");
  log(`Recording to: ${config.fixturesDir}`);

  await mkdir(config.fixturesDir, { recursive: true });
  let count = 0;

  async function request(method, path, token, body) {
    count += 1;
    if (count > MAX_REQUESTS) {
      throw new Error(`Request cap of ${MAX_REQUESTS} reached before ${method} ${path}`);
    }
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "dependency-triage-spike-1",
      ...(body ? { "Content-Type": "application/json" } : {}),
    };
    const response = await fetchImpl(`${config.apiUrl}${path}`, {
      method,
      headers: { ...headers, Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      // A followed redirect would be a request the cap and the recording never see, and a
      // 301 or 302 would turn a POST into a GET. A 3xx is recorded and stops the run instead.
      redirect: "manual",
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    const fixture = {
      request: { method, url: `${config.apiUrl}${path}`, headers, body: body ?? null },
      response: {
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].filter(([name]) =>
            ["content-type", "location", "x-github-request-id", "x-accepted-github-permissions", "x-ratelimit-limit"].includes(name),
          ),
        ),
        body: redactBody(parsed),
      },
    };
    const fileName = `${String(count).padStart(2, "0")}-${method.toLowerCase()}-${path.split("/").filter(Boolean).join("-")}.json`;
    await writeFile(join(config.fixturesDir, fileName), `${JSON.stringify(fixture, null, 2)}\n`);
    log(`${method} ${path} -> ${response.status}`);
    if (!response.ok) {
      const location = response.headers.get("location");
      const reason =
        response.status >= 300 && response.status < 400
          ? `redirect to ${location ?? "(no Location header)"}, not followed`
          : parsed && typeof parsed === "object" && parsed.message
            ? parsed.message
            : String(text).slice(0, 200);
      throw new Error(`${method} ${path} returned ${response.status}: ${reason}`, {
        cause: { status: response.status, body: fixture.response.body },
      });
    }
    return parsed;
  }

  const jwt = createAppJwt({ clientId: config.clientId, privateKeyPem, nowMs });
  const installation = await request("GET", `/repos/${config.owner}/${config.repo}/installation`, jwt);
  const tokenResponse = await request("POST", `/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: [config.repo],
  });
  const checkRun = await request("POST", `/repos/${config.owner}/${config.repo}/check-runs`, tokenResponse.token, {
    name: CHECK_RUN_NAME,
    head_sha: config.sha,
    status: "completed",
    conclusion: "success",
    completed_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
  });
  log(`Created check run ${checkRun.id}: ${checkRun.html_url}`);
  return { checkRun, requestCount: count };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((error) => {
    console.error(`post-check-run failed: ${error.message}`);
    if (error.cause) {
      console.error(`cause: ${JSON.stringify(error.cause)}`);
    }
    process.exitCode = 1;
  });
}
