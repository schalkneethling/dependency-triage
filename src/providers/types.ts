import { prose } from "../core/text.ts";

// What all providers have in common, whatever they are asked.

export interface Tokens {
  /** All input, also the parts below. */
  input: number;
  output: number;
  /** The part of the input that came from a cache, which costs less. */
  cacheRead?: number;
  /** The part of the input that was written to a cache, which costs more. */
  cacheWrite?: number;
}

/** Adds the tokens of one request to a sum. */
export function addTokens(sum: Tokens, { input, output, cacheRead = 0, cacheWrite = 0 }: Tokens) {
  sum.input += input;
  sum.output += output;
  if (cacheRead > 0) {
    sum.cacheRead = (sum.cacheRead ?? 0) + cacheRead;
  }
  if (cacheWrite > 0) {
    sum.cacheWrite = (sum.cacheWrite ?? 0) + cacheWrite;
  }
}

/**
 * `auth`: the credentials or the settings do not work, so no other request will. `model`: the
 * provider does not have this model, so only a request to another one can work. `retryable`: the
 * provider did not answer, also not after the retries of the adapter. `invalid-item`: it refused
 * this one request. `invalid-answer`: the answer does not have the documented form.
 */
export type ErrorKind = "auth" | "model" | "retryable" | "invalid-item" | "invalid-answer";

/** The message says what happened, such as `503`. It can hold untrusted text, but never the key. */
export class ProviderError extends Error {
  readonly kind: ErrorKind;
  /** What an answer cost that was not valid. */
  readonly tokens: Tokens;
  /**
   * What the report says instead of the general reason for the kind. It is Markdown that the
   * adapter wrote, so it never holds text from an answer.
   */
  readonly reason: string;
  /** Set when the provider got no request that can cost something, as when a sign-in failed. */
  readonly isFree: boolean;

  constructor(
    kind: ErrorKind,
    message: string,
    {
      tokens = { input: 0, output: 0 },
      reason = "",
      isFree = false,
    }: { tokens?: Tokens; reason?: string; isFree?: boolean } = {},
  ) {
    super(message);
    this.tokens = tokens;
    this.name = "ProviderError";
    this.kind = kind;
    this.reason = reason;
    this.isFree = isFree;
  }
}

/** Says why there is no answer, as the end of a sentence that starts with "because". */
export function reasonOf({ kind, message, reason }: ProviderError, name: string): string {
  if (reason) {
    return reason;
  }
  const detail = prose(message);
  switch (kind) {
    case "auth":
      return `${name} rejected the key (${detail})`;
    case "model":
      return `${name} does not have the model (${detail})`;
    case "retryable":
      return `${name} did not answer (${detail})`;
    case "invalid-item":
      return `${name} refused the request (${detail})`;
    case "invalid-answer":
      return `the answer of ${name} was not valid (${detail})`;
  }
}
