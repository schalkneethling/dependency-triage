// End-to-end tests: each one starts the stub server, runs probe.mjs as a child
// process against it, and checks what reached the server and what was
// recorded. Run with `node --test spikes/2/`.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startStub } from "./stub-server.mjs";
import { buildPlan, loadItems } from "./questions.mjs";
import { stats } from "./analyze.mjs";

const PROBE = fileURLToPath(new URL("./probe.mjs", import.meta.url));
const KEY = "stub-secret-key-1f2e3d";
const PLAN_SIZE = buildPlan(loadItems()).length;

function runProbe(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [PROBE, ...args], { env: { PATH: process.env.PATH, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function onlyRun(recordDir) {
  const runs = readdirSync(recordDir);
  assert.equal(runs.length, 1, "one run folder");
  return path.join(recordDir, runs[0]);
}

const recordingsIn = (runDir) => readdirSync(runDir).filter((name) => /^\d{3}-/.test(name));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const fresh = () => mkdtempSync(path.join(tmpdir(), "spike-2-"));

describe("the full plan against the stub", () => {
  let stub;
  let recordDir;
  let result;
  let runDir;
  let summary;

  before(async () => {
    stub = await startStub({ apiKey: KEY });
    recordDir = fresh();
    result = await runProbe(["--send", "--base-url", stub.baseUrl, "--record-dir", recordDir, "--backoff-ms", "0"], { SUBQ_API_KEY: KEY });
    runDir = onlyRun(recordDir);
    summary = readJson(path.join(runDir, "summary.json"));
  });
  after(async () => {
    await stub.close();
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("sends every planned request once and exits 0", () => {
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.equal(PLAN_SIZE, 203);
    assert.equal(stub.received.length, PLAN_SIZE);
  });

  it("prints the plan and both price readings before the first request", () => {
    const firstSend = result.stdout.indexOf("sent 1:");
    for (const text of ["Planned requests: 203", "Request cap: 213", "Cost if the price is free", "Cost if the price is $0.04 per 1M", "Worst case at the caps"]) {
      const at = result.stdout.indexOf(text);
      assert.ok(at >= 0 && at < firstSend, `"${text}" is printed before the first request`);
    }
  });

  it("sends the documented request shape with a bearer key", () => {
    const first = stub.received[0];
    assert.equal(first.method, "POST");
    assert.equal(first.url, "/v1/systemone");
    assert.equal(first.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(Object.keys(first.body).sort(), ["model", "questions", "state"]);
    assert.equal(first.body.model, "subq-snap-1.3");
    assert.deepEqual(Object.keys(first.body.questions), ["kind", "breaking", "security", "touches_usage", "fixed_workaround"]);
    assert.equal(first.body.questions.kind.criteria.other, null);
    assert.deepEqual(Object.keys(first.body.questions.fixed_workaround.criteria), ["none", "w1", "w2"]);
  });

  it("records every attempt, and no file holds the key", () => {
    const files = readdirSync(runDir);
    assert.equal(recordingsIn(runDir).length, PLAN_SIZE);
    for (const name of files) {
      const text = readFileSync(path.join(runDir, name), "utf8");
      assert.ok(!text.includes(KEY), `${name} does not contain the key`);
      assert.ok(!text.includes("invalid-key-for-spike-2"), `${name} does not contain the invalid key`);
    }
    for (const name of recordingsIn(runDir)) {
      const { request, response } = readJson(path.join(runDir, name));
      assert.equal(request.headers.authorization, "[removed]");
      assert.ok(!("x-api-key" in request.headers));
      assert.ok(response.status !== undefined);
    }
  });

  it("gives min, max, and standard deviation for each noul over 20 repeats", () => {
    const data = loadItems();
    for (const itemId of data.repeatItems) {
      for (const name of ["breaking", "security", "touches_usage"]) {
        const s = summary.repeat[itemId].noul[name];
        assert.equal(s.n, 20, `${itemId} ${name}`);
        assert.ok(s.min <= s.mean && s.mean <= s.max);
        assert.ok(s.sd >= 0);
      }
    }
    assert.ok(summary.band.minimumWidth >= summary.band.maxRange);
  });

  it("compares `breaking` alone, with four more questions, and in a batch, and recommends a granularity", () => {
    const data = loadItems();
    for (const itemId of data.granularityItems) {
      const g = summary.granularity[itemId];
      for (const mode of ["alone", "full", "batch"]) assert.equal(g.byMode[mode].n, 10, `${itemId} ${mode}`);
      assert.equal(typeof g.moved.batchVsFull, "boolean");
    }
    assert.match(summary.recommendation, /per-item|batched/);
  });

  it("compares confidence with the top probability and finds no confidence on noul answers", () => {
    const c = summary.confidence.fixed_workaround;
    assert.ok(c.answers > 0);
    assert.equal(c.equal + c.confidenceAbove + c.confidenceBelow, c.answers);
    // The stub sets confidence to 0.9 of the top probability.
    assert.equal(c.confidenceBelow, c.answers);
    assert.ok(summary.noulConfidence.answers > 0);
    assert.equal(summary.noulConfidence.withConfidence, 0);
    assert.deepEqual(summary.noulConfidence.keysSeen, ["noul", "type"]);
  });

  it("records how `kind` splits for the item labelled with two kinds", () => {
    const t = summary.twoKind["v6.0.0-1"];
    assert.deepEqual(t.labels, ["new_feature", "deprecation"]);
    assert.ok(t.answers.length >= 21, "labelled once plus 20 repeats");
    assert.ok(t.answers.every((a) => typeof a.confidence === "number" && a.probabilities));
  });

  it("records the status and error body shape of each invalid request", () => {
    assert.deepEqual(Object.keys(summary.invalid).sort(), ["257-questions", "empty-state", "invalid-key"]);
    assert.equal(summary.invalid["257-questions"].status, 422);
    assert.equal(summary.invalid["257-questions"].errorType, "validation_error");
    assert.equal(summary.invalid["invalid-key"].status, 401);
    for (const v of Object.values(summary.invalid)) {
      assert.deepEqual(v.topLevelKeys, ["detail"]);
      assert.deepEqual(v.detailKeys, ["error_type", "message"]);
    }
    const sent257 = stub.received.find((r) => Object.keys(r.body?.questions ?? {}).length === 257);
    assert.ok(sent257, "a request with 257 questions reached the server");
    assert.ok(stub.received.some((r) => r.body?.state === ""), "a request with an empty state reached the server");
  });

  it("totals the input tokens of the counted run", () => {
    assert.equal(summary.tokens.successfulCountedRequests, 200);
    assert.ok(summary.tokens.countedInputTokens > 0);
    assert.equal(summary.tokens.outputTokens, 0);
  });
});

describe("the probe's limits", () => {
  it("sends nothing on a dry run, and needs no key", async () => {
    const stub = await startStub({ apiKey: KEY });
    const recordDir = fresh();
    const result = await runProbe(["--base-url", stub.baseUrl, "--record-dir", recordDir]);
    await stub.close();
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Dry run: nothing was sent/);
    assert.equal(stub.received.length, 0);
    assert.equal(readdirSync(recordDir).length, 0);
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("refuses to send without a key", async () => {
    const stub = await startStub({ apiKey: KEY });
    const recordDir = fresh();
    const result = await runProbe(["--send", "--base-url", stub.baseUrl, "--record-dir", recordDir]);
    await stub.close();
    assert.equal(result.code, 1);
    assert.match(result.stdout, /SUBQ_API_KEY is empty/);
    assert.equal(stub.received.length, 0);
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("never sends more requests than the cap", async () => {
    const stub = await startStub({ apiKey: KEY });
    const recordDir = fresh();
    const result = await runProbe(["--send", "--max-requests", "5", "--base-url", stub.baseUrl, "--record-dir", recordDir, "--backoff-ms", "0"], { SUBQ_API_KEY: KEY });
    await stub.close();
    assert.equal(result.code, 2);
    assert.equal(stub.received.length, 5);
    assert.match(result.stdout, /Stopped at the request cap of 5/);
    assert.equal(recordingsIn(onlyRun(recordDir)).length, 5);
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("stops before an attempt that would pass the input-token cap", async () => {
    const stub = await startStub({ apiKey: KEY });
    const recordDir = fresh();
    const result = await runProbe(["--send", "--max-input-tokens", "2000", "--base-url", stub.baseUrl, "--record-dir", recordDir, "--backoff-ms", "0"], { SUBQ_API_KEY: KEY });
    await stub.close();
    assert.equal(result.code, 2);
    assert.match(result.stdout, /Stopped at the input-token cap of 2000/);
    assert.ok(stub.received.length >= 1 && stub.received.length < 10);
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("stops on an error that a retry cannot fix, after recording it", async () => {
    const faults = new Map([[3, { status: 401, body: { detail: { error_type: "stub_unauthorized", message: "stub: revoked" } } }]]);
    const stub = await startStub({ apiKey: KEY, faults });
    const recordDir = fresh();
    const result = await runProbe(["--send", "--base-url", stub.baseUrl, "--record-dir", recordDir, "--backoff-ms", "0"], { SUBQ_API_KEY: KEY });
    await stub.close();
    assert.equal(result.code, 1);
    assert.equal(stub.received.length, 3);
    assert.match(result.stdout, /which a retry cannot fix/);
    const runDir = onlyRun(recordDir);
    const third = readJson(path.join(runDir, recordingsIn(runDir)[2]));
    assert.equal(third.response.status, 401);
    rmSync(recordDir, { recursive: true, force: true });
  });

  it("retries 429 and 529, counting each attempt toward the cap", async () => {
    const faults = new Map([
      [1, { status: 429, body: { detail: { error_type: "rate_limit_error", message: "stub: slow down" } } }],
      [2, { status: 529, body: { detail: { error_type: "overloaded_error", message: "stub: busy" } } }],
    ]);
    const stub = await startStub({ apiKey: KEY, faults });
    const recordDir = fresh();
    const result = await runProbe(["--send", "--phases", "labelled", "--max-requests", "4", "--base-url", stub.baseUrl, "--record-dir", recordDir, "--backoff-ms", "0"], { SUBQ_API_KEY: KEY });
    await stub.close();
    assert.equal(result.code, 2);
    assert.equal(stub.received.length, 4);
    const runDir = onlyRun(recordDir);
    const statuses = recordingsIn(runDir).map((name) => readJson(path.join(runDir, name)).response.status);
    assert.deepEqual(statuses, [429, 529, 200, 200]);
    assert.match(result.stdout, /attempt 3 -> 200/);
    rmSync(recordDir, { recursive: true, force: true });
  });
});

describe("stats", () => {
  it("uses the sample standard deviation", () => {
    const s = stats([0.2, 0.4, 0.6]);
    assert.equal(s.min, 0.2);
    assert.equal(s.max, 0.6);
    assert.ok(Math.abs(s.mean - 0.4) < 1e-12);
    assert.ok(Math.abs(s.sd - 0.2) < 1e-12);
    assert.ok(Math.abs(s.range - 0.4) < 1e-12);
  });
});
