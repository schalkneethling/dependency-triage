// Replays scripted Messages API exchanges through the probe against a local
// stub, so the loop logic is proven before a live run. Run with:
//   node --test spikes/3/

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile, mkdir, cp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { createBudget } from "./budget.mjs";
import { createClient, parseRetryAfter } from "./client.mjs";
import { ANTHROPIC_VERSION, FORCED_CHOICE_CAPS, INVALID_KEY_CAPS, LOOP_CAPS, MODELS, PRICES } from "./config.mjs";
import { worstCaseCost } from "./cost.mjs";
import { FINDINGS_FORMAT, validateFindings } from "./findings.mjs";
import { runToolLoop } from "./loop.mjs";
import { main, planCost, STEPS } from "./probe.mjs";
import { createRecorder } from "./recorder.mjs";
import { buildUserMessage, FILE_LIST, FIXTURE_ROOT, ITEMS, RELEASE_NOTES, SYSTEM_PROMPT } from "./scenario.mjs";
import { errorResponse, FORCED_CHOICE_MESSAGE, message, startStub, usage } from "./stub-server.mjs";
import { createTools } from "./tools.mjs";

const KEY = "sk-ant-test-key-that-must-not-reach-disk";
const HAIKU = MODELS.haiku;
const SONNET = MODELS.sonnet;

const FINDINGS = {
  findings: [
    {
      itemId: "i1",
      kind: "breaking",
      impact: "impacts",
      evidence: [{ path: "src/session-store.js", line: 16 }],
      searched: ["parse("],
      explanation: "loadSession passes reviveDates as the second argument to parse.",
      workaround: null,
    },
    {
      itemId: "i2",
      kind: "security",
      impact: "impacts",
      evidence: [{ path: "src/session-store.js", line: 16 }],
      searched: ["parse("],
      explanation: "parse now rejects __proto__ keys, which the workaround strips.",
      workaround: { path: "src/workarounds/strip-proto.js", line: 1, confidence: "high" },
    },
    {
      itemId: "i3",
      kind: "feature",
      impact: "not-applicable",
      evidence: [],
      searched: [],
      explanation: "The project does not need asynchronous serialization.",
      workaround: null,
    },
  ],
};

// The three-request loop from the plan's section 3.5: read the notes, then a
// search and a read in one turn, then the structured answer.
function fullLoopScript(model) {
  return [
    message({
      model,
      stopReason: "tool_use",
      usage: usage({ creation: 1_400 }),
      content: [
        { type: "thinking", thinking: "", signature: "stub-signature-1" },
        { type: "text", text: "Reading the release notes first." },
        { type: "tool_use", id: "toolu_01", name: "read_release_notes", input: { package: "@fixture/tiny-serializer", version: "3.0.0" } },
      ],
    }),
    message({
      model,
      stopReason: "tool_use",
      usage: usage({ read: 1_400 }),
      content: [
        { type: "thinking", thinking: "", signature: "stub-signature-2" },
        { type: "tool_use", id: "toolu_02", name: "search_code", input: { text: "parse(", paths: [], ignore_case: false } },
        { type: "tool_use", id: "toolu_03", name: "read_file", input: { path: "src/session-store.js", start_line: 11, end_line: 17 } },
      ],
    }),
    message({
      model,
      stopReason: "end_turn",
      usage: usage({ read: 1_400, output: 300 }),
      content: [{ type: "text", text: JSON.stringify(FINDINGS) }],
    }),
  ];
}

async function tempDir() {
  return mkdtemp(path.join(os.tmpdir(), "issue-3-probe-"));
}

async function filesUnder(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

async function runLoopAgainst(stub, { model = HAIKU, caps = LOOP_CAPS, clientOptions = {}, recordDir } = {}) {
  const dir = recordDir ?? (await tempDir());
  const recorder = createRecorder({ dir, secrets: [KEY] });
  const client = createClient({ baseUrl: stub.url, apiKey: KEY, recorder, sleep: async () => {}, ...clientOptions });
  const tools = createTools({ root: FIXTURE_ROOT, fileList: FILE_LIST, releaseNotes: RELEASE_NOTES });
  const budget = createBudget(caps);
  const result = await runToolLoop({
    client,
    budget,
    label: `loop-${model}`,
    model,
    effort: "medium",
    system: SYSTEM_PROMPT,
    tools,
    userText: buildUserMessage(),
    itemIds: ITEMS.map((item) => item.id),
    outputFormat: FINDINGS_FORMAT,
  });
  return { result, dir, recorder, budget };
}

describe("tool loop against the stub", () => {
  test("runs the tools in order, sends results back, and returns validated findings", async () => {
    const stub = await startStub({ scripts: { [HAIKU]: fullLoopScript(HAIKU) } });
    try {
      const { result, dir } = await runLoopAgainst(stub);
      assert.equal(result.status, "end_turn");
      assert.equal(stub.received.length, 3);

      for (const request of stub.received) {
        assert.equal(request.headers["x-api-key"], KEY);
        assert.equal(request.headers["anthropic-version"], ANTHROPIC_VERSION);
        assert.equal(request.headers["content-type"], "application/json");
        assert.deepEqual(request.body.system[0].cache_control, { type: "ephemeral" });
        assert.deepEqual(request.body.output_config, { effort: "medium", format: FINDINGS_FORMAT });
        assert.equal(request.body.max_tokens, LOOP_CAPS.maxTokensPerRequest);
        assert.equal(request.body.thinking, undefined);
        assert.equal(request.body.tool_choice, undefined);
      }

      // Request 2 replays the first assistant turn unchanged, thinking block included.
      const second = stub.received[1].body.messages;
      assert.equal(second.length, 3);
      assert.deepEqual(second[1].content[0], { type: "thinking", thinking: "", signature: "stub-signature-1" });
      assert.deepEqual(second[2].content.map((block) => [block.type, block.tool_use_id]), [["tool_result", "toolu_01"]]);
      assert.match(second[2].content[0].content, /parse\(text, reviver\) no longer accepts/);

      // Request 3 answers both calls of turn 2 in one message, in call order.
      const third = stub.received[2].body.messages.at(-1);
      assert.equal(third.role, "user");
      assert.deepEqual(third.content.map((block) => block.tool_use_id), ["toolu_02", "toolu_03"]);
      assert.match(third.content[0].content, /src\/session-store\.js:16:   return parse\(stripProtoKeys\(raw\), reviveDates\);/);
      assert.match(third.content[1].content, /^11: export function loadSession/);
      assert.equal(third.content.some((block) => block.is_error), false);

      assert.deepEqual(result.toolCalls.map((call) => call.name), ["read_release_notes", "search_code", "read_file"]);
      assert.deepEqual(result.findings.map((finding) => finding.itemId), ["i1", "i2", "i3"]);
      assert.deepEqual(result.dropped, []);
      assert.deepEqual(result.cache, { firstRequestCreation: 1_400, secondRequestRead: 1_400 });

      const files = await filesUnder(dir);
      assert.equal(files.length, 3);
      for (const file of files) {
        const text = await readFile(file, "utf8");
        assert.equal(text.includes(KEY), false, `${file} holds the key`);
        const exchange = JSON.parse(text);
        assert.equal(exchange.request.headers["x-api-key"], "[REDACTED]");
        assert.equal(exchange.response.status, 200);
      }
    } finally {
      await stub.close();
    }
  });

  test("stops with no findings when the response hits max_tokens", async () => {
    const stub = await startStub({
      scripts: { [HAIKU]: [message({ model: HAIKU, stopReason: "max_tokens", content: [{ type: "text", text: "{\"findings\": [" }] })] },
    });
    try {
      const { result } = await runLoopAgainst(stub);
      assert.equal(result.status, "max_tokens");
      assert.equal(result.findings, undefined);
      assert.equal(stub.received.length, 1);
    } finally {
      await stub.close();
    }
  });

  test("stops on a refusal and keeps stop_details", async () => {
    const stopDetails = { type: "refusal", category: "cyber", explanation: "stub refusal" };
    const stub = await startStub({
      scripts: { [SONNET]: [message({ model: SONNET, stopReason: "refusal", content: [], stopDetails })] },
    });
    try {
      const { result } = await runLoopAgainst(stub, { model: SONNET });
      assert.equal(result.status, "refusal");
      assert.deepEqual(result.stopDetails, stopDetails);
    } finally {
      await stub.close();
    }
  });

  test("does not retry a 401 and records it", async () => {
    const stub = await startStub({
      scripts: { [HAIKU]: [errorResponse(401, "authentication_error", "invalid x-api-key")] },
    });
    try {
      const { result, dir } = await runLoopAgainst(stub);
      assert.equal(result.status, "http_error");
      assert.equal(result.httpStatus, 401);
      assert.equal(result.error.error.type, "authentication_error");
      assert.equal(result.attempts.length, 1);
      const [file] = await filesUnder(dir);
      const exchange = JSON.parse(await readFile(file, "utf8"));
      assert.equal(exchange.response.status, 401);
      assert.equal(exchange.meta.retryAfterPresent, false);
    } finally {
      await stub.close();
    }
  });

  test("waits for retry-after in seconds on a 429, then continues", async () => {
    const waits = [];
    const script = fullLoopScript(HAIKU);
    script.unshift(errorResponse(429, "rate_limit_error", "slow down", { "retry-after": "2" }));
    const stub = await startStub({ scripts: { [HAIKU]: script } });
    try {
      const { result, budget } = await runLoopAgainst(stub, { clientOptions: { sleep: async (ms) => waits.push(ms) } });
      assert.equal(result.status, "end_turn");
      assert.deepEqual(waits, [2_000]);
      assert.equal(result.turns[0].attempts, 2);
      assert.equal(budget.state.requests, 4, "the 429 counts toward the request cap");
    } finally {
      await stub.close();
    }
  });

  test("falls back to jittered backoff on a 429 without retry-after", async () => {
    const waits = [];
    const script = fullLoopScript(HAIKU);
    script.unshift(errorResponse(429, "rate_limit_error", "slow down"));
    const stub = await startStub({ scripts: { [HAIKU]: script } });
    try {
      const { result } = await runLoopAgainst(stub, {
        clientOptions: { sleep: async (ms) => waits.push(ms), random: () => 0.5 },
      });
      assert.equal(result.status, "end_turn");
      assert.deepEqual(waits, [500]);
    } finally {
      await stub.close();
    }
  });

  test("gives up after the retry limit and reports the 429", async () => {
    const limited = () => errorResponse(429, "rate_limit_error", "slow down", { "retry-after": "1" });
    const stub = await startStub({ scripts: { [HAIKU]: [limited(), limited(), limited()] } });
    try {
      const { result } = await runLoopAgainst(stub);
      assert.equal(result.status, "http_error");
      assert.equal(result.httpStatus, 429);
      assert.equal(result.attempts.length, LOOP_CAPS.maxRetries + 1);
      assert.equal(result.attempts[0].retryAfter, "1");
    } finally {
      await stub.close();
    }
  });

  test("stops at the turn cap when the model never finishes", async () => {
    const endless = () =>
      message({
        model: HAIKU,
        stopReason: "tool_use",
        content: [{ type: "tool_use", id: `toolu_${Math.random()}`, name: "read_release_notes", input: { package: "@fixture/tiny-serializer", version: "3.0.0" } }],
      });
    const stub = await startStub({ scripts: { [HAIKU]: Array.from({ length: 20 }, endless) } });
    try {
      const { result } = await runLoopAgainst(stub);
      assert.equal(result.status, "cap");
      assert.match(result.reason, /request cap of 8/);
      assert.equal(stub.received.length, LOOP_CAPS.maxRequests);
    } finally {
      await stub.close();
    }
  });

  test("stops when a response reports more input than the per-request ceiling", async () => {
    const script = fullLoopScript(HAIKU);
    script[0].body.usage = usage({ input: LOOP_CAPS.inputCeilingPerRequest + 1 });
    const stub = await startStub({ scripts: { [HAIKU]: script } });
    try {
      const { result } = await runLoopAgainst(stub);
      assert.equal(result.status, "cap");
      assert.match(result.reason, /more input tokens than the per-request ceiling/);
      assert.equal(stub.received.length, 1);
    } finally {
      await stub.close();
    }
  });

  test("refuses to send a body above the byte limit", async () => {
    const stub = await startStub({ scripts: { [HAIKU]: fullLoopScript(HAIKU) } });
    try {
      const tiny = { ...LOOP_CAPS, inputCeilingPerRequest: 3_000, inputOverheadReserve: 1_000 };
      const { result } = await runLoopAgainst(stub, { caps: tiny });
      assert.equal(result.status, "cap");
      assert.match(result.reason, /above the 2000-byte limit/);
      assert.equal(stub.received.length, 0);
    } finally {
      await stub.close();
    }
  });

  test("sends the first request again when the loop ends after one request", async () => {
    const answer = () => message({ model: HAIKU, stopReason: "end_turn", usage: usage({ creation: 1_400 }), content: [{ type: "text", text: JSON.stringify({ findings: [] }) }] });
    const repeat = message({ model: HAIKU, stopReason: "end_turn", usage: usage({ read: 1_400 }), content: [{ type: "text", text: "{\"findings\": []}" }] });
    const stub = await startStub({ scripts: { [HAIKU]: [answer(), repeat] } });
    try {
      const { result } = await runLoopAgainst(stub);
      assert.equal(result.status, "end_turn");
      assert.equal(stub.received.length, 2);
      assert.deepEqual(stub.received[1].body, stub.received[0].body);
      assert.deepEqual(result.cache, { firstRequestCreation: 1_400, secondRequestRead: 1_400 });
    } finally {
      await stub.close();
    }
  });
});

describe("retry-after parsing", () => {
  test("reads seconds and HTTP dates and ignores anything else", () => {
    const now = Date.parse("2026-12-15T10:00:00Z");
    assert.equal(parseRetryAfter("3", now), 3_000);
    assert.equal(parseRetryAfter("Tue, 15 Dec 2026 10:00:05 GMT", now), 5_000);
    assert.equal(parseRetryAfter(null, now), null);
    assert.equal(parseRetryAfter("soon", now), null);
  });
});

describe("findings validation", () => {
  test("drops unknown items and unreturned evidence, and downgrades unsupported impacts", () => {
    const text = JSON.stringify({
      findings: [
        { ...FINDINGS.findings[0], evidence: [{ path: "src/cache.js", line: 1 }] },
        { ...FINDINGS.findings[1], evidence: [] },
        { ...FINDINGS.findings[2], itemId: "i9" },
      ],
    });
    const result = validateFindings(text, { itemIds: ["i1", "i2", "i3"], returnedPaths: new Set(["src/session-store.js"]) });
    assert.equal(result.ok, true);
    assert.deepEqual(result.findings.map((finding) => [finding.itemId, finding.impact]), [["i2", "unable-to-determine"]]);
    assert.deepEqual(result.dropped.map((entry) => entry.reason), [
      "evidence path not returned by a tool: src/cache.js",
      "unknown itemId i9",
    ]);
  });

  test("rejects text that is not JSON", () => {
    assert.equal(validateFindings("not json", { itemIds: [], returnedPaths: new Set() }).ok, false);
  });
});

describe("tools", () => {
  let root;
  let outside;
  before(async () => {
    root = await tempDir();
    outside = await tempDir();
    await cp(FIXTURE_ROOT, root, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "outside\n");
    await mkdir(path.join(root, "src"), { recursive: true });
    await symlink(path.join(outside, "secret.txt"), path.join(root, "src", "linked.js"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const make = () => createTools({ root, fileList: [...FILE_LIST, "src/linked.js"], releaseNotes: RELEASE_NOTES });

  test("read_file refuses paths outside the list and long ranges", async () => {
    const tools = make();
    for (const input of [
      { path: "../package.json", start_line: 1, end_line: 2 },
      { path: "/etc/passwd", start_line: 1, end_line: 2 },
      { path: "src/not-listed.js", start_line: 1, end_line: 2 },
      { path: "src/linked.js", start_line: 1, end_line: 1 },
      { path: "src/session-store.js", start_line: 1, end_line: 81 },
      { path: "src/session-store.js", start_line: 0, end_line: 3 },
    ]) {
      const result = await tools.run("read_file", input);
      assert.equal(result.isError, true, JSON.stringify(input));
    }
    assert.equal(tools.returnedPaths.size, 0);
    const ok = await tools.run("read_file", { path: "src/cache.js", start_line: 1, end_line: 80 });
    assert.equal(ok.isError, false);
    assert.deepEqual([...tools.returnedPaths], ["src/cache.js"]);
  });

  test("search_code matches fixed strings only and allows three searches", async () => {
    const tools = make();
    assert.equal((await tools.run("search_code", { text: ".*", paths: ["src/session-store.js", "src/cache.js"], ignore_case: false })).text, "no matches");
    const hit = await tools.run("search_code", { text: "STRINGIFY", paths: ["src/cache.js"], ignore_case: true });
    assert.match(hit.text, /^src\/cache\.js:1: /);
    assert.equal((await tools.run("search_code", { text: "x", paths: ["../outside"], ignore_case: false })).isError, true);
    assert.equal((await tools.run("search_code", { text: "parse", paths: ["src/cache.js"], ignore_case: false })).isError, true, "fourth search");
    assert.equal((await make().run("search_code", { text: "outside", paths: ["src/linked.js"], ignore_case: false })).isError, true, "symbolic link");
  });

  test("read_release_notes returns only fetched notes", async () => {
    const tools = make();
    assert.equal((await tools.run("read_release_notes", { package: "@fixture/tiny-serializer", version: "3.0.0" })).isError, false);
    assert.equal((await tools.run("read_release_notes", { package: "left-pad", version: "1.0.0" })).isError, true);
    assert.equal((await tools.run("delete_file", {})).isError, true);
  });
});

describe("cost and plan", () => {
  test("worst-case cost follows the caps and the published prices", () => {
    // Haiku loop: min(8 x 20,000, 100,000) input at $0.125/MTok + min(8 x 6,000, 30,000) output at $0.50/MTok.
    assert.deepEqual(worstCaseCost({ model: HAIKU, caps: LOOP_CAPS }, PRICES), { inputTokens: 100_000, outputTokens: 30_000, dollars: 0.0275 });
    // Sonnet loop: 100,000 at $2.50 + 30,000 at $10.
    assert.equal(worstCaseCost({ model: SONNET, caps: LOOP_CAPS }, PRICES).dollars, 0.55);
    // Forced tool_choice: 20,000 at $2.50 + 1,024 at $10.
    assert.equal(worstCaseCost({ model: SONNET, caps: FORCED_CHOICE_CAPS }, PRICES).dollars.toFixed(5), "0.06024");
    assert.equal(worstCaseCost({ model: HAIKU, caps: INVALID_KEY_CAPS }, PRICES).dollars.toFixed(6), "0.000133");
    const plan = planCost(STEPS);
    assert.equal(plan.total.toFixed(4), "0.6379");
    assert.deepEqual(plan.perModel[HAIKU].requests, 10);
    assert.deepEqual(plan.perModel[SONNET].requests, 10);
  });

  test("refuses a per-request ceiling above Haiku's long-prompt price threshold", () => {
    assert.throws(() => worstCaseCost({ model: HAIKU, caps: { ...LOOP_CAPS, inputCeilingPerRequest: 150_000 } }, PRICES), /price threshold/);
  });
});

describe("probe command", () => {
  test("a dry run against the real host sends nothing", async () => {
    const lines = [];
    let sent = 0;
    const code = await main([], {
      env: { ANTHROPIC_API_KEY: KEY },
      log: (line) => lines.push(line),
      clientOptions: { fetchImpl: async () => { sent += 1; throw new Error("must not send"); } },
    });
    assert.equal(code, 0);
    assert.equal(sent, 0);
    assert.ok(lines.some((line) => line.startsWith("Worst-case cost for the whole run: $0.6379")));
    assert.ok(lines.some((line) => line.startsWith("Dry run")));
  });

  test("runs every step end to end against the stub and writes no key", async () => {
    const stub = await startStub({
      scripts: { [HAIKU]: fullLoopScript(HAIKU), [SONNET]: fullLoopScript(SONNET) },
      forcedChoiceRejected: [SONNET],
    });
    const dir = await tempDir();
    try {
      const lines = [];
      const code = await main(["--base-url", stub.url, "--record-dir", dir], {
        env: { ANTHROPIC_API_KEY: KEY },
        log: (line) => lines.push(line),
        clientOptions: { sleep: async () => {} },
      });
      assert.equal(code, 0);
      const summary = JSON.parse(await readFile(path.join(dir, "summary.json"), "utf8"));
      assert.equal(summary.steps.models[HAIKU].max_input_tokens, 1_000_000);
      assert.equal(summary.steps["invalid-key"].status, 401);
      assert.equal(summary.steps["invalid-key"].retryAfterPresent, false);
      assert.equal(summary.steps["haiku-loop"].status, "end_turn");
      assert.equal(summary.steps["sonnet-loop"].status, "end_turn");
      assert.equal(summary.steps["sonnet-forced-tool-choice"].status, 400);
      assert.equal(summary.steps["sonnet-forced-tool-choice"].body.error.message, FORCED_CHOICE_MESSAGE);

      const forced = stub.received.find((request) => request.body?.tool_choice);
      assert.deepEqual(forced.body.tool_choice, { type: "tool", name: "read_release_notes" });
      assert.equal(forced.body.output_config.format, undefined);
      assert.equal(forced.body.max_tokens, FORCED_CHOICE_CAPS.maxTokensPerRequest);

      const files = await filesUnder(dir);
      // 2 model lookups, 1 invalid key, 3 + 3 loop requests, 1 forced, 1 summary.
      assert.equal(files.length, 11);
      for (const file of files) {
        const text = await readFile(file, "utf8");
        assert.equal(text.includes(KEY), false, `${file} holds the key`);
        assert.equal(text.includes("sk-invalid"), false, `${file} holds the invalid key`);
      }
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stops before billable steps when the model lookup is refused", async () => {
    const stub = await startStub();
    const dir = await tempDir();
    try {
      const code = await main(["--base-url", stub.url, "--record-dir", dir], {
        env: { ANTHROPIC_API_KEY: "sk-invalid" },
        log: () => {},
      });
      assert.equal(code, 0);
      const summary = JSON.parse(await readFile(path.join(dir, "summary.json"), "utf8"));
      assert.match(summary.stoppedEarly, /model lookup refused/);
      assert.equal(stub.received.every((request) => request.method === "GET"), true);
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
