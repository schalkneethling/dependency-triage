# Spike 3: Messages API tool loop and structured findings on Haiku 5.5 and Sonnet 5.5

Status on 2026-12-15: the probe is built and proven against a local stub. The live run, which settles every wire-shape question, is an owner step and has not run. No result below that needs a live call is known yet.

## Answer to the primary review question

The primary review question asks whether recorded exchanges show a three-tool loop with a structured final answer working on both models, and whether two unsourced claims hold: that Sonnet 5.5 rejects a forced `tool_choice`, and that the models have a 1M-token context window.

- **Recorded exchanges on both models: not yet known.** The probe sends the request shape from the plan's section 3.5 and records every exchange, but only the owner's live run can show that both models accept it. Against the stub, the loop runs the tools in order, answers parallel calls in one message, replays thinking blocks unchanged, validates the findings, and stops on every cap and stop reason the issue names.
- **Forced `tool_choice` on Sonnet 5.5: documented, live status not yet known.** The claude-api skill states that `{"type": "any"}` and `{"type": "tool", "name": ...}` return a 400 on Claude Sonnet 5.5, and quotes the message. The pricing page agrees: its "Tool use system prompt tokens" table has no `any, tool` count for Sonnet 5.5. The plan's claim now has a source, and the live run records the actual status and body.
- **Context window: verified from the docs, 1M tokens for both models.** The models overview page, read on 2026-12-15, lists 1M tokens for Claude Haiku 5.5 and Claude Sonnet 5.5. The live run also reads `max_input_tokens` from the Models API as a cross-check.

On plain `fetch` versus the official SDK, the local work points to plain `fetch`. The reasons are under the last criterion.

## How the probe works

`spikes/3/probe.mjs` runs five steps in order. Each step has its own request and token caps, and every request counts toward its step's cap, retries included.

| Step | Model | What it sends | Most requests |
| --- | --- | --- | --- |
| `models` | both | `GET /v1/models/{id}`, to read `max_input_tokens` and to stop before any billed request if the key or model is refused | 1 per model |
| `invalid-key` | Haiku | one tiny Messages request with the key `sk-invalid` | 1 |
| `haiku-loop` | Haiku | the tool loop | 8 |
| `sonnet-loop` | Sonnet | the tool loop | 8 |
| `sonnet-forced-tool-choice` | Sonnet | the loop's first request with `tool_choice: {"type": "tool", "name": "read_release_notes"}` and without `output_config.format`, so a 400 can only come from `tool_choice` | 1 |

Each loop turn sends this shape (built in `spikes/3/loop.mjs`, `buildRequestBody`):

```js
{
  model,                       // "claude-haiku-5-5" or "claude-sonnet-5-5"
  max_tokens: 6000,
  system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
  tools,                       // read_file, search_code, read_release_notes, each with strict: true
  messages,                    // grows by one assistant turn and one tool_result turn per round
  output_config: { effort: "medium", format: FINDINGS_FORMAT },
}
```

The loop appends each response's `content` unchanged, runs every `tool_use` block in order, and answers them in one user message of `tool_result` blocks, with `is_error: true` on a failed tool. It checks `stop_reason` before it reads `content`:

```
stop_reason
  ├─ tool_use   → run the tools, send the results, next turn
  ├─ end_turn   → parse the text as JSON, validate the findings, stop
  ├─ max_tokens → stop, no findings
  ├─ refusal    → stop, keep stop_details, no findings
  └─ other      → stop, report it
```

The three tools work on the fixture project in `spikes/3/fixture-project/` with the plan's limits: `read_file` accepts only listed, relative, non-symlink paths and at most 80 lines; `search_code` matches a fixed string in listed files, at most 40 matches and three searches; `read_release_notes` returns text the probe already holds. The fixture package, `@fixture/tiny-serializer`, is fictional, so no real project's release notes are misquoted.

### Caps and the worst-case cost

The probe prints the plan and the worst-case cost before the first request, and a run without `--live` stops there. These are the caps for one loop (`spikes/3/config.mjs`):

| Cap | Value | Enforced how |
| --- | --- | --- |
| Requests per loop, retries included | 8 | counted before each send |
| `max_tokens` per request | 6,000 | by the API |
| Input tokens per request | 20,000 | the body may be at most 18,000 bytes; a response reporting more than 20,000 input tokens stops the loop |
| Input tokens per loop | 100,000 | a request is sent only if 20,000 more still fit |
| Output tokens per loop | 30,000 | a request is sent only if 6,000 more still fit |
| Retries per request | 2 | 429, 500, 504 and 529 only |

A request that returns no `usage` (an error or a network failure) is charged the per-request worst case, because the probe cannot prove it was not billed.

The worst case prices every input token as a 5-minute cache write, the most expensive of the three input prices, and bounds each loop by the smaller of "every request at its ceiling" and the loop's cumulative cap:

| Step | Input bound | Output bound | Worst case |
| --- | --- | --- | --- |
| `haiku-loop` | 100,000 × $0.125/MTok | 30,000 × $0.50/MTok | $0.0275 |
| `sonnet-loop` | 100,000 × $2.50/MTok | 30,000 × $10/MTok | $0.5500 |
| `sonnet-forced-tool-choice` | 20,000 × $2.50/MTok | 1,024 × $10/MTok | $0.0602 |
| `invalid-key` | 1,000 × $0.125/MTok | 16 × $0.50/MTok | $0.0001 |
| `models` | no tokens | no tokens | $0.0000 |
| **Whole run** | | | **$0.6379** |

Per model, that is at most 10 requests for `claude-haiku-5-5` (9 of them Messages requests, worst case $0.0276) and at most 10 for `claude-sonnet-5-5` (9 Messages requests, worst case $0.6102). The per-request ceiling of 20,000 tokens keeps Haiku 5.5 in its lower price tier, which applies to prompts of 100,000 tokens or fewer; `worstCaseCost` refuses a ceiling above that threshold.

## Criteria

### Recorded request and response pairs for a full loop on each model, with the key absent

**Not run: owner step.** The probe writes one file per sent request to `tests/fixtures/recorded/anthropic/<label>/NN.json`, with the folders `models-<model>`, `invalid-key`, `loop-claude-haiku-5-5`, `loop-claude-sonnet-5-5` and `forced-tool-choice-claude-sonnet-5-5`, plus `summary.json`. Each file holds the request (method, URL, headers, body) and the response (status, every header, body).

The recorder replaces the values of `x-api-key`, `authorization`, `cookie`, `set-cookie`, and any header whose name contains `organization` with `[REDACTED]`, and then replaces every remaining occurrence of the key strings anywhere in the file. Against the stub, the end-to-end test writes 11 files and finds neither the test key nor `sk-invalid` in any of them (`spikes/3/probe.test.mjs`, "runs every step end to end against the stub and writes no key").

### The exact `output_config.format` object that was accepted

**Sent, acceptance not yet known: owner step.** The probe sends `output_config: { effort, format: FINDINGS_FORMAT }`, where `FINDINGS_FORMAT` in `spikes/3/findings.mjs` is:

```js
{ type: "json_schema", schema: FINDINGS_SCHEMA }
// FINDINGS_SCHEMA: an object with one required property, `findings`, an array of
// objects with itemId, kind (enum), impact (enum), evidence [{ path, line }],
// searched [string], explanation, and workaround ({ path, line, confidence } or null).
// Every object has additionalProperties: false and lists all properties in required.
```

The shape comes from the claude-api skill (`python/claude-api/tool-use.md`, "Raw Schema" and "Using Both Together", which sends `output_config.format` alongside `tools`) and its "JSON Schema Limitations" list. The docs page is https://platform.claude.com/docs/en/build-with-claude/structured-outputs (listed in the skill's `shared/live-sources.md`, not saved in the research folder). The fields follow the plan's `Finding` typedef. Once both loops end with `end_turn`, the recorded first request of each loop holds the accepted object byte for byte, and that file is the reference for the Anthropic adapter in issue #14.

### Forced `tool_choice` on Sonnet 5.5

**Not run: owner step.** The documented answer is a 400 with the message `tool_choice: type "tool" and "any" are not supported for this model.` (claude-api skill, `shared/tool-use-concepts.md` "Tool Choice Options" and `shared/error-codes.md`). The live run records the status and the body in `forced-tool-choice-claude-sonnet-5-5/01.json` and in `summary.json` under `sonnet-forced-tool-choice`. If the status is 400 with that message, the plan's claim is verified; if the request is accepted, the claim is struck.

### Context window

**Met from the docs.** The models overview page (https://platform.claude.com/docs/en/models/overview), saved 2026-12-15, lists a 1M-token context window and 128K-token maximum output for both Claude Haiku 5.5 and Claude Sonnet 5.5. This replaces the unsourced "1M context" claim. The live run reads `max_input_tokens` and `max_tokens` from `GET /v1/models/{id}` as a cross-check, recorded under `models-<model>/01.json`.

### The cached prefix is read on the second request

**Not run: owner step.** The `cache_control: {"type": "ephemeral"}` breakpoint sits on the system block. Tools render before the system prompt, so the cached prefix is the tool definitions plus the system prompt, identical on every turn. The minimum cacheable prefix on both models is 512 tokens (prompt-caching doc, "Cache limitations"); the first request body is 6,594 bytes, most of it tools and system prompt, so the prefix should be above the minimum, though only the live `usage` shows it.

The loop's second request repeats that prefix, so `summary.json` reports `cache.firstRequestCreation` (`usage.cache_creation_input_tokens` of request 1) and `cache.secondRequestRead` (`usage.cache_read_input_tokens` of request 2). If a model answers in one request, the probe sends the first request again within the caps, so a second request always exists. If the read is zero on a model, the cause to check first is the prefix length (the docs say a prompt below the minimum is processed without caching and without an error).

### An invalid key returns a 401

**Not run: owner step.** The probe sends `{"model": "claude-haiku-5-5", "max_tokens": 16, "messages": [{"role": "user", "content": "ping"}]}` with `x-api-key: sk-invalid` and never retries it. The documented answer is a 401 with error type `authentication_error` (claude-api skill, `shared/error-codes.md`). `summary.json` records the status, the body, the `request-id` header, and `retryAfterPresent`.

A 429 was not forced. Forcing one means sending requests until the rate limit trips, which costs money for no answer the stub cannot already exercise. The probe's 429 handling is proven against the stub: it waits for `retry-after` in seconds or as an HTTP date, falls back to jittered exponential backoff when the header is absent, counts each retry toward the request cap, and gives up after two retries. If a real 429 happens during the owner run, it is recorded like any other exchange.

### Thinking and effort settings, and plain `fetch` or the SDK

**Settings: met locally.** The probe omits `thinking`, which runs adaptive thinking on both models, and sets `output_config.effort` to `medium` on both:

| Model | `thinking` | `effort` | Why |
| --- | --- | --- | --- |
| `claude-haiku-5-5` | omitted (adaptive) | `medium` | `medium` is Haiku 5.5's default; sending it explicitly costs nothing and keeps the recorded request self-describing. |
| `claude-sonnet-5-5` | omitted (adaptive) | `medium` | Sonnet 5.5 defaults to `high`; the claude-api skill advises starting at `medium` for multistep tool use, and `medium` keeps the escalation model's spend down. |

Thinking stays on because the findings depend on judgment about code. On Sonnet 5.5, `budget_tokens` and `{"type": "disabled"}` both return a 400, and the only way to turn thinking off is `{"type": "between_tools"}` (claude-api skill, "Thinking & Effort" table), which this spike had no reason to test. Thinking blocks come back with empty text by default; the loop replays them unchanged, which the stub test checks.

**Recommendation: plain `fetch`.** The local work showed what the client has to do, and the SDK would get in the way of most of it:

1. **Recording every attempt.** The issue needs every request and response, retries included, with all headers. The SDKs retry internally by default (two retries), so a 429 that the SDK absorbs never reaches the recorder. The probe would have to turn SDK retries off and write its own retry logic anyway, which is the larger part of `spikes/3/client.mjs`.
2. **Caps that count retries.** The cost guarantee depends on counting every sent request and charging the worst case when no `usage` comes back. That accounting sits around each attempt, not around the SDK call.
3. **The loop is ours either way.** The SDK's tool runner is a beta helper that loops until the model stops calling tools. The plan needs per-turn caps, validation of evidence paths against what tools returned, and a recorded transcript. The skill itself recommends the manual loop for custom logging and conditional execution.
4. **No runtime dependencies.** Plan section 3.2 says the Action has no runtime dependencies and no bundle. The SDK would add a dependency and, with it, a bundle step or committed `node_modules`.
5. **Small surface.** The whole wire surface the probe needed is three headers, one POST, one GET, JSON bodies, and status codes. `client.mjs` is 175 lines, retries, budget checks and recording included.

The SDK's real advantages are typed errors, types for request and response objects, and an `anthropic-version` that moves with SDK majors. The first two matter less in `.mjs` files with JSDoc, and the third is a header the Action pins on purpose. No live SDK comparison is needed unless the owner run shows a response shape the plain loop cannot handle, such as a content block type that breaks the replay.

## Owner steps

### 1. Fill in the key reference

In `spikes/3/.env.schema`, replace `op://REPLACE_VAULT/REPLACE_ITEM/REPLACE_FIELD` with the Anthropic key's 1Password reference. The reference is not known from pr-triage, which holds only the SubQ key.

### 2. Preview the run (free)

From the worktree root:

```sh
node spikes/3/probe.mjs
```

This prints the steps, the caps, the per-model request counts, and the worst-case cost ($0.6379), then stops without sending anything. Add `--show-body` to print each loop's first request body in full.

### 3. Run the probe live

From the worktree root, `/Users/schalkneethling/dev/opensource/dependency-triage/.claude/worktrees/issue-3-spike-messages-tool-loop`:

```sh
~/dev/opensource/pr-triage/node_modules/.bin/varlock run --path spikes/3/ -- node spikes/3/probe.mjs --live
```

- **Requests:** at most 10 to `claude-haiku-5-5` (1 model lookup, 1 invalid-key request, 8 loop requests) and at most 10 to `claude-sonnet-5-5` (1 model lookup, 8 loop requests, 1 forced `tool_choice` request).
- **Cost ceiling:** $0.6379 for the whole run ($0.0276 Haiku, $0.6102 Sonnet).
- **What it settles:** every criterion marked "owner step" above. The results land in `tests/fixtures/recorded/anthropic/summary.json` and the recorded exchanges beside it.
- **Partial reruns:** `--only haiku-loop,sonnet-loop` (or any of `models`, `invalid-key`, `sonnet-forced-tool-choice`) reruns a subset with the same caps per step. A rerun overwrites the files of the steps it runs.

The command uses pr-triage's installed Varlock 1.26.0, because this repository has no `package.json`. `--path spikes/3/` makes Varlock load the spike's folder as its entry point. With no `node_modules` above `spikes/3/`, Varlock installs `@varlock/1password-plugin@2.0.7` from npm on first use, because the schema pins that version. Both behaviors are read from Varlock's source (`load-graph` and `env-graph` modules in `varlock/dist`), not run.

### 4. After the run

Before committing the recordings, search them for anything private (`grep -r "sk-ant" tests/fixtures/recorded/anthropic` should find nothing), and look at the response headers the recorder kept. Then replace each "not run: owner step" above with the result from `summary.json`.

## Unverified

- That a request never counts more input tokens than its JSON body has bytes. The per-request input ceiling rests on it. The probe checks the reported `usage` after each response and stops the loop if the assumption fails, but the request that broke it has already been billed.
- How many input tokens `output_config.format` adds. The 2,000-token reserve is a guess; the docs give 286 tokens for the tool-use system prompt on both models but no figure for structured outputs.
- That `output_config.format`, `strict: true` tools, and adaptive thinking are accepted together on Haiku 5.5 and Sonnet 5.5. The skill shows the combination of the first two, on Claude Opus 5.5.
- Whether 400, 401 and 429 responses are billed. The worst case assumes they are.
- The stub's response bodies and headers. They follow the shapes in the saved docs and the skill, but only the live recordings show the real ones, including which headers a 401 carries and whether any response header names the organization in a way the recorder does not catch.
- The Varlock command as a whole. The `--path` flag and the plugin install are read from source; the command has not run.
- The structured-outputs docs page itself, which was not fetched; the shape comes from the skill.

## Sources

- Issue: https://github.com/schalkneethling/dependency-triage/issues/3
- Models overview, saved 2026-12-15: https://platform.claude.com/docs/en/models/overview
- Pricing, saved 2026-12-15: https://platform.claude.com/docs/en/about-claude/pricing
- Prompt caching, saved 2026-12-15: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- Tool runner: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-runner.md
- claude-api skill (bundled with Claude Code 2.1.345): `curl/examples.md` (headers, `anthropic-version: 2026-10-21`, tool use), `shared/tool-use-concepts.md` (tool definitions, `tool_choice`, manual loop, structured outputs), `shared/error-codes.md` (error bodies, 401, 429, forced `tool_choice` 400), `shared/models.md` (Models API), `shared/prompt-caching.md`, `python/claude-api/tool-use.md` (`output_config.format` examples), `python/claude-api/README.md` (stop reasons, `stop_details`)
- Varlock 1.26.0 and `@varlock/1password-plugin` 2.0.7, as installed in `~/dev/opensource/pr-triage/node_modules`: `varlock/skills/varlock/SKILL.md`, `varlock/dist/cli/cli-executable.mjs` (`run` options), `varlock/dist/load-graph-*.mjs` (`--path` handling), `varlock/dist/env-graph-*.mjs` (plugin resolution)
- pr-triage `.env.schema` and `package.json` (Varlock decorators and the `varlock run -- node ...` script shape)
- Plan sections 3.2, 3.3, 3.5 and 3.8 (`plan.md` in the planning scratchpad)
