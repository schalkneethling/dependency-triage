import type { Schema } from "./core/schema.ts";
import type { Message, Role, TakeTurn, Tool } from "./providers/text/types.ts";
import {
  addTokens,
  type ErrorKind,
  ProviderError,
  reasonOf,
  type Tokens,
} from "./providers/types.ts";
import type { Tools } from "./tools.ts";

// The conversation with a text model: it asks for tools, the Action runs them, and this repeats
// until the model answers. It knows no provider.

const MAX_CALLS_PER_TURN = 10;
const MAX_OUTPUT_PER_TURN = 6_000;
// What a provider adds to a request and does not show: a prompt for the tools, and one for the
// schema of the answer.
const HIDDEN_TOKENS = 2_000;
const TOKENS_PER_RESULT = 200;

/**
 * The tokens that all conversations of one run can use. Before a request is sent, the most that it
 * can cost is taken from the budget. The rest goes back when the real cost is known.
 */
export function createBudget({ input, output }: Tokens) {
  const used = { input: 0, output: 0 };
  let open = 0;
  const waiting: (() => void)[] = [];
  const add = (tokens: Tokens) => {
    used.input += tokens.input;
    used.output += tokens.output;
  };
  return {
    used,
    /** Returns false, and takes nothing, when the budget has no room for this. */
    take(tokens: Tokens): boolean {
      const hasRoom = used.input + tokens.input <= input && used.output + tokens.output <= output;
      if (hasRoom) {
        add(tokens);
      }
      return hasRoom;
    },
    /**
     * Takes the most that a request can cost. When there is no room, it waits for the requests that
     * are open, because most of what they took comes back. Call `close` when the request has ended.
     */
    async open(tokens: Tokens): Promise<boolean> {
      while (!this.take(tokens)) {
        if (open === 0) {
          return false;
        }
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      open++;
      return true;
    },
    close() {
      open--;
      for (const resolve of waiting.splice(0)) {
        resolve();
      }
    },
    /** Replaces what was taken for one request by what it cost. */
    settle(taken: Tokens, cost: Tokens) {
      add({ input: cost.input - taken.input, output: cost.output - taken.output });
    },
  };
}

type Ends = "none" | "model" | "all";
const ENDS: Partial<Record<ErrorKind, Ends>> = { auth: "all", retryable: "all", model: "model" };

/**
 * Runs one conversation. Without an answer, `problem` says why, as the end of a sentence that starts
 * with "because", and `ends` says which other conversations would fail in the same way: none, those
 * with the same model, or all.
 */
export async function runLoop({
  provider,
  role,
  system,
  question,
  answer,
  tools,
  budget,
  signal,
  maxTurns,
}: {
  provider: { name: string; takeTurn: TakeTurn };
  role: Role;
  /** The same for every package, so that a provider can cache it. */
  system: string;
  question: string;
  answer: Schema;
  tools: Pick<Tools, "run"> & { definitions: readonly Tool[] };
  budget: ReturnType<typeof createBudget>;
  signal: AbortSignal;
  maxTurns: number;
}): Promise<
  { tokens: Tokens } & ({ answer: string } | { answer: null; problem: string; ends: Ends })
> {
  const { name, takeTurn } = provider;
  const tokens: Tokens = { input: 0, output: 0 };
  const stop = (problem: string, ends: Ends = "none") => ({ answer: null, problem, ends, tokens });
  // A shorter conversation can still fit, and one that does not fit sends nothing.
  const overBudget = "the review does not have enough tokens left for it";

  const messages: Message[] = [{ from: "action", text: question }];
  // A token has at least one byte, so the size of a text is the most that it can cost.
  let input =
    HIDDEN_TOKENS + sizeOf(system + question) + sizeOf(JSON.stringify([tools.definitions, answer]));

  for (let turns = 0; turns < maxTurns; turns++) {
    const most = { input, output: MAX_OUTPUT_PER_TURN };
    if (!(await budget.open(most))) {
      return stop(overBudget);
    }
    let isOpen = true;
    let isOverBudget = false;
    let turn: Awaited<ReturnType<TakeTurn>>;
    try {
      turn = await takeTurn({
        role,
        system,
        tools: tools.definitions,
        isPrefixCacheable: true,
        messages: [...messages],
        answer,
        maxTokens: MAX_OUTPUT_PER_TURN,
        signal,
        // Nobody says whether a request that failed was free, so what was taken for it stays taken.
        // It counts as closed while this waits for room, or several of these would wait for each other.
        async onRetry() {
          budget.close();
          isOpen = await budget.open(most);
          isOverBudget = !isOpen;
          return isOpen;
        },
      });
      budget.settle(most, turn.tokens);
      addTokens(tokens, turn.tokens);
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        throw error;
      }
      if (error.isFree || error.tokens.input + error.tokens.output > 0) {
        budget.settle(most, error.tokens);
        addTokens(tokens, error.tokens);
      }
      return stop(
        isOverBudget
          ? `${overBudget}, after a request that failed`
          : signal.aborted
            ? "the review reached its time limit"
            : reasonOf(error, name),
        isOverBudget ? "none" : (ENDS[error.kind] ?? "none"),
      );
    } finally {
      if (isOpen) {
        budget.close();
      }
    }

    switch (turn.stopReason) {
      case "end":
        return { answer: turn.text.join(""), tokens };
      case "refusal":
        return stop(`${name} refused to answer`);
      case "max-tokens":
        return stop(`the answer of ${name} was too long`);
      case "tool-calls": {
        // The model needs a result for each call, also for one that does not run.
        const results = turn.toolCalls.map(({ id, name: tool, input: value }, index) => ({
          id,
          ...(index < MAX_CALLS_PER_TURN
            ? tools.run(tool, value)
            : { text: `at most ${MAX_CALLS_PER_TURN} calls run in one turn`, isError: true }),
        }));
        messages.push({ from: "model", turn }, { from: "tools", results });
        // The next request repeats this one and its answer, and adds the results.
        input =
          turn.tokens.input +
          turn.tokens.output +
          results.reduce((sum, { text }) => sum + sizeOf(text) + TOKENS_PER_RESULT, 0);
      }
    }
  }
  return stop(`${name} did not finish within ${maxTurns} ${maxTurns === 1 ? "turn" : "turns"}`);
}

const sizeOf = (text: string) => Buffer.byteLength(text);
