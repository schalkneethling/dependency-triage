#!/usr/bin/env node
// Spike #1: requests a GitHub OIDC token for the audience https://api.anthropic.com from
// inside a workflow job, decodes its claims, and prints and records only the claims. The
// claims are the input to the Anthropic federation rule template.
//
// The token never leaves this process: it is not printed, not written to a file, and not
// masked. Masking would mean writing "::add-mask::<token>" to the step's output, which is
// exactly what this script avoids (the Actions toolkit's getIDToken does call setSecret).
// Before anything is printed or written, a guard checks that neither the token, its
// signature segment, nor the request token appears in the text.
//
// It makes at most one request. The owner copies it into the scratch repository as
// .github/scripts/oidc-claims.mjs; see docs/spikes/1-triggers-secrets-runtime.md.
//
// Sources: GitHub's OIDC reference (the two ACTIONS_ID_TOKEN_REQUEST_* variables, the bearer
// request token, the claims, the subject formats) and Anthropic's "Use WIF with GitHub
// Actions" (the audience, the JSON response's `value`). The audience is appended to the
// request URL with encodeURIComponent, as actions/toolkit packages/core/src/oidc-utils.ts does.

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const AUDIENCE = "https://api.anthropic.com";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ERROR_TEXT = 500;

// The claims the hardened federation rule matches on. Anthropic's `claims` matcher compares
// exact string values and sends numeric claims to `condition` instead, so the JSON type of
// each value is recorded next to it.
export const RULE_CLAIMS = [
  "sub",
  "aud",
  "ref",
  "event_name",
  "workflow_ref",
  "repository_id",
  "repository_owner_id",
  "runner_environment",
];

// The default subject formats from GitHub's OIDC reference. Repositories created after
// July 15, 2026 use the immutable form repo:OWNER@OWNER-ID/REPO@REPO-ID:CONTEXT; older ones
// use repo:OWNER/REPO:CONTEXT. CONTEXT is ref:<ref>, environment:<name>, or pull_request.
const IMMUTABLE_SUBJECT = /^repo:([^/@:]+)@(\d+)\/([^/@:]+)@(\d+):(.+)$/;
const NAME_BASED_SUBJECT = /^repo:([^/@:]+)\/([^/@:]+):(.+)$/;

export function describeSubject(sub) {
  if (typeof sub !== "string") {
    return { format: "missing" };
  }
  const immutable = IMMUTABLE_SUBJECT.exec(sub);
  if (immutable) {
    const [, owner, ownerId, repo, repoId, context] = immutable;
    return { format: "immutable", pattern: "repo:OWNER@OWNER-ID/REPO@REPO-ID:CONTEXT", owner, ownerId, repo, repoId, context };
  }
  const nameBased = NAME_BASED_SUBJECT.exec(sub);
  if (nameBased) {
    const [, owner, repo, context] = nameBased;
    return { format: "name-based", pattern: "repo:OWNER/REPO:CONTEXT", owner, repo, context };
  }
  return { format: "unrecognized" };
}

// Returns the decoded payload of a JWT. The header is not needed and the signature segment
// is dropped without being read.
export function decodeClaims(jwt) {
  const segments = typeof jwt === "string" ? jwt.split(".") : [];
  if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) {
    throw new Error("the token is not a three-segment JWT");
  }
  const claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
  if (claims === null || typeof claims !== "object" || Array.isArray(claims)) {
    throw new Error("the token's payload is not a JSON object");
  }
  return claims;
}

// Throws when any secret appears in the text. Empty values are skipped, so a missing
// request token does not match every string.
export function assertNoSecrets(text, secrets) {
  for (const [name, value] of Object.entries(secrets)) {
    if (value && text.includes(value)) {
      throw new Error(`refusing to print or record the output, because it contains the ${name}`);
    }
  }
}

// Error text comes from outside this process (a response body or an exception), so it is made
// safe to print: whitespace, including line breaks, collapses to single spaces, and leading
// colons are removed. A runner treats a line that starts with "::" as a workflow command
// (GitHub's workflow commands reference), so text from a response could otherwise, for
// example, mask values or stop command processing.
// The runner's legacy command parser also acts on "##[" anywhere in a line, for any
// registered command such as warning or add-mask (actions/runner, ActionCommand.TryParse).
// Writing the bracket as the JSON escape \u005b stops that, and the recording still
// parses back to the original values, because "##" only ever occurs inside JSON strings.
export function neutralizeLegacyCommands(text) {
  return text.replaceAll("##[", "##\\u005b");
}

export function safeErrorText(text) {
  return String(text).replace(/\s+/g, " ").trim().replace(/^:+\s*/, "").slice(0, MAX_ERROR_TEXT);
}

function errorText(body) {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed.message === "string") {
      return safeErrorText(parsed.message);
    }
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return safeErrorText(body);
}

// Makes the one request and returns { result, secrets }. `result` is safe to print once the
// guard has checked it against `secrets`; `secrets` stays in memory.
export async function requestClaims({ env, fetchImpl = fetch, audience = AUDIENCE }) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const result = {
    recorded_by: "spikes/1/oidc-claims.mjs",
    audience,
    request_variables_present: {
      ACTIONS_ID_TOKEN_REQUEST_URL: Boolean(requestUrl),
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: Boolean(requestToken),
    },
  };
  const secrets = { "request token": requestToken };

  if (!requestUrl || !requestToken) {
    result.outcome = "not requested";
    result.error =
      "ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN is not set in this step's environment, so no token can be requested.";
    return { result, secrets };
  }

  // The host is recorded because the production Action's host allowlist adds only this host.
  result.request_host = new URL(requestUrl).host;

  let response;
  try {
    response = await fetchImpl(`${requestUrl}&audience=${encodeURIComponent(audience)}`, {
      headers: { Authorization: `Bearer ${requestToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    result.outcome = "request failed";
    result.error = safeErrorText(error?.message ?? error);
    return { result, secrets };
  }

  // The headers have arrived, so the status is kept even if reading the body fails.
  result.http_status = response.status;
  let body;
  try {
    body = await response.text();
  } catch (error) {
    result.outcome = "request failed";
    result.error = safeErrorText(error?.message ?? error);
    return { result, secrets };
  }
  if (!response.ok) {
    result.outcome = "refused";
    result.error = errorText(body);
    return { result, secrets };
  }

  let jwt;
  try {
    jwt = JSON.parse(body).value;
  } catch {
    jwt = undefined;
  }
  if (typeof jwt !== "string" || jwt.length === 0) {
    // The body is not printed, because a malformed response could still hold a token.
    result.outcome = "malformed response";
    result.error = "the response is not JSON with a string `value` field";
    return { result, secrets };
  }
  secrets.token = jwt;
  secrets["token signature"] = jwt.split(".")[2];

  try {
    result.claims = decodeClaims(jwt);
  } catch (error) {
    result.outcome = "malformed response";
    result.error = safeErrorText(error.message);
    return { result, secrets };
  }
  result.outcome = "succeeded";
  result.subject = describeSubject(result.claims.sub);
  result.rule_inputs = Object.fromEntries(
    RULE_CLAIMS.map((name) => {
      const value = result.claims[name];
      return [name, value === undefined ? { type: "missing" } : { value, type: typeof value }];
    }),
  );
  return { result, secrets };
}

export function render(result) {
  const lines = [`OIDC token for audience ${result.audience}: ${result.outcome}`];
  if (result.request_host) {
    lines.push(`request host: ${result.request_host}${result.http_status ? `, HTTP ${result.http_status}` : ""}`);
  }
  if (result.error) {
    lines.push(`error: ${result.error}`);
  }
  if (result.subject) {
    lines.push(`sub format: ${result.subject.format}${result.subject.pattern ? ` (${result.subject.pattern})` : ""}`);
  }
  if (result.rule_inputs) {
    lines.push("rule inputs (JSON type in brackets):");
    for (const [name, input] of Object.entries(result.rule_inputs)) {
      lines.push(`  ${name} = ${input.type === "missing" ? "(missing)" : JSON.stringify(input.value)} [${input.type}]`);
    }
  }
  if (result.claims) {
    lines.push("claims (signature dropped, token not printed):");
    lines.push(JSON.stringify(result.claims, null, 2));
  }
  return `${lines.join("\n")}\n`;
}

function outPathFrom(argv) {
  const index = argv.indexOf("--out");
  if (index === -1) {
    return undefined;
  }
  const path = argv[index + 1];
  if (!path || path.startsWith("--")) {
    throw new Error("--out needs a file path");
  }
  return path;
}

// Exit codes: 0 when a token was obtained and its claims recorded, 1 when no token was
// obtained (the outcome is still printed and recorded), 2 when the guard refused to print.
export async function run({ env = process.env, argv = process.argv.slice(2), fetchImpl = fetch, stdout = process.stdout } = {}) {
  const outPath = outPathFrom(argv);
  const { result, secrets } = await requestClaims({ env, fetchImpl });
  const text = render(result);
  const record = `${JSON.stringify(result, null, 2)}\n`;
  try {
    assertNoSecrets(text, secrets);
    assertNoSecrets(record, secrets);
  } catch (error) {
    stdout.write(`OIDC token for audience ${result.audience}: not recorded\nerror: ${error.message}\n`);
    return 2;
  }
  stdout.write(neutralizeLegacyCommands(text));
  if (outPath) {
    await writeFile(outPath, neutralizeLegacyCommands(record));
  }
  return result.outcome === "succeeded" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`oidc-claims failed: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
