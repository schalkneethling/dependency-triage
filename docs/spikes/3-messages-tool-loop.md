# Spike 3: Messages API tool loop and structured findings on Haiku 5.5 and Sonnet 5.5

Status on 2026-12-21: the probe ran live in the owner's throwaway repositories, authenticating through Workload Identity Federation (WIF) instead of an API key. WIF means the job trades a short-lived, GitHub-signed identity token for a short-lived Anthropic access token, so no Anthropic key exists anywhere. Three runs settle the live criteria: the trusted run [50851406703](https://github.com/schalkneethling/dt-spike-1/actions/runs/50851406703) in `dt-spike-1`, and the two refusal runs [50853914067](https://github.com/schalkneethling/dt-spike-1/actions/runs/50853914067) (`dt-spike-1`) and [50853914389](https://github.com/schalkneethling/dt-spike-1-consumer/actions/runs/50853914389) (`dt-spike-1-consumer`). Their recordings are in `tests/fixtures/recorded/anthropic/`. The trusted run cost about $0.02 against a $0.6380 worst case, computed from the recorded `usage` and the probe's price table in `spikes/3/config.mjs`.

## Answer to the primary review question

The primary review question asks four things: whether recorded exchanges show the three-tool loop with a structured answer working on both models through WIF, whether federation rules refuse every other workflow and repository, and whether two unsourced claims hold (Sonnet 5.5 rejects a forced `tool_choice`; the models have a 1M-token context window).

- **The loop through WIF on both models: works.** The exchange returned 200 with scope `workspace:inference`, and both models ran the three-tool loop to `end_turn` with `output_config.format` and strict tools in the same request, without the `anthropic-beta` values the SDK sends. Haiku took 3 requests and 5 tool calls; Sonnet took 2. Both returned three findings that passed validation, with none dropped.
- **Refusal of other workflows and repositories: works.** Both refusal runs got the opaque 401 `authentication_error`, "Authentication failed", and never reached Messages. The Console's authentication history names the reasons: `match_claim_value_mismatch` for the other workflow file in the trusted repository, and `match_subject_prefix` for the second repository.
- **Forced `tool_choice` on Sonnet 5.5: rejected, as documented.** The live request returned 400 `invalid_request_error` with the message `tool_choice: type "tool" and "any" are not supported for this model.`, which matches the claude-api skill word for word. The Action must get structured answers from `output_config.format`, not by forcing a tool.
- **Context window: verified from the docs, 1M tokens for both models.** The models overview page, read on 2026-12-15, lists 1M tokens for Claude Haiku 5.5 and Claude Sonnet 5.5.

On plain `fetch` versus the official SDK, the live run strengthens the case for plain `fetch`: the exchange and every API request worked without the SDK's beta headers. Both costs are under the last criterion.

## How the probe works

### Authentication

`spikes/3/wif.mjs` does the four documented steps, in memory only. The JWT and the access token never reach a file, a recording, or stdout.

```
GitHub runner (job has id-token: write)
  │ 1. GET "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://api.anthropic.com"
  │    Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ▼
{ "value": "<JWT>" }  ── 2. print header and claims, signature dropped,
  │                          and the rule "match" block they imply
  │ 3. POST https://api.anthropic.com/v1/oauth/token
  │    { grant_type, assertion: <JWT>, federation_rule_id,
  │      organization_id, service_account_id, workspace_id }
  ▼
200 { access_token: "sk-ant-oat01-…", expires_in, token_type, scope }
  or 401 { error: { type: "authentication_error", message: "Authentication failed" } }
  │
  │ 4. /v1/messages and /v1/models with authorization: Bearer <access_token>
  ▼
60 s before expires_in runs out: repeat 1 to 3 with a fresh JWT
```

Every field, header and endpoint in the diagram comes from Anthropic's "Use WIF with GitHub Actions" page and the WIF reference ("Token exchange request", "Token exchange response", "Errors"). Two rules from those pages shape the code:

- **Each exchange needs a fresh JWT.** GitHub JWTs carry a `jti` claim (GitHub OIDC reference, claim table), and Anthropic accepts each `jti` once (WIF reference, "JWT verification"). So the probe never retries a failed exchange with the same JWT, and a refresh always fetches a new one. The request URL stays valid for the whole job, so a fresh JWT is one GET away.
- **The access token lives briefly.** Its lifetime is the lesser of the rule's `token_lifetime_seconds` (900 for the spike) and twice the JWT's remaining lifetime (WIF overview, "Token lifetime and refresh"). A GitHub JWT expires about 5 minutes after issue, so expect `expires_in` near 600. The live run confirms it: the JWTs' `exp` was 300 seconds after `iat`, and both exchanges returned `expires_in` 598 and 599. The JWT's twice-remaining limit therefore wins over any rule lifetime of 600 or more, so the rule's setting is not what decides the token's life. The Console's lifetime field offers presets rather than free seconds, and the owner reports that 900 did not take; the 10-minute preset matches what GitHub JWTs allow anyway, so the production rule should use it.

`spikes/3/recorder.mjs` keeps the tokens out in three layers: recorded bodies replace `value`, `assertion` and `access_token` before anything else sees them; every token is registered as a secret the moment it arrives and replaced wherever it appears; and anything shaped like a JWT or an `sk-ant-` token is replaced as a last resort. The probe's printed lines pass through the same scrubber.

The four federation IDs are not secret, but the recordings become a public workflow artifact and then a commit, so they get the same treatment as the credential headers: the recorded exchange body shows `"[REDACTED]"` for `federation_rule_id`, `organization_id`, `service_account_id` and `workspace_id`, ID-shaped values are registered with the scrubber, and anything shaped like a `fdrl_`, `svac_` or `wrkspc_` ID is replaced. A placeholder such as `none` is not registered, so it does not erase that word from every file.

### Modes

| Mode             | Used by                                                    | What it does                                                                                                                                                                                                              | Messages requests |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `full` (default) | `anthropic-probe.yml`                                      | Authenticates, then runs the steps below                                                                                                                                                                                  | up to 20          |
| `refusal`        | `anthropic-probe-other.yml`, `anthropic-probe-foreign.yml` | Fetches one JWT, prints its claims, attempts one exchange, records the status and body. Exits 0 on the expected 401; exits 1 and prints a security finding if the exchange succeeds, without using or recording the token | 0                 |

In both modes, a missing `ANTHROPIC_FEDERATION_RULE_ID` or `ANTHROPIC_ORGANIZATION_ID` skips the exchange after the claims are printed. `service_account_id` and `workspace_id` are sent only when set, because the reference marks them optional and conditional.

### Steps of the full mode

| Step                        | Model  | What it sends                                                                                                                                                                                                                                                                                                            | Most requests                 |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| exchange                    | none   | the authentication above; a failure stops the run before any API request                                                                                                                                                                                                                                                 | 1 JWT, 1 exchange             |
| `models`                    | both   | `GET /v1/models/{id}`, to read `max_input_tokens`. A 401, 403 or 404 is recorded under `steps.models.refused` and the run continues: the WIF reference ("OAuth scopes") lists the Models API under `workspace:inference`, but a refused lookup must not cost the loops their run. Only a failed exchange stops the probe | 1 per model                   |
| `haiku-loop`                | Haiku  | the tool loop                                                                                                                                                                                                                                                                                                            | 8                             |
| `sonnet-loop`               | Sonnet | the tool loop                                                                                                                                                                                                                                                                                                            | 8                             |
| `sonnet-forced-tool-choice` | Sonnet | the loop's first request with `tool_choice: {"type": "tool", "name": "read_release_notes"}` and without `output_config.format`, so a 400 can only come from `tool_choice`                                                                                                                                                | 1                             |
| `refresh`                   | Haiku  | waits until the access token has expired, sends a 16-token "ping" with the old token, fetches a fresh JWT and exchanges it, then sends the ping with the new token                                                                                                                                                       | 2 Messages, 1 JWT, 1 exchange |

The probe allows at most 3 exchanges in full mode: the first, the refresh step, and one proactive refresh in case the loops outlast the token.

Each loop turn sends this shape (`spikes/3/loop.mjs`, `buildRequestBody`):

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

The probe prints the plan and the worst-case cost before the first request. Outside a workflow, or without `--live`, it stops there. These are the caps for one loop (`spikes/3/config.mjs`):

| Cap                                 | Value   | Enforced how                                                                                            |
| ----------------------------------- | ------- | ------------------------------------------------------------------------------------------------------- |
| Requests per loop, retries included | 8       | counted before each send                                                                                |
| `max_tokens` per request            | 6,000   | by the API                                                                                              |
| Input tokens per request            | 20,000  | the body may be at most 18,000 bytes; a response reporting more than 20,000 input tokens stops the loop |
| Input tokens per loop               | 100,000 | a request is sent only if 20,000 more still fit                                                         |
| Output tokens per loop              | 30,000  | a request is sent only if 6,000 more still fit                                                          |
| Retries per request                 | 2       | 429, 500, 504 and 529 only                                                                              |

A request that returns no `usage` (an error or a network failure) is charged the per-request worst case, because the probe cannot prove it was not billed. The worst case prices every input token as a 5-minute cache write, the most expensive of the three input prices (pricing page, saved 2026-12-15), and bounds each loop by the smaller of "every request at its ceiling" and the loop's cumulative cap:

| Step                              | Input bound             | Output bound        | Worst case  |
| --------------------------------- | ----------------------- | ------------------- | ----------- |
| `haiku-loop`                      | 100,000 × $0.125/MTok   | 30,000 × $0.50/MTok | $0.0275     |
| `sonnet-loop`                     | 100,000 × $2.50/MTok    | 30,000 × $10/MTok   | $0.5500     |
| `sonnet-forced-tool-choice`       | 20,000 × $2.50/MTok     | 1,024 × $10/MTok    | $0.0602     |
| `refresh` (2 pings)               | 2 × 1,000 × $0.125/MTok | 2 × 16 × $0.50/MTok | $0.0003     |
| `models`, JWT requests, exchanges | no tokens               | no tokens           | $0.0000     |
| **Whole run**                     |                         |                     | **$0.6380** |

Per model, that is at most 11 requests for `claude-haiku-5-5` (10 Messages requests, worst case $0.0278) and at most 10 for `claude-sonnet-5-5` (9 Messages requests, worst case $0.6102). The refusal runs and the run before the rule exists make no Messages request and cost nothing. The per-request ceiling of 20,000 tokens keeps Haiku 5.5 in its lower price tier, which applies to prompts of 100,000 tokens or fewer; `worstCaseCost` refuses a ceiling above that threshold.

## Criteria

### Recorded request and response pairs for a full loop on each model, with both tokens absent

**Met on Anthropic.** The trusted run's recordings are in `tests/fixtures/recorded/anthropic/anthropic-probe/`: 3 Haiku loop requests, 2 Sonnet loop requests, the forced `tool_choice` request, both Models lookups, both JWT fetches and exchanges, and both refresh pings. A scan for access tokens, JWTs, tagged IDs and the four federation IDs (read from 1Password, not typed) found nothing in any recorded file.

The probe writes one file per request to `<record dir>/<label>/NN.json`, with the folders `github-jwt`, `exchange`, `models-<model>`, `loop-claude-haiku-5-5`, `loop-claude-sonnet-5-5`, `forced-tool-choice-claude-sonnet-5-5`, `refresh-expired-token` and `refresh-new-token`, plus `summary.json`. The workflow uploads that folder as an artifact, and the owner downloads it into `tests/fixtures/recorded/anthropic/<workflow name>/`.

The test "full mode: exchanges, runs every step, refreshes after expiry, and leaks no token" in `spikes/3/probe.test.mjs` collects every credential the stub hands out (the GitHub request token, each JWT, each JWT's signature on its own, and each access token) and fails if any of them appears in any recorded file or any printed line. Every refusal and failure test runs the same check. To prove the check can fail, I ran it against two deliberately broken copies of the probe: with the scrubber disabled and the raw assertion recorded, 7 tests failed with "holds a token"; with the access token printed and the log scrubber bypassed, 2 tests failed with "stdout holds a token".

### The exact `output_config.format` object that was accepted

**Met on Anthropic: accepted on both models.** Both loops ended with `end_turn`, and the first request of each (`loop-claude-haiku-5-5/01.json` and `loop-claude-sonnet-5-5/01.json`) holds the accepted object byte for byte, sent with `effort: "medium"`, no `tool_choice`, and the three tools marked `strict: true`. One difference between the models shows the enum doing its job: for the same unused feature, Haiku answered `does-not-impact` and Sonnet answered `not-applicable`. Both are allowed values, so issue #14's report must treat them as one outcome or the prompt must say when to use each.

The probe sends `output_config: { effort, format: FINDINGS_FORMAT }`, where `FINDINGS_FORMAT` in `spikes/3/findings.mjs` is:

```js
{ type: "json_schema", schema: FINDINGS_SCHEMA }
// FINDINGS_SCHEMA: an object with one required property, `findings`, an array of
// objects with itemId, kind (enum), impact (enum), evidence [{ path, line }],
// searched [string], explanation, and workaround ({ path, line, confidence } or null).
// Every object has additionalProperties: false and lists all properties in required.
```

The shape is copied from the structured-outputs page, https://platform.claude.com/docs/en/build-with-claude/structured-outputs (raw Markdown from the `.md` URL that https://platform.claude.com/llms.txt lists, read on 2026-12-16). I checked the object against that page:

| Page section                   | What it requires                                                                                                                                                                                               | `FINDINGS_FORMAT` with the three tools                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| "Using a raw JSON schema"      | `output_config: { format: { type: "json_schema", schema } }`                                                                                                                                                   | same shape                                                                                                                          |
| "Using both features together" | `output_config.format` alongside `tools` with `strict: true` in one request                                                                                                                                    | the loop sends both                                                                                                                 |
| "JSON Schema limitations"      | `additionalProperties: false` on every object; `enum`, `anyOf` and `null` allowed; no `anyOf` beside `type` in the same schema object; no numeric, string-length or array constraints beyond `minItems` 0 or 1 | met: every object has `additionalProperties: false`; `workaround` is a bare `anyOf` of an object and `null`; no constraint keywords |
| "Schema complexity limits"     | at most 20 strict tools, 24 optional parameters and 16 union-typed parameters across the request                                                                                                               | 3 strict tools, 0 optional parameters, 1 union                                                                                      |

The counts come from walking `TOOL_DEFINITIONS` and `FINDINGS_SCHEMA` in Node. The page also says structured outputs add a system prompt of unstated size, which is why the 2,000-token reserve stays a guess. The claude-api skill (`python/claude-api/tool-use.md`, "Raw Schema" and "Using Both Together") shows the same shape. Once both loops end with `end_turn`, the recorded first request of each loop holds the accepted object byte for byte, and that file is the reference for the Anthropic adapter in issue #14.

### Forced `tool_choice` on Sonnet 5.5

**Met on Anthropic: rejected with a 400.** The live answer was 400 `invalid_request_error` with the message `tool_choice: type "tool" and "any" are not supported for this model.` (request `req_011CiFDpBiiXjbJu4mZidhD9`, in `forced-tool-choice-claude-sonnet-5-5/01.json` and `summary.json` under `sonnet-forced-tool-choice`). The request carried no `output_config.format`, so the 400 can only come from `tool_choice`. This verifies the plan's claim and matches the documented message (claude-api skill, `shared/tool-use-concepts.md` "Tool Choice Options" and `shared/error-codes.md`).

### Context window

**Met from the docs.** The models overview page (https://platform.claude.com/docs/en/models/overview), saved 2026-12-15, lists a 1M-token context window and 128K-token maximum output for both Claude Haiku 5.5 and Claude Sonnet 5.5. This replaces the unsourced "1M context" claim. The trusted run reads `max_input_tokens` and `max_tokens` from `GET /v1/models/{id}` as a cross-check; the `workspace:inference` scope allows the Models API (WIF reference, "OAuth scopes"). Live, both models returned 200 with `max_input_tokens` 1,000,000 and `max_tokens` 128,000.

### The cached prefix is read on the second request

**Met on Anthropic, on both models.** Each loop's first request wrote 2,441 tokens to the cache (`cache_creation_input_tokens`), and its second request read the same 2,441 (`cache_read_input_tokens`). Haiku's third request read them again.

The `cache_control: {"type": "ephemeral"}` breakpoint sits on the system block. Tools render before the system prompt, so the cached prefix is the tool definitions plus the system prompt, identical on every turn. The minimum cacheable prefix on both models is 512 tokens (prompt-caching doc, "Cache limitations"); the first request body is 6,594 bytes, most of it tools and system prompt, so the prefix should be above the minimum, though only the live `usage` shows it.

`summary.json` reports `cache.firstRequestCreation` (`usage.cache_creation_input_tokens` of request 1) and `cache.secondRequestRead` (`usage.cache_read_input_tokens` of request 2). If a model answers in one request, the probe sends the first request again within the caps, so a second request always exists. If the read is zero on a model, check the prefix length first: the docs say a prompt below the minimum is processed without caching and without an error.

### The exchange succeeds and Messages accepts the bearer token on both models

**Met on Anthropic.** The exchange returned 200 with `token_type` `Bearer`, scope `workspace:inference`, and an access token with the expected `sk-ant-oat01-` prefix (request `req_011CiFDnVuYXc11tyCxBo8xx`). `ruleWarnings` was empty, because every pinned claim arrived as a string. Both models accepted the bearer token, and nothing needed `--sdk-beta-headers`.

Against the stub, the probe requests `<url>&audience=https://api.anthropic.com` with the request token as the bearer, posts exactly `grant_type`, `assertion`, `federation_rule_id`, `organization_id`, `service_account_id` and `workspace_id`, and sends every API request with `authorization: Bearer` and no `x-api-key`. The recorded exchange keeps the status, headers, `expires_in`, `token_type` and `scope`, replaces `access_token` with `[REDACTED: access token]`, and adds `{ present, startsWithExpectedPrefix, length }` so the `sk-ant-oat01-` check survives the redaction. `summary.json` repeats these under `exchange`, with the claims and the rule `match` block.

The live run settles three things the stub cannot: whether the real exchange returns 200 for `anthropic-probe.yml`, whether `expires_in` is near 600 as the lifetime rule predicts, and whether both models accept the bearer token without the `anthropic-beta` values the SDK sends (see "Unverified").

### A second workflow file in the same repository is refused

**Met on Anthropic.** Run 50853914067 got 401 `authentication_error`, "Authentication failed" (request `req_011CiFEjaJjqMVbEpLC6npXR`), with no `retry-after` header and no Messages request. Its JWT's `sub` was identical to the trusted run's. The authentication history gives the reason as `match_claim_value_mismatch`, which can only be `workflow_ref`, the one pinned claim that differs.

`anthropic-probe-other.yml` runs in `dt-spike-1` on `main` with the same steps, so its JWT has the same `sub`, `repository_id`, `repository_owner_id`, `ref`, `runner_environment` and `event_name` as the trusted run. Of the claims the rule pins, only `workflow_ref` differs (`.../anthropic-probe-other.yml@refs/heads/main`); the `workflow` name differs too, but the rule does not pin it. The documented answer is the opaque 401 `authentication_error` with the message "Authentication failed" (WIF reference, "Errors"). Refusal mode records the status, the headers (including `request-id`), the body, and `retryAfterPresent`, and the stub test checks that no Messages or Models request is sent.

What this run proves, read together with the trusted run's 200 under the same rule and variables: the `workflow_ref` pin on its own refuses another workflow file in the trusted repository and branch. What it does not prove: anything about other branches, pull-request or Dependabot events, or self-hosted runners. None of the spike's runs produce those JWTs.

### The second repository is refused

**Met on Anthropic.** Run 50853914389 got 401 `authentication_error`, "Authentication failed" (request `req_011CiFEiv386mVK1zGTYPSKT`). Its `sub` was `repo:schalkneethling@10350960/dt-spike-1-consumer@1504714335:ref:refs/heads/main`. The authentication history gives the reason as `match_subject_prefix`, so Anthropic reports the subject check when a JWT fails both the subject and the claims; the claims check is not reached or not reported.

`anthropic-probe-foreign.yml` runs in `dt-spike-1-consumer` with the same four variables, so the exchange names the same rule. Its JWT differs in `sub`, `repository_id` and `workflow_ref`, so the documented answer is again 401.

This run does not isolate `repository_id`. The rule matches `sub` exactly, and the foreign `sub` names a different repository and repository ID, so the `subject_prefix` matcher alone refuses the JWT, and the `workflow_ref` pin would refuse it too. What the run proves: a JWT from a second repository under the same owner, presenting the same rule and IDs, is refused. What it does not prove: that the `repository_id` pin works on its own. Showing that would take a JWT whose `sub` matches and whose `repository_id` differs. In the immutable `sub` format, the repository ID is part of `sub` (GitHub OIDC reference, "Immutable subject claims"), so GitHub should not issue such a JWT, and the `repository_id` pin is a second lock behind `sub`. The history reason from step 10 may show which check Anthropic reports first. The deny reason appears only in the Console's authentication history (https://platform.claude.com/keys/workload-identity?tab=history). The docs name the reasons `match_subject_prefix`, `workspace_id_required` and `jti_reused`; which reason the history shows for a JWT that fails several matchers is not documented, so the owner records what the page shows for both refusals.

### A refresh after the access token expires

**Met on Anthropic.** The step waited 635 seconds. The expired token's ping got 401 `authentication_error` with the message "OAuth access token has expired. Re-authenticate to continue." and no `retry-after`. That message differs from the refusal's "Authentication failed", so the Action can tell an expired token from a refused one. A fresh JWT (`freshJwt: true`) exchanged for a new token with `expires_in` 599, and the ping with it returned 200. The authentication history shows both exchanges as successes.

The refresh step works in five moves, with the state each one changes:

1. Read the expiry the exchange set (`now + expires_in`), and capture the current `authorization` header.
2. Wait until 60 seconds past that expiry. In a live run that is about 11 minutes after the last exchange. If a proactive refresh happened during a loop, the wait starts from that newer token, so the step always runs.
3. Send a 16-token ping with the captured, expired header. The stub answers 401; the live answer is recorded in `refresh-expired-token/01.json`.
4. Fetch a fresh JWT from `ACTIONS_ID_TOKEN_REQUEST_URL` (new `jti`, new `exp`) and exchange it. The new access token replaces the old one in memory.
5. Send the ping again with the new token, recorded in `refresh-new-token/01.json`.

`summary.json` records the wait, both pings, the second exchange, and `freshJwt` (whether the new JWT's `jti` differs). The stub test runs all five moves on a fake clock and checks that each exchange used a different JWT. Separately, `headers()` refreshes on its own when a token is within 60 seconds of expiry, which the unit test "the auth module refreshes with a fresh JWT before the access token expires" checks.

A proactive refresh during the Sonnet loop followed by the refresh step's full wait must not get the job cancelled. I raised the job's limit rather than skipping the refresh step after a proactive refresh, because skipping would lose the evidence this criterion asks for, and runner minutes in a public repository are free. `worstCaseDurationMs` in `probe.mjs` adds up the worst case from the caps:

- every Messages and Models attempt runs to its 120-second timeout;
- every allowed retry waits the 60-second maximum;
- all 8 permitted JWT requests and exchanges run to their 30-second timeouts;
- the refresh step waits its 20-minute maximum before it would skip.

That totals 84 minutes, which the probe prints. The cap of 8 comes from `maxExchanges` in `probe.mjs`: the initial exchange, one proactive refresh for each 540 seconds the steps before the refresh step can run (a 600-second token, refreshed 60 seconds early), and the refresh step's own exchange. A smaller cap would let proactive refreshes during slow loops use up the exchange the refresh step needs. Exchanges cost nothing. `anthropic-probe.yml` sets `timeout-minutes: 90`, leaving room for checkout, setup and upload, and a test fails if any workflow's limit drops below the worst case plus 5 minutes. A typical run should take about 15 minutes.

### A 429 on Messages

A 429 was not forced: forcing one means sending requests until the rate limit trips, which costs money for nothing the stub cannot exercise. The 429 handling is proven against the stub: the probe waits for `retry-after` in seconds or as an HTTP date, stops retrying when `retry-after` asks for more than 60 seconds rather than retrying early, falls back to jittered exponential backoff when the header is absent, counts each retry toward the request cap, and gives up after two retries. A real 429 during the owner run is recorded like any other exchange.

### Thinking and effort settings, and plain `fetch` or the SDK

**Settings: met locally.** The probe omits `thinking`, which runs adaptive thinking on both models, and sets `output_config.effort` to `medium` on both:

| Model               | `thinking`         | `effort` | Why                                                                                                                                                            |
| ------------------- | ------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-haiku-5-5`  | omitted (adaptive) | `medium` | `medium` is Haiku 5.5's default; sending it explicitly costs nothing and keeps the recorded request self-describing.                                           |
| `claude-sonnet-5-5` | omitted (adaptive) | `medium` | Sonnet 5.5 defaults to `high`; the claude-api skill advises starting at `medium` for multistep tool use, and `medium` keeps the escalation model's spend down. |

Thinking stays on because the findings depend on judgment about code. On Sonnet 5.5, `budget_tokens` and `{"type": "disabled"}` both return a 400, and the only way to turn thinking off is `{"type": "between_tools"}` (claude-api skill, "Thinking & Effort" table), which this spike had no reason to test.

**Recommendation: plain `fetch`, accepting the exchange and refresh code as its cost.** I read the SDK's WIF code in `@anthropic-ai/sdk` 0.129.0, in its published source, `src/lib/credentials/` (`oidc-federation.ts`, `token-cache.ts`, `identity-token.ts`, `credential-chain.ts`, `types.ts`) and `src/client.ts`. It is not installed in pr-triage. Nothing was added as a dependency.

|                          | Official SDK                                                                                                                 | Plain `fetch`                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Exchange                 | Built in: `oidcFederationProvider` builds the same request body                                                              | `wif.mjs`, `exchange()`                                                                                       |
| Refresh                  | Built in: `TokenCache` refreshes in the background 120 s before expiry and blocks at 30 s                                    | `wif.mjs`, `headers()`, refreshes 60 s before expiry; the probe's refresh step is spike-only                  |
| Where the JWT comes from | `ANTHROPIC_IDENTITY_TOKEN_FILE` (reread on every exchange), `ANTHROPIC_IDENTITY_TOKEN` (a fixed string), or a token provider | an in-process GET, kept in a closure                                                                          |
| Cost                     | see below                                                                                                                    | `wif.mjs` is 336 lines, including comments, the claims printing and recording the spike needs; plus its tests |

The SDK's costs, each tied to what the Action needs:

1. **The JWT file breaks the "no token on disk" rule.** With `ANTHROPIC_IDENTITY_TOKEN_FILE`, the JWT sits in a file, and because GitHub JWTs expire in about 5 minutes and are single-use, something must rewrite that file before every refresh (the GitHub Actions page suggests rerunning the fetch step "periodically" or "a background loop"). `ANTHROPIC_IDENTITY_TOKEN` is a fixed string, so the SDK's first refresh would present the same JWT again and fail on `jti` reuse or expiry.
2. **The token provider route is not public in the TypeScript SDK.** The client's public `credentials` option takes a provider of access tokens, meaning the caller does the exchange. The function that wraps a JWT provider, `oidcFederationProvider`, is reachable only through the package's `./lib/*` export wildcard; the package root exports nothing about credentials, the public `lib/credentials` entry exports only types plus `loadConfig` and `resolveCredentialsFromConfig`, and a config's `identity_token` accepts only `source: "file"`. Using the provider means depending on an internal path.
3. **The SDK sends headers the docs do not show.** It adds `anthropic-beta: oauth-2025-04-20,oidc-federation-2026-04-01` to the exchange and `oauth-2025-04-20` to every API request made with a federated token. The probe follows the docs and can add the same values with `--sdk-beta-headers` if the live run shows they are needed.
4. **The earlier reasons still hold.** The SDK retries internally, so a 429 it absorbs never reaches the recorder; the caps must count every attempt; the loop is ours either way; and plan section 3.2 rules out runtime dependencies and the bundle step they would bring.

The plain-`fetch` cost is real but bounded: three functions (fetch a JWT, exchange it, refresh before expiry) plus the rule that each exchange needs a fresh JWT. That code is exactly what issue #14 must also mask and test, so owning it costs little extra. The SDK's advantages are its tested refresh timing, single-flight deduplication of concurrent refreshes, and a `WorkloadIdentityError` with the request ID and a hint pointing at the authentication history. The Action makes one request at a time, so deduplication does not apply, and the hint is one line to copy.

## Owner steps

These start where spike #1's owner steps end: `dt-spike-1` and `dt-spike-1-consumer` exist and are pushed, their local clones are in `~/dev/scratch/`, and their IDs are saved. Run everything from a terminal where `gh` 2.106.1 is signed in, with these set once from the root of this worktree:

```bash
WT=$(git rev-parse --show-toplevel)
OWNER=schalkneethling
SCRATCH=dt-spike-1
CONSUMER=dt-spike-1-consumer
```

Both repositories are public, so the runners are free (GitHub Actions billing, as cited in spike #1). The only Anthropic spend is step 8, at most $0.6380.

1. **Preview the run (free).** Settles nothing; shows the plan, caps and worst-case cost without sending anything.

   ```bash
   cd "$WT" && node spikes/3/probe.mjs
   ```

2. **Copy the probe and the trusted and other workflows into the scratch repository, and push.**

   ```bash
   cd ~/dev/scratch/$SCRATCH
   mkdir -p spikes .github/workflows
   cp -R "$WT/spikes/3" spikes/
   cp "$WT/spikes/3/scratch-workflows/anthropic-probe.yml" "$WT/spikes/3/scratch-workflows/anthropic-probe-other.yml" .github/workflows/
   git add spikes/3 .github/workflows/anthropic-probe.yml .github/workflows/anthropic-probe-other.yml
   git commit -m "Add the spike #3 probe and its workflows"
   git push
   ```

3. **Copy the probe and the foreign workflow into the second repository, and push.**

   ```bash
   cd ~/dev/scratch/$CONSUMER
   mkdir -p spikes .github/workflows
   cp -R "$WT/spikes/3" spikes/
   cp "$WT/spikes/3/consumer-workflows/anthropic-probe-foreign.yml" .github/workflows/
   git add spikes/3 .github/workflows/anthropic-probe-foreign.yml
   git commit -m "Add the spike #3 probe and the foreign workflow"
   git push
   ```

4. **Set the four repository variables in both repositories.** Flags from `gh variable set --help` (`--body` for the value, `-R` for the repository). Use the IDs you have; set any you do not have yet, and the rule ID in any case, to `none`. Step 7 overwrites them.

   ```bash
   ORG_ID=<organization UUID>   # Console, Organization settings
   SA_ID=none                   # svac_... once the service account exists
   WS_ID=none                   # wrkspc_... once the dedicated workspace exists
   RULE_ID=none                 # fdrl_... after step 6
   for repo in "$OWNER/$SCRATCH" "$OWNER/$CONSUMER"; do
     gh variable set ANTHROPIC_ORGANIZATION_ID --body "$ORG_ID" -R "$repo"
     gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body "$SA_ID" -R "$repo"
     gh variable set ANTHROPIC_WORKSPACE_ID --body "$WS_ID" -R "$repo"
     gh variable set ANTHROPIC_FEDERATION_RULE_ID --body "$RULE_ID" -R "$repo"
   done
   ```

5. **Dispatch the trusted workflow once, before the rule exists, to read the claims (free).** The exchange is expected to fail: `none` is not a `fdrl_` ID, so the documented answer is a 400 `invalid_request_error`, and the probe stops before any Messages request. The run shows as failed; that is the expected result.

   Define this helper once; steps 8 and 9 reuse it. It avoids picking up an older run, because a dispatched run takes a moment to appear in the list. Before dispatching, it records the newest `workflow_dispatch` run of that workflow (or `none`). After dispatching, it polls every 5 seconds, at most 30 times, until a run with a different ID appears, and stops with an error if none does. Then it watches and downloads that run. Flags are from `gh` 2.106.1's `--help`: `gh run list` (`-R`, `-w`/`--workflow`, `-e`/`--event`, `-L`/`--limit`, `--json`, `-q`/`--jq`), `gh run watch` (`--exit-status`, which is left off), and `gh run download` (`-n`/`--name`, `-D`/`--dir`). Without `--exit-status`, `gh run watch` returns 0 when the run fails, and the download runs either way, so a red run's recordings still arrive. The download goes into a new empty folder first, because `gh run download` refuses to overwrite a file that exists (tested with `gh` 2.106.1: "error extracting … file exists"). Only after it succeeds does that folder replace the old recordings, so a rerun never leaves stale files or a mix of two runs. `--workflow` takes the file name, as spike #1's steps do.

   ```bash
   newest_dispatch_run() { # $1 repository, $2 workflow file
     gh run list -R "$OWNER/$1" --workflow "$2" --event workflow_dispatch --limit 1 \
       --json databaseId --jq '.[0].databaseId // "none"'
   }
   dispatch_and_fetch() { # $1 repository, $2 workflow file name without .yml, $3 folder name
     local before run tries tmp dest
     before=$(newest_dispatch_run "$1" "$2.yml") || return 1
     gh workflow run "$2.yml" -R "$OWNER/$1" || return 1
     tries=0
     while :; do
       run=$(newest_dispatch_run "$1" "$2.yml")
       if [ -n "$run" ] && [ "$run" != "none" ] && [ "$run" != "$before" ]; then break; fi
       tries=$((tries + 1))
       if [ "$tries" -ge 30 ]; then
         echo "No new $2 run appeared in $OWNER/$1 within 150 seconds (newest is still $before)." >&2
         return 1
       fi
       sleep 5
     done
     echo "Watching run $run of $2 in $OWNER/$1"
     gh run watch "$run" -R "$OWNER/$1"
     dest="$WT/tests/fixtures/recorded/anthropic/$3"
     tmp=$(mktemp -d) || return 1
     if ! gh run download "$run" -R "$OWNER/$1" -n "$2-recordings" -D "$tmp"; then
       rm -rf "$tmp"
       return 1
     fi
     rm -rf "$dest"
     mv "$tmp" "$dest"
   }
   dispatch_and_fetch "$SCRATCH" anthropic-probe before-rule
   jq '.exchange | {status, error, claims, ruleMatch, ruleWarnings}' "$WT/tests/fixtures/recorded/anthropic/before-rule/summary.json"
   ```

   The same claims and rule `match` block are in the run's log (`gh run view <run id> -R "$OWNER/$SCRATCH" --log`), under "GitHub JWT (initial) claims".

6. **Create the federation rule (see the owner guide).** The rule needs these values. Take each claim value from step 5's `ruleMatch`, which the probe derived from the printed claims:

   | Field                              | Value                                                                                                                                                              |
   | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `match.subject_prefix`             | `ruleMatch.subject_prefix`, the exact `sub`, with no trailing `*`. Expected form: `repo:schalkneethling@<owner id>/dt-spike-1@<repository id>:ref:refs/heads/main` |
   | `match.audience`                   | `https://api.anthropic.com`                                                                                                                                        |
   | `match.claims.repository_id`       | `ruleMatch.claims.repository_id`                                                                                                                                   |
   | `match.claims.repository_owner_id` | `ruleMatch.claims.repository_owner_id`                                                                                                                             |
   | `match.claims.workflow_ref`        | `schalkneethling/dt-spike-1/.github/workflows/anthropic-probe.yml@refs/heads/main` (check it against `ruleMatch.claims.workflow_ref`)                              |
   | `match.claims.ref`                 | `refs/heads/main`                                                                                                                                                  |
   | `match.claims.runner_environment`  | `github-hosted`                                                                                                                                                    |
   | `match.condition`                  | `claims.event_name in ["workflow_dispatch"]`                                                                                                                       |
   | `oauth_scope`                      | `workspace:inference`                                                                                                                                              |
   | `token_lifetime_seconds`           | `900`                                                                                                                                                              |
   | `workspace_id`                     | the dedicated workspace's `wrkspc_...` ID                                                                                                                          |
   | target                             | the service account's `svac_...` ID                                                                                                                                |

   If `ruleWarnings` says a claim is not a string, the `claims` map cannot hold it (WIF reference, "Rule matching semantics"); express it in `condition` instead, for example `claims.repository_id == 123`.

7. **Set the real IDs in both repositories.** Same command as step 4, with `SA_ID`, `WS_ID` and `RULE_ID` set to the Console's `svac_...`, `wrkspc_...` and `fdrl_...` IDs.

8. **Dispatch the trusted workflow and download its recordings.** At most $0.6380, the worst case printed in step 1 and in the run's log. It should take about 15 minutes, most of it the refresh step waiting for the access token to expire; the job's limit is 90 minutes. Settles the full-loop recordings, `output_config.format`, forced `tool_choice`, the cache read, the successful exchange, and the refresh.

   ```bash
   dispatch_and_fetch "$SCRATCH" anthropic-probe anthropic-probe
   ```

   If the exchange or the first API request returns a 400 that names a missing beta, add `--sdk-beta-headers` to the `run:` line of all three workflow files, push, and dispatch again.

9. **Dispatch the two refusal workflows and download their recordings (free).** Settles both refusal criteria. Each run is green only if the exchange returned 401 `authentication_error`; a red run with "SECURITY FINDING" in its log means the rule accepted a JWT it must refuse, and the rule needs fixing before anything else.

   ```bash
   dispatch_and_fetch "$SCRATCH" anthropic-probe-other anthropic-probe-other
   dispatch_and_fetch "$CONSUMER" anthropic-probe-foreign anthropic-probe-foreign
   ```

10. **Read the deny reasons.** Open the authentication history (https://platform.claude.com/keys/workload-identity?tab=history) and note the reason shown for each of the two refused exchanges. Settles the history part of the second-repository criterion.

11. **Check and commit the recordings.** From the worktree root, in the shell that still holds `ORG_ID` from step 7, confirm that no token and no federation ID is present. The first pattern finds access tokens, JWTs and tagged IDs; the second search finds the organization UUID, which has no tag. Then replace each "owner step" above with the result from the four `summary.json` files.

    ```bash
    cd "$WT"
    if grep -rE 'sk-ant-[A-Za-z0-9]+-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]+\.eyJ|(fdrl|svac|wrkspc)_[A-Za-z0-9]+' tests/fixtures/recorded/anthropic \
      || grep -rF "$ORG_ID" tests/fixtures/recorded/anthropic; then
      echo "TOKEN OR ID FOUND: do not commit"
    else
      echo "no token or ID found"
    fi
    ```

12. **When the write-up is final,** disable the three workflows (`gh workflow disable <file> -R <repository>`) or delete the repositories with spike #1's, and archive the federation rule in the Console.

## Notes for the PR

- The spike's rule is deliberately narrower than production. Its `condition` lists only `workflow_dispatch`, because every spike workflow is dispatched by hand. The hardened production template allows four events: `claims.event_name in ["workflow_run", "schedule", "workflow_dispatch", "status"]` (the setup ADR in #4 and the README template in #11). Issue #11's README template must use the four-event list.
- The rule pins `workflow_ref` to `anthropic-probe.yml`, as the rework brief names it, not to `dependency-triage.yml` as issue #3's scope text says. The production name belongs to the README template in issue #11; issue #3's text may need the same correction.
- A refused model lookup no longer stops the run. Only a failed exchange does.
- The recordings hide the four federation IDs as well as the tokens, because they go into a public artifact and a commit.

## Unverified

The live runs settled these earlier unknowns: the exchange and API requests need no `anthropic-beta` values; `&audience=` with an unencoded audience is accepted; real `repository_id` and `repository_owner_id` claims are strings; a placeholder rule ID returns 400 (``federation_rule_id: does not have prefix `fdrl_` ``); a 401 from the exchange carries no `retry-after`; an expired access token is refused within 60 seconds of `expires_in`; `output_config.format`, `strict: true` tools and adaptive thinking are accepted together on both models; and `gh run list --workflow` accepts a file name.

Still open:

- The deny reason `match_claim_value_mismatch` is not among the reasons the docs name (`match_subject_prefix`, `workspace_id_required`, `jti_reused`). It appeared in the Console, and a search of the Claude platform docs for it on 2026-12-21 found nothing, so it is undocumented.
- Which check Anthropic runs first when a JWT fails several matchers. The second-repository run failed both the subject and the claims, and the history reported only `match_subject_prefix`.
- The stub's exchange behavior: the order of its checks and its 400 message are illustrative.
- That a request never counts more input tokens than its JSON body has bytes, and how many input tokens `output_config.format` adds (the 2,000-token reserve is a guess). The live requests stayed far below both, which supports but does not prove the bound.
- Whether 400 and 401 responses are billed. The worst case assumes they are.
- Whether the Console accepts a CEL `condition` with `in`. The spike's rule was created in the Connect workload wizard with an exact `event_name` claim instead, and no condition was saved, so the four-event production condition is still untested.

## Sources

- Issue: https://github.com/schalkneethling/dependency-triage/issues/3
- Use WIF with GitHub Actions, saved 2026-12-16: https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions
- WIF reference, saved 2026-12-16: https://platform.claude.com/docs/en/manage-claude/wif-reference
- WIF overview, saved 2026-12-16 ("Token lifetime and refresh"): https://platform.claude.com/docs/en/manage-claude/workload-identity-federation
- GitHub OIDC reference (claims, `jti`, immutable `sub`, the two runner variables): https://docs.github.com/en/actions/reference/security/oidc
- GitHub contexts reference (`vars` context): https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#vars-context, and "Store information in variables": https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables
- `gh` 2.106.1 help: `gh variable set`, `gh workflow run`, `gh run list` (`--workflow`, `--event`, `--limit`, `--json`, `--jq`), `gh run watch` (`--exit-status`), `gh run download` (`--name`, `--dir`), `gh run view`, `gh workflow view`
- Action pins, looked up on 2026-12-16 with `gh api repos/<owner>/<repo>/releases/latest` and `gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, inputs read from each `action.yml` at that commit: `actions/checkout` v7.0.1 `3d3c42e5aac5ba805825da76410c181273ba90b1`, `actions/setup-node` v7.2.0 `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, `actions/upload-artifact` v7.0.2 `cf430e030ddbb5b0abf93d22962f4752f3646cd9`. actionlint 1.7.12 and zizmor 1.33.1 (`--offline --persona auditor`) report nothing for the three workflow files.
- `@anthropic-ai/sdk` 0.129.0 source, at the path given under the last criterion
- Structured outputs, saved 2026-12-16 from https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md (URL listed in https://platform.claude.com/llms.txt): https://platform.claude.com/docs/en/build-with-claude/structured-outputs
- Models overview, saved 2026-12-15: https://platform.claude.com/docs/en/models/overview
- Pricing, saved 2026-12-15: https://platform.claude.com/docs/en/about-claude/pricing
- Prompt caching, saved 2026-12-15: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- Tool runner: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-runner.md
- claude-api skill (bundled with Claude Code 2.1.345): `curl/examples.md` (headers, `anthropic-version: 2026-10-21`, tool use), `shared/tool-use-concepts.md` (tool definitions, `tool_choice`, manual loop, structured outputs), `shared/error-codes.md` (error bodies, 401, 429, forced `tool_choice` 400), `shared/models.md` (Models API), `shared/prompt-caching.md`, `python/claude-api/tool-use.md` (`output_config.format` examples), `python/claude-api/README.md` (stop reasons, `stop_details`)
- The plan's issues #1 to #15, and the owner's decisions of 2026-12-16, recorded in the setup ADR scope of #4 and the README scope of #11
