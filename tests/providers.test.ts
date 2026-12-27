import { globSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { parse } from "yaml";
import { chooseModels, textProviders, triageProviders } from "../src/providers/index.ts";
import { subq } from "../src/providers/triage/subq.ts";
import type { TriageProvider } from "../src/providers/triage/types.ts";
import { recordedItems, recordedSnap, snapBody, type SnapRequest } from "./support/snap.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const { request, body } = recordedSnap("v5.9.2-1");

/** Asks the recorded question, and gives the answer or the error. */
async function ask(
  provider: TriageProvider,
  respond: () => Response | Promise<Response>,
  { state, questions }: SnapRequest = request,
  signal = new AbortController().signal,
) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());
  const asked = provider.connect({ key: "secret-key", fetch })(state, questions as never, signal);
  const settled = asked.then(
    (value) => ({ value, error: undefined }),
    (error: Error) => ({ value: undefined, error }),
  );
  await vi.runAllTimersAsync();
  return { ...(await settled), fetch };
}

/** The suite that every triage adapter must pass, with responses that its provider gave. */
describe.each([
  {
    provider: subq,
    valid: () => Response.json(body),
    error: (status: number) => Response.json({ detail: { error_type: "some_error" } }, { status }),
    mistyped: () => Response.json(snapBody(request, { breaking: "0.9" })),
  },
])("the triage adapter $provider.id", ({ provider, valid, error, mistyped }) => {
  test("gives answers in the shape of the interface", async () => {
    const { value } = await ask(provider, valid);
    expect(value).toEqual({
      answers: {
        kind: {
          choice: "bug_fix",
          probabilities: expect.any(Object),
          confidence: expect.closeTo(0.997, 3),
        },
        breaking: { noul: expect.closeTo(0.301, 3) },
        security: { noul: expect.closeTo(0.906, 3) },
        touches_usage: { noul: expect.closeTo(0.924, 3) },
        fixed_workaround: {
          choice: "w2",
          probabilities: {
            none: expect.any(Number),
            w1: expect.any(Number),
            w2: expect.any(Number),
          },
          confidence: expect.closeTo(0.996, 3),
        },
      },
      tokens: { input: body.usage.input_tokens, output: 0 },
    });
  });

  test.each([
    ["auth", 401, 1],
    ["auth", 402, 1],
    ["auth", 403, 1],
    ["invalid-item", 400, 1],
    ["invalid-item", 413, 1],
    ["invalid-item", 422, 1],
    ["retryable", 429, 5],
    ["retryable", 500, 5],
    ["retryable", 503, 5],
    ["retryable", 529, 5],
    // Not documented. No other request can be expected to work.
    ["retryable", 404, 1],
  ])("is %s for the status %i, after %i requests", async (kind, status, requests) => {
    const result = await ask(provider, () => error(status));
    expect(result.error).toMatchObject({ name: "ProviderError", kind });
    expect(result.error!.message).toContain(String(status));
    expect(result.fetch).toHaveBeenCalledTimes(requests);
  });

  test("is retryable when the network fails", async () => {
    const result = await ask(provider, () => Promise.reject(new TypeError("fetch failed")));
    expect(result.error).toMatchObject({ kind: "retryable", message: "the request failed" });
    expect(result.fetch).toHaveBeenCalledTimes(5);
  });

  test("does not try a rejected key again, whatever the headers say", async () => {
    const headers = { "retry-after": "1" };
    const result = await ask(provider, () => new Response("{}", { status: 403, headers }));
    expect(result.error).toMatchObject({ kind: "auth" });
    expect(result.fetch).toHaveBeenCalledTimes(1);
  });

  const broken = (status: number) =>
    new Response(
      new ReadableStream({
        start: (controller) => controller.error(new TypeError("terminated")),
      }),
      { status },
    );
  test("keeps the status of an error whose body cannot be read", async () => {
    const result = await ask(provider, () => broken(401));
    expect(result.error).toMatchObject({ kind: "auth", message: "401" });
    expect(result.fetch).toHaveBeenCalledTimes(1);
  });

  test("asks again when the body of an answer cannot be read", async () => {
    const answers = [broken(200), valid()];
    const result = await ask(provider, () => answers.shift()!);
    expect(result.error).toBeUndefined();
    expect(result.fetch).toHaveBeenCalledTimes(2);
  });

  test("stops waiting for the next try when the signal aborts", async () => {
    const start = Date.now();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 5_000);
    const headers = { "retry-after": "100" };
    const busy = () => new Response("{}", { status: 429, headers });
    const result = await ask(provider, busy, request, abort.signal);
    expect(result.error).toMatchObject({ kind: "retryable" });
    expect(result.fetch).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBe(5_000);
  });

  test("passes the signal to the open request", async () => {
    const abort = new AbortController();
    const { fetch } = await ask(provider, valid, request, abort.signal);
    const { signal } = fetch.mock.calls[0]![1]!;
    expect(signal!.aborted).toBe(false);
    abort.abort();
    expect(signal!.aborted).toBe(true);
  });

  test("is invalid-answer for an answer with another type", async () => {
    const result = await ask(provider, mistyped);
    expect(result.error).toMatchObject({ kind: "invalid-answer", message: "breaking" });
    expect(result.fetch).toHaveBeenCalledTimes(1);
  });

  test("never shows the key in an error", async () => {
    for (const status of [401, 422, 404]) {
      const { error: thrown } = await ask(provider, () => error(status));
      expect(`${thrown!.message}${thrown!.stack}`).not.toContain("secret-key");
    }
  });
});

describe("the SubQ adapter", () => {
  test.each([["two\nlines"], ["a space"], ["ключ"]])("never sends the key %j", async (key) => {
    // The real fetch fails for such a header, and its message quotes the key.
    const asked = subq.connect({ key, fetch })(request.state, {}, new AbortController().signal);
    await expect(asked).rejects.toMatchObject({
      kind: "auth",
      message: "it has a space, a line break, or another invalid character",
    });
  });

  test("says how long it waited for an answer", async () => {
    const { error } = await ask(subq, () => Promise.reject(new Error("no answer in 20 seconds")));
    expect(error!.message).toBe("no answer in 20 seconds");
  });

  test("an answer that is not valid still has a cost", async () => {
    const { error } = await ask(subq, () => Response.json(snapBody(request, { breaking: null })));
    expect(error).toMatchObject({ kind: "invalid-answer", tokens: { input: 100, output: 0 } });
  });

  test("sends one request to the Decisions API, and asks for no storage", async () => {
    const { fetch } = await ask(subq, () => Response.json(body));
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toEqual(new URL("https://api.subq.ai/v1/systemone"));
    expect(init).toMatchObject({
      method: "POST",
      headers: { authorization: "Bearer secret-key", "content-type": "application/json" },
      redirect: "manual",
    });
    expect(JSON.parse(init!.body as string)).toEqual({ ...request, store: false });
  });

  test("does not follow a redirect to another host", async () => {
    const { error, fetch } = await ask(
      subq,
      () => new Response(null, { status: 307, headers: { location: "https://attacker.example/" } }),
    );
    expect(error).toMatchObject({ kind: "retryable", message: "307" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("shows the type of an error, and only its start when it is long", async () => {
    const recorded = recordedSnap("invalid-key");
    const { error } = await ask(subq, () =>
      Response.json(recorded.body, { status: recorded.status }),
    );
    expect(error!.message).toBe("401, authentication_error");
    const long = { detail: { error_type: "x".repeat(60) } };
    const cut = await ask(subq, () => Response.json(long, { status: 422 }));
    expect(cut.error!.message).toBe(`422, ${"x".repeat(50)}`);
  });

  test.each([["not JSON"], ["null"], ["{}"], ['{"detail":{"error_type":7}}']])(
    "an error with the body %s has only a status",
    async (text) => {
      const { error } = await ask(subq, () => new Response(text, { status: 401 }));
      expect(error!.message).toBe("401");
    },
  );

  const choice = (more: object) => ({
    ...body,
    answers: { ...body.answers, kind: { ...body.answers.kind, ...more } },
  });
  test.each<[string, unknown]>([
    ["is not JSON", "x"],
    ["is null", null],
    ["has no answers", {}],
    ["has null for a question", { ...body, answers: { ...body.answers, breaking: null } }],
    ["leaves out a question", { ...body, answers: { breaking: { noul: 0.5 } } }],
    ["has a probability above 1", snapBody(request, { breaking: 1.1 })],
    ["has a probability below 0", snapBody(request, { security: -0.1 })],
    ["has an option that was not asked for", choice({ choice: "x" })],
    ["leaves out the probability of an option", choice({ probabilities: { bug_fix: 1 } })],
    ["has no confidence", choice({ confidence: null })],
  ])("rejects an answer that %s", async (_case, answer) => {
    const text = answer === "x" ? "x" : JSON.stringify(answer);
    const { error } = await ask(subq, () => new Response(text));
    expect(error).toMatchObject({ kind: "invalid-answer" });
  });

  test("accepts every recorded answer, and the limits 0 and 1", async () => {
    for (const label of recordedItems()) {
      const recorded = recordedSnap(label);
      const { error } = await ask(subq, () => Response.json(recorded.body), recorded.request);
      expect(error).toBeUndefined();
    }
    const limits = snapBody(request, { breaking: 0, security: 1 });
    expect((await ask(subq, () => Response.json(limits))).error).toBeUndefined();
  });

  test.each([[undefined], [{}], [{ input_tokens: "5", output_tokens: -1 }]])(
    "counts no tokens for the usage %j",
    async (usage) => {
      const { value } = await ask(subq, () => Response.json({ ...body, usage }));
      expect(value!.tokens).toEqual({ input: 0, output: 0 });
    },
  );

  test("the confidence is the one that the interface describes", () => {
    for (const label of recordedItems()) {
      const { kind, fixed_workaround } = recordedSnap(label).body.answers;
      for (const { probabilities, confidence } of [kind, fixed_workaround]) {
        const values = Object.values(probabilities as Record<string, number>);
        const top = Math.max(...values);
        expect(confidence).toBeCloseTo((values.length * top - 1) / (values.length - 1), 9);
      }
    }
  });
});

describe("the boundary of the providers", () => {
  const outside = globSync("src/**/*.ts", { cwd: root }).filter(
    (path) => !path.startsWith("src/providers/"),
  );

  test("no other module imports an adapter, names a host, or has a model ID", () => {
    expect(outside.length).toBeGreaterThan(20);
    for (const path of outside) {
      const code = read(path);
      const imports = [...code.matchAll(/from "([^"]*providers\/[^"]*)"/g)].map(([, name]) => name);
      for (const name of imports) {
        expect(name).toMatch(/providers\/(?:index|types|\w+\/types)\.ts$/);
      }
      expect(code, path).not.toMatch(/subq\.ai|subq-snap|anthropic\.com|claude-/i);
    }
  });

  test("action.yml names the registered providers, and the inputs of their keys", () => {
    const { inputs } = parse(read("action.yml"));
    const ids = triageProviders.map(({ id }) => id);
    expect(ids).toContain(inputs["triage-provider"].default);
    for (const { id, keyInput } of triageProviders) {
      expect(inputs["triage-provider"].description).toContain(id);
      expect(inputs).toHaveProperty(keyInput);
      expect(inputs[keyInput].default).toBeUndefined();
    }
    const textIds = textProviders.map(({ id }) => id);
    expect(textIds).toContain(inputs["text-provider"].default);
    for (const id of textIds) {
      expect(inputs["text-provider"].description).toContain(id);
    }
  });

  test("the inputs for the models go before the defaults of the provider", () => {
    const provider = textProviders[0]!;
    const { standard, escalated } = provider.models;
    expect(chooseModels(provider, {})).toEqual({ standard, escalated });
    expect(chooseModels(provider, { "INPUT_TEXT-MODEL": "a" })).toEqual({
      standard: "a",
      escalated,
    });
    expect(chooseModels(provider, { "INPUT_TEXT-MODEL-ESCALATED": "b" })).toEqual({
      standard,
      escalated: "b",
    });
  });

  test("the Action has no Anthropic ID, and no default for the four inputs", () => {
    const { inputs } = parse(read("action.yml"));
    for (const id of ["federation-rule", "organization", "service-account", "workspace"]) {
      expect(inputs[`anthropic-${id}-id`]).toBeDefined();
      expect(inputs[`anthropic-${id}-id`].default).toBeUndefined();
    }
    const shipped = [
      "action.yml",
      ...globSync("{src,dist,examples}/**/*.*", { cwd: root }),
      ...globSync(".github/workflows/*", { cwd: root }),
    ];
    expect(shipped.some((path) => path.startsWith("dist/"))).toBe(true);
    for (const path of shipped) {
      const text = read(path);
      expect(text, path).not.toMatch(/(?:fdrl|svac|wrkspc)_\w/);
      expect(text, path).not.toMatch(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i);
    }
  });
});
