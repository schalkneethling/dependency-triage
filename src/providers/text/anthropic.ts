import { createHttpClient, HttpError } from "../../http.ts";
import { count, isIn, parse, toProviderError } from "../answers.ts";
import { ProviderError } from "../types.ts";
import { API, createFederation, findProblem, MAX_RETRIES } from "./federation.ts";
import type { Message, TextProvider, Tool, Turn } from "./types.ts";

// Anthropic's Messages API: https://platform.claude.com/docs/en/api/messages/create
// Spike #3 recorded these requests on both models (docs/spikes/3-messages-tool-loop.md).

const TIMEOUT_MS = 120_000;
const CONSOLE = "https://platform.claude.com";

export const anthropic: TextProvider = {
  id: "anthropic",
  name: "Claude",
  models: { standard: "claude-haiku-5-5", escalated: "claude-sonnet-5-5" },
  findProblem,
  connect({ env, fetch, models }) {
    const http = createHttpClient({
      allowed: API,
      fetch,
      timeoutMs: TIMEOUT_MS,
      maxRetries: MAX_RETRIES,
    });
    const authorize = createFederation({ env, fetch });
    return async ({
      role,
      system,
      tools,
      isPrefixCacheable,
      messages,
      answer,
      maxTokens,
      signal,
      onRetry,
    }) => {
      const question = {
        model: models[role],
        max_tokens: maxTokens,
        // The tools come before the system prompt, so this caches both.
        system: [
          {
            type: "text",
            text: system,
            ...(isPrefixCacheable && { cache_control: { type: "ephemeral" } }),
          },
        ],
        ...(tools.length > 0 && { tools: tools.map(toTool) }),
        messages: messages.map(toMessage),
        // Each request of a conversation repeats the ones before it, so this caches them up to the
        // last block: https://platform.claude.com/docs/en/build-with-claude/prompt-caching#automatic-caching
        ...(tools.length > 0 && { cache_control: { type: "ephemeral" } }),
        // The default of the models differs, so the effort is always sent. A forced `tool_choice`
        // is not possible, because Sonnet 5.5 answers it with 400.
        output_config: {
          effort: "medium",
          ...(answer && { format: { type: "json_schema", schema: answer } }),
        },
      };
      const headers = async () => ({
        ...(await authorize(signal)),
        "anthropic-version": "2026-10-21",
      });
      let body: string;
      try {
        body = await http.ask(`${API}/v1/messages`, headers, question, errorType, signal, onRetry);
      } catch (error) {
        throw explain(error, models[role]);
      }
      return readTurn(parse(body));
    };
  },
};

const toTool = ({ name, description, parameters }: Tool) => ({
  name,
  description,
  strict: true,
  input_schema: parameters,
});

function toMessage(message: Message) {
  switch (message.from) {
    case "action":
      return { role: "user", content: message.text };
    case "model":
      // Unchanged, because Anthropic rejects thinking blocks that are not as it sent them.
      return { role: "assistant", content: message.turn.raw };
    case "tools":
      return {
        role: "user",
        content: message.results.map(({ id, text, isError }) => ({
          type: "tool_result",
          tool_use_id: id,
          content: text,
          ...(isError && { is_error: true }),
        })),
      };
  }
}

/** The code is more precise, such as `enforced_spend_limit_reached` for a `rate_limit_error`. */
function errorType(body: string): string {
  const { type, details } = parse(body)?.error ?? {};
  const known: unknown = details?.error_code ?? type;
  // Any other text could hold something secret, and this text reaches the comment.
  return typeof known === "string" && /^[a-z_]{1,50}$/.test(known) ? known : "";
}

function explain(error: unknown, model: string): ProviderError {
  const status = error instanceof HttpError ? error.status : 0;
  const reason = {
    401: "Anthropic rejected the access token of this run (401)",
    402: `Anthropic reports a problem with the billing of the organization (402). See the [Claude Console](${CONSOLE})`,
    403: "Anthropic does not allow the service account to do this (403)",
    404: "Anthropic does not know the model, or the organization cannot use it (404). Check the inputs `text-model` and `text-model-escalated`",
  }[status];
  if (reason) {
    return new ProviderError(status === 404 ? "model" : "auth", `${status}, ${model}`, { reason });
  }
  return toProviderError(error, { "invalid-item": [400, 413, 422] });
}

const stopReasons: Record<string, Turn["stopReason"]> = {
  tool_use: "tool-calls",
  end_turn: "end",
  max_tokens: "max-tokens",
  model_context_window_exceeded: "max-tokens",
  refusal: "refusal",
};

// oxlint-disable-next-line typescript/no-explicit-any
function readTurn(answer: any): Turn {
  const { content, stop_reason: stop, usage } = answer ?? {};
  // Without this, nobody knows what the request used of the budget.
  const isCount = (value: unknown) => isIn(value, Number.MAX_SAFE_INTEGER);
  if (!isCount(usage?.input_tokens) || !isCount(usage.output_tokens)) {
    throw new ProviderError("invalid-answer", "it does not say how many tokens it used");
  }
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const tokens = {
    input: usage.input_tokens + cacheRead + cacheWrite,
    output: usage.output_tokens,
    ...(cacheRead > 0 && { cacheRead }),
    ...(cacheWrite > 0 && { cacheWrite }),
  };
  if (!Array.isArray(content)) {
    throw new ProviderError("invalid-answer", "it has no content", { tokens });
  }
  const isKnown = typeof stop === "string" && Object.hasOwn(stopReasons, stop);
  const stopReason = isKnown ? stopReasons[stop] : undefined;
  if (!stopReason) {
    const known = typeof stop === "string" ? stop.slice(0, 50) : "none";
    throw new ProviderError("invalid-answer", `stop reason: ${known}`, { tokens });
  }
  const toolCalls = content
    .filter((block) => block?.type === "tool_use")
    .map(({ id, name, input }) => ({ id, name, input }));
  const isCall = ({ id, name }: { id: unknown; name: unknown }) =>
    typeof id === "string" && typeof name === "string";
  if (!toolCalls.every(isCall) || (stopReason === "tool-calls" && toolCalls.length === 0)) {
    throw new ProviderError("invalid-answer", "a tool call is not complete", { tokens });
  }
  return {
    text: content.flatMap((block) =>
      block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
    ),
    toolCalls,
    stopReason,
    tokens,
    raw: content,
  };
}
