# Spike #2: SubQ Snap on release-note items

## Answer

The owner's live run on 2026-12-21 (run `2026-12-21T17-40-32-329Z`, recordings in `tests/fixtures/recorded/snap/`) sent all 203 planned requests with no retries and no early stop. SubQ reported 115,510 input tokens, which is $0.0046 at $0.04 per 1M input tokens. The key appears in no recorded file.

| Part of the question              | Answer                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is the question set right?        | Yes, with one rule: ask all five questions in one request, never `breaking` alone. Against the owner-reviewed labels at 0.5, Snap agreed on `breaking` 30 of 30, `kind` 29, `fixed_workaround` 29, `security` 28 and `touches_usage` 28. Asked alone, `breaking` for a release note that starts "breaking:" came back 0.01; with the other four questions it was 0.84. |
| Price                             | Free for now. The SubQ console showed $0.00 total spend for the last 7 days across all models, over 1.4M tokens and 250 requests, which include this run's 203. At $0.04 per 1M those 1.4M tokens would show as $0.06, so the free reading holds. The pricing page calls this free "for a limited time", so the Action should still plan for $0.04 per 1M.             |
| `confidence` on a `choice` answer | It is not the top probability. It was below it on all 191 `kind` and all 191 `fixed_workaround` answers, by 0.027 on average and by up to 0.25, while `choice` was always the option with the top probability. The two move together (correlation 1.00), so the Action can read `probabilities` and ignore `confidence`.                                               |
| Repeat-call spread                | None. All 20 repeats of each item returned the same probabilities to every digit, on every `noul` and `choice` question. Snap is deterministic for an identical request, so the uncertain band has to come from how wording and context move an answer, not from repeats.                                                                                              |

The question says "seven-question set", but the issue's scope and this probe use five questions: `kind`, `breaking`, `security`, `touches_usage`, and `fixed_workaround`. The owner should confirm that five is the intended number.

## How the probe works

The probe (`spikes/2/probe.mjs`) builds a fixed plan of 203 requests and sends them one after another to `POST /v1/systemone`. It records each HTTP attempt as one JSON file and then runs the analysis (`spikes/2/analyze.mjs`) over the recordings. Each part of the plan is a _phase_:

| Phase         | What it sends                                                                                                                                                              | Requests |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `labelled`    | Each of the 30 labelled items once, with all five questions                                                                                                                | 30       |
| `repeat`      | Each of three items 20 times, with all five questions                                                                                                                      | 60       |
| `granularity` | 10 rounds. In each round, five items are each sent _alone_ (only `breaking`), then _full_ (all five questions), and then all five go in one _batch_ request (25 questions) | 110      |
| `invalid`     | 257 questions, an empty `state`, and an invalid key, once each                                                                                                             | 3        |

The first three phases are the counted run of 200 requests that the price criterion asks for.

A single-item request has this shape. The `alone` mode keeps the same `state` and sends only `breaking`, so the only difference between `alone` and `full` is the four extra questions.

```json
{
  "model": "subq-snap-1.3",
  "state": {
    "package": "devalue",
    "project_usage": "The project calls `stringify` and `parse` ...",
    "item": "9ec5130: fix: reject non-string null-prototype object keys in `parse` ..."
  },
  "questions": {
    "kind": {},
    "breaking": {},
    "security": {},
    "touches_usage": {},
    "fixed_workaround": {}
  }
}
```

A batch request sends `state.items` as a list of `{ position, text }`. Its question keys are `i<position>_<question>`, for example `i3_breaking`, and each instruction names the entry at that position.

These limits protect the owner's account:

- **Dry run by default.** Without `--send`, the probe prints the plan and the cost and sends nothing.
- **Request cap.** Every HTTP attempt counts, retries included. The default is the plan size plus 10 attempts of headroom for retries (213).
- **Input-token cap.** The probe stops before any attempt whose estimated tokens would pass the cap. The default is twice the plan's estimate. The estimate is characters divided by 3, the conservative ratio that pr-triage uses (`src/limits.ts`).
- **Cost printed first.** The plan, the caps, and the cost under both price readings appear before the first request leaves the machine.
- **Retries.** A 429, 500, 502, 503, 504, or 529 answer is retried up to three attempts in total with jittered backoff. Any other error stops the run, except in the `invalid` phase, where errors are the point.
- **No key on disk.** The recorded `authorization` header is replaced with `[removed]`, and every occurrence of the key, and of the deliberately invalid key, is replaced before a file is written.

## The labelled item set

All 30 items are copied verbatim from `devalue-releases.json` in the Calavera repository (blob `b48f203`, identical at commit `f7914e3` and on `main`). The labels are in `spikes/2/items.json`. The spike agent wrote these labels, and the owner reviewed them on 2026-12-21, so agreement with them can be read as accuracy. The review changed three things. Speed-only changes no longer count as touching usage, because the output stays the same (v6.0.3-1, v6.0.1-2, v6.0.1-4 and v6.0.1-5). v5.9.3-6 now touches usage, because the project calls `parse` on payloads holding `Buffer`, a typed array. And the security labels stay true where only the upstream commit shows a security fix, because a label records what is true, not what the text says. The notes in `items.json` explain every label that is a judgment call.

Two parts of the item set are synthetic, because the fixtures cannot supply them:

- **Project usage.** `touches_usage` asks whether an item changes something the project uses, so the `state` needs a description of that use. The fixtures do not record how the project uses devalue, so `items.json` holds a written description: the project calls `stringify`, `parse`, and `uneval` with plain values, `Map`, `Set`, `Date`, and `Buffer`.
- **Workarounds `w1` and `w2`.** The issue asks for a `fixed_workaround` choice with options `none`, `w1`, and `w2`. Each workaround is written so that exactly one item fixes its cause: `w1` (converting `Buffer` before `uneval`) is fixed by `v5.9.1-2`, and `w2` (rejecting out-of-bounds indices before `parse`) by `v5.9.2-1`.

The set has two gaps. No item in the fixtures is a deprecation, so the `deprecation` option has no clean positive example. The closest item is `v6.0.0-1`, which adds the `js` tagged template and removes the nested-`uneval` replacer style; it is the one item labelled with two kinds (`new_feature` and `deprecation`). The Dependabot commit bodies in the Calavera history were the other planned source, but they hold only links, not release-note text, so no items come from them.

| Item                                                          | Kind                      | Breaking | Security | Touches usage | Fixed workaround |
| ------------------------------------------------------------- | ------------------------- | -------- | -------- | ------------- | ---------------- |
| v6.0.3-1 perf: native `JSON.stringify` for strings            | other                     | no       | no       | no            | none             |
| v6.0.3-2 chore: lower required node version to >=18           | other                     | no       | no       | no            | none             |
| v6.0.3-3 fix: `.js` extension in type imports                 | bug_fix                   | no       | no       | no            | none             |
| v6.0.2-1 chore: remove dts-buddy                              | other                     | no       | no       | no            | none             |
| v6.0.1-1 fix: `error.path` in `stringifyAsync`                | bug_fix                   | no       | no       | no            | none             |
| v6.0.1-2 perf: skip escaping when nothing to escape           | other                     | no       | no       | no            | none             |
| v6.0.1-3 fix: `Invalid input` for malformed payloads          | bug_fix                   | no       | no       | yes           | none             |
| v6.0.1-4 perf: format path only on error                      | other                     | no       | no       | no            | none             |
| v6.0.1-5 perf: cache quoted property names                    | other                     | no       | no       | no            | none             |
| v6.0.1-6 fix: `uneval` typed array views, partial element     | bug_fix                   | no       | no       | no            | none             |
| v6.0.0-1 breaking: tagged template `js` for replacers         | new_feature + deprecation | yes      | no       | no            | none             |
| v6.0.0-2 breaking: require Node 22.17 or newer                | other                     | yes      | no       | no            | none             |
| v6.0.0-3 feat: cyclic custom objects                          | new_feature               | no       | no       | no            | none             |
| v6.0.0-4 fix: escape unpaired surrogates                      | bug_fix                   | no       | no       | yes           | none             |
| v5.9.4-1 perf: pure `Object.freeze` for tree-shaking          | other                     | no       | no       | no            | none             |
| v5.9.3-1 fix: sparse array holes in `uneval`                  | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.3-2 fix: null-prototype keys bypassing `__proto__` check | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.3-3 fix: unhandled rejections in `stringifyAsync`        | bug_fix                   | no       | yes      | no            | none             |
| v5.9.3-4 fix: quadratic `uneval` output                       | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.3-5 fix: eager allocation for sparse arrays              | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.3-6 fix: validate revived backing buffers                | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.3-7 fix: visible bytes of Node Buffers, disclosure       | bug_fix                   | no       | yes      | yes           | none             |
| v5.9.2-1 fix: reject out-of-bounds indices                    | bug_fix                   | no       | yes      | yes           | w2               |
| v5.9.1-1 fix: `uneval` over 65534 repeated references         | bug_fix                   | no       | no       | yes           | none             |
| v5.9.1-2 fix: valid JS for Node `Buffer` in `uneval`          | bug_fix                   | no       | no       | yes           | w1               |
| v5.9.1-3 fix: `-0` in float typed arrays                      | bug_fix                   | no       | no       | no            | none             |
| v5.9.0-1 feat: export `filterArrayIndices`                    | new_feature               | no       | no       | no            | none             |
| v5.9.0-2 feat: `operations` option for `parse`                | new_feature               | no       | no       | no            | none             |
| v5.9.0-3 feat: `operations` option for `stringify`            | new_feature               | no       | no       | no            | none             |
| v5.8.2-3 fix: repeated empty `Map` or `Set` in `uneval`       | bug_fix                   | no       | no       | yes           | none             |

Six of the eight `security` labels are inferred, not stated: the item text reads as a plain fix, but the upstream commit is a "Merge commit from fork", which is how GitHub merges a private security advisory (`pr-view.json`, "Commits"). The model sees only the text, so a low `security` probability on those six is a finding about the release notes as much as about Snap.

## Criteria

### Repeat spread of each `noul` probability

**Met: zero spread.** For all three items and all three `noul` questions, the 20 answers were identical, so the range and the standard deviation are 0 and the analysis's minimum band width is 0. The `choice` answers repeated exactly too. A zero band would mean a single answer at 0.49 can be trusted, which the granularity results contradict: adding questions or batching moved `breaking` by up to 0.09 without crossing 0.5, and asking it alone moved it by 0.83. So the band for the Action comes from those context moves, not from repeats: treat answers within 0.1 of a threshold as uncertain. That 0.1 is the largest move seen between the full set and a batch, rounded up; it rests on five items.

The `repeat` phase sends 20 identical requests for each of three items: `v6.0.0-1` (breaking, two kinds), `v5.9.3-2` (a security fix), and `v5.9.1-2` (fixes `w1`). For each item and each `noul` question, the analysis reports the count, minimum, maximum, mean, sample standard deviation (dividing by n − 1), and range.

The _uncertain band_ is the range of probabilities around a threshold where a single answer cannot be trusted, because repeating the same request could land on either side. The analysis states its minimum width as the larger of two numbers: the widest range seen on any `noul` question, and four times the largest standard deviation (plus or minus two standard deviations). The first covers what was actually observed; the second covers what 20 samples may have missed. The test "gives min, max, and standard deviation for each noul over 20 repeats" checks this against the stub.

### Alone, with four more questions, and in a batch

**Met: ask all five questions together, one item per request.** Mean `breaking` probability in each mode (every mode's 10 answers were identical):

| Item                                    | Label        | Alone | With four more | In a batch |
| --------------------------------------- | ------------ | ----- | -------------- | ---------- |
| v6.0.0-1 breaking: tagged template `js` | breaking     | 0.010 | 0.837          | 0.928      |
| v6.0.0-2 breaking: require Node 22.17   | breaking     | 0.784 | 0.989          | 0.994      |
| v5.9.3-2 null-prototype keys fix        | not breaking | 0.036 | 0.086          | 0.075      |
| v5.9.1-2 valid JS for `Buffer`          | not breaking | 0.001 | 0.000          | 0.001      |
| v6.0.3-2 lower Node version to >=18     | not breaking | 0.002 | 0.009          | 0.015      |

Asked alone, `breaking` missed the first item outright, which shows the other questions give Snap context it needs. Batching changed answers by at most 0.09 against the full set and crossed 0.5 for no item. Because the repeat spread is zero, any difference counts as "moved", so the analysis recommends per-item requests, the issue's default. Batching stays an option if cost matters later, with the 0.1 band from the section above.

The `granularity` phase gives 10 `breaking` answers per item in each of three modes. For each item, the analysis compares the mean of each pair of modes with that item's _spread_: the widest range of its `breaking` answers in the `repeat` phase or within any one mode. A difference larger than the spread counts as "moved".

The recommendation follows the issue's default. If batching moves `breaking` for any item, the analysis recommends per-item requests; otherwise it reports that batching is safe for `breaking`. If adding the other four questions moves `breaking`, the analysis says so too, because that would argue for asking `breaking` in its own request. The test "compares `breaking` alone, with four more questions, and in a batch" checks this against the stub.

### Price per 1 million input tokens

**Met: free at the time of the run.** The SubQ console's usage page, read by the owner after the run on 2026-12-21, showed total spend $0.00 for the last 7 days and all models, with 1.4M tokens and 250 requests. The console shows whole cents, so this run alone ($0.0046 at $0.04 per 1M) could not show a charge either way. But at $0.04 per 1M, the 1.4M tokens in that window would cost $0.056, which would show as $0.06; $0.00 means they were not billed at that price. `analyze.mjs --charge-usd 0` reports an observed price of $0 per 1M. Because the pricing page says Snap is free "for a limited time", the Action's cost estimates should keep using $0.04 per 1M as the price to expect.

SubQ reported 115,510 input tokens and 0 output tokens for the 202 requests it answered with 200 (200 counted requests plus the empty-state case), or $0.0046 at $0.04 per 1M. The probe's estimate of characters divided by 3 was 33% high (153,849), so it is a safe ceiling. Requests ranged from 255 to 2,337 input tokens, with a mean of 575. The observed price needs the charge from the SubQ console, passed to the analysis with `--charge-usd`.

The saved docs give two readings:

| Reading                   | Source                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Free                      | Models page: Snap 1.3 "Text input (Free), Image input (Free), Output (Free)". The pricing page says Savant and Snap are "free for a limited time", with no end date. |
| $0.04 per 1M input tokens | Release notes, December 7, 2026: "Text input stays at $0.04 per 1M tokens, and output is free." The Snap 1.3 blog post says the same.                                |

The probe prints the cost under both readings before it sends anything. After the run, the owner reads the charge in the SubQ console and passes it to the analysis with `--charge-usd`. The analysis divides it by the input tokens of every successful request and multiplies by 1 million. Where the console shows the charge is unverified, because the saved docs do not say.

### `confidence` against the top probability

**Met: below the top probability every time.** On 191 `kind` and 191 `fixed_workaround` answers, `confidence` was never equal to or above the top probability. The difference averaged −0.027 for `kind` (largest −0.14) and −0.005 for `fixed_workaround` (largest −0.25). `choice` was the top-probability option on all 382 answers, and `confidence` tracks the top probability almost perfectly (correlation 1.00), so it adds nothing the probabilities do not already say. None of the 623 `noul` answers carried `confidence`; their only keys were `type` and `noul`, as documented.

For `v6.0.0-1`, labelled `new_feature` and `deprecation`, every `kind` answer chose `other`: `other` 0.61, `deprecation` 0.34, `new_feature` 0.03, `bug_fix` 0.01, with `confidence` 0.48. Snap sees the removal more than the addition, and does not put either above `other`. A two-kind item therefore needs both `deprecation` and `breaking` read together, rather than `kind` alone.

For every `kind` and `fixed_workaround` answer in the run (190 of each: 30 labelled, 60 repeated, 50 full, and 50 inside batches), the analysis counts how often `confidence` equals the top probability, is above it, or is below it. It also reports the mean, minimum, and maximum difference, how often `choice` is the option with the top probability, and the correlation between the two. The research found that the docs' own example does not settle this: the `queue` answer has `confidence` 1 with a top probability of 1, and the `acuity` answer has `confidence` 0.79 with a top probability of 0.87.

`noul` answers carry no `confidence`. The Decisions API reference gives a `noul` answer only `type` and `noul`. The analysis checks this on every `noul` answer and lists the keys it saw.

For the item labelled with two kinds (`v6.0.0-1`), the analysis lists every `kind` answer with its full `probabilities` and `confidence`, so the write-up can show how the probability splits between `new_feature` and `deprecation`.

### Invalid requests

**Met.**

| Case          | Status | Body                                                                                                                                                                                                                                                             |
| ------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 257 questions | 422    | `validation_error`, "questions: must have at most 256 questions"                                                                                                                                                                                                 |
| Empty `state` | 200    | Accepted and answered, with 411 input tokens in `usage`, so it would be billed if Snap is priced. The Action must not send an empty state.                                                                                                                       |
| Invalid key   | 401    | `authentication_error`, "Missing API key. Provide it as `Authorization: Bearer sk-...` or the `X-API-Key` header." The request did carry an `authorization` header with a deliberately invalid key, so the message does not tell a missing key from a wrong one. |

All three error bodies use `{ "detail": { "error_type", "message" } }`. The `invalid` phase sends each case once and records the status, the top-level keys of the body, the keys of `detail`, `error_type`, and `message`. The saved docs predict part of the answer:

| Case          | What the docs predict                                                          |
| ------------- | ------------------------------------------------------------------------------ |
| 257 questions | `422` `validation_error`: "more images, questions, or options than the limits" |
| Empty `state` | Not documented. It may be accepted and billed.                                 |
| Invalid key   | `401`, "missing or invalid credentials". The body is not shown.                |

Every documented error uses `{ "detail": { "error_type", "message" } }`. The stub answers the two undocumented cases with `error_type` values that start with `stub_`, so no one mistakes them for SubQ's.

### Recordings without the key

**Met.** The live run wrote 205 files (203 attempts, `run.json` and `summary.json`). Varlock's check for the key found it in none of them, and a search for key-shaped strings and email addresses found nothing either.

The probe writes to `tests/fixtures/recorded/snap/<run-id>/`: one file per HTTP attempt (`NNN-<phase>-<label>-a<attempt>.json`), plus `run.json` (settings, counts, and why it stopped) and `summary.json` (the analysis). The test "records every attempt, and no file holds the key" reads every file for the key. Disabling the scrubbing makes that test fail, which shows that it can catch a leak.

### Draft question wording and granularity

**Final.** The live run kept this wording: the misses below are about what the release-note text says, not about how the questions read. The descriptions of the `kind` options, other than the `null` for `other`, are the spike's own wording.

| Key                | Type     | Instructions                                                                                                                                          | Criteria                                                                                                                                                                                                            |
| ------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`             | `choice` | Which kind of change does `item` describe?                                                                                                            | `new_feature`: Adds a new function, option, or capability. `bug_fix`: Corrects behavior that was wrong. `deprecation`: Marks an existing function, option, or behavior as deprecated or removes it. `other`: `null` |
| `breaking`         | `noul`   | Does `item` require a project that uses this package to change its code, configuration, or runtime for the project to keep working after the upgrade? | `true`: The upgrade breaks a project that does not change. `false`: A project keeps working without changes.                                                                                                        |
| `security`         | `noul`   | Does `item` fix or mitigate a security weakness, such as prototype pollution, denial of service, code injection, or disclosure of data?               | none                                                                                                                                                                                                                |
| `touches_usage`    | `noul`   | Does `item` change the behavior of a function, option, or value type that `project_usage` says the project uses?                                      | none                                                                                                                                                                                                                |
| `fixed_workaround` | `choice` | Which of the project's workarounds does `item` make unnecessary, because it fixes the problem the workaround avoids?                                  | `none`: It makes none of these workarounds unnecessary. `w1`, `w2`: the workaround text.                                                                                                                            |

Granularity: one item per request with all five questions. Never ask `breaking` on its own.

The six misses against the labels, at 0.5:

| Item     | Question           | Label                         | Snap                   | Why                                                                                      |
| -------- | ------------------ | ----------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| v6.0.0-1 | `kind`             | `new_feature` + `deprecation` | `other` (0.61)         | The two-kind item; see the `confidence` section.                                         |
| v6.0.1-6 | `fixed_workaround` | `none`                        | `w1` (confidence 0.26) | A typed-array `uneval` fix near w1's `Buffer` and `uneval`; the low confidence marks it. |
| v5.9.3-1 | `security`         | yes                           | 0.38                   | The text reads as a performance fix; the label comes from the upstream advisory merge.   |
| v5.9.3-3 | `security`         | yes                           | 0.02                   | The same: an unhandled-rejection fix whose text does not mention security.               |
| v6.0.1-3 | `touches_usage`    | yes                           | 0.45                   | The label notes called this one debatable.                                               |
| v6.0.1-6 | `touches_usage`    | no                            | 0.81                   | Snap does not apply the reasoning that a one-byte `Buffer` element cannot be partial.    |

Two of the six inferred security labels were missed, so release notes that hide a security fix will sometimes hide it from Snap too; the investigation step and its provenance check have to cover that. The owner's label review on 2026-12-21, done before the run, changed five labels, and Snap agreed with all five changes.

## Owner steps

Run these from the worktree, `~/dev/opensource/dependency-triage/.claude/worktrees/issue-2-spike-snap`. Steps 1 and 5 are free. Step 3 is the only one that can cost money.

1. **Dry run.** No key and no network access are needed. From the worktree root:

   ```sh
   node spikes/2/probe.mjs
   ```

   It prints the plan and the cost. Expect 203 planned requests, a cap of 213, and a worst case of 314,383 estimated input tokens.

2. **Read the balance or usage in the SubQ console** at `console.subq.ai` before the run, so the run's charge can be isolated. Where the console shows this is unverified.

3. **Live run.** From `spikes/2` inside the worktree, because Varlock reads the `.env.schema` in the current folder:

   ```sh
   cd spikes/2
   npx --yes varlock@1.26.0 run -- node probe.mjs --send
   ```

   - **Maximum:** 213 HTTP requests (203 planned plus 10 for retries), and the run stops before passing 307,698 estimated input tokens.
   - **Worst-case cost:** $0.0126 at $0.04 per 1M input tokens, or $0 if Snap is free. Output tokens are free under both readings. The expected cost of the plan is $0.0062 at $0.04 per 1M.
   - **On first use,** `npx` downloads Varlock 1.26.0, and Varlock downloads `@varlock/1password-plugin` 2.0.7 from npm into its cache, without a prompt for the `@varlock` scope. The 1Password desktop app asks the owner to approve the key read.
   - **Settles:** every criterion except the price, which also needs step 4.
   - **If it stops early,** `run.json` gives the reason. To rerun only the cheap invalid cases, add `--phases invalid`.

4. **Read the charge** in the console after the run. Then, from the worktree root:

   ```sh
   node spikes/2/analyze.mjs tests/fixtures/recorded/snap/<run-id> --charge-usd <charge>
   ```

   This prints the observed price per 1 million input tokens. If the console does not show a charge for the run, the write-up says the bill could not be read.

5. **Check the recordings for the key** before committing them. From `spikes/2`:

   ```sh
   npx --yes varlock@1.26.0 run -- sh -c 'grep -rlF "$SUBQ_API_KEY" ../../tests/fixtures/recorded/snap || echo "no key found"'
   ```

6. **Review the labels** in `spikes/2/items.json`, the project-usage text, and the two workarounds. Done on 2026-12-21; see "The labelled item set".

## Unverified

- How long Snap stays free. Latency was not measured.
- Whether the zero repeat spread holds on other days or model versions. One run is one sample.
- Whether an accepted empty-state request is billed. It reports 411 input tokens.
- A per-run charge. The console's usage page shows totals for a period, by model, in whole cents, so a run this small cannot be priced on its own.
- The token estimate. Characters divided by 3 follows pr-triage; Snap's tokenizer is not documented.

## Sources

Each link points to the published page, read on 2026-12-15.

- Decisions API reference (`endpoints_decisions-api.md`; https://docs.subq.ai/markdown/endpoints/decisions-api.md): endpoint, `Authorization: Bearer`, the `model`, `state`, and `questions` fields, the `noul` and `choice` shapes, `null` option descriptions, the limit of 256 questions, key length up to 100 characters, response shape, `output_tokens` always `0`, the `detail` error body, and the status list.
- Make a decision (`using-the-api_make-a-decision.md`): "Questions about the same `state` go in one request", "name the field an instruction is about", "Outputs can vary between requests", and retry `429` and `5xx` but fix `400` and `422`.
- Rate limits (`using-the-api_rate-limits.md`): 1,200 requests per minute for `subq-snap-1.3`, and no `Retry-After` on model-level `429`.
- Models (`using-the-api_models.md`): `subq-snap-1.3`, and pricing "Free".
- Release notes (`using-the-api_release-notes.md`): $0.04 per 1M text input tokens.
- Pricing page (`pricing.html`; https://subq.ai/pricing) and Snap 1.3 blog post (`page_subq-snap-1-3.html`; https://subq.ai/subq-snap-1-3).
- pr-triage, read only: `src/providers/subq.ts` (pinned model, retryable statuses, request handling), `src/limits.ts` (3 characters per token), `.env.schema` and `package.json` (Varlock 1.26.0, `@varlock/1password-plugin` 2.0.7, `varlock run -- node ...`).
- Calavera, read only: `plugins/dependency-review/evals/fixtures/data/devalue-releases.json` and `pr-view.json`.
