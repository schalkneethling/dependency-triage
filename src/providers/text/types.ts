import type { Schema } from "../../core/schema.ts";
import type { Env } from "../../runtime.ts";
import type { Tokens } from "../types.ts";

// What the review needs from a provider whose model writes text and calls tools. The loop in
// src/loop.ts knows only this file, so another provider needs one more adapter and nothing else.

/** `escalated` is for the few packages that need a stronger model. */
export type Role = "standard" | "escalated";

/** A tool that the Action runs itself. */
export interface Tool {
  name: string;
  description: string;
  parameters: Schema;
}

interface ToolCall {
  id: string;
  name: string;
  /** Written by the model, so it can be anything. */
  input: unknown;
}

export interface Turn {
  /** The text blocks of the answer. */
  text: string[];
  toolCalls: ToolCall[];
  stopReason: "tool-calls" | "end" | "max-tokens" | "refusal";
  /** All input counts, also the part that came from a cache. */
  tokens: Tokens;
  /** The answer in the form of the provider. Only the adapter that made it reads it. */
  raw: unknown;
}

export type Message =
  | { from: "action"; text: string }
  | { from: "model"; turn: Turn }
  | { from: "tools"; results: { id: string; text: string; isError: boolean }[] };

/**
 * Asks for the next turn of a conversation. Every failure is a `ProviderError`. When `signal`
 * aborts, it stops at once, also between two tries, and the failure is `retryable`.
 */
export type TakeTurn = (request: {
  role: Role;
  system: string;
  tools: readonly Tool[];
  /** The system prompt and the tools are the same in the next request, so they are worth caching. */
  isPrefixCacheable: boolean;
  messages: Message[];
  /** The form of the last answer. Without it, the model answers with any text. */
  answer?: Schema;
  maxTokens: number;
  signal: AbortSignal;
  /**
   * The adapter calls this before it sends the request again, because the failed one can have a cost
   * too. When it returns false, the adapter gives up.
   */
  onRetry: () => boolean | Promise<boolean>;
}) => Promise<Turn>;

export interface TextProvider {
  /** The value of the input `text-provider`. */
  id: string;
  /** The name that the report shows. */
  name: string;
  models: Record<Role, string>;
  /**
   * Says what is missing in the settings, as the end of a sentence that starts with "because", or
   * gives an empty text. It sends nothing.
   */
  findProblem: (env: Env) => string;
  /** Sends nothing either. The first turn requests the credentials. */
  connect(options: {
    env: Env;
    fetch: typeof globalThis.fetch;
    models: Record<Role, string>;
  }): TakeTurn;
}
