import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { findingsSchema, readFindings } from "../src/findings.ts";
import { createBudget, runLoop } from "../src/loop.ts";
import { anthropic } from "../src/providers/text/anthropic.ts";
import type { TakeTurn, TextProvider } from "../src/providers/text/types.ts";
import { reasonOf } from "../src/providers/types.ts";
import { createTools, toolDefinitions } from "../src/tools.ts";
import {
  claudeStub,
  failure,
  ids,
  job,
  message,
  recorded,
  recordedFiles,
  TOKEN_HOST,
} from "./support/claude.ts";
import { projectFolder } from "./support/project.ts";

let printed: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-26T12:00:00Z") });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  printed = [];
  vi.spyOn(console, "log").mockImplementation((text: string) => {
    printed.push(text);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Request = Parameters<TakeTurn>[0];
const request = (more: Partial<Request> = {}): Request => ({
  role: "standard",
  system: "Be brief.",
  tools: toolDefinitions,
  isPrefixCacheable: true,
  messages: [{ from: "action", text: "Hi" }],
  answer: findingsSchema,
  maxTokens: 100,
  signal: new AbortController().signal,
  onRetry: () => true,
  ...more,
});

async function settle<T>(promise: Promise<T>) {
  const settled = promise.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error }),
  );
  await vi.runAllTimersAsync();
  return settled;
}

type Stub = ReturnType<typeof claudeStub>;
const env = { ...ids, ...job };
const connect = (provider: TextProvider, { fetch }: Stub, models = provider.models) =>
  provider.connect({ env, fetch, models });

/** Takes one turn, and gives the turn or the error, and what was sent. */
async function take(
  options: Parameters<typeof claudeStub>[0],
  more: Partial<Request> = {},
  provider = anthropic,
) {
  const stub = claudeStub(options);
  return { ...(await settle(connect(provider, stub)(request(more)))), ...stub };
}

const call = { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.js" } };

/** The suite that every text adapter must pass, with answers in the form of its provider. */
describe.each([
  {
    provider: anthropic,
    answers: {
      text: () => message(),
      calls: () =>
        message({ content: [{ type: "text", text: "I look." }, call], stop_reason: "tool_use" }),
      tooLong: () => message({ stop_reason: "max_tokens" }),
      refusal: () => message({ stop_reason: "refusal", content: [] }),
      invalid: () => new Response("<html>"),
      error: failure,
    },
  },
])("the text adapter $provider.id", ({ provider, answers }) => {
  const takeWith = (answer: () => Response, more?: Partial<Request>) =>
    take({ messages: [answer] }, more, provider);

  test("gives text, with what it cost", async () => {
    expect((await takeWith(answers.text)).value).toMatchObject({
      text: ["Hello"],
      toolCalls: [],
      stopReason: "end",
      tokens: { input: 10, output: 5 },
    });
  });

  test("gives the tool calls with their input", async () => {
    expect((await takeWith(answers.calls)).value).toMatchObject({
      text: ["I look."],
      toolCalls: [{ id: "t1", name: "read_file", input: { path: "a.js" } }],
      stopReason: "tool-calls",
    });
  });

  test("says when an answer is too long, or was refused", async () => {
    expect((await takeWith(answers.tooLong)).value).toMatchObject({ stopReason: "max-tokens" });
    expect((await takeWith(answers.refusal)).value).toMatchObject({ stopReason: "refusal" });
  });

  test.each([
    ["auth", 401, 1],
    ["auth", 402, 1],
    ["auth", 403, 1],
    ["model", 404, 1],
    ["invalid-item", 400, 1],
    ["invalid-item", 413, 1],
    ["retryable", 429, 4],
    ["retryable", 500, 4],
    ["retryable", 504, 4],
    ["retryable", 529, 4],
  ])("is %s for the status %i, after %i requests", async (kind, status, count) => {
    const { error, turns } = await takeWith(() => answers.error(status));
    expect(error).toMatchObject({ name: "ProviderError", kind });
    expect(error.message).toContain(String(status));
    expect(turns()).toHaveLength(count);
  });

  test("asks before each new try, and stops when it is not allowed", async () => {
    const onRetry = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const { error, turns } = await takeWith(() => answers.error(529), { onRetry });
    expect(error).toMatchObject({ kind: "retryable" });
    expect(turns()).toHaveLength(2);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  test("is invalid-answer for something else, and does not ask again", async () => {
    const { error, turns } = await takeWith(answers.invalid);
    expect(error).toMatchObject({ kind: "invalid-answer" });
    expect(turns()).toHaveLength(1);
  });

  test("is retryable when the network fails, and does not repeat the message", async () => {
    const { error } = await takeWith(() => {
      throw new TypeError("fetch failed for test-jwt-1");
    });
    expect(error).toMatchObject({ kind: "retryable", message: "the request failed" });
  });

  test("stops when the signal aborts, also during a wait", async () => {
    const start = Date.now();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 5_000);
    const { error, turns } = await takeWith(() => answers.error(429, { "retry-after": "100" }), {
      signal: abort.signal,
    });
    expect(error).toMatchObject({ kind: "retryable" });
    expect(turns()).toHaveLength(1);
    expect(Date.now() - start).toBe(5_000);
  });
});

describe("a request to Claude", () => {
  test("has the documented form", async () => {
    const { turns } = await take({ messages: [() => message()] });
    const [sent] = turns();
    expect(Object.fromEntries(sent!.headers)).toEqual({
      "anthropic-version": "2026-10-21",
      authorization: "Bearer sk-ant-oat01-test-1",
      "content-type": "application/json",
    });
    expect(sent!.body).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 100,
      system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "Hi" }],
      cache_control: { type: "ephemeral" },
      output_config: { effort: "medium", format: { type: "json_schema" } },
    });
    expect(sent!.body.tools).toHaveLength(3);
    for (const tool of sent!.body.tools) {
      expect(tool).toMatchObject({ strict: true, input_schema: { type: "object" } });
    }
    // Sonnet 5.5 answers a forced tool with 400, and thinking is on when nothing is said about it.
    expect(sent!.body).not.toHaveProperty("tool_choice");
    expect(sent!.body).not.toHaveProperty("thinking");
  });

  test("gives results of tools back, and marks those that failed", async () => {
    const previous = (
      await take({
        messages: [() => message({ content: [call], stop_reason: "tool_use" })],
      })
    ).value!;
    const { turns } = await take(
      { messages: [() => message()] },
      {
        messages: [
          { from: "action", text: "Hi" },
          { from: "model", turn: previous },
          {
            from: "tools",
            results: [
              { id: "t1", text: "ok", isError: false },
              { id: "t2", text: "bad", isError: true },
            ],
          },
        ],
      },
    );
    expect(turns()[0]!.body.messages).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [call] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
          { type: "tool_result", tool_use_id: "t2", content: "bad", is_error: true },
        ],
      },
    ]);
  });

  test("leaves out what was not asked for", async () => {
    const more = { tools: [], answer: undefined, isPrefixCacheable: false };
    const { turns } = await take({ messages: [() => message()] }, more);
    expect(turns()[0]!.body).not.toHaveProperty("tools");
    // There is no second request that could read a cache.
    expect(turns()[0]!.body).not.toHaveProperty("cache_control");
    expect(turns()[0]!.body.output_config).toEqual({ effort: "medium" });
    expect(turns()[0]!.body.system).toEqual([{ type: "text", text: "Be brief." }]);
  });

  test("names the model of the role, which the inputs can change", async () => {
    const stub = claudeStub({ messages: [() => message()] });
    await settle(connect(anthropic, stub)(request({ role: "escalated" })));
    const models = { ...anthropic.models, escalated: "claude-opus-5-5" };
    const other = connect(anthropic, stub, models);
    await settle(other(request({ role: "escalated" })));
    await settle(other(request({ role: "standard" })));
    expect(stub.turns().map(({ body }) => body.model)).toEqual([
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-5-5",
    ]);
  });

  test("counts all input, also what came from the cache", async () => {
    const usage = {
      input_tokens: 1,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 300,
      output_tokens: 4000,
    };
    const { value } = await take({ messages: [() => message({ usage })] });
    expect(value!.tokens).toEqual({ input: 321, output: 4000, cacheRead: 300, cacheWrite: 20 });
  });

  test("gives up after 120 seconds without an answer", async () => {
    const start = Date.now();
    const stub = claudeStub({ messages: [() => new Promise<Response>(() => {})] });
    // The stub ignores the signal, so this does what fetch does.
    const fetch: typeof stub.fetch = (input, init) =>
      Promise.race([
        stub.fetch(input, init),
        new Promise<never>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        }),
      ]);
    const { error } = await settle(
      connect(anthropic, { ...stub, fetch })(request({ onRetry: () => false })),
    );
    expect(error.message).toContain("120 seconds");
    expect(Date.now() - start).toBeGreaterThanOrEqual(120_000);
  });

  test.each([[429], [529]])("waits after %i as long as the answer says", async (status) => {
    const busy = () => failure(status, { "retry-after": "7" });
    const { turns, value } = await take({ messages: [busy, busy, () => message()] });
    expect(value).toBeDefined();
    const [first, ...later] = turns().map(({ at }) => at);
    expect(later.map((at) => at - first!)).toEqual([7_000, 14_000]);
  });

  test.each([[429], [529]])(
    "waits a random and growing time after %i without a header",
    async (status) => {
      const { turns } = await take({ messages: [() => failure(status)] });
      const [first, ...later] = turns().map(({ at }) => at);
      expect(later.map((at) => at - first!)).toEqual([500, 1_500, 3_500]);
    },
  );

  test("is not sent again when Anthropic says so", async () => {
    const limit = {
      type: "error",
      error: { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } },
    };
    const headers = { "x-should-retry": "false" };
    const { error, turns } = await take({
      messages: [() => Response.json(limit, { status: 429, headers })],
    });
    expect(turns()).toHaveLength(1);
    expect(error).toMatchObject({ kind: "retryable" });
  });

  test.each([
    [401, "Anthropic rejected the access token of this run (401)"],
    [402, "the billing of the organization (402)"],
    [403, "does not allow the service account to do this (403)"],
    [404, "Check the inputs `text-model` and `text-model-escalated`"],
  ])("that gets %i has a reason that says what to do", async (status, reason) => {
    const { error } = await take({ messages: [() => failure(status)] });
    expect(reasonOf(error, "Claude")).toContain(reason);
  });

  test("that is invalid shows the type of the error, and nothing else from the answer", async () => {
    const { error } = await take({ messages: [() => failure(400, {}, "invalid_request_error")] });
    expect(reasonOf(error, "Claude")).toBe(
      "Claude refused the request (400, `invalid_request_error`)",
    );
  });
});

test.each([
  ["x".repeat(50), `400, ${"x".repeat(50)}`],
  ["x".repeat(51), "400"],
  ["Bearer sk-ant-oat01-test-1", "400"],
  [7, "400"],
])("the type %j of an error is shown as %s", async (type, shown) => {
  const { error } = await take({
    messages: [() => Response.json({ error: { type } }, { status: 400 })],
  });
  expect(error.message).toBe(shown);
});

test("an error without a body has only its status", async () => {
  const { error } = await take({ messages: [() => new Response("null", { status: 400 })] });
  expect(error.message).toBe("400");
});

describe("an answer of Claude", () => {
  test("ignores blocks that are not known", async () => {
    const content = [
      null,
      { type: "thinking", text: "hidden" },
      { type: "text" },
      { type: "text", text: "a" },
    ];
    const { value } = await take({ messages: [() => message({ content })] });
    expect(value).toMatchObject({ text: ["a"], toolCalls: [], raw: content });
  });

  test.each([
    ["model_context_window_exceeded", "max-tokens"],
    ["max_tokens", "max-tokens"],
    ["refusal", "refusal"],
  ])("with the stop reason %s is %s", async (stop, stopReason) => {
    const { value } = await take({ messages: [() => message({ stop_reason: stop })] });
    expect(value).toMatchObject({ stopReason });
  });

  test.each<[string, object]>([
    ["schema_enforcement_failed", { stop_reason: "schema_enforcement_failed" }],
    ["pause_turn", { stop_reason: "pause_turn" }],
    ["toString", { stop_reason: "toString" }],
    ["no stop reason", { stop_reason: null }],
    ["no content", { content: null }],
    [
      "a tool call without an ID",
      { stop_reason: "tool_use", content: [{ ...call, id: undefined }] },
    ],
    ["a reason that is an object", { stop_reason: { toString: null } }],
    ["a tool call without a name", { stop_reason: "tool_use", content: [{ ...call, name: 1 }] }],
    ["the reason tool_use without a call", { stop_reason: "tool_use" }],
  ])("with %s is not valid, but has a cost", async (_case, more) => {
    const { error } = await take({ messages: [() => message(more)] });
    expect(error).toMatchObject({ kind: "invalid-answer", tokens: { input: 10, output: 5 } });
  });

  test.each([
    [undefined],
    [null],
    [{}],
    [{ input_tokens: "10" }],
    [{ input_tokens: -1, output_tokens: 1 }],
    [{ input_tokens: 10 }],
  ])("with the usage %j is not valid, because its cost is not known", async (usage) => {
    const { error } = await take({ messages: [() => message({ usage })] });
    expect(error).toMatchObject({ kind: "invalid-answer", tokens: { input: 0, output: 0 } });
  });
});

describe("the federation", () => {
  test("exchanges GitHub's token once, and uses the access token for all requests", async () => {
    const stub = claudeStub({ messages: [() => message()] });
    const takeTurn = connect(anthropic, stub);
    expect(stub.requests).toEqual([]);
    await settle(takeTurn(request()));
    await settle(takeTurn(request()));
    expect(stub.requests.map(({ url }) => url)).toEqual([
      `https://${TOKEN_HOST}/123//idtoken/456?api-version=2.0&audience=https%3A%2F%2Fapi.anthropic.com`,
      "https://api.anthropic.com/v1/oauth/token",
      "https://api.anthropic.com/v1/messages",
      "https://api.anthropic.com/v1/messages",
    ]);
    expect(stub.jwts()[0]!.headers.get("authorization")).toBe("Bearer test-request-token");
    const { body } = recorded("anthropic-probe/exchange/01").request;
    expect(Object.keys(stub.exchanges()[0]!.body).toSorted()).toEqual(Object.keys(body).toSorted());
    expect(stub.exchanges()[0]!.body).toEqual({
      grant_type: body.grant_type,
      assertion: "test-jwt-1",
      federation_rule_id: "test-rule",
      organization_id: "test-organization",
      service_account_id: "test-account",
      workspace_id: "test-workspace",
    });
    expect(stub.exchanges()[0]!.headers.has("authorization")).toBe(false);
  });

  test("signs in once for requests that start at the same time", async () => {
    const stub = claudeStub({ messages: [() => message()], expiresIn: 120 });
    const takeTurn = connect(anthropic, stub);
    const several = () => Promise.all([1, 2, 3].map(() => settle(takeTurn(request()))));
    await several();
    expect(stub.exchanges()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(119_000);
    await several();
    expect(stub.exchanges()).toHaveLength(2);
    expect(stub.turns()).toHaveLength(6);
  });

  test("leaves out the optional IDs that are empty", async () => {
    const stub = claudeStub({ messages: [() => message()] });
    const takeTurn = anthropic.connect({
      env: { ...env, "INPUT_ANTHROPIC-SERVICE-ACCOUNT-ID": "", "INPUT_ANTHROPIC-WORKSPACE-ID": "" },
      fetch: stub.fetch,
      models: anthropic.models,
    });
    await settle(takeTurn(request()));
    expect(Object.keys(stub.exchanges()[0]!.body)).toEqual([
      "grant_type",
      "assertion",
      "federation_rule_id",
      "organization_id",
    ]);
  });

  test("renews a token that is about to expire, with a new token of GitHub", async () => {
    const stub = claudeStub({ messages: [() => message()], expiresIn: 120 });
    const takeTurn = connect(anthropic, stub);
    await settle(takeTurn(request()));
    await vi.advanceTimersByTimeAsync(59_000);
    await settle(takeTurn(request()));
    expect(stub.exchanges()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000); // 119 seconds
    await settle(takeTurn(request()));
    expect(stub.exchanges().map(({ body }) => body.assertion)).toEqual([
      "test-jwt-1",
      "test-jwt-2",
    ]);
    expect(stub.turns().map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer sk-ant-oat01-test-1",
      "Bearer sk-ant-oat01-test-1",
      "Bearer sk-ant-oat01-test-2",
    ]);
  });

  test("renews a token that expired while the request waited for its next try", async () => {
    const busy = () => failure(429, { "retry-after": "100" });
    const { turns } = await take({ messages: [busy, () => message()], expiresIn: 120 });
    expect(turns().map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer sk-ant-oat01-test-1",
      "Bearer sk-ant-oat01-test-2",
    ]);
  });

  test("that refuses the run is not asked again, and the reason links to its history", async () => {
    const { status, body } = recorded("anthropic-probe-other/exchange/01").response;
    const { error, exchanges, turns } = await take({
      exchange: [() => Response.json(body, { status })],
    });
    expect(exchanges()).toHaveLength(1);
    expect(turns()).toHaveLength(0);
    expect(error).toMatchObject({ kind: "auth", isFree: true });
    expect(reasonOf(error, "Claude")).toBe(
      "the Anthropic federation rule refused this run. The [authentication history](https://platform.claude.com/keys/workload-identity?tab=history) shows why",
    );
  });

  test("that finds a wrong ID points to the inputs", async () => {
    const { status, body } = recorded("before-rule/exchange/01").response;
    const { error, exchanges } = await take({ exchange: [() => Response.json(body, { status })] });
    expect(exchanges()).toHaveLength(1);
    expect(reasonOf(error, "Claude")).toContain("Check the four `anthropic-` inputs");
  });

  test("that is busy gets a new token of GitHub for each try, because each works once", async () => {
    const { error, exchanges, jwts, turns } = await take({ exchange: [() => failure(529)] });
    expect(exchanges().map(({ body }) => body.assertion)).toEqual([
      "test-jwt-1",
      "test-jwt-2",
      "test-jwt-3",
      "test-jwt-4",
    ]);
    expect(jwts()).toHaveLength(4);
    expect(turns()).toHaveLength(0);
    expect(error).toMatchObject({ kind: "retryable", isFree: true });
    expect(reasonOf(error, "Claude")).toBe("Anthropic did not answer the token exchange (529)");
    const limited = await take({ exchange: [() => failure(429)] });
    expect(limited.exchanges()).toHaveLength(4);
    expect(limited.error).toMatchObject({ kind: "retryable" });
  });

  test.each([
    [403, 1, "GitHub refused to sign an identity token (403)"],
    [400, 1, "GitHub refused to sign an identity token (400)"],
    [429, 4, "GitHub did not sign an identity token (429)"],
    [503, 4, "GitHub did not sign an identity token (503)"],
  ])("without a token of GitHub (%i) sends nothing to Anthropic", async (status, count, reason) => {
    const { error, exchanges, jwts } = await take({ jwt: [() => new Response("", { status })] });
    expect(jwts()).toHaveLength(count);
    expect(exchanges()).toHaveLength(0);
    expect(reasonOf(error, "Claude")).toBe(reason);
  });

  test.each([["{}"], ["x"], ['{"value":""}'], ['{"value":"a b"}'], ['{"value":7}']])(
    "does not send %s as a token",
    async (body) => {
      const { error, exchanges, jwts } = await take({ jwt: [() => new Response(body)] });
      expect(jwts()).toHaveLength(1);
      expect(exchanges()).toHaveLength(0);
      expect(error).toMatchObject({ kind: "auth", reason: "GitHub sent no identity token" });
    },
  );

  test.each<[object]>([
    [{}],
    [{ access_token: "a\nb", expires_in: 600 }],
    [{ access_token: "a", expires_in: "600" }],
    [{ access_token: "a" }],
  ])("does not use the answer %j", async (body) => {
    const { error, turns } = await take({ exchange: [() => Response.json(body)] });
    expect(turns()).toHaveLength(0);
    expect(error).toMatchObject({ kind: "auth" });
  });

  test("follows no redirect to another host", async () => {
    const headers = { location: "https://attacker.example/" };
    const away = () => new Response(null, { status: 307, headers });
    for (const options of [{ jwt: [away] }, { exchange: [away] }, { messages: [away] }]) {
      const { error, requests } = await take(options);
      expect(error).toMatchObject({ name: "ProviderError" });
      expect(requests.some(({ url }) => url.includes("attacker"))).toBe(false);
    }
  });
});

describe("findProblem", () => {
  const none = Object.fromEntries(Object.keys(ids).map((name) => [name, ""]));
  test.each<[string, Record<string, string>, string]>([
    ["nothing is missing", env, ""],
    ["only the optional IDs are missing", { ...env, "INPUT_ANTHROPIC-WORKSPACE-ID": "" }, ""],
    ["all IDs are missing", { ...env, ...none }, "Anthropic federation is not configured"],
    [
      "one ID is missing",
      { ...env, "INPUT_ANTHROPIC-ORGANIZATION-ID": "" },
      "the input `anthropic-organization-id` is empty",
    ],
    ["the job has no permission", ids, "`id-token: write`"],
    ["the address is not one", { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "x" }, "`id-token: write`"],
  ])("when %s", (_case, variables, problem) => {
    const found = anthropic.findProblem(variables);
    expect(found).toContain(problem);
    expect(found === "").toBe(problem === "");
  });
});

describe.each(["claude-haiku-5-5", "claude-sonnet-5-5"] as const)(
  "the recorded loop of %s",
  (model) => {
    const count = model.includes("haiku") ? 3 : 2;
    const turns = Array.from({ length: count }, (_, index) =>
      recorded(`anthropic-probe/loop-${model}/0${index + 1}`),
    );
    const first = turns[0].request.body;
    const items = [...first.messages[0].content.matchAll(/<item id="(.+?)">(.+?)<\/item>/g)].map(
      ([, id, text]) => ({ id: id!, heading: "", text: text! }),
    );

    async function replay() {
      const stub = claudeStub({
        messages: turns.map(
          ({ response }) =>
            () =>
              Response.json(response.body),
        ),
      });
      const releases = [
        { package: "@fixture/tiny-serializer", version: "3.0.0", items, isElsewhere: false },
      ];
      const tools = createTools({
        root: projectFolder(recordedFiles),
        files: Object.keys(recordedFiles),
        releases,
      });
      const ran: string[] = [];
      const budget = createBudget({ input: 400_000, output: 30_000 });
      const loop = runLoop({
        provider: { name: "Claude", takeTurn: connect(anthropic, stub) },
        role: model.includes("haiku") ? "standard" : "escalated",
        system: first.system[0].text,
        question: first.messages[0].content,
        answer: first.output_config.format.schema,
        tools: {
          ...tools,
          run(name, input) {
            ran.push(name);
            return tools.run(name, input);
          },
        },
        budget,
        signal: new AbortController().signal,
        maxTurns: 10,
      });
      const { value } = await settle(loop);
      // The recording is older than the fields `change`, `needsWork`, and `improvesCode`.
      const answer = JSON.parse(value!.answer ?? "", (_key, entry) =>
        entry?.itemId ? { change: "", needsWork: "no", improvesCode: false, ...entry } : entry,
      );
      const findings = readFindings(JSON.stringify(answer), {
        name: "Claude",
        label: "`@fixture/tiny-serializer`",
        itemIds: items.map(({ id }) => id),
        tools,
        isComplete: true,
      });
      return { ...stub, result: value!, findings, ran, budget };
    }

    test("sends the recorded requests, so the tools give the recorded results", async () => {
      const { turns: sent, ran } = await replay();
      expect(sent()).toHaveLength(count);
      for (const [index, { request: was }] of turns.entries()) {
        const { body } = sent()[index]!;
        expect(body.model).toBe(was.body.model);
        expect(body.messages).toEqual(was.body.messages);
        expect(body.system).toEqual(was.body.system);
        expect(body.output_config).toEqual(was.body.output_config);
        expect(body.max_tokens).toBe(was.body.max_tokens);
        // The recording is older than the cache of the conversation.
        const { cache_control: _cache, ...rest } = body;
        expect(Object.keys(rest).toSorted()).toEqual(Object.keys(was.body).toSorted());
      }
      const calls = turns.flatMap(({ response }) => response.body.content);
      const names = calls.filter(({ type }) => type === "tool_use").map(({ name }) => name);
      expect(ran).toEqual(names);
    });

    test("had the schema of the findings, except for three fields and a kind that came later", () => {
      const { schema } = structuredClone(first.output_config.format);
      const { items } = schema.properties.findings;
      items.properties.change = { type: "string" };
      items.required.splice(1, 0, "change");
      items.properties.needsWork = { type: "string", enum: ["yes", "no", "unknown"] };
      items.required.splice(items.required.indexOf("workaround"), 0, "needsWork");
      items.properties.improvesCode = { type: "boolean" };
      items.required.splice(items.required.indexOf("workaround"), 0, "improvesCode");
      const { kind } = items.properties;
      kind.enum.splice(kind.enum.indexOf("feature"), 0, "data-collection");
      expect(schema).toEqual(findingsSchema);
    });

    test("ends with findings that pass every check", async () => {
      const { findings } = await replay();
      expect(findings).toMatchObject({
        notes: [],
        findings: [
          { itemId: "i1", kind: "breaking", impact: "impacts" },
          { itemId: "i2", kind: "security", impact: "impacts", workaround: { confidence: "high" } },
          { itemId: "i3", kind: "feature", impact: "not-affected" },
        ],
      });
    });

    test("counts the recorded tokens", async () => {
      const { result, budget } = await replay();
      const usages = turns.map(({ response }) => response.body.usage);
      const input = usages.reduce(
        (sum, usage) =>
          sum +
          usage.input_tokens +
          usage.cache_creation_input_tokens +
          usage.cache_read_input_tokens,
        0,
      );
      const output = usages.reduce((sum, usage) => sum + usage.output_tokens, 0);
      expect(result.tokens).toMatchObject({ input, output });
      expect(budget.used).toEqual({ input, output });
    });

    test("shows a token only in the commands that mask it", async () => {
      const { result, findings, turns: sent } = await replay();
      expect(printed).toEqual(["::add-mask::test-jwt-1", "::add-mask::sk-ant-oat01-test-1"]);
      const shown = JSON.stringify([result, findings, sent().map(({ body }) => body)]);
      expect(shown).not.toMatch(/test-jwt|sk-ant|test-request-token/);
    });
  },
);

test("no failure shows a token", async () => {
  const secrets = "test-jwt-1 sk-ant-oat01-test-1 test-request-token";
  const error = { type: secrets, message: secrets, details: { error_code: secrets } };
  const leaky = (status: number) => () => Response.json({ error }, { status });
  for (const status of [400, 401, 403, 404, 422, 500]) {
    for (const options of [
      { jwt: [leaky(status)] },
      { exchange: [leaky(status)] },
      { messages: [leaky(status)] },
    ]) {
      const { error } = await take(options);
      const shown = `${error.message}${error.stack}${reasonOf(error, "Claude")}`;
      expect(shown).not.toMatch(/test-jwt|sk-ant|test-request-token/);
    }
  }
});

test("no recording in the repository holds a token", () => {
  const root = new URL("fixtures/recorded/", import.meta.url);
  const paths = globSync("**/*", { cwd: root, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );
  expect(paths.length).toBeGreaterThan(30);
  // The start of an Anthropic token or key, and the start of a signed token with its first dot.
  const token = /sk-ant-\w+-[\w-]{8}|eyJ[\w-]{8,}\.eyJ/;
  expect("sk-ant-oat01-abcdefgh eyJhbGciOiJ9.eyJzdWIi").toMatch(token);
  for (const { parentPath, name } of paths) {
    expect(readFileSync(join(parentPath, name), "latin1"), name).not.toMatch(token);
  }
});
