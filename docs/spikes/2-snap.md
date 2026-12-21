# Spike #2: SubQ Snap on release-note items

## Answer so far

The live answers are not yet known. Nothing has been sent to SubQ, because a live run needs the owner's key. The probe, the labelled items, and the analysis are ready. They pass 17 tests against a local stub server, so the owner's live run is one command, with at most 213 HTTP requests. Under the higher of the two published prices, that run costs at most $0.0126.

The primary review question has three parts, and the local work settles none of them:

| Part of the question | Status |
| --- | --- |
| Is the question set right? | Not yet known. The draft wording is at the end of this document. The live run's agreement table and the two-kind split decide it. |
| Price | Not yet known. The saved docs give two readings, free or $0.04 per 1M input tokens, and the bill after the counted run settles it. |
| `confidence` on a `choice` answer | Not yet known. The probe compares it with the top probability on every `kind` and `fixed_workaround` answer. |
| Repeat-call spread | Not yet known. The probe sends 20 identical requests for each of three items. |

The question says "seven-question set", but the issue's scope and this probe use five questions: `kind`, `breaking`, `security`, `touches_usage`, and `fixed_workaround`. The owner should confirm that five is the intended number.

## How the probe works

The probe (`spikes/2/probe.mjs`) builds a fixed plan of 203 requests and sends them one after another to `POST /v1/systemone`. It records each HTTP attempt as one JSON file and then runs the analysis (`spikes/2/analyze.mjs`) over the recordings. Each part of the plan is a *phase*:

| Phase | What it sends | Requests |
| --- | --- | --- |
| `labelled` | Each of the 30 labelled items once, with all five questions | 30 |
| `repeat` | Each of three items 20 times, with all five questions | 60 |
| `granularity` | 10 rounds. In each round, five items are each sent *alone* (only `breaking`), then *full* (all five questions), and then all five go in one *batch* request (25 questions) | 110 |
| `invalid` | 257 questions, an empty `state`, and an invalid key, once each | 3 |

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
  "questions": { "kind": {}, "breaking": {}, "security": {}, "touches_usage": {}, "fixed_workaround": {} }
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

| Item | Kind | Breaking | Security | Touches usage | Fixed workaround |
| --- | --- | --- | --- | --- | --- |
| v6.0.3-1 perf: native `JSON.stringify` for strings | other | no | no | no | none |
| v6.0.3-2 chore: lower required node version to >=18 | other | no | no | no | none |
| v6.0.3-3 fix: `.js` extension in type imports | bug_fix | no | no | no | none |
| v6.0.2-1 chore: remove dts-buddy | other | no | no | no | none |
| v6.0.1-1 fix: `error.path` in `stringifyAsync` | bug_fix | no | no | no | none |
| v6.0.1-2 perf: skip escaping when nothing to escape | other | no | no | no | none |
| v6.0.1-3 fix: `Invalid input` for malformed payloads | bug_fix | no | no | yes | none |
| v6.0.1-4 perf: format path only on error | other | no | no | no | none |
| v6.0.1-5 perf: cache quoted property names | other | no | no | no | none |
| v6.0.1-6 fix: `uneval` typed array views, partial element | bug_fix | no | no | no | none |
| v6.0.0-1 breaking: tagged template `js` for replacers | new_feature + deprecation | yes | no | no | none |
| v6.0.0-2 breaking: require Node 22.17 or newer | other | yes | no | no | none |
| v6.0.0-3 feat: cyclic custom objects | new_feature | no | no | no | none |
| v6.0.0-4 fix: escape unpaired surrogates | bug_fix | no | no | yes | none |
| v5.9.4-1 perf: pure `Object.freeze` for tree-shaking | other | no | no | no | none |
| v5.9.3-1 fix: sparse array holes in `uneval` | bug_fix | no | yes | yes | none |
| v5.9.3-2 fix: null-prototype keys bypassing `__proto__` check | bug_fix | no | yes | yes | none |
| v5.9.3-3 fix: unhandled rejections in `stringifyAsync` | bug_fix | no | yes | no | none |
| v5.9.3-4 fix: quadratic `uneval` output | bug_fix | no | yes | yes | none |
| v5.9.3-5 fix: eager allocation for sparse arrays | bug_fix | no | yes | yes | none |
| v5.9.3-6 fix: validate revived backing buffers | bug_fix | no | yes | yes | none |
| v5.9.3-7 fix: visible bytes of Node Buffers, disclosure | bug_fix | no | yes | yes | none |
| v5.9.2-1 fix: reject out-of-bounds indices | bug_fix | no | yes | yes | w2 |
| v5.9.1-1 fix: `uneval` over 65534 repeated references | bug_fix | no | no | yes | none |
| v5.9.1-2 fix: valid JS for Node `Buffer` in `uneval` | bug_fix | no | no | yes | w1 |
| v5.9.1-3 fix: `-0` in float typed arrays | bug_fix | no | no | no | none |
| v5.9.0-1 feat: export `filterArrayIndices` | new_feature | no | no | no | none |
| v5.9.0-2 feat: `operations` option for `parse` | new_feature | no | no | no | none |
| v5.9.0-3 feat: `operations` option for `stringify` | new_feature | no | no | no | none |
| v5.8.2-3 fix: repeated empty `Map` or `Set` in `uneval` | bug_fix | no | no | yes | none |

Six of the eight `security` labels are inferred, not stated: the item text reads as a plain fix, but the upstream commit is a "Merge commit from fork", which is how GitHub merges a private security advisory (`pr-view.json`, "Commits"). The model sees only the text, so a low `security` probability on those six is a finding about the release notes as much as about Snap.

## Criteria

### Repeat spread of each `noul` probability

**Not run: owner step.** The `repeat` phase sends 20 identical requests for each of three items: `v6.0.0-1` (breaking, two kinds), `v5.9.3-2` (a security fix), and `v5.9.1-2` (fixes `w1`). For each item and each `noul` question, the analysis reports the count, minimum, maximum, mean, sample standard deviation (dividing by n − 1), and range.

The *uncertain band* is the range of probabilities around a threshold where a single answer cannot be trusted, because repeating the same request could land on either side. The analysis states its minimum width as the larger of two numbers: the widest range seen on any `noul` question, and four times the largest standard deviation (plus or minus two standard deviations). The first covers what was actually observed; the second covers what 20 samples may have missed. The test "gives min, max, and standard deviation for each noul over 20 repeats" checks this against the stub.

### Alone, with four more questions, and in a batch

**Not run: owner step.** The `granularity` phase gives 10 `breaking` answers per item in each of three modes. For each item, the analysis compares the mean of each pair of modes with that item's *spread*: the widest range of its `breaking` answers in the `repeat` phase or within any one mode. A difference larger than the spread counts as "moved".

The recommendation follows the issue's default. If batching moves `breaking` for any item, the analysis recommends per-item requests; otherwise it reports that batching is safe for `breaking`. If adding the other four questions moves `breaking`, the analysis says so too, because that would argue for asking `breaking` in its own request. The test "compares `breaking` alone, with four more questions, and in a batch" checks this against the stub.

### Price per 1 million input tokens

**Not run: owner step.** The saved docs give two readings:

| Reading | Source |
| --- | --- |
| Free | Models page: Snap 1.3 "Text input (Free), Image input (Free), Output (Free)". The pricing page says Savant and Snap are "free for a limited time", with no end date. |
| $0.04 per 1M input tokens | Release notes, December 7, 2026: "Text input stays at $0.04 per 1M tokens, and output is free." The Snap 1.3 blog post says the same. |

The probe prints the cost under both readings before it sends anything. After the run, the owner reads the charge in the SubQ console and passes it to the analysis with `--charge-usd`. The analysis divides it by the input tokens of every successful request and multiplies by 1 million. Where the console shows the charge is unverified, because the saved docs do not say.

### `confidence` against the top probability

**Not run: owner step.** For every `kind` and `fixed_workaround` answer in the run (190 of each: 30 labelled, 60 repeated, 50 full, and 50 inside batches), the analysis counts how often `confidence` equals the top probability, is above it, or is below it. It also reports the mean, minimum, and maximum difference, how often `choice` is the option with the top probability, and the correlation between the two. The research found that the docs' own example does not settle this: the `queue` answer has `confidence` 1 with a top probability of 1, and the `acuity` answer has `confidence` 0.79 with a top probability of 0.87.

`noul` answers carry no `confidence`. The Decisions API reference gives a `noul` answer only `type` and `noul`. The analysis checks this on every `noul` answer and lists the keys it saw.

For the item labelled with two kinds (`v6.0.0-1`), the analysis lists every `kind` answer with its full `probabilities` and `confidence`, so the write-up can show how the probability splits between `new_feature` and `deprecation`.

### Invalid requests

**Not run: owner step.** The `invalid` phase sends each case once and records the status, the top-level keys of the body, the keys of `detail`, `error_type`, and `message`. The saved docs predict part of the answer:

| Case | What the docs predict |
| --- | --- |
| 257 questions | `422` `validation_error`: "more images, questions, or options than the limits" |
| Empty `state` | Not documented. It may be accepted and billed. |
| Invalid key | `401`, "missing or invalid credentials". The body is not shown. |

Every documented error uses `{ "detail": { "error_type", "message" } }`. The stub answers the two undocumented cases with `error_type` values that start with `stub_`, so no one mistakes them for SubQ's.

### Recordings without the key

**Met against the stub; the live recording is an owner step.** The probe writes to `tests/fixtures/recorded/snap/<run-id>/`: one file per HTTP attempt (`NNN-<phase>-<label>-a<attempt>.json`), plus `run.json` (settings, counts, and why it stopped) and `summary.json` (the analysis). The test "records every attempt, and no file holds the key" reads every file for the key. Disabling the scrubbing makes that test fail, which shows that it can catch a leak.

### Draft question wording and granularity

**Draft; final after the live run.** The issue asks the write-up to end with the final wording, so this section moves last once the live results are in. The descriptions of the `kind` options, other than the `null` for `other`, are the spike's own wording.

| Key | Type | Instructions | Criteria |
| --- | --- | --- | --- |
| `kind` | `choice` | Which kind of change does `item` describe? | `new_feature`: Adds a new function, option, or capability. `bug_fix`: Corrects behavior that was wrong. `deprecation`: Marks an existing function, option, or behavior as deprecated or removes it. `other`: `null` |
| `breaking` | `noul` | Does `item` require a project that uses this package to change its code, configuration, or runtime for the project to keep working after the upgrade? | `true`: The upgrade breaks a project that does not change. `false`: A project keeps working without changes. |
| `security` | `noul` | Does `item` fix or mitigate a security weakness, such as prototype pollution, denial of service, code injection, or disclosure of data? | none |
| `touches_usage` | `noul` | Does `item` change the behavior of a function, option, or value type that `project_usage` says the project uses? | none |
| `fixed_workaround` | `choice` | Which of the project's workarounds does `item` make unnecessary, because it fixes the problem the workaround avoids? | `none`: It makes none of these workarounds unnecessary. `w1`, `w2`: the workaround text. |

Granularity recommendation: per-item requests with all five questions, which is the issue's default, until the live run shows whether batching moves `breaking` by more than the repeat spread.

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

- Every Snap result: spread, granularity, price, `confidence`, token counts, and latency. Nothing was sent.
- The body of a `401`, and what an empty `state` returns. The docs show neither.
- Whether the 257-question request returns `422`, as the docs predict, or `400`.
- Whether an accepted empty-state request is billed.
- Where the SubQ console shows the charge for a run.
- The Varlock command. Varlock was not run. The schema follows pr-triage's `.env.schema`. The version pin and the download without a prompt come from Varlock 1.26.0's installed source (`dist/env-graph-*.mjs`, `processPluginInstallDecorators` and `installPluginFromNpm`), and reading `.env.schema` from the current folder comes from `dist/load-graph-*.mjs` ("no path configured, using cwd"). The `npx` argument passing comes from `npm help exec` (npm 11.21.3): "all flags and options must be set prior to any positional arguments."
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
