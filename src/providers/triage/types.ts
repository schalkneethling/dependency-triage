// What the review needs from a provider that answers closed questions with probabilities. The rules
// in src/triage.ts know only this file, so another provider needs one more adapter, and thresholds
// of its own in src/thresholds.json.

/** The answer to a yes-or-no question is the probability of yes. */
interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: { true: string; false: string };
}

/** The answer is one of the options in `criteria`, which holds their descriptions. */
interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string | null>;
}

export type Questions = Record<string, NoulQuestion | ChoiceQuestion>;

export interface ChoiceAnswer {
  choice: string;
  probabilities: Record<string, number>;
  /**
   * How far the choice is from a guess, from 0 to 1. For n options and the top probability p, it is
   * (n * p - 1) / (n - 1), so it means the same for every number of options.
   */
  confidence: number;
}

export type Answers<Q extends Questions> = {
  [Name in keyof Q]: Q[Name] extends NoulQuestion ? { noul: number } : ChoiceAnswer;
};

export interface Tokens {
  input: number;
  output: number;
}

/**
 * Asks all questions about one state in one request. Every failure is a `ProviderError`. When
 * `signal` aborts, it stops at once, also between two tries, and the failure is `retryable`.
 */
export type Ask = <Q extends Questions>(
  state: object,
  questions: Q,
  signal: AbortSignal,
) => Promise<{ answers: Answers<Q>; tokens: Tokens }>;

export interface TriageProvider {
  /** The value of the input `triage-provider`, and the key in thresholds.json. */
  id: string;
  /** The name that the report shows. */
  name: string;
  model: string;
  /** The input of action.yml that holds the key. */
  keyInput: string;
  connect(options: { key: string; fetch: typeof globalThis.fetch }): Ask;
}

/**
 * `auth`: the key does not work, so no other request will. `retryable`: the provider did not answer,
 * also not after the retries of the adapter. `invalid-item`: it refused this one state.
 * `invalid-answer`: the answer does not have the form of the questions.
 */
type ErrorKind = "auth" | "retryable" | "invalid-item" | "invalid-answer";

/** The message says what happened, such as `503`. It can hold untrusted text, but never the key. */
export class ProviderError extends Error {
  readonly kind: ErrorKind;
  /** What an answer cost that was not valid. */
  readonly tokens: Tokens;

  constructor(kind: ErrorKind, message: string, tokens: Tokens = { input: 0, output: 0 }) {
    super(message);
    this.tokens = tokens;
    this.name = "ProviderError";
    this.kind = kind;
  }
}
