import { HttpError } from "../http.ts";
import { type ErrorKind, ProviderError } from "./types.ts";

// How the adapters read what a provider sends. Only adapters import this file.

/** Reads JSON, and gives `undefined` for anything else. */
export function parse(body: string) {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export const isIn = (value: unknown, max: number): value is number =>
  typeof value === "number" && value >= 0 && value <= max;

export const count = (value: unknown) => (isIn(value, Number.MAX_SAFE_INTEGER) ? value : 0);

/**
 * Whether a header can hold the text. The error of `fetch` for a header with a line break quotes the
 * whole header, so nothing else may be sent as a key.
 */
export const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/.test(value);

/** `statuses` are those that have a meaning for the provider. Every other one is `retryable`. */
export function toProviderError(
  error: unknown,
  statuses: Partial<Record<ErrorKind, number[]>>,
): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (!(error instanceof HttpError)) {
    // `fetch` throws a TypeError, whose message can quote the request. The others are our own.
    const isOwn = error instanceof Error && !(error instanceof TypeError);
    return new ProviderError("retryable", isOwn ? error.message : "the request failed");
  }
  const { status, type } = error;
  for (const [kind, known] of Object.entries(statuses)) {
    if (known.includes(status)) {
      return new ProviderError(kind as ErrorKind, [status, type].filter(Boolean).join(", "));
    }
  }
  return new ProviderError("retryable", String(status));
}
