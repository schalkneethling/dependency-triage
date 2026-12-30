# Spike #1: triggers, secrets, tokens, and a root `node24` action runtime

Status on 2026-12-20: the live run in `schalkneethling/dt-spike-1` and `dt-spike-1-consumer` settled every question except the scheduled runs. None of the three hourly schedules fired in the 2 hours and 20 minutes the repositories were watched (six due slots, zero `schedule` runs, with GitHub's status page reporting Actions as operational), so every `schedule` result below is still a prediction from the docs. The saved run logs and job files in `spikes/1/recorded/runs/` have the commit author's email address replaced with `<author-email>`; nothing else in them was changed.

Since the owner's decision on 2026-12-16, the spike also records the GitHub OpenID Connect (OIDC) token each run can request, because the Action now reaches Anthropic through Workload Identity Federation (WIF) with no Anthropic API key anywhere. In WIF, a workflow exchanges a GitHub-signed token for a short-lived Anthropic access token, and an Anthropic federation rule decides which tokens it accepts by matching their claims. The claims this spike records are the input to that rule.

## Answer to the primary review question

**The runtime half holds locally.** `vp pack` (Vite+ 1.11.0) builds `src/main.ts` and `src/core/probe.ts` into one 710-byte ESM file whose only imports are `node:fs`, `node:path`, and `node:url`. That file runs with Node.js 24.24.0 and Node.js 26.15.1 from a folder that holds nothing but `action.yml` and `dist/index.js`, and GitHub's runner ran it with Node.js 24.22.1 both as `./` and as `schalkneethling/dt-spike-1@<sha>` from another repository, with no `node_modules` beside it.

**The trigger half holds on GitHub, except that `schedule` was not observed.** The docs' predictions, with what the live run showed:

- `workflow_run` is not on the list of events that Dependabot restrictions apply to, so a `workflow_run` run should read the Actions secret store and honor its own `permissions:` block ([Dependabot on Actions reference][dependabot-on-actions]). Confirmed: every `workflow_run` run read the Actions store, including the three started by CI A finishing on Dependabot's pull request, and each one commented with `pull-requests: write`.
- `check_run` was predicted not to fire, because the events reference says it does not trigger workflows when "the check suite's head SHA is associated with GitHub Actions", and every Dependabot pull request head in a repository with CI has Actions runs ([events reference][events]). The live run disproved this for check runs from other apps: see [`check_run` from an external check run](#check_run-from-an-external-check-run).
- A `workflow_run` run fires once per completed workflow it names ([events reference][events]). The review must therefore read the head commit's check runs and statuses itself and act only when all of them are complete. The probe records what each run sees at that moment.
- A `schedule` run reads its workflow from the default branch only ([events reference][events]), which suits it as the safety-net sweep (the scheduled pass that reviews any pull request the event-driven runs missed).
- A job that grants `id-token: write` can request an OIDC token ([OIDC reference][oidc]), and a workflow that Dependabot triggers can raise its token's permissions with a `permissions:` key ([troubleshooting Dependabot on Actions][dependabot-troubleshoot]). So the docs predict that `workflow_run`, `schedule`, `workflow_dispatch`, and `status` runs get a token, and that a Dependabot-triggered `pull_request` run may get one too, which the federation rule must then refuse. The recorded claims settle both, and they give the exact values for the rule (see [Federation rule values for `dt-spike-1`](#federation-rule-values-for-dt-spike-1)).

Two facts already correct the design, because they come from recorded responses rather than predictions:

1. The check-runs `Link` header names the next page as `/repositories/{repository_id}/commits/{sha}/check-runs?per_page=100&page=2`, not as `/repos/{owner}/{repo}/...`. Code must follow the `Link` URL as given instead of rebuilding it.
2. A commit with no statuses has a combined `state` of `pending` and an empty `statuses` array. Code must read `statuses[]` and ignore the combined `state`, or it will wait forever on repositories that never post statuses.

## How to run the live part

Every live result comes from one public scratch repository plus one second public repository for the cross-repository action reference. The owner steps below create both, and none of them spends money.

**Recommendation: use a throwaway public repository, not a branch of `dependency-triage`.** A branch cannot test the triggers this spike is about. `workflow_run`, `status`, `check_run`, and `schedule` start a workflow "only if the workflow file exists on the default branch" ([branch requirement reusable][branch-requirement]), and Dependabot reads `dependabot.yml` from the default branch and opens pull requests against it ([configuring version updates][configure-version-updates]). Testing in `dependency-triage` would mean merging probe workflows, secrets, and an environment into the product repository's `main`. The repository must be public for two further reasons: standard GitHub-hosted runners are free in public repositories ([Actions billing][billing]), and on GitHub Free, environment secrets and deployment branch policies are available only in public repositories ([deployments and environments][environments]).

The second repository only needs a `push` workflow, and `push` runs on any branch, so a branch of `dependency-triage` could serve as the consumer instead. A second throwaway repository keeps the product repository clean, so this document uses one.

## What the scratch repository contains

The owner copies two folders and one script into the scratch repository: `spikes/1/runtime-probe/` (the root action and its source) to the root, the contents of `spikes/1/scratch-repo/.github/` (the workflows and the Dependabot configuration) to `.github/`, and `spikes/1/oidc-claims.mjs` to `.github/scripts/oidc-claims.mjs`.

| File                                      | Workflow name     | Triggers                                                                                                                      | What it records                                                                                                                                                                                                                                               |
| ----------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci-a.yml`              | CI A              | `pull_request`, `push` to `main`                                                                                              | Which store `PROBE` came from on a Dependabot `pull_request` run (the control). Its `oidc-claims` job records whether that run can request an OIDC token, and the claims if it can. Pins `actions/checkout` to v5.0.0 so Dependabot has an update to propose. |
| `.github/workflows/ci-b.yml`              | CI B              | `pull_request`, `push` to `main`                                                                                              | Nothing; it sleeps 60 seconds so it finishes after CI A.                                                                                                                                                                                                      |
| `.github/workflows/codeql.yml`            | CodeQL            | `push` to `main`, `pull_request`, hourly `schedule`                                                                           | Supplies the CodeQL push and scheduled runs for the prefilter criterion.                                                                                                                                                                                      |
| `.github/workflows/probe.yml`             | Probe             | `workflow_run` (CI A, CI B, CodeQL; `completed`), `status`, `check_run` (`completed`), hourly `schedule`, `workflow_dispatch` | Payload fields, prefilter result, `PROBE` store, default token, checks and statuses on the head commit, comment calls, the tauri releases call, and (in the `oidc-claims` job) the OIDC token outcome and claims for every trigger.                           |
| `.github/workflows/probe-environment.yml` | Probe environment | `workflow_run` (CI A), hourly `schedule`, `workflow_dispatch`                                                                 | Whether the default-branch-only environment supplies its `PROBE`, with and without `deployment: false`.                                                                                                                                                       |
| `.github/workflows/runtime-local.yml`     | Runtime local     | `push` to `main`, `workflow_dispatch`                                                                                         | Runs the root action as `./`.                                                                                                                                                                                                                                 |
| `.github/dependabot.yml`                  | none              | none                                                                                                                          | One `github-actions` update for `actions/checkout`.                                                                                                                                                                                                           |
| `.github/scripts/oidc-claims.mjs`         | none              | run by both `oidc-claims` jobs                                                                                                | Requests the OIDC token for `https://api.anthropic.com`, prints and saves only its claims, and never the token.                                                                                                                                               |

The consumer repository holds `spikes/1/consumer-repo/.github/workflows/runtime-remote.yml`, which runs the root action as `<owner>/<repo>@<sha>` after the owner replaces the placeholder.

The Probe workflow names CodeQL as a third `workflow_run` source, beyond the two CI workflows, because the CodeQL criterion needs the probe to see CodeQL's push and scheduled runs. Only the comment jobs are limited to CI A, so each push adds two probe comments rather than six.

The `observe` job in `probe.yml` has no `permissions:` key, and neither does the workflow, so the "GITHUB_TOKEN Permissions" section of its "Set up job" log shows the repository's default. Every other job sets its own `permissions:`. The two comment jobs differ only in `issues: write`, so their status codes answer the permissions question directly.

The two `oidc-claims` jobs are separate jobs with `contents: read` and `id-token: write`, so the `observe` job still measures the default token and CI A's `check` job keeps the workflow's `contents: read`. Each checks out the repository only to read the script. In the Probe workflow that is the default branch's last commit on every trigger except `workflow_dispatch`, which checks out the dispatched ref ([events reference][events]), so the Probe never checks out pull request code. CI A's job checks out the same commit CI A's `check` job already does. CI A's job adds one check run to the pull request's head commit, which the Probe's check-run listing will show. Each job uploads its recording as a workflow artifact named `oidc-claims-<workflow>-<event>-attempt-<n>`; uploads use `actions/upload-artifact` v7.0.2, pinned to `cf430e030ddbb5b0abf93d22962f4752f3646cd9` (looked up with `gh api repos/actions/upload-artifact/commits/v7.0.2`), and the Probe's checkout uses `actions/checkout` v7.0.1, pinned to `3d3c42e5aac5ba805825da76410c181273ba90b1`. Dependabot's pull request therefore updates the v5.0.0 pins in `ci-a.yml`, `codeql.yml`, and `runtime-local.yml`, as it did before this change, and leaves `probe.yml` alone.

**CI A's `oidc-claims` job runs pull request code with `id-token: write`. A production workflow must never do this**, because any code in the pull request could request a token for any audience. It is acceptable here for four reasons. The repository is a throwaway scratch repository. Dependabot's pull request changes only action pins and never `oidc-claims.mjs`. Pull requests from forks typically cannot be granted write permissions ([workflow syntax, `permissions` for forked repositories][workflow-syntax]); that this covers `id-token` is an inference, not a documented statement. And no federation rule trusts `ci-a.yml`: the rule for `dt-spike-1` names only `anthropic-probe.yml` on `main`, so a token from CI A cannot be exchanged.

## Results by criterion

### `check_run` from an external check run

**Met on GitHub on 2026-12-20, and the docs' prediction was wrong.** Check runs from four GitHub Apps other than GitHub Actions each started a Probe run on `check_run`, 13 runs in all, and every one was on a commit that also had Actions runs:

| App (`check_suite.app.slug`) | Check run                            | Commits                                                          | Probe runs |
| ---------------------------- | ------------------------------------ | ---------------------------------------------------------------- | ---------- |
| `socket-security`            | Socket Security: Project Report      | `38a14f5`, `dc275b3`, `342c5e5`, `ad7b671`, `1ff656f`, `39e3ed8` | 6          |
| `socket-security`            | Socket Security: Pull Request Alerts | `342c5e5`, `1ff656f`                                             | 2          |
| `coderabbitai`               | CodeRabbit (conclusion `skipped`)    | `342c5e5`, `1ff656f`                                             | 2          |
| `github-advanced-security`   | CodeQL                               | `342c5e5`, `1ff656f`                                             | 2          |
| `dependabot`                 | `.github/dependabot.yml`             | `dc275b3`                                                        | 1          |

`342c5e5` and `1ff656f` are the head of Dependabot's pull request before and after the rebase in step 11. The events reference says `check_run` "does not trigger workflows if the check run's check suite was created by GitHub Actions or if the check suite's head SHA is associated with GitHub Actions" ([events reference][events]). The first half held: no check run from CI A, CI B, or the CodeQL workflow's own jobs started a Probe run. The second half did not hold for these apps, because each commit above had between 3 and 20 Actions runs. So a completed check from an external CI system, which is always a GitHub App, does start a `check_run` workflow on a Dependabot head commit. The trigger design can therefore use `check_run` to notice checks that `workflow_run` never reports; whether to add it is a decision for the setup issue (#4). Each run's payload carries the commit as `check_run.head_sha` and the app as `check_run.app.slug`.

The earlier plan registered a throwaway GitHub App to create one check run, because only an app can create one ("To create a check run, you must use a GitHub App", OpenAPI operation `checks/create`, [REST API description][openapi]). The apps already installed on the owner's account made that step unnecessary, so the owner's decision of 2026-12-20 removed it and its helper script. Step 14 saves these runs' logs with the rest.

### `status` from a commit status posted by hand

**Met on GitHub.** A `success` status with context `dt-spike/external-status`, posted by hand on Dependabot's head commit `342c5e5`, started Probe run 50664882066 on `main`. The payload's `sha` ("The Commit SHA", OpenAPI webhook `status`) was `342c5e54c9a21be5d54459087dc42fd93e80e640`, and `branches[].name` listed `dependabot/github_actions/actions/checkout-7.0.1`, so the review can find the pull request from a `status` event without another call.

### Which secret store each trigger reads

**Met on GitHub, except `schedule`.** Each run prints `PROBE store=actions`, `dependabot`, `environment`, or `none (empty value)`, never the value. The control behaved as the docs say: CI A's `pull_request` runs on Dependabot's pull request read the Dependabot store, because "Secrets are not available to workflows triggered by Dependabot events" except Dependabot secrets ([using secrets][use-secrets]).

| Trigger                                                                                             | Runs | Store read   |
| --------------------------------------------------------------------------------------------------- | ---- | ------------ |
| `pull_request` from Dependabot (CI A: first run, owner's re-run as attempt 2, run after the rebase) | 3    | `dependabot` |
| `workflow_run` (Probe), including the 3 started by those CI A runs                                  | 19   | `actions`    |
| `check_run` (Probe)                                                                                 | 13   | `actions`    |
| `status` (Probe)                                                                                    | 1    | `actions`    |
| `workflow_dispatch` (Probe)                                                                         | 1    | `actions`    |
| `push` to `main` (CI A)                                                                             | 4    | `actions`    |
| `schedule`                                                                                          | 0    | not observed |

The owner's re-run kept the Dependabot store even though `triggering_actor` was the owner, so a human re-run does not move a Dependabot run into the Actions store. Because the review runs only on `workflow_run`, `status`, `check_run`, `schedule`, and `workflow_dispatch`, every trigger it uses read the Actions store, which makes the Actions store the single recommended home for the Action's configuration. The Dependabot store would only matter for a `pull_request` trigger, which the design does not use.

### A default-branch-only environment

**Met on GitHub for `workflow_run` and `workflow_dispatch`; `schedule` not observed.** In all 7 `workflow_run` runs and the 1 `workflow_dispatch` run of Probe environment, both jobs (the plain `environment:` form and the `deployment: false` form) printed `PROBE store=environment`, so the environment limited to `main` released its secret, and it took precedence over the repository secret of the same name. The deployment branch rule "is matched against the `GITHUB_REF` of the workflow run" ([deployments and environments][environments]), and `GITHUB_REF` is the default branch for both `workflow_run` and `schedule` ([events reference][events]). The docs therefore predicted that both `workflow_run` and `schedule` runs receive the environment secret, which would take precedence over the repository secret of the same name ([secrets reference][secrets-reference]). `probe-environment.yml` tests the plain `environment:` form and the `deployment: false` form, which "use[s] an environment's secrets and variables without creating a deployment object" ([environments for jobs reusable][environment-jobs]) and which actionlint 1.7.12 accepts.

### Comments with `pull-requests: write` only

**Met on GitHub.** In the three Probe runs that CI A's completions on Dependabot's pull request started (50664765675, 50665038017, 50665268585), both jobs read the pull request, listed its comments (200), created one (201), and updated it (200). The `x-accepted-github-permissions` header on the create and update calls was `issues=write; pull_requests=write`, which means either permission is enough, so the production Action needs `pull-requests: write` and not `issues: write`.

The `comment-pull-requests-write` job lists comments, creates one, and updates it, printing each status code and the `x-accepted-github-permissions` header; the `comment-pull-requests-and-issues-write` job repeats the calls with `issues: write`. Both use the endpoints `GET` and `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` and `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}` (OpenAPI operations `issues/list-comments`, `issues/create-comment`, `issues/update-comment`). Before it writes, each job reads the pull request (`GET /repos/{owner}/{repo}/pulls/{pull_number}`, OpenAPI operation `pulls/get`) and skips the comment unless `user.login` is `dependabot[bot]` and `head.repo.full_name` is this repository. The `if:` tests only the branch prefix, which any branch can carry, and the lookup by head branch matches by name, so neither establishes that Dependabot opened the pull request. The production Action needs the same check before it writes. The shell functions behind these calls pass six stub tests in `spikes/1/probe-functions.test.mjs`, including a refused create, the head-branch lookup used when `pull_requests` is empty, and a call without a token.

### `workflow_run` payloads for a first run, a human re-run, and a rebase

**Met on GitHub.** The three CI A completions on Dependabot's pull request #1 produced these `workflow_run` payloads:

| Probe run   | Case                       | `run_attempt` | `actor`           | `triggering_actor` | `head_sha` | `pull_requests` |
| ----------- | -------------------------- | ------------- | ----------------- | ------------------ | ---------- | --------------- |
| 50664765675 | First run                  | 1             | `dependabot[bot]` | `dependabot[bot]`  | `342c5e5`  | #1              |
| 50665038017 | Owner's re-run             | 2             | `dependabot[bot]` | `schalkneethling`  | `342c5e5`  | #1              |
| 50665268585 | After `@dependabot rebase` | 1             | `dependabot[bot]` | `dependabot[bot]`  | `1ff656f`  | #1              |

In all three, `event` was `pull_request` and `head_branch` was `dependabot/github_actions/actions/checkout-7.0.1`, and `pull_requests` was filled in, so the head-branch lookup the probe carries as a fallback was not needed. A re-run keeps `actor`, `event`, and `head_branch` and changes only `triggering_actor`. The prefilter tests `head_branch` and `event`, so it still matches re-runs, and any code that identifies Dependabot by actor must test `actor`, not `triggering_actor`.

The probe prints `pull_requests`, `actor.login`, `triggering_actor.login`, `head_sha`, `head_branch`, `event`, and `run_attempt` for each run, plus the full payload in a collapsed log group. The `dependabot-gate` job carries the prefilter exactly as the issue states it, so whether that job ran or was skipped is the evidence that the prefilter selected exactly the Dependabot runs.

### The prefilter excludes CodeQL runs on `main`

**Met on GitHub for pushes; scheduled CodeQL runs not observed.** The `dependabot-gate` job ran in exactly 7 of 34 Probe runs, and those were the 7 that observed a Dependabot `pull_request` run: CI A three times, CI B twice, and CodeQL twice. It was skipped for the 4 CodeQL pushes to `main`, the CI A and CI B pushes, and every `check_run`, `status`, and `workflow_dispatch` run.

A CodeQL push to `main` has `head_branch: main` and `event: push`, and a scheduled CodeQL run has `event: schedule`, so the expression should be false for both. The `Prefilter result` step prints the evaluated value, and `dependabot-gate` shows skipped for both.

### The `vp pack` bundle as a root `node24` action

**Met locally and on GitHub.** Runtime local (run 50664536629 and three later pushes) ran the action as `./` and printed `node=v24.22.1` and `node_modules next to the action=false`. Runtime remote (run 50665190771 in `dt-spike-1-consumer`) downloaded `schalkneethling/dt-spike-1@ad7b671347ae1aca864be3ff3796f20b9fbc8b35`, ran it from `/home/runner/work/_actions/schalkneethling/dt-spike-1/ad7b671…`, and printed the same two lines.

The probe was scaffolded with `vp create vite:library --directory probe-lib --no-interactive --no-agent --no-editor --no-git --no-hooks --package-manager pnpm` (flags from `vp create --help`). Starting from the scaffold, the build needed these `pack` settings, each found by a failed or wrong build first:

```ts
pack: {
  entry: { index: "src/main.ts" }, // required: without src/index.ts, vp pack stops with "No input files"
  fixedExtension: false,           // with "type": "module", emits index.js instead of the default index.mjs
  dts: false,                      // the scaffold's dts block fails: "TypeScript 7.0 is not supported when using tsc"
  target: "node24",                // matches runs.using: node24
  deps: { onlyImport: [] },        // build fails if the bundle would import any package; built-ins stay allowed
},
```

The option names and defaults come from the installed tsdown types. The spike first used Vite+ 1.2.0; it moved to 1.11.0 (`@voidzero-dev/vite-plus-core` 8.4.4000) because versions before 1.5.1 carry a critical remote code execution advisory in the development server, GHSA-p4f5-76q4-ffq7. Every option in `vite.config.ts` is present in the 1.11.0 types (`dist/tsdown/index-Y6ITluTt.d.ts`), and the gate below was re-run with 1.11.0. It moved again to 1.12.0 (`@voidzero-dev/vite-plus-core` 8.4.5000) for five high-severity advisories, the last of them GHSA-wjh6-3hx9-jchm, and the rebuilt `dist/index.js` did not change. The scaffold's `exports: true` was dropped because it rewrites `package.json` exports, which an action does not use. The `onlyImport` gate was checked: with `neverBundle: ["typescript"]` and an `import ts from "typescript"`, the build failed with "typescript is imported in index.js but is not included in deps.onlyImport option". Without `neverBundle`, `vp pack` bundled the dev dependency into the file instead, so `onlyImport` guards imports, not bundling; `deps.onlyBundle` is the separate allowlist for bundled packages.

Searching `dist/index.js` for `import`, `from`, `require(`, `import(`, and `createRequire` finds exactly three static imports: `node:fs`, `node:path`, and `node:url`. A clean copy of `spikes/1/runtime-probe/` rebuilt with `vp install` and `vp pack` produces a byte-identical `dist/index.js` (SHA-256 `50a4bc6dcd2c960abdbc1cca8de12b21881d5e25c1f5baacbfa3914088a7d9d3`).

| Folder contents                             | Node.js                           | Output                                              | stderr                                                              |
| ------------------------------------------- | --------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------- |
| `action.yml`, `dist/index.js`               | 24.24.0 (`vp env exec --node 24`) | probe line, `node_modules next to the action=false` | empty                                                               |
| `action.yml`, `dist/index.js`               | 26.15.0                           | same                                                | empty                                                               |
| plus `package.json` without `type`          | 24.24.0                           | same                                                | `MODULE_TYPELESS_PACKAGE_JSON` warning: the file is reparsed as ESM |
| plus `package.json` with `"type": "module"` | 24.24.0                           | same                                                | empty                                                               |

So the action repository must either have no `package.json` or one with `"type": "module"`. The committed probe has the latter.

### Paging check runs

**Met locally**, recorded with the owner's `gh` CLI token rather than a `GITHUB_TOKEN`, which does not change the response shape. `GET /repos/facebook/react/commits/65d2a639.../check-runs?per_page=100` returned `total_count: 275` and this header (`spikes/1/recorded/rest/check-runs-per-page-100.json`):

```
Link: <https://api.github.com/repositories/10270250/commits/65d2a639.../check-runs?per_page=100&page=2>; rel="next", <...&page=3>; rel="last"
```

The 100 check runs on that page had `status: completed` with `conclusion: success` (98) or `skipped` (2). The OpenAPI schema allows `status` values `queued`, `in_progress`, `completed`, `waiting`, `requested`, `pending` and `conclusion` values `success`, `failure`, `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required`, or null (component `check-run`).

### Combined status with no statuses

**Met locally**, with the owner's `gh` CLI token. `GET /repos/schalkneethling/dependency-triage/commits/c9fcff7a.../status` returned `state: "pending"`, `statuses: []`, `total_count: 0` (`spikes/1/recorded/rest/combined-status-no-statuses.json`). This matches the documented rule that the combined state is "pending if there are no statuses or a context is pending" (OpenAPI operation `repos/get-combined-status-for-ref`).

### `GITHUB_TOKEN` reading tauri releases

**Met on GitHub.** All 34 calls made with a token, the default one or the `permissions: {}` one, returned 200 with `x-ratelimit-limit: 5000`, so an empty-scope `GITHUB_TOKEN` can read another public repository's releases at the installation rate. The 34 calls without a token had `x-ratelimit-limit: 60`, and 5 of them returned 403 with the rate limit spent, because hosted runners share IP addresses. The Action must therefore always send its token, even for public data.

The probe makes the call three ways: with the `observe` job's default token, with a `permissions: {}` token, and with no token. Each prints the status code and `x-ratelimit-limit`, which tells an installation token apart from an anonymous call.

### zizmor on a `workflow_run` workflow

**Met locally.** zizmor 1.33.1 reports, for both `probe.yml` and `probe-environment.yml` (`spikes/1/recorded/lint/`):

```
error[dangerous-triggers]: use of fundamentally insecure workflow trigger
  workflow_run is almost always used insecurely
```

The finding stays in place. The probe does what the [dangerous-triggers audit][zizmor-audits] warns about only in its trigger: it never checks out or runs pull request code, and every payload value reaches the shell through an environment variable. zizmor's docs give the ignore syntax as "`# zizmor: ignore[rulename]`" ([zizmor usage, v1.33.1][zizmor-usage]); a production workflow would write `workflow_run: # zizmor: ignore[dangerous-triggers]` with its reason. The same syntax was proven to work on `runtime-local.yml`, where `uses: ./ # zizmor: ignore[self-repository]` shows as "1 ignored".

The other findings are expected for the spike. `excessive-permissions` flags the `observe` job and the workflow, which deliberately omit `permissions:` to record the default. The auditor persona adds `secrets-outside-env`, `concurrency-limits`, `undocumented-permissions`, and `anonymous-definition`. zizmor's online audits, run with the owner's token, found nothing for the four pinned action SHAs (`actions/checkout` v5.0.0 and v7.0.1, `actions/upload-artifact` v7.0.2, and the CodeQL action). The initial `dependabot-cooldown` finding was fixed by setting `cooldown.default-days: 7`. actionlint 1.7.12, which ran shellcheck on every `run:` block, reports no errors. All three recordings were made again on 2026-12-16 after the `oidc-claims` jobs were added; the only new findings are two `anonymous-definition` notes for those jobs, which have no `name:`, like every other job in these workflows.

### A GitHub OIDC token on `workflow_run`, `schedule`, `workflow_dispatch`, and `status` runs

**Met on GitHub, except `schedule`.** All 40 saved recordings (`spikes/1/recorded/oidc/`) show `outcome: succeeded`, an immutable `sub`, `runner_environment: github-hosted`, and a request host matching `run-actions-<n>-azure-eastus.actions.githubusercontent.com`. `repository_id` and `repository_owner_id` are JSON strings (`"1504708485"` and `"10350960"`), so the rule's `claims` matcher, which compares exact strings, can use them directly.

| Trigger             | Recordings | `event_name`        | `ref`             | `sub` context         | `workflow_ref`                |
| ------------------- | ---------- | ------------------- | ----------------- | --------------------- | ----------------------------- |
| `workflow_run`      | 19         | `workflow_run`      | `refs/heads/main` | `ref:refs/heads/main` | `…/probe.yml@refs/heads/main` |
| `check_run`         | 13         | `check_run`         | `refs/heads/main` | `ref:refs/heads/main` | `…/probe.yml@refs/heads/main` |
| `status`            | 1          | `status`            | `refs/heads/main` | `ref:refs/heads/main` | `…/probe.yml@refs/heads/main` |
| `workflow_dispatch` | 1          | `workflow_dispatch` | `refs/heads/main` | `ref:refs/heads/main` | `…/probe.yml@refs/heads/main` |
| `push` (CI A)       | 4          | `push`              | `refs/heads/main` | `ref:refs/heads/main` | `…/ci-a.yml@refs/heads/main`  |
| `schedule`          | 0          | not observed        |                   |                       |                               |

The full `sub` is `repo:schalkneethling@10350960/dt-spike-1@1504708485:ref:refs/heads/main`. A `check_run` token differs from a `workflow_run` token only in `event_name`, so the rule's `event_name` condition alone decides whether `check_run` runs may exchange a token: if the Action adds `check_run` as a trigger (a decision for #4), the condition must list it. The `actor` claim was `dependabot[bot]` in 15 of the main-branch tokens, so `actor` says nothing about which workflow asked and must not appear in the rule.

The script that makes the request was first **met against the stub**:

The Probe workflow's `oidc-claims` job runs on every Probe trigger with `permissions: contents: read, id-token: write`, and runs `node .github/scripts/oidc-claims.mjs --out oidc-claims.json`. The script makes one request: `GET $ACTIONS_ID_TOKEN_REQUEST_URL&audience=https%3A%2F%2Fapi.anthropic.com` with `Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN`, which is the request both GitHub's [OIDC reference][oidc] and Anthropic's [WIF with GitHub Actions][anthropic-wif-gha] page show. It encodes the audience with `encodeURIComponent`, as GitHub's own toolkit does ([`oidc-utils.ts`][toolkit-oidc]), and reads the JWT (JSON Web Token) from the response's `value` field. It then prints, and writes to `oidc-claims.json`:

1. the outcome (`succeeded`, `refused` with the HTTP status and error text, `not requested` when the two request variables are missing, `request failed`, or `malformed response`), and the request host, which the production Action's host allowlist will need;
2. the `sub` format: `immutable` (`repo:OWNER@OWNER-ID/REPO@REPO-ID:CONTEXT`), `name-based` (`repo:OWNER/REPO:CONTEXT`), or `unrecognized`;
3. the rule inputs (`sub`, `aud`, `ref`, `event_name`, `workflow_ref`, `repository_id`, `repository_owner_id`, `runner_environment`), each with its JSON type, because Anthropic's `claims` matcher compares exact string values and numeric claims need a `condition` instead ([WIF reference][anthropic-wif-reference]);
4. every claim in the payload, so the rest (`iss`, `repository`, `workflow`, `workflow_sha`, `run_id`, `iat`, `exp`, and so on) is recorded too.

The token never reaches the output. The script drops the signature segment without reading it, never writes the token, and does not mask it either: GitHub's toolkit masks the token by writing `::add-mask::<token>` to the step's output, which this script avoids because that line is itself the token in the output stream. Before it prints or writes anything, a guard checks the text for the JWT, its signature, and the request token, and refuses with exit code 2 if any appears. Exit code 1 means no token was obtained; the step logs the exit code and has `continue-on-error: true`, so a refusal is recorded without failing the run or skipping the upload, and a missing recording is explained in the log. Error text from a response or an exception has its whitespace collapsed to single spaces and its leading colons removed before it is printed, because a runner treats a line starting with `::` as a workflow command ([workflow commands][workflow-commands]), which a response body could otherwise use to mask values or stop command processing.

`node --test spikes/1/oidc-claims.test.mjs` passes twelve tests against `spikes/1/stub-server.mjs`, which stands in for GitHub's token endpoint with a fake JWT. They cover the success path (one request, the request URL's own query kept, the audience decoded to `https://api.anthropic.com`), a 403 refusal with its error text, a request that throws, missing request variables with no request made, a 200 response without a token whose body is not printed, a refusal whose text tries to inject workflow commands, a refusal that echoes the request token (exit 2, no recording written), the `sub` formats, the error-text cleaning, and the guard. Every test that prints or records scans the text for the fake token, its signature, and the request token. The guard test and the injection test were each checked by removing the code they protect: each then failed.

What the docs predicted for the claims, before the run; every row except `schedule` matched the recordings:

| Trigger                       | `event_name`        | `ref`             | `sub` context         | `workflow_ref`                                                           |
| ----------------------------- | ------------------- | ----------------- | --------------------- | ------------------------------------------------------------------------ |
| `workflow_run`                | `workflow_run`      | `refs/heads/main` | `ref:refs/heads/main` | `schalkneethling/dt-spike-1/.github/workflows/probe.yml@refs/heads/main` |
| `schedule`                    | `schedule`          | `refs/heads/main` | `ref:refs/heads/main` | same                                                                     |
| `workflow_dispatch` on `main` | `workflow_dispatch` | `refs/heads/main` | `ref:refs/heads/main` | same                                                                     |
| `status`                      | `status`            | `refs/heads/main` | `ref:refs/heads/main` | same                                                                     |

The `ref` column follows from `GITHUB_REF`, which is the default branch for `workflow_run`, `schedule`, and `status`, and the dispatched branch for `workflow_dispatch` ([events reference][events]). The `sub` context is `ref:<ref>` when the job references no environment and the run is not a pull request event ([OIDC reference][oidc]). The `workflow_ref` format comes from GitHub's own example, `octocat/hello-world/.github/workflows/my-workflow.yml@refs/heads/my_branch` ([OIDC reference][oidc]). Because `dt-spike-1` will be created after July 15, 2026, its `sub` should use the immutable format with the owner and repository IDs ([OIDC reference, immutable subject claims][oidc-immutable]). `runner_environment` should be `github-hosted`.

### A GitHub OIDC token on a Dependabot-triggered `pull_request` run

**Met on GitHub: the token is issued.** Both saved recordings from CI A's `pull_request` runs on Dependabot's pull request show `outcome: succeeded`, `event_name: pull_request`, `ref: refs/pull/1/merge`, `sub` context `pull_request` (full `sub`: `repo:schalkneethling@10350960/dt-spike-1@1504708485:pull_request`), `workflow_ref` `schalkneethling/dt-spike-1/.github/workflows/ci-a.yml@refs/pull/1/merge`, and `actor: dependabot[bot]`. There are two recordings for three runs because the artifacts API keeps only the latest attempt's artifact, so the re-run replaced the first run's recording. So the README must say that `pull_request` runs can request a token, and the rule's matchers are necessary, not only defensive.

CI A's `oidc-claims` job runs the same script with the same permissions on every CI A run, so the `pull_request` run that Dependabot's pull request starts records whether the request succeeded, with the error text if it did not. It is a separate job, so the `check` job's secret-store control is unchanged.

The docs predict that the request can succeed. Dependabot-triggered workflows start with a read-only `GITHUB_TOKEN` ([Dependabot on Actions reference][dependabot-on-actions]), but they "can use the `permissions` key in your workflow to increase the access for the token" ([troubleshooting Dependabot on Actions][dependabot-troubleshoot]). If the token is issued, its `sub` context should be `pull_request`, its `ref` `refs/pull/<number>/merge` ([events reference][events]), and its `event_name` `pull_request`. That `event_name` is not `dynamic`: GitHub gives `dynamic` to tokens that Dependabot's own update jobs request, the jobs that compute the updates, not to workflows that its pull requests trigger ([OIDC reference][oidc]).

If such a token is issued, the hardened rule from the setup plan refuses it on four separate matchers: the exact `subject_prefix` (`...:ref:refs/heads/main` against `...:pull_request`), `claims.ref`, `claims.workflow_ref` (which would name `ci-a.yml` at `refs/pull/<number>/merge`), and the `event_name` condition. So the recording does not change the rule; it decides whether the README must say that `pull_request` runs can request a token, which makes those matchers necessary rather than only defensive.

## Federation rule values for `dt-spike-1`

The rule that spike #3's owner steps create trusts only `.github/workflows/anthropic-probe.yml` on `main` in `dt-spike-1`. Two of its values come from this spike's recordings, and the owner pastes them as recorded.

**`subject_prefix` is the recorded `sub` of a `workflow_dispatch` run of the Probe workflow on `main`, copied exactly, with no trailing `*`.** A trailing `*` would turn the exact match into a prefix match ([WIF reference][anthropic-wif-reference]). The `sub` names the repository and the ref but not the workflow file, so the Probe's `sub` is also the `sub` of `anthropic-probe.yml` on `main`, provided that `anthropic-probe.yml`'s job references no environment. An environment would change the context to `environment:<name>` ([OIDC reference][oidc]). The expected shape, with the owner ID read on 2026-12-16 from `GET /repos/schalkneethling/dependency-triage` (`owner.id` 10350960):

```text
repo:schalkneethling@10350960/dt-spike-1@<dt-spike-1 repository ID>:ref:refs/heads/main
```

**`workflow_ref` is the recorded Probe `workflow_ref` with `probe.yml` replaced by `anthropic-probe.yml`.** Expected:

```text
schalkneethling/dt-spike-1/.github/workflows/anthropic-probe.yml@refs/heads/main
```

The recording confirms the format; the file name changes because the rule trusts spike #3's workflow, not the Probe. Everything else in the `match` block comes from the same recording: `repository_id` and `repository_owner_id` exactly as recorded (they must also equal the IDs saved in owner step 13), `ref` `refs/heads/main`, `runner_environment` `github-hosted`, and `audience` `https://api.anthropic.com`. The spike's rule narrows the event condition to `claims.event_name in ["workflow_dispatch"]`.

Read the values from the artifact that owner step 14 downloads, or from the run log:

```bash
cd "$WT"
# From the artifact (step 14 saves every oidc-claims.json under spikes/1/recorded/oidc/):
DISPATCH=$(gh run list -R "$OWNER/$SCRATCH" --workflow probe.yml --event workflow_dispatch --branch main \
  --json databaseId --jq '.[0].databaseId')
jq -r '.outcome, .subject.format, .claims.sub, .claims.workflow_ref, .rule_inputs.repository_id.type' \
  "$(find "spikes/1/recorded/oidc/$SCRATCH-$DISPATCH" -name oidc-claims.json)"
jq -r '.claims.workflow_ref | sub("/probe\\.yml@"; "/anthropic-probe.yml@")' \
  "$(find "spikes/1/recorded/oidc/$SCRATCH-$DISPATCH" -name oidc-claims.json)"

# From the log (step 14 saves it as spikes/1/recorded/runs/<repo>-<run id>-attempt-<n>.log):
grep -E ' (sub|workflow_ref|repository_id|repository_owner_id) = ' "spikes/1/recorded/runs/$SCRATCH-$DISPATCH-attempt-1.log"
```

Before pasting, check four things in that output: the outcome is `succeeded`, the `sub` format is `immutable`, `repository_id` has the type `string` (if it is `number`, the IDs move from `claims` to the `condition`), and the `sub`'s two IDs equal the ones saved in step 13. If any check fails, stop and record it here, because the rule template in the setup ADR (architecture decision record) depends on all four.

## Owner steps

Run these from a terminal where `gh` 2.106.1 is signed in to your account. Each step says what it settles. Nothing here spends money: both repositories are public, so standard GitHub-hosted runners are free ([Actions billing][billing]), and REST calls, OIDC token requests, Dependabot, and environments carry no charge. No step talks to Anthropic; spike #3 does that. The only cost is about two hours of wall-clock time, mostly waiting for the hourly schedules.

Set these once, from the root of the worktree that holds this branch.

```bash
WT=$(git rev-parse --show-toplevel)
OWNER=schalkneethling
SCRATCH=dt-spike-1
CONSUMER=dt-spike-1-consumer
```

1. **Create the scratch repository, without pushing yet.** Settles nothing; the secrets must exist before the first run.

   ```bash
   gh repo create "$OWNER/$SCRATCH" --public --description "Throwaway: dependency-triage spike #1"
   ```

2. **Set the two differently valued secrets.** Flags from `gh secret set --help`.

   ```bash
   gh secret set PROBE --app actions --body actions-store -R "$OWNER/$SCRATCH"
   gh secret set PROBE --app dependabot --body dependabot-store -R "$OWNER/$SCRATCH"
   ```

3. **Create the default-branch-only environment and its secret.** Body keys from the OpenAPI operations `repos/create-or-update-environment` and `repos/create-deployment-branch-policy`. If the API refuses because the repository is still empty, run step 5 first, then this step, then `gh workflow run probe-environment.yml -R "$OWNER/$SCRATCH"`. On 2026-12-20 the API accepted all three calls on the empty repository.

   ```bash
   gh api -X PUT "repos/$OWNER/$SCRATCH/environments/dt-spike-default-branch" --input - <<'JSON'
   {"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
   JSON
   gh api -X POST "repos/$OWNER/$SCRATCH/environments/dt-spike-default-branch/deployment-branch-policies" -f name=main -f type=branch
   gh secret set PROBE --env dt-spike-default-branch --body environment-store -R "$OWNER/$SCRATCH"
   ```

4. **Record the repository's default token setting.** Settles which default the `observe` job inherits.

   ```bash
   gh api "repos/$OWNER/$SCRATCH/actions/permissions/workflow"
   ```

5. **Push everything except `dependabot.yml`.** Settles the `./` runtime run (Runtime local), the CodeQL push exclusion (Probe runs after CodeQL on `main`), the tauri call, and the first OIDC claims for a `workflow_run` run. The `.gitignore` keeps `node_modules` out.

   Pushing workflow files needs the `workflow` scope on the credential git uses, because that scope "grants the ability to add and update" workflow files ([scopes for OAuth apps][oauth-scopes]). `gh auth status` lists the token's scopes. If `workflow` is missing, `gh auth refresh --scopes workflow` adds it, and `gh auth setup-git` makes git use gh's token for pushes (both from their `--help`).

   ```bash
   mkdir -p ~/dev/scratch/$SCRATCH && cd ~/dev/scratch/$SCRATCH
   git init -b main
   cp -R "$WT/spikes/1/runtime-probe/." .
   mkdir -p .github/scripts && cp -R "$WT/spikes/1/scratch-repo/.github/workflows" .github/
   cp "$WT/spikes/1/oidc-claims.mjs" .github/scripts/
   git add -A && git commit -m "Add spike #1 probe action and workflows"
   git remote add origin "https://github.com/$OWNER/$SCRATCH.git"
   git push -u origin main
   ```

6. **Dispatch both probes by hand.** Settles the `workflow_dispatch` secret store, the environment result for a dispatch, and the `workflow_dispatch` OIDC claims, which give the federation rule's `subject_prefix` and `workflow_ref` (see [Federation rule values for `dt-spike-1`](#federation-rule-values-for-dt-spike-1)).

   ```bash
   gh workflow run probe.yml -R "$OWNER/$SCRATCH"
   gh workflow run probe-environment.yml -R "$OWNER/$SCRATCH"
   ```

   A dispatch right after the push can fail because GitHub has not registered the new workflow yet (reported by the reviewer; not documented in the sources read). If it does, wait a minute and run the same command again.

7. **Enable Dependabot, wait for its pull request, and save its number.** `--app dependabot` filters by the GitHub App author, the form `gh pr list --help` gives for Dependabot; `number` is one of its JSON fields. The later steps use `$PR`.

   ```bash
   cd ~/dev/scratch/$SCRATCH
   cp "$WT/spikes/1/scratch-repo/.github/dependabot.yml" .github/
   git add .github/dependabot.yml && git commit -m "Enable Dependabot version updates" && git push
   # Run this once Dependabot's pull request exists; it prints nothing before then.
   PR=$(gh pr list -R "$OWNER/$SCRATCH" --app dependabot --json number --jq '.[0].number')
   echo "PR=$PR"
   gh pr view "$PR" -R "$OWNER/$SCRATCH" --json number,author,headRefName,headRefOid,url
   ```

8. **Let CI A, CI B, and CodeQL finish on the pull request.** Settles the first-run payload, the `workflow_run` secret store, the environment result for `workflow_run`, the comment status codes, whether CI B was still running when CI A's probe run read the checks, the OIDC claims of the `workflow_run` runs, and whether CI A's Dependabot-triggered `pull_request` run could request an OIDC token. Nothing to type; continue when `gh pr checks "$PR" -R "$OWNER/$SCRATCH"` shows every check complete.

9. **Post a commit status on the head commit.** Settles whether `status` fires, confirms `sha` as the field, and records the OIDC claims of a `status` run if it fires. Path from OpenAPI operation `repos/create-commit-status`.

   ```bash
   SHA=$(gh pr view "$PR" -R "$OWNER/$SCRATCH" --json headRefOid --jq .headRefOid)
   gh api -X POST "repos/$OWNER/$SCRATCH/statuses/$SHA" -f state=success -f context=dt-spike/external-status -f description="Posted by hand for spike 1"
   ```

10. **Re-run CI A as yourself.** Settles the re-run payload (`actor` against `triggering_actor`) and the re-run secret store.

    ```bash
    BRANCH=$(gh pr view "$PR" -R "$OWNER/$SCRATCH" --json headRefName --jq .headRefName)
    RUN=$(gh run list -R "$OWNER/$SCRATCH" --workflow ci-a.yml --branch "$BRANCH" --json databaseId --jq '.[0].databaseId')
    gh run rerun "$RUN" -R "$OWNER/$SCRATCH"
    ```

11. **Make the branch fall behind, then ask Dependabot to rebase.** The empty commit gives the rebase something to do, and its push runs are further exclusion checks. Settles the after-rebase payload.

    ```bash
    cd ~/dev/scratch/$SCRATCH
    git commit --allow-empty -m "Move main ahead of the Dependabot branch" && git push
    gh pr comment "$PR" -R "$OWNER/$SCRATCH" --body "@dependabot rebase"
    ```

    Then wait for at least one scheduled run of each of Probe (minute 17), Probe environment (minute 47), and CodeQL (minute 41). Settles the `schedule` secret store, the environment result for `schedule`, the scheduled CodeQL exclusion, and the `schedule` OIDC claims.

12. **Run the action from a second repository.** Settles the `<owner>/<repo>@<sha>` runtime run.

    ```bash
    ACTION_SHA=$(git -C ~/dev/scratch/$SCRATCH rev-parse HEAD)
    mkdir -p ~/dev/scratch/$CONSUMER/.github/workflows && cd ~/dev/scratch/$CONSUMER
    git init -b main
    sed "s#OWNER/SCRATCH_REPO@0000000000000000000000000000000000000000#$OWNER/$SCRATCH@$ACTION_SHA#" \
      "$WT/spikes/1/consumer-repo/.github/workflows/runtime-remote.yml" > .github/workflows/runtime-remote.yml
    git add -A && git commit -m "Use the spike #1 action by SHA"
    gh repo create "$OWNER/$CONSUMER" --public --source . --remote origin --push
    ```

13. **Read and save the repositories' numeric IDs and the owner ID.** The federation rule matches `repository_id` and `repository_owner_id`, and the immutable `sub` embeds both, so the recorded claims must equal these values. Unlike names, these IDs survive renames. The field names `id` and `owner.id` come from the OpenAPI schemas `full-repository` and `simple-user` ([REST API description][openapi]) and were confirmed on 2026-12-16 with a real `GET /repos/schalkneethling/dependency-triage`, which returned `id` 1498321365 and `owner.id` 10350960. `created_at` shows whether the repository is new enough for the immutable `sub` format (after July 15, 2026).

    ```bash
    cd "$WT" && mkdir -p spikes/1/recorded/ids
    for repo in "$SCRATCH" "$CONSUMER"; do
      gh api "repos/$OWNER/$repo" --jq '{full_name, id, owner_login: .owner.login, owner_id: .owner.id, created_at}' \
        > "spikes/1/recorded/ids/$repo.json"
    done
    cat spikes/1/recorded/ids/*.json
    ```

14. **Save every run's log, job list, and OIDC recording into this worktree.** Each log's "Set up job" section shows the effective `GITHUB_TOKEN` permissions, `--json jobs` shows which jobs ran or were skipped, and each `oidc-claims-*` artifact holds one run's `oidc-claims.json`. Flags from `gh run download --help`; a run without such an artifact prints a note instead of stopping the loop. On 2026-12-20 a re-run run listed only its latest attempt's `oidc-claims-*` artifact, so an earlier attempt's claims survive only in that attempt's log, which the script prints.

    ```bash
    cd "$WT" && mkdir -p spikes/1/recorded/runs spikes/1/recorded/oidc
    for repo in "$OWNER/$SCRATCH" "$OWNER/$CONSUMER"; do
      gh run list -R "$repo" --limit 100 --json databaseId,workflowName,event,headBranch,headSha,attempt,url \
        > "spikes/1/recorded/runs/${repo#*/}-runs.json"
      for id in $(gh run list -R "$repo" --limit 100 --json databaseId --jq '.[].databaseId'); do
        # Without --attempt, gh shows only the latest attempt, so step 10's re-run would hide
        # the first attempt of CI A. Save every attempt under its own name.
        attempts=$(gh run view "$id" -R "$repo" --json attempt --jq .attempt)
        for attempt in $(seq 1 "$attempts"); do
          gh run view "$id" -R "$repo" --attempt "$attempt" --log > "spikes/1/recorded/runs/${repo#*/}-$id-attempt-$attempt.log"
          gh run view "$id" -R "$repo" --attempt "$attempt" --json jobs,event,attempt,url \
            > "spikes/1/recorded/runs/${repo#*/}-$id-attempt-$attempt.json"
        done
        gh run download "$id" -R "$repo" -p 'oidc-claims-*' -D "spikes/1/recorded/oidc/${repo#*/}-$id" \
          || echo "run $id: no oidc-claims artifact"
      done
    done
    ```

    Then check that no token reached a recording. The search has two parts. A whole JWT starts with `eyJ`, because its first segment is base64url-encoded JSON beginning `{"`. A signature on its own has no fixed prefix, so the second pattern looks for any unbroken base64url run of 200 or more characters: an RS256 signature made with a 2048-bit key is 342 characters, while commit SHAs and IDs are far shorter. This is a heuristic, not proof, because GitHub's signing key size is not stated in the sources read. It should list nothing; inspect any file it lists before committing it:

    ```bash
    grep -rlE 'eyJ|[A-Za-z0-9_-]{200,}' spikes/1/recorded/runs spikes/1/recorded/oidc || echo "no token-like text found"
    ```

15. **Stop the schedules, but keep both repositories.** Spike #3 runs its workflows in `dt-spike-1` and `dt-spike-1-consumer`, so delete the repositories only when spike #3's owner steps say so.

    ```bash
    gh workflow disable probe.yml -R "$OWNER/$SCRATCH"
    gh workflow disable probe-environment.yml -R "$OWNER/$SCRATCH"
    gh workflow disable codeql.yml -R "$OWNER/$SCRATCH"
    ```

16. **Hand-off to spike #3.** This is the last spike #1 step. Spike #3's workflow files and its probe live on branch `issue-3-spike-messages-tool-loop`, in `spikes/3/scratch-workflows/` (for `dt-spike-1`) and `spikes/3/consumer-workflows/` (for `dt-spike-1-consumer`). Its write-up, `docs/spikes/3-messages-tool-loop.md` on that branch, copies them into the two repositories in its owner steps 2 and 3, so they are not repeated here. Keep `$SCRATCH`, `$CONSUMER` and the IDs from step 13.

    Spike #3's owner steps continue from here.

## Unverified

- Every `schedule` result: which store a scheduled run reads, whether it gets the environment secret, whether the prefilter skips a scheduled CodeQL run, and its OIDC claims. None of the three hourly schedules fired between 18:54 and 21:14 UTC on 2026-12-20. GitHub warns that "the `schedule` event can be delayed during periods of high loads" and that queued jobs may be dropped ([events reference][events]).
- `$/`, GitHub's newer self-repository syntax, which zizmor suggests instead of `./` ([workflow syntax][workflow-syntax]). The docs show only `$/path/to/action`, so the form for a root action is unknown, and actionlint 1.7.12 rejects `uses: $/`. It is worth testing for the production workflow because it needs no checkout.
- The scaffolded `vite.config.ts` sets `dts.generator: "tsrs"`, which is not one of the Vite+ 1.2.0 type's values (`"tsc" | "oxc" | "tsgo"`). The 1.11.0 type accepts it (`"tsc" | "oxc" | "tsgo" | "tsrs"`), which confirms the owner's explanation of 2026-12-16 that the scaffold came from a newer Vite+ than the one installed. The probe was rebuilt with 1.11.0 but still with `dts: false`, so a `tsrs` build itself was not run; the Action keeps `dts: false` because it ships no type declarations, so the setup issue (#4) settles the rest.

## Sources

Each link points to the published page, read on 2026-12-15 or 2026-12-16.

- [Events that trigger workflows][events]
- [OpenID Connect reference][oidc], including [immutable subject claims][oidc-immutable], and the reusable `data/reusables/actions/workflow-ref-description.md`
- Anthropic: [Use WIF with GitHub Actions][anthropic-wif-gha] and the [WIF reference][anthropic-wif-reference]
- [`actions/toolkit` `packages/core/src/oidc-utils.ts`][toolkit-oidc]
- [Workflow commands][workflow-commands] and [scopes for OAuth apps][oauth-scopes]
- [Troubleshooting Dependabot on GitHub Actions][dependabot-troubleshoot]
- `actions/upload-artifact` v7.0.2 and `actions/checkout` v7.0.1 `action.yml`, read at the pinned SHAs
- [Workflow syntax][workflow-syntax] and its `GITHUB_TOKEN` permissions reusable
- [Metadata syntax][metadata-syntax] (`runs.using: node24`, `runs.main`)
- [Branch requirement reusable][branch-requirement]
- [Dependabot on Actions reference][dependabot-on-actions]
- [Using secrets][use-secrets] and [secrets reference][secrets-reference]
- [Deployments and environments][environments] and [environments for jobs reusable][environment-jobs]
- [Dependabot options reference][dependabot-options] and [configuring version updates][configure-version-updates]
- [Actions billing][billing]
- [GitHub REST API OpenAPI description][openapi]
- [zizmor usage, v1.33.1][zizmor-usage] and [zizmor audits, v1.33.1][zizmor-audits]
- `vp create --help`, `vp pack --help`, `vp env --help`, and `vp env exec --help` from vp 1.2.0; the installed `vite-plus` 1.2.0 `docs/guide/pack.md`; the installed `vite-plus` 1.11.0 tsdown types; GitHub advisory GHSA-p4f5-76q4-ffq7 (`gh api /advisories/GHSA-p4f5-76q4-ffq7`)
- `gh` 2.106.1 help for `secret set`, `repo create`, `run rerun`, `run list`, `run view`, `run download`, `pr list` (`--app`), `auth status`, `auth refresh`, `auth setup-git`, `pr comment`, `pr list`, `pr view`, `workflow run`, and `api`
- actions/runner-images `Ubuntu2604-Readme.md` (jq 1.8.1, curl, GitHub CLI, and Node.js 24.22.3 on `ubuntu-latest`)

[events]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
[oidc]: https://docs.github.com/en/actions/reference/security/oidc
[oidc-immutable]: https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims
[anthropic-wif-gha]: https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions
[anthropic-wif-reference]: https://platform.claude.com/docs/en/manage-claude/wif-reference
[toolkit-oidc]: https://github.com/actions/toolkit/blob/main/packages/core/src/oidc-utils.ts
[dependabot-troubleshoot]: https://docs.github.com/en/code-security/reference/supply-chain-security/troubleshoot-dependabot/dependabot-on-actions
[oauth-scopes]: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
[workflow-commands]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands
[workflow-syntax]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax
[metadata-syntax]: https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax
[branch-requirement]: https://github.com/github/docs/blob/main/data/reusables/actions/branch-requirement.md
[dependabot-on-actions]: https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-on-actions
[use-secrets]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets
[secrets-reference]: https://docs.github.com/en/actions/reference/security/secrets
[environments]: https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments
[environment-jobs]: https://github.com/github/docs/blob/main/data/reusables/actions/jobs/section-using-environments-for-jobs.md
[dependabot-options]: https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference
[configure-version-updates]: https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/configure-version-updates
[billing]: https://docs.github.com/en/billing/concepts/product-billing/github-actions
[openapi]: https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json
[zizmor-usage]: https://github.com/zizmorcore/zizmor/blob/v1.33.1/docs/usage.md#with-comments
[zizmor-audits]: https://github.com/zizmorcore/zizmor/blob/v1.33.1/docs/audits.md#dangerous-triggers
