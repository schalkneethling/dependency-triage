// Constants for the issue 3 probe. Every wire value names its source so a
// later issue can check it without rereading this spike.

// Source: claude-api skill, curl/examples.md "Required Headers", and the saved
// prompt-caching doc (https://platform.claude.com/docs/en/build-with-claude/prompt-caching),
// which sends the same value in every curl example.
export const ANTHROPIC_VERSION = "2026-10-21";

export const DEFAULT_BASE_URL = "https://api.anthropic.com";

// Source: https://platform.claude.com/docs/en/models/overview ("Claude API ID" row).
export const MODELS = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
};

// Dollars per million tokens. Source: https://platform.claude.com/docs/en/about-claude/pricing
// ("Model pricing" table, saved 2026-12-15). Haiku 5.5 has a second, higher
// tier for prompts over 100,000 tokens; the probe's per-request input ceiling
// stays below that, so only the lower tier applies.
export const PRICES = {
  "claude-haiku-5-5": {
    input: 0.1,
    cacheWrite5m: 0.125,
    cacheRead: 0.01,
    output: 0.5,
    longPromptThreshold: 100_000,
  },
  "claude-sonnet-5-5": {
    input: 2,
    cacheWrite5m: 2.5,
    cacheRead: 0.1,
    output: 10,
    longPromptThreshold: Infinity,
  },
};

// Effort is set explicitly and `thinking` is left out of the request, which
// runs adaptive thinking on both models. Source: claude-api skill, "Thinking &
// Effort" table, and the models overview "Default effort" row: Haiku 5.5
// defaults to `medium`; Sonnet 5.5 defaults to `high`, and the skill advises
// starting at `medium` for multistep tool use. Pinning Haiku's default costs
// nothing and keeps the recorded request explicit.
export const EFFORT = {
  "claude-haiku-5-5": "medium",
  "claude-sonnet-5-5": "medium",
};

// Caps for one tool loop. Every request the loop sends counts toward
// `maxRequests`, retries included.
export const LOOP_CAPS = {
  maxRequests: 8,
  // `max_tokens` on every request: the API's own hard limit on output tokens.
  maxTokensPerRequest: 6_000,
  // The probe refuses to send a request whose JSON body is larger than
  // `inputCeilingPerRequest - inputOverheadReserve` bytes, on the assumption
  // that a request never counts more input tokens than its body has bytes
  // (unverified, see the write-up). The reserve covers the tool-use system
  // prompt the API adds (286 tokens on both models, pricing page, "Tool use
  // system prompt tokens") and any schema prompt that structured outputs adds
  // (size unverified). A response that reports more input than the ceiling
  // stops the loop.
  inputCeilingPerRequest: 20_000,
  inputOverheadReserve: 2_000,
  // Cumulative caps for the loop. A request is sent only when the tokens used
  // so far plus the per-request worst case still fit.
  maxInputTokens: 100_000,
  maxOutputTokens: 30_000,
  maxRetries: 2,
};

// The forced `tool_choice` check is one request. It is expected to return a
// 400 on Sonnet 5.5, but the worst case assumes it is accepted and billed.
export const FORCED_CHOICE_CAPS = {
  maxRequests: 1,
  maxTokensPerRequest: 1_024,
  inputCeilingPerRequest: LOOP_CAPS.inputCeilingPerRequest,
  inputOverheadReserve: LOOP_CAPS.inputOverheadReserve,
  maxInputTokens: LOOP_CAPS.inputCeilingPerRequest,
  maxOutputTokens: 1_024,
  maxRetries: 0,
};

// The invalid-key check sends one tiny request that the API should reject
// with a 401 before any model runs. The worst case still prices it.
export const INVALID_KEY_CAPS = {
  maxRequests: 1,
  maxTokensPerRequest: 16,
  inputCeilingPerRequest: 1_000,
  inputOverheadReserve: 500,
  maxInputTokens: 1_000,
  maxOutputTokens: 16,
  maxRetries: 0,
};

export const INVALID_KEY = "sk-invalid";

// Waits never exceed this, so one `retry-after` header cannot stall the run.
export const MAX_RETRY_WAIT_MS = 60_000;
// Backoff when a retryable response has no `retry-after` header: full jitter
// on an exponential base (1 s, 2 s, ...).
export const BACKOFF_BASE_MS = 1_000;
// Statuses retried. Matches the plan's section 3.8 row for Anthropic; the
// skill's error-codes reference lists 429 rate_limit_error, 500 api_error,
// 504 timeout_error and 529 overloaded_error.
export const RETRYABLE_STATUSES = new Set([429, 500, 504, 529]);
