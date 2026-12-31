import { array, assert, integer, nat, property, record } from "fast-check";
import { describe, expect, test, vi } from "vite-plus/test";
import { fields } from "../src/core/schema.ts";
import { defaultConfig } from "../src/config.ts";
import { createBudget, runLoop } from "../src/loop.ts";
import type { TakeTurn, Turn } from "../src/providers/text/types.ts";
import { ProviderError } from "../src/providers/types.ts";

const turn = (more: Partial<Turn> = {}): Turn => ({
  text: ["done"],
  toolCalls: [],
  stopReason: "end",
  tokens: { input: 100, output: 10 },
  raw: "raw",
  ...more,
});
const calling = (...names: string[]) =>
  turn({
    text: [],
    stopReason: "tool-calls",
    toolCalls: names.map((name, index) => ({ id: `${name}-${index}`, name, input: { name } })),
  });

/** The limits of a review without a configuration file. */
const limits = { input: defaultConfig.maxInputTokens, output: defaultConfig.maxOutputTokens };

type Step = Turn | Error | ((request: Parameters<TakeTurn>[0]) => Turn | Promise<Turn>);

/** Runs the loop with an adapter that replays a script, and repeats its last step. */
async function run(
  script: Step[],
  more: Partial<Parameters<typeof runLoop>[0]> & {
    result?: { text: string; isError: boolean };
  } = {},
) {
  const requests: Parameters<TakeTurn>[0][] = [];
  const takeTurn: TakeTurn = async (request) => {
    requests.push(request);
    const step = script[Math.min(requests.length, script.length) - 1]!;
    if (step instanceof Error) {
      throw step;
    }
    return typeof step === "function" ? step(request) : step;
  };
  const { result = { text: "ok", isError: false }, ...options } = more;
  const runTool = vi.fn((_name: string, _input: unknown) => result);
  const budget = options.budget ?? createBudget(limits);
  const outcome = await runLoop({
    provider: { name: "Fake", takeTurn },
    role: "standard",
    system: "system",
    question: "question",
    answer: fields({}),
    tools: { definitions: [], run: runTool },
    signal: new AbortController().signal,
    maxTurns: defaultConfig.maxTurns,
    ...options,
    budget,
  });
  return { ...outcome, requests, runTool, budget };
}

test("runs the tools, and gives their results back in the order of the calls", async () => {
  const first = calling("b", "a", "b");
  const { answer, requests, runTool, tokens } = await run([first, calling("c"), turn()]);
  expect(answer).toBe("done");
  expect(runTool.mock.calls).toEqual([
    ["b", { name: "b" }],
    ["a", { name: "a" }],
    ["b", { name: "b" }],
    ["c", { name: "c" }],
  ]);
  expect(requests.map(({ messages }) => messages.length)).toEqual([1, 3, 5]);
  expect(requests[1]!.messages).toEqual([
    { from: "action", text: "question" },
    { from: "model", turn: first },
    {
      from: "tools",
      results: ["b-0", "a-1", "b-2"].map((id) => ({ id, text: "ok", isError: false })),
    },
  ]);
  expect(tokens).toEqual({ input: 300, output: 30 });
});

test("sends the same system prompt and tools each time, so they can be cached", async () => {
  const { requests } = await run([calling("a"), turn()], { role: "escalated" });
  const parts = requests.map(({ system, tools, role, isPrefixCacheable }) => ({
    system,
    tools,
    role,
    isPrefixCacheable,
  }));
  expect(parts[0]).toEqual({
    system: "system",
    tools: [],
    role: "escalated",
    isPrefixCacheable: true,
  });
  expect(parts[1]).toEqual(parts[0]);
});

test("joins the texts of the last answer", async () => {
  expect((await run([turn({ text: ['{"a":', "1}"] })])).answer).toBe('{"a":1}');
});

test("tells the model that a tool failed, and goes on", async () => {
  const result = { text: "not in the file list", isError: true };
  const { answer, requests } = await run([calling("a"), turn()], { result });
  expect(answer).toBe("done");
  expect(requests[1]!.messages[2]).toEqual({ from: "tools", results: [{ id: "a-0", ...result }] });
});

test("runs at most 10 calls of one turn, but answers all of them", async () => {
  const names = Array.from({ length: 12 }, () => "a");
  const { runTool, requests } = await run([calling(...names), turn()]);
  expect(runTool).toHaveBeenCalledTimes(10);
  const message = requests[1]!.messages[2] as { results: { isError: boolean }[] };
  expect(message.results.map(({ isError }) => isError)).toEqual([
    ...Array.from({ length: 10 }, () => false),
    true,
    true,
  ]);
});

describe("without an answer", () => {
  test.each<[string, Step, string]>([
    ["a refusal", turn({ stopReason: "refusal" }), "Fake refused to answer"],
    [
      "an answer that is cut off",
      turn({ stopReason: "max-tokens" }),
      "the answer of Fake was too long",
    ],
    ["an error", new ProviderError("retryable", "529"), "Fake did not answer (529)"],
    [
      "an error with a reason",
      new ProviderError("auth", "401", { reason: "the rule refused this run" }),
      "the rule refused this run",
    ],
  ])("the problem names %s", async (_case, step, problem) => {
    const result = await run([step]);
    expect(result).toMatchObject({ answer: null, problem });
    expect(result.requests).toHaveLength(1);
  });

  test.each([
    ["auth", "all"],
    ["retryable", "all"],
    ["model", "model"],
    ["invalid-item", "none"],
    ["invalid-answer", "none"],
  ] as const)("an error of the kind %s ends these other conversations: %s", async (kind, ends) => {
    expect(await run([new ProviderError(kind, "x")])).toMatchObject({ answer: null, ends });
  });

  test("the loop ends after 10 turns", async () => {
    const { answer, requests, problem } = (await run([calling("a")])) as any;
    expect(answer).toBeNull();
    expect(requests).toHaveLength(10);
    expect(problem).toBe("Fake did not finish within 10 turns");
    expect((await run([calling("a")], { maxTurns: 2 })).requests).toHaveLength(2);
    expect(await run([calling("a")], { maxTurns: 1 })).toMatchObject({
      problem: "Fake did not finish within 1 turn",
      ends: "none",
    });
  });

  test("the problem names the time limit when the signal aborted", async () => {
    const result = await run([new ProviderError("retryable", "aborted")], {
      signal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ problem: "the review reached its time limit" });
  });

  test("a mistake in the code is not hidden", async () => {
    await expect(run([new TypeError("x is not a function")])).rejects.toThrow("not a function");
  });
});

describe("the budget", () => {
  const limit = "the review does not have enough tokens left for it";

  test("of 400,000 input tokens with 399,000 used allows no further request", async () => {
    const budget = createBudget(limits);
    expect(budget.take({ input: 399_000, output: 0 })).toBe(true);
    const result = await run([turn()], { budget });
    expect(result.requests).toHaveLength(0);
    expect(result).toMatchObject({ answer: null, problem: limit, ends: "none" });
    expect(budget.used).toEqual({ input: 399_000, output: 0 });
  });

  test("of 30,000 output tokens has room for the longest answer, or nothing is sent", async () => {
    const budget = createBudget(limits);
    budget.take({ input: 0, output: 24_001 });
    expect((await run([turn()], { budget })).requests).toHaveLength(0);
    const fits = createBudget(limits);
    fits.take({ input: 0, output: 24_000 });
    expect((await run([turn()], { budget: fits })).requests).toHaveLength(1);
  });

  test("is shared by all loops of a run", async () => {
    const budget = createBudget(limits);
    await run([turn()], { budget });
    await run([calling("a"), turn()], { budget });
    expect(budget.used).toEqual({ input: 300, output: 30 });
  });

  test("ends a loop between two turns", async () => {
    const budget = createBudget({ input: 20_000, output: 30_000 });
    const costly = { ...calling("a"), tokens: { input: 19_000, output: 1_000 } };
    const { requests, tokens } = await run([costly], { budget });
    expect(requests).toHaveLength(1);
    expect(tokens).toEqual({ input: 19_000, output: 1_000 });
  });

  test("counts a large result of a tool before it is sent", async () => {
    const budget = createBudget({ input: 20_000, output: 30_000 });
    const result = { text: "é".repeat(10_000), isError: false };
    expect((await run([calling("a"), turn()], { budget, result })).requests).toHaveLength(1);
  });

  test("counts each new try in full, because nobody says that a failed one is free", async () => {
    const budget = createBudget({ input: 5_000, output: 30_000 });
    const allowed: boolean[] = [];
    const { requests, ...result } = await run(
      [
        async (request) => {
          allowed.push(await request.onRetry(), await request.onRetry());
          throw new ProviderError("retryable", "529");
        },
      ],
      { budget },
    );
    expect(requests).toHaveLength(1);
    expect(allowed).toEqual([true, false]);
    expect(result).toMatchObject({
      problem: `${limit}, after a request that failed`,
      ends: "none",
    });
    expect(budget.used.input).toBeGreaterThan(4_000);
  });

  describe("with several conversations at the same time", () => {
    /** A request that ends when the test says so. */
    const pending = () => Promise.withResolvers<Turn>();

    test("makes a request wait until an open one gives back what it did not use", async () => {
      const budget = createBudget({ input: 400_000, output: 6_010 });
      const first = pending();
      const one = run([() => first.promise], { budget });
      const two = run([turn()], { budget });
      let isDone = false;
      void two.then(() => (isDone = true));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(isDone).toBe(false);
      first.resolve(turn());
      expect((await one).answer).toBe("done");
      expect((await two).answer).toBe("done");
    });

    test("lets a new try wait too, and does not count it as open meanwhile", async () => {
      // Room for two requests, and for a third only when one of them gives something back.
      const budget = createBudget({ input: 400_000, output: 12_010 });
      const first = pending();
      const one = run([() => first.promise], { budget });
      const two = run(
        [async (request) => ((await request.onRetry()) ? turn() : Promise.reject(new Error("no")))],
        { budget },
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      first.resolve(turn());
      expect((await one).answer).toBe("done");
      expect((await two).answer).toBe("done");
      // The try that failed stays taken.
      expect(budget.used.output).toBe(6_000 + 10 + 10);
    });

    test("ends all when each one waits for a new try, instead of waiting forever", async () => {
      const budget = createBudget({ input: 400_000, output: 12_000 });
      const retry = async (request: Parameters<TakeTurn>[0]) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        expect(await request.onRetry()).toBe(false);
        throw new ProviderError("retryable", "529");
      };
      const outcomes = await Promise.all([run([retry], { budget }), run([retry], { budget })]);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({
          problem: `${limit}, after a request that failed`,
          ends: "none",
        });
      }
      // No request is open now, so another one does not wait.
      expect(await run([turn()], { budget })).toMatchObject({ problem: limit });
    });
  });

  test("is free again after a sign-in that failed, so the next reason is not the budget", async () => {
    const budget = createBudget(limits);
    const refused = new ProviderError("auth", "x", { reason: "the rule refused", isFree: true });
    for (let packages = 0; packages < 6; packages++) {
      expect(await run([refused], { budget })).toMatchObject({ problem: "the rule refused" });
    }
    expect(budget.used).toEqual({ input: 0, output: 0 });
  });

  test("takes the real cost of a failed answer that has only output", async () => {
    const tokens = { input: 0, output: 7 };
    const { budget } = await run([new ProviderError("invalid-answer", "x", { tokens })]);
    expect(budget.used).toEqual(tokens);
  });

  test("stays reduced after an error whose cost nobody knows", async () => {
    const { budget } = await run([new ProviderError("retryable", "529")]);
    expect(budget.used.output).toBe(6_000);
  });

  test("takes for a request at least what its text can cost", async () => {
    const taken: number[] = [];
    const budget = createBudget(limits);
    const definitions = [{ name: "t".repeat(1_000), description: "", parameters: fields({}) }];
    const options = { system: "s".repeat(2_000), question: "q".repeat(3_000), budget };
    const tools = { definitions, run: () => ({ text: "r".repeat(500), isError: false }) };
    let spent = 0;
    const step = (next: Turn) => () => {
      taken.push(budget.used.input - spent);
      spent += next.tokens.input;
      return next;
    };
    await run([step(calling("a", "b")), step(turn())], { ...options, tools });
    expect(taken[0]).toBeGreaterThan(8_000);
    expect(taken[0]).toBeLessThan(8_300);
    expect(taken[1]).toBe(100 + 10 + 2 * (500 + 200));
  });

  test("can be used to its last token", () => {
    const budget = createBudget({ input: 5, output: 5 });
    expect(budget.take({ input: 5, output: 5 })).toBe(true);
    expect(budget.take({ input: 1, output: 0 })).toBe(false);
    expect(budget.take({ input: 0, output: 1 })).toBe(false);
  });

  test("takes the real cost of an answer that was not valid", async () => {
    const tokens = { input: 70, output: 7 };
    const { budget, ...result } = await run([new ProviderError("invalid-answer", "x", { tokens })]);
    expect(budget.used).toEqual(tokens);
    expect(result.tokens).toEqual(tokens);
  });

  test("is never exceeded, whatever each request costs", async () => {
    // A request costs a part of what the loop took for it, in percent.
    const part = record({ input: integer({ min: 1, max: 100 }), output: nat({ max: 100 }) });
    const limits = record({ input: nat({ max: 30_000 }), output: nat({ max: 30_000 }) });
    await assert(
      property(array(part, { minLength: 1, maxLength: 10 }), limits, async (parts, most) => {
        const budget = createBudget(most);
        const cost = { input: 0, output: 0 };
        const script = parts.map((percent) => () => {
          const tokens = {
            input: Math.ceil(((budget.used.input - cost.input) * percent.input) / 100),
            output: Math.ceil(((budget.used.output - cost.output) * percent.output) / 100),
          };
          expect(budget.used.input).toBeLessThanOrEqual(most.input);
          expect(budget.used.output).toBeLessThanOrEqual(most.output);
          cost.input += tokens.input;
          cost.output += tokens.output;
          return { ...calling("a"), tokens };
        });
        await run(script, { budget });
        expect(budget.used).toEqual(cost);
      }),
      { numRuns: 300 },
    );
  });
});
