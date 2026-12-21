# Architecture decision record 0001: Setup and design of the dependency-triage Action

- Status: accepted
- Date: 2026-12-21
- Issue: [#4](https://github.com/schalkneethling/dependency-triage/issues/4)
- Rests on: [spike #1](../spikes/1-triggers-secrets-runtime.md) (triggers, secrets, tokens, and the `node24` runtime), [spike #2](../spikes/2-snap.md) (SubQ Snap on release-note items), and [spike #3](../spikes/3-messages-tool-loop.md) (the Messages API tool loop through Workload Identity Federation)

## Summary

The `dependency-review` plugin in Calavera becomes a GitHub Action in its own public repository. The Action runs from the default branch once every check on a Dependabot pull request's head commit has finished, computes merge readiness and the update list in plain code, asks SubQ Snap (a decision model) which release-note items matter, asks a Claude model to investigate only those, and posts one comment. It reaches Anthropic through Workload Identity Federation (WIF) only, so no Anthropic API key exists anywhere.

The review is advisory. Release-note text is written by other people and can contain injected instructions that make a breaking item look routine, so a review that calls an update safe is a recommendation, not a guarantee.

This architecture decision record (ADR) holds six design decisions, four setup decisions, the secrets and tag policies, the spike results each decision rests on, the answers to the owner's open questions, and the follow-ups that belong to other repositories.

## Decision 1: The Action lives in its own repository

The Action lives in `schalkneethling/dependency-triage`, with `action.yml` at the repository root, `runs.using: node24`, and `runs.main: dist/index.js`. GitHub Marketplace requires each listed repository to contain a single action metadata file at its root ([publish in GitHub Marketplace](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace)), and its own repository gives the Action its own version tags, which consumers' Dependabot can update.

| Alternative                 | Why it was not chosen                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A subfolder of Calavera     | The main reason to build inside Calavera was to share rules with the `dependency-review` plugin, and the plugin is retired. A subfolder cannot be listed on the Marketplace, and its tags would be Calavera's tags. |
| A wrapper repository        | A small repository whose `action.yml` calls code kept in Calavera adds a second place to release and pin, and the job would run code fetched from another repository, which the trust model below rules out.        |
| `action.yml` in a subfolder | Consumers could still reference it, but the Marketplace lists only a root `action.yml`.                                                                                                                             |

Spike #1 confirmed the layout: GitHub's runner ran a `vp pack` bundle as a root `node24` action, both as `./` and as `owner/repo@<sha>` from another repository, with no `node_modules` beside it ([spike #1, the `vp pack` bundle as a root `node24` action](../spikes/1-triggers-secrets-runtime.md#the-vp-pack-bundle-as-a-root-node24-action); [metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax)).

## Decision 2: The model is called through the Messages API with a tool loop the Action owns, using plain `fetch`

The Action calls Claude through the Messages API with three read-only tools that it implements itself: `read_file` (at most 80 lines, only files the dependency map lists), `search_code` (fixed strings, at most 40 matches), and `read_release_notes` (text the Action fetched earlier). None of them can reach the network, start a process, or write. Structured findings come from `output_config.format` with strict tools, and code validates every finding: the item must be one the Action sent, and every evidence entry and the workaround must name a path and line that a tool returned in this run ([spike #3](../spikes/3-messages-tool-loop.md), `spikes/3/findings.mjs`).

The Action uses plain `fetch`, not the official software development kit (SDK), `@anthropic-ai/sdk`. The SDK's federation support reads the GitHub token from a file or a fixed string, which breaks the rule that the token never touches disk and fails on the first refresh, and the route that avoids the file is an internal package path. With plain `fetch`, GitHub, SubQ, and Anthropic all go through one injectable request function, so one recording format serves every test, and the bundle holds no third-party code. The cost is that the Action implements the token exchange and the refresh itself, about three functions that issue #14 must test anyway ([spike #3, thinking and effort settings, and plain `fetch` or the SDK](../spikes/3-messages-tool-loop.md#thinking-and-effort-settings-and-plain-fetch-or-the-sdk)).

| Alternative                         | Why it was not chosen                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude -p` with the plugin's agent | Its `Bash` tool runs a shell in a process that holds credentials, and Claude Code's permission rules match command text, so they point to [sandboxing](https://code.claude.com/docs/en/sandboxing) for enforcement that does not depend on it ([permissions](https://code.claude.com/docs/en/permissions)). It also needs the CLI installed in a job that holds secrets. |
| The official SDK                    | See above. Its advantages (tested refresh timing, deduplicated concurrent refreshes, typed errors) matter less for an Action that makes one request at a time.                                                                                                                                                                                                           |
| Forcing a tool with `tool_choice`   | Sonnet 5.5 rejects `tool_choice` of type `tool` and `any` with a 400 ([spike #3, forced `tool_choice` on Sonnet 5.5](../spikes/3-messages-tool-loop.md#forced-tool_choice-on-sonnet-55)).                                                                                                                                                                                |

Spike #3 ran the loop to `end_turn` on Haiku 5.5 and Sonnet 5.5 through federation, with no `anthropic-beta` headers, and both models have a 1M-token context window ([models overview](https://platform.claude.com/docs/en/models/overview)).

## Decision 3: The review runs from the default branch after every check on the head commit finishes

GitHub has no single "all checks done" event. So the workflow listens to every event that can mean "the last check just finished", and a gate in code decides whether it really was the last one. The gate compares the event's commit with the pull request's head commit, lists every check run through the REST API ([check runs](https://docs.github.com/en/rest/checks/runs)), following the `Link` header as given, and every entry of `statuses[]` (never the combined `state`, which is `pending` for a commit with no statuses), exits while any check is pending, and compares a review key with the one stored in the existing comment.

| Trigger                                                         | Why                                                                                                                                                 |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow_run` (`completed`) naming every pull-request workflow | Fires when an Actions workflow finishes. `requested` and `in_progress` let the Action mark an old comment outdated (issue #9).                      |
| `check_run` (`completed`)                                       | The only event that fires when a check from another GitHub App, such as Socket, CodeRabbit, CodeQL default setup, or an external CI, finishes last. |
| `status`                                                        | Fires for commit statuses posted by older integrations.                                                                                             |
| `schedule`                                                      | The safety-net sweep for any pull request the event-driven runs missed.                                                                             |
| `workflow_dispatch`                                             | A manual run for one pull request; it skips the pending gate and reports readiness `unknown`.                                                       |

`check_run` is a trigger because spike #1 observed it, against the docs. GitHub's events reference says `check_run` does not trigger workflows "if the check suite's head SHA is associated with GitHub Actions", but check runs from Socket Security, CodeRabbit, GitHub Advanced Security, and Dependabot started a `check_run` workflow 13 times on commits that also had Actions runs. Check runs from the repository's own Actions workflows never did ([spike #1, `check_run` from an external check run](../spikes/1-triggers-secrets-runtime.md#check_run-from-an-external-check-run); reported to GitHub as [github/docs#47430](https://github.com/github/docs/issues/47430)). Without `check_run`, a pull request whose last check comes from another app would wait for the sweep, and spike #1 saw no scheduled run fire in more than two hours.

`check_run` costs more runs: every check from another app starts a job, including checks on `main`. A job-level prefilter stops non-Dependabot events in seconds, and in private repositories every started run uses Actions minutes, which the README states (issue #11).

| Alternative                  | Why it was not chosen                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pull_request` when it opens | The owner decided the review runs once all checks have finished. A `pull_request` run that Dependabot starts also reads only the Dependabot secret store, and the federation rule refuses its token.                                                                                                                                                    |
| `pull_request_target`        | Runs in the context of the base branch with secrets while handling pull-request input, which zizmor's [dangerous-triggers audit](https://docs.zizmor.sh/audits/#dangerous-triggers) and GitHub's [events reference](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target) warn against. |
| `check_suite`                | Not tested; `check_run` covers the same completions one check at a time.                                                                                                                                                                                                                                                                                |
| The sweep alone              | `schedule` runs can be delayed or dropped under load, and none fired during spike #1.                                                                                                                                                                                                                                                                   |

zizmor, a static analyzer for GitHub Actions workflows, reports `workflow_run` as a dangerous trigger. The example workflow keeps zizmor's documented exception comment, `# zizmor: ignore[dangerous-triggers]`, with a comment that names the gate, because the job never checks out or runs pull-request code ([spike #1, zizmor on a `workflow_run` workflow](../spikes/1-triggers-secrets-runtime.md#zizmor-on-a-workflow_run-workflow)). Comments need `pull-requests: write` only, not `issues: write` ([spike #1, comments with `pull-requests: write` only](../spikes/1-triggers-secrets-runtime.md#comments-with-pull-requests-write-only)).

The prefilter tests only the head branch name and the triggering event, which a fork can imitate. So the gate also confirms that the pull request is open, is authored by `dependabot[bot]` with type `Bot`, and comes from a branch in the same repository, before any key is read or any token is requested (issue #6).

## Decision 4: The readiness rules

Code computes the readiness line from the check runs' `status` and `conclusion` values ([check runs](https://docs.github.com/en/rest/checks/runs)) and the commit statuses' `state` values ([commit statuses](https://docs.github.com/en/rest/commits/statuses)), as the plugin's recorded cases and the owner's decision of 2026-12-15 define, `Merge readiness: ready | not ready | unknown — <reason>`, and no model output can change it. Each check run and each entry of `statuses[]` is mapped to a bucket first.

| Check run (REST)                                              | Bucket     |
| ------------------------------------------------------------- | ---------- |
| `completed` with `success`                                    | `pass`     |
| `completed` with `skipped` or `neutral`                       | `skipping` |
| `completed` with `failure`, `timed_out`, or `action_required` | `fail`     |
| `completed` with `cancelled`                                  | `cancel`   |
| `queued`, `in_progress`, or an unknown `conclusion`           | `pending`  |

| Commit status entry  | Bucket    |
| -------------------- | --------- |
| `success`            | `pass`    |
| `failure` or `error` | `fail`    |
| `pending`            | `pending` |

| Checks                           | Readiness   | Reason                        |
| -------------------------------- | ----------- | ----------------------------- |
| Only `pass` and `skipping`       | `ready`     | skipped checks are counted    |
| One or more `fail`, none pending | `not ready` | for example "7 checks failed" |
| One `fail` and one `pending`     | `not ready` | "1 failed, 1 still running"   |
| Only `pending`                   | `unknown`   | names the pending check       |
| No checks                        | `unknown`   |                               |
| The check list could not be read | `unknown`   | "checks could not be read"    |

The mixed case is `not ready` because a failure is already a fact and a check that is still running cannot undo it, as the owner decided on 2026-12-15. Because the Action waits for every check, the mixed case appears only on a manual run. A name in `requiredChecks` that has not reported counts as pending.

## Decision 5: Providers sit behind two adapter interfaces

SubQ and Anthropic each sit behind an interface, so another model or provider can be added later without touching the review logic.

- The triage interface takes a `state` and named `noul` or `choice` questions and returns typed answers with probabilities and `confidence`.
- The text-model interface takes one turn of a tool loop (system prompt, messages, tool definitions, and a model role, `standard` or `escalated`) and returns text and tool calls in a provider-neutral shape.

Adapters live in this repository and are bundled. The Action never loads adapter code from a consumer or a package at run time, because the job holds a SubQ key and an Anthropic access token. A test fails if any module outside `src/providers/` imports an adapter, names a provider's host, or contains a model ID. Snap thresholds are keyed by provider and model, because probabilities from different providers are not comparable, so a new triage provider needs its own calibration run (issues #12 and #13).

Spike #2 settled how the Action asks Snap: all five questions about one item go in one request, never `breaking` alone, because the other questions give Snap the context it needs. Asked alone, `breaking` scored 0.010 for a release note that starts "breaking:", and 0.837 with the other four questions. Snap is deterministic for an identical request, and `confidence` is not the top probability, so the Action reads `probabilities` ([spike #2](../spikes/2-snap.md#answer)).

The alternative was one provider called directly from the review logic. It is simpler today, but it would tie the prompts, the thresholds, and the tests to one vendor's request shape.

## Decision 6: Anthropic is reached through Workload Identity Federation only

No Anthropic API key exists in any secret store. Each run asks GitHub for an OpenID Connect (OIDC) token with the audience `https://api.anthropic.com`, exchanges it at `POST /v1/oauth/token` for an access token, keeps both in memory only, and refreshes before `expires_in` with a fresh GitHub token ([Anthropic: use WIF with GitHub Actions](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions); [WIF reference](https://platform.claude.com/docs/en/manage-claude/wif-reference); [GitHub OIDC reference](https://docs.github.com/en/actions/reference/security/oidc)).

Every consumer creates this federation rule in their own Anthropic organization:

| Field                    | Value                                                                                                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subject_prefix`         | The exact `sub` of a run on the default branch, with no trailing `*`: `repo:<owner>@<owner-id>/<repo>@<repo-id>:ref:refs/heads/<default-branch>`                                                                                 |
| `audience`               | `https://api.anthropic.com`                                                                                                                                                                                                      |
| `claims`                 | `repository_id`, `repository_owner_id`, `workflow_ref` (`<owner>/<repo>/.github/workflows/dependency-triage.yml@refs/heads/<default-branch>`), `ref` (`refs/heads/<default-branch>`), and `runner_environment` (`github-hosted`) |
| `condition`              | `claims.event_name in ["workflow_run", "check_run", "schedule", "workflow_dispatch", "status"]`                                                                                                                                  |
| `oauth_scope`            | `workspace:inference`                                                                                                                                                                                                            |
| `token_lifetime_seconds` | 600                                                                                                                                                                                                                              |
| Workspace                | A dedicated workspace with its own spend limit                                                                                                                                                                                   |

The claim values come from spike #1's 40 recorded tokens. GitHub issues the immutable `sub` format, `repository_id` and `repository_owner_id` are JSON strings that the `claims` matcher can compare directly, and a `check_run` token differs from a `workflow_run` token only in `event_name`. The `actor` claim was `dependabot[bot]` on 15 default-branch tokens, so it says nothing about which workflow asked and stays out of the rule ([spike #1, federation rule values](../spikes/1-triggers-secrets-runtime.md#federation-rule-values-for-dt-spike-1)).

The lifetime is 600 seconds, not 900. The Console offers presets (10 minutes, 15 minutes, 1 hour), and the access token lives for the lesser of the rule's lifetime and twice the GitHub token's remaining life, so a GitHub token that lives about 300 seconds caps it at about 600 anyway ([spike #3, a refresh after the access token expires](../spikes/3-messages-tool-loop.md#a-refresh-after-the-access-token-expires)).

Nobody else can use the owner's Anthropic credentials through the Action, for four reasons:

1. The Action ships no Anthropic IDs and no defaults, so each consumer configures their own organization, rule, service account, and workspace.
2. The rule and organization IDs are not secrets, but a stranger who copies them still fails. The exchange checks the GitHub-signed token against the rule, and only GitHub can sign a token whose `repository_id` and `workflow_ref` name the owner's repository and workflow file. Spike #3 confirmed it: another workflow file in the trusted repository was refused (`match_claim_value_mismatch`), and another repository was refused (`match_subject_prefix`), both with a 401 before reaching Messages ([spike #3](../spikes/3-messages-tool-loop.md#a-second-workflow-file-in-the-same-repository-is-refused)). The first reason is not in Anthropic's docs, and the second run failed the subject and the claims at once, so it does not show which check Anthropic runs first ([spike #3, unverified](../spikes/3-messages-tool-loop.md#unverified)).
3. Forks and pull-request runs fail on `ref`, `workflow_ref`, and `event_name`. Spike #1 showed that a Dependabot-triggered `pull_request` run can get a GitHub token, with `sub` context `pull_request` and `ref` `refs/pull/<n>/merge`, so these matchers are necessary, not only defensive.
4. The remaining trust sits with whoever can change the default branch or run code inside that one workflow, which needs write access. The workflow limits this by running only this Action, pinned by full commit SHA, with no install step and no checkout of pull-request code. The default-branch ruleset that Calavera's repository controls apply, the inference-only scope, and the dedicated workspace limit it further, and the Console's authentication history shows every exchange.

The rejected alternative is an Anthropic API key in Actions secrets. A key is long-lived and works from anywhere once leaked, while a federated token lasts minutes and is issued only to one workflow file on one branch.

## Setup decisions

### Calavera and Vite+

The repository was scaffolded with Calavera 7.2.0 and Vite+ 1.11.1, released on 2026-12-18 and still the latest on 2026-12-21. It fixes four high-severity security issues and bundles fixed versions of five dependencies ([Vite+ 1.11.1 release notes](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.11.1)). Calavera scaffolds no JavaScript or TypeScript tooling of its own, so Vite+ supplies formatting, linting, type checks (`vp check`), tests (`vp test`, Vitest), and the build (`vp pack`). Calavera adds the repository controls, Knip, Varlock, Stryker, EditorConfig, and the Calavera skill, and records the files it owns in `.calavera/state.json`.

The command, run from the repository root with the spike files already present:

```bash
pnpm dlx create-project-calavera@7.2.0 --yes --mcp-harness skip --new vite:library --directory . --keep-existing --no-interactive --no-agent --no-editor --no-git --no-hooks --package-manager pnpm
```

The flags after `--new` go to `vp create` unchanged. `--keep-existing` scaffolds into a folder that already has files without replacing them. `--no-hooks` skips Vite+'s pre-commit hooks, because they would change the Git configuration that every worktree of this repository shares; adding them is a separate decision.

Vite+ ignores `dist/`, `spikes/`, `tests/fixtures/`, and `.claude/worktrees/`, because the spike scripts run on their own with `node --test`, the recordings are byte-exact API responses, and worktrees are checkouts of other branches. Oxlint's correctness rules are errors, not the default warnings, because a warning does not fail `vp check`.

The alternative was a hand-made setup with separate tools. Calavera and Vite+ are the owner's standard, decided on 2026-12-15, and keep this repository's checks the same as the owner's other projects.

### The single-file bundle and its freshness check

`vp pack` bundles `src/main.ts` and every import into one ES module, `dist/index.js`, with `dts: false` because the Action ships no type declarations. The file is committed, because GitHub runs it without installing anything. `package.json` is private and has no `dependencies`; every tool is a development dependency. CI rebuilds the bundle and fails, naming the files, when `dist/` differs from the committed copy, and a second job runs the committed bundle as `uses: ./`.

The template wrote `dts.generator: "tsrs"` (tsrs is the Rust port of the TypeScript 7 checker). Setting `dts: false` makes that line unnecessary, so it was removed. The alternative of a release workflow that builds `dist/` only on tags was rejected, because consumers pin commit SHAs on the default branch and every such commit must run.

### pnpm

pnpm is the package manager, because the Vite+ template and the owner's other projects use it. `package.json` pins pnpm through `devEngines.packageManager`, and `pnpm-workspace.yaml` pins `vite-plus` to 1.11.1 through its catalog.

### Stryker

Stryker is adopted with the `vitest` runner, as `pnpm test:mutation`. It runs the project's own tests against small changes to the source and reports each change that no test detects. A trial run on the stub took 2 seconds: of its three mutants, the tests detected two and missed the one that removes the `console.log` call. Mutation testing matters most for the gate and the readiness rules (issue #6), which decide who may spend a credential. `vp check` and CI do not run it, because a full run takes minutes, so each later issue runs it on the files it touches. Not adopting it was the alternative; the cost is a few development dependencies.

### The secrets policy

The SubQ key lives in one store: the repository's Actions secrets. Spike #1 showed that every trigger the Action uses and that the spike observed (`workflow_run`, `check_run`, `status`, `workflow_dispatch`) reads the Actions store, including `workflow_run` runs that Dependabot's own workflow runs started. Only a `pull_request` run that Dependabot starts reads the Dependabot store, and a human re-run of such a run stays on the Dependabot store; the Action does not use that trigger ([spike #1, which secret store each trigger reads](../spikes/1-triggers-secrets-runtime.md#which-secret-store-each-trigger-reads)). The plan stored the key in both stores until the spike answered; that copy in the Dependabot store was only the interim setup and can be removed.

An environment restricted to the default branch is recommended as the next step, but not yet as the only store. Spike #1 showed that such an environment releases its secret to `workflow_run` and `workflow_dispatch` runs, and that its secret takes precedence over a repository secret of the same name. It would stop a workflow on any other branch from reading the key ([spike #1, a default-branch-only environment](../spikes/1-triggers-secrets-runtime.md#a-default-branch-only-environment)). GitHub's docs predict the same for `check_run`, `status`, and `schedule` runs, because the branch rule is matched against `GITHUB_REF`, which is the default branch for all of them, but the spike did not observe it. So the repository secret stays until issue #11 observes the environment secret on those triggers; then the key moves into the environment and the repository secret is removed.

Locally, Varlock reads the key from 1Password at `op://dev/SUBQ_API_KEY/SUBQ_API_KEY` through `.env.schema`, so no file holds the value. The schema declares no Anthropic key.

### The tag policy

The first release is `v0.1.0`. A moving major tag, `v0`, points at the latest `v0.x.y` release, and the owner moves it when publishing each release (issue #11). The README tells consumers to pin a full commit SHA with the version in a comment, because a tag can be moved and a SHA cannot.

## Owner decisions

These were decided before work started and are not reopened here. The plan dates three of them; the others were recorded in earlier revisions of the plan, before the issues were created on 2026-12-15.

| Decision                                                                                                                                                            | Date          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| The review runs once, after every check on the pull request's current head commit has finished, not when the pull request opens.                                    | by 2026-12-15 |
| The dependency notes file (`.claude/dependency-notes.md`) is dropped for now.                                                                                       | by 2026-12-15 |
| Secrets for Dependabot-triggered runs come from the Dependabot store. Spike #1 showed the Action's triggers read the Actions store instead; see the secrets policy. | by 2026-12-15 |
| The Action gets its own public repository, and the plugin is retired once the Action reaches the text-model phase.                                                  | by 2026-12-15 |
| The WORKAROUND marker convention moves into the Action's README, with a small standalone skill beside the parser.                                                   | by 2026-12-15 |
| The name is `dependency-triage`.                                                                                                                                    | by 2026-12-15 |
| The repository is set up with Calavera, a Vite+ library, and pnpm.                                                                                                  | 2026-12-15    |
| One failed check and one still running is `not ready`.                                                                                                              | 2026-12-15    |
| Anthropic is reached through Workload Identity Federation, with no Anthropic API key.                                                                               | 2026-12-16    |
| The repository uses the latest Vite+.                                                                                                                               | 2026-12-16    |
| `check_run` (`completed`) is a trigger.                                                                                                                             | 2026-12-21    |

## Answers to the open owner questions

| Question                                         | Answer and recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plain `fetch` or the SDK                         | Plain `fetch`, as decision 2 explains. Spike #3 confirmed the requests need no SDK headers.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A model-written cause sentence for failed checks | Yes, but only when a log was read: one Haiku call with no tools turns the quoted log lines into at most two sentences. A pull request whose checks all passed and whose notes are routine makes no text-model call (issue #15).                                                                                                                                                                                                                                                                              |
| Fallback when SubQ is down                       | No model fallback. The comment still carries everything plain code can establish and says the release notes were not analyzed, because a fallback would turn a SubQ outage into a spend spike on the more expensive service. A configuration key can add one later (issue #12).                                                                                                                                                                                                                              |
| Spend caps                                       | 5 model-backed reviews per pull request; per run, 300 items sent to Snap, 6 packages investigated, 2 Sonnet escalations, 10 tool-loop turns per package, and 400,000 input and 30,000 output text-model tokens. Each cap is a configuration key, and the comment names everything a cap cut. Budgets are counted in tokens, not dollars, so no price table can go stale. Snap is free for now; plan for $0.04 per 1M input tokens ([spike #2, price](../spikes/2-snap.md#price-per-1-million-input-tokens)). |
| Data sent to SubQ and Anthropic                  | Acceptable for public repositories. SubQ receives the package, the versions, each release-note item (at most 2,000 characters), the symbols the project imports, and its workaround descriptions. Anthropic also receives file excerpts that its tools return and quoted failed-check log lines. For private repositories the README says what leaves the repository, and that SubQ keeps request content for up to 60 days unless zero data retention is on (issue #11).                                    |

## The limits of the review

The review is advisory. Release notes, changelogs, and failed-check logs are written by other people, and their text can contain injected instructions that make a breaking item look routine. Code limits what such text can do: no model output changes the readiness line, the tools cannot write or reach the network, every finding must cite a line a tool returned, and the sanitizer strips links, images, and mentions from untrusted text (issue #8). At worst, an injected instruction makes one finding wrong or missing, and the comment footer says so.

## What the spikes settled, and what is carried into issues

Every mark of "unverified" in the plan is either settled by a spike or carried into a named issue.

| Unknown in the plan                                                                                                                                                 | Where it was settled or carried                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The structured-output object                                                                                                                                        | Settled: [spike #3](../spikes/3-messages-tool-loop.md#the-exact-output_configformat-object-that-was-accepted)                                                                                                         |
| Forced `tool_choice` on Sonnet 5.5                                                                                                                                  | Settled, rejected with a 400: [spike #3](../spikes/3-messages-tool-loop.md#forced-tool_choice-on-sonnet-55)                                                                                                           |
| The context windows of Haiku 5.5 and Sonnet 5.5                                                                                                                     | Settled, 1M tokens: [spike #3](../spikes/3-messages-tool-loop.md#context-window)                                                                                                                                      |
| `retry-after` on errors                                                                                                                                             | Partly settled: a 401 from the exchange carries none ([spike #3](../spikes/3-messages-tool-loop.md#unverified)). No 429 was observed, so the HTTP client in issue #6 accepts both the seconds and the HTTP-date forms |
| SubQ's price                                                                                                                                                        | Settled, free for now: [spike #2](../spikes/2-snap.md#price-per-1-million-input-tokens)                                                                                                                               |
| SubQ's repeat spread and the meaning of `confidence`                                                                                                                | Settled, zero spread: [spike #2](../spikes/2-snap.md#repeat-spread-of-each-noul-probability)                                                                                                                          |
| How `kind` behaves on items that are two kinds at once                                                                                                              | Carried into issue #13, which calibrates on labelled items                                                                                                                                                            |
| Whether Snap is accurate on release notes                                                                                                                           | Carried into issue #13                                                                                                                                                                                                |
| Which secret store each trigger reads                                                                                                                               | Settled, the Actions store: [spike #1](../spikes/1-triggers-secrets-runtime.md#which-secret-store-each-trigger-reads)                                                                                                 |
| Which claims GitHub puts in the token                                                                                                                               | Settled: [spike #1](../spikes/1-triggers-secrets-runtime.md#a-github-oidc-token-on-workflow_run-schedule-workflow_dispatch-and-status-runs)                                                                           |
| Whether Anthropic refuses another workflow file and another repository                                                                                              | Settled, both refused: [spike #3](../spikes/3-messages-tool-loop.md#the-second-repository-is-refused)                                                                                                                 |
| Payload fields for the prefilter and the pull request lookup                                                                                                        | Settled: [spike #1](../spikes/1-triggers-secrets-runtime.md#workflow_run-payloads-for-a-first-run-a-human-re-run-and-a-rebase)                                                                                        |
| Whether the `vp pack` bundle runs as a root `node24` action                                                                                                         | Settled: [spike #1](../spikes/1-triggers-secrets-runtime.md#the-vp-pack-bundle-as-a-root-node24-action)                                                                                                               |
| Whether `issues: write` is needed for comments                                                                                                                      | Settled, not needed: [spike #1](../spikes/1-triggers-secrets-runtime.md#comments-with-pull-requests-write-only)                                                                                                       |
| Whether `check_run` fires                                                                                                                                           | Settled, it fires for other apps' check runs: [spike #1](../spikes/1-triggers-secrets-runtime.md#check_run-from-an-external-check-run)                                                                                |
| Every `schedule` result: its secret store, environment secret, prefilter, and token claims; and whether `check_run` and `status` runs receive an environment secret | Carried into issue #11, which runs the sweep and writes the secrets setup; no scheduled run fired during spike #1, and the environment was tested only on `workflow_run` and `workflow_dispatch`                      |
| Whether the Console accepts a `condition` with `in`                                                                                                                 | Carried into issue #11, whose README gives the rule; spike #3's rule used an exact `event_name` claim instead                                                                                                         |
| `$/`, GitHub's newer self-repository syntax for `uses:`                                                                                                             | Carried into issue #11, for the example workflow                                                                                                                                                                      |
| GitHub's comment size limit                                                                                                                                         | Carried into issue #8                                                                                                                                                                                                 |
| Whether 400 and 401 responses from Messages are billed                                                                                                              | Carried into issue #14; the caps assume they are                                                                                                                                                                      |
| Whether the name `dependency-triage` is free on the Marketplace                                                                                                     | Carried into issue #11, at listing time                                                                                                                                                                               |
| The three `claude -p` flags                                                                                                                                         | No longer relevant, because decision 2 does not use `claude -p`                                                                                                                                                       |
| The `dts.generator: "tsrs"` line from the template                                                                                                                  | Settled: the bundle sets `dts: false`                                                                                                                                                                                 |

## Follow-ups in other repositories

None of these is filed yet. Each is filed in its repository when the owner agrees.

| Repository | Follow-up                                                                                                                                                                                                                                            | When                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Calavera   | Adopt the Action: the workflow, the SubQ key in the Actions store, and a federation rule for Calavera's own `dependency-triage.yml`, with a workflow list naming "Pull request", "CodeQL", and "PR triage".                                          | After the first release (issue #11)    |
| Calavera   | Retire the `dependency-review` plugin in one pull request with an ADR: remove `plugins/dependency-review/`, its marketplace entry, its README section, its marketplace test cases, and `.claude/dependency-notes.md`, and point users to the Action. | After the text-model phase (issue #15) |
| Calavera   | The Knip integration offers no way to ignore project folders, and its `knip.json` ignores `.agents/**` and `.calavera/**`, which Knip reports as unused hints. Here `pnpm knip` reports the spike files and `dist/index.js`.                         | Now                                    |
| pr-triage  | Request timeouts, explicit handling of 402, 413, and 422, rejecting null answers, and `Retry-After` given as an HTTP date.                                                                                                                           | Any time                               |
| pr-triage  | CI for tests, type checks, and a `dist/` freshness check.                                                                                                                                                                                            | Any time                               |
| pr-triage  | A configuration error fails the run with no comment, plus the remaining triage-policy and calibration items.                                                                                                                                         | Any time                               |

The dependency notes file stays dropped. Bringing project notes to the Action is a follow-up in this repository, after the plugin is retired.
