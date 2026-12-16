# Spike #1: triggers, secrets, tokens, and a root `node24` action runtime

Status on 2026-12-15: the runtime question is settled locally as far as a machine without GitHub can settle it. Every trigger, secret, and token question still needs the owner's live run in a scratch repository, and this document marks each of those results as not yet known.

## Answer to the primary review question, as far as local work settles it

**The runtime half holds locally.** `vp pack` (Vite+ 1.2.0) builds `src/main.ts` and `src/core/probe.ts` into one 750-byte ESM file whose only imports are `node:fs`, `node:path`, and `node:url`. That file runs with Node.js 24.24.0 and Node.js 26.15.0 from a folder that holds nothing but `action.yml` and `dist/index.js`. Whether GitHub's runner runs it the same way as `./` and as `<owner>/<repo>@<sha>` is not yet known: owner steps 5 and 13.

**The trigger half is not yet known.** The saved docs predict the design will hold, but each prediction needs a live run:

- `workflow_run` is not on the list of events that Dependabot restrictions apply to, so a `workflow_run` run should read the Actions secret store and honor its own `permissions:` block ([Dependabot on Actions reference][dependabot-on-actions]).
- `check_run` should not fire, because the events reference says it does not trigger workflows when "the check suite's head SHA is associated with GitHub Actions", and every Dependabot pull request head in a repository with CI has Actions runs ([events reference][events]).
- A `workflow_run` run fires once per completed workflow it names ([events reference][events]). The review must therefore read the head commit's check runs and statuses itself and act only when all of them are complete. The probe records what each run sees at that moment.
- A `schedule` run reads its workflow from the default branch only ([events reference][events]), which suits it as the safety-net sweep (the scheduled pass that reviews any pull request the event-driven runs missed).

Two facts already correct the design, because they come from recorded responses rather than predictions:

1. The check-runs `Link` header names the next page as `/repositories/{repository_id}/commits/{sha}/check-runs?per_page=100&page=2`, not as `/repos/{owner}/{repo}/...`. Code must follow the `Link` URL as given instead of rebuilding it.
2. A commit with no statuses has a combined `state` of `pending` and an empty `statuses` array. Code must read `statuses[]` and ignore the combined `state`, or it will wait forever on repositories that never post statuses.

## How to run the live part

Every live result comes from one public scratch repository plus one second public repository for the cross-repository action reference. The owner steps below create both, and none of them spends money.

**Recommendation: use a throwaway public repository, not a branch of `dependency-triage`.** A branch cannot test the triggers this spike is about. `workflow_run`, `status`, `check_run`, and `schedule` start a workflow "only if the workflow file exists on the default branch" ([branch requirement reusable][branch-requirement]), and Dependabot reads `dependabot.yml` from the default branch and opens pull requests against it ([configuring version updates][configure-version-updates]). Testing in `dependency-triage` would mean merging probe workflows, secrets, an environment, and a GitHub App installation into the product repository's `main`. The repository must be public for two further reasons: standard GitHub-hosted runners are free in public repositories ([Actions billing][billing]), and on GitHub Free, environment secrets and deployment branch policies are available only in public repositories ([deployments and environments][environments]).

The second repository only needs a `push` workflow, and `push` runs on any branch, so a branch of `dependency-triage` could serve as the consumer instead. A second throwaway repository keeps the product repository clean, so this document uses one.

## What the scratch repository contains

The owner copies two folders into the scratch repository's root: `spikes/1/runtime-probe/` (the root action and its source) and `spikes/1/scratch-repo/` (the workflows and the Dependabot configuration).

| File | Workflow name | Triggers | What it records |
| --- | --- | --- | --- |
| `.github/workflows/ci-a.yml` | CI A | `pull_request`, `push` to `main` | Which store `PROBE` came from on a Dependabot `pull_request` run (the control). Pins `actions/checkout` to v5.0.0 so Dependabot has an update to propose. |
| `.github/workflows/ci-b.yml` | CI B | `pull_request`, `push` to `main` | Nothing; it sleeps 60 seconds so it finishes after CI A. |
| `.github/workflows/codeql.yml` | CodeQL | `push` to `main`, `pull_request`, hourly `schedule` | Supplies the CodeQL push and scheduled runs for the prefilter criterion. |
| `.github/workflows/probe.yml` | Probe | `workflow_run` (CI A, CI B, CodeQL; `completed`), `status`, `check_run` (`completed`), hourly `schedule`, `workflow_dispatch` | Payload fields, prefilter result, `PROBE` store, default token, checks and statuses on the head commit, comment calls, and the tauri releases call. |
| `.github/workflows/probe-environment.yml` | Probe environment | `workflow_run` (CI A), hourly `schedule`, `workflow_dispatch` | Whether the default-branch-only environment supplies its `PROBE`, with and without `deployment: false`. |
| `.github/workflows/runtime-local.yml` | Runtime local | `push` to `main`, `workflow_dispatch` | Runs the root action as `./`. |
| `.github/dependabot.yml` | none | none | One `github-actions` update for `actions/checkout`. |

The consumer repository holds `spikes/1/consumer-repo/.github/workflows/runtime-remote.yml`, which runs the root action as `<owner>/<repo>@<sha>` after the owner replaces the placeholder.

The Probe workflow names CodeQL as a third `workflow_run` source, beyond the two CI workflows, because the CodeQL criterion needs the probe to see CodeQL's push and scheduled runs. Only the comment jobs are limited to CI A, so each push adds two probe comments rather than six.

The `observe` job in `probe.yml` has no `permissions:` key, and neither does the workflow, so the "GITHUB_TOKEN Permissions" section of its "Set up job" log shows the repository's default. Every other job sets its own `permissions:`. The two comment jobs differ only in `issues: write`, so their status codes answer the permissions question directly.

## Results by criterion

### `check_run` from an external check run

Not run: owner steps 9 and 10. A check run can be created only by a GitHub App: "To create a check run, you must use a GitHub App" (OpenAPI operation `checks/create`, [REST API description][openapi]). `spikes/1/post-check-run.mjs` creates one completed check run as a GitHub App the owner registers, and `probe.yml` listens on `check_run` with `types: [completed]`, the form in the [events reference][events]. The payload field that holds the commit SHA would be `check_run.head_sha` ("The SHA of the commit that is being checked", OpenAPI webhook `check-run-completed`).

The helper is tested against the stub: `node --test spikes/1/post-check-run.test.mjs` passes four tests, covering the success path in three requests, a 404 when the app is not installed (one request, cause kept), a 422 for an unknown SHA, and refusal without inputs. The test also proves that no JWT, installation token, or `Authorization` header reaches the recorded fixtures or the log.

### `status` from a commit status posted by hand

Not run: owner step 9. The payload field that holds the commit SHA is `sha` ("The Commit SHA", OpenAPI webhook `status`), and the probe prints it alongside `state`, `context`, and `branches[].name`. Whether a `status` workflow starts on a Dependabot head is not yet known.

### Which secret store each trigger reads

Not run: owner steps 2, 6, 8, and 12. Each run prints `PROBE store=actions`, `dependabot`, `environment`, or `none (empty value)`, never the value. CI A's `pull_request` run on the Dependabot pull request is the control: it should print `dependabot`, because "Secrets are not available to workflows triggered by Dependabot events" except Dependabot secrets ([using secrets][use-secrets]). The docs predict `actions` for `workflow_run`, `schedule`, and `workflow_dispatch`; the recommended single store will follow from the recorded results.

### A default-branch-only environment

Not run: owner steps 3, 8, and 12. The deployment branch rule "is matched against the `GITHUB_REF` of the workflow run" ([deployments and environments][environments]), and `GITHUB_REF` is the default branch for both `workflow_run` and `schedule` ([events reference][events]). The docs therefore predict that both runs receive the environment secret, which would take precedence over the repository secret of the same name ([secrets reference][secrets-reference]). `probe-environment.yml` tests the plain `environment:` form and the `deployment: false` form, which "use[s] an environment's secrets and variables without creating a deployment object" ([environments for jobs reusable][environment-jobs]) and which actionlint 1.7.12 accepts.

### Comments with `pull-requests: write` only

Not run: owner step 8. The `comment-pull-requests-write` job lists comments, creates one, and updates it, printing each status code and the `x-accepted-github-permissions` header; the `comment-pull-requests-and-issues-write` job repeats the calls with `issues: write`. Both use the endpoints `GET` and `POST /repos/{owner}/{repo}/issues/{issue_number}/comments` and `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}` (OpenAPI operations `issues/list-comments`, `issues/create-comment`, `issues/update-comment`). The shell functions behind these calls pass four stub tests in `spikes/1/probe-functions.test.mjs`, including a refused create, the head-branch lookup used when `pull_requests` is empty, and a call without a token.

### `workflow_run` payloads for a first run, a human re-run, and a rebase

Not run: owner steps 8, 11, and 12. The probe prints `pull_requests`, `actor.login`, `triggering_actor.login`, `head_sha`, `head_branch`, `event`, and `run_attempt` for each run, plus the full payload in a collapsed log group. The `dependabot-gate` job carries the prefilter exactly as the issue states it, so whether that job ran or was skipped is the evidence that the prefilter selected exactly the Dependabot runs.

### The prefilter excludes CodeQL runs on `main`

Not run: owner steps 5 and 12. A CodeQL push to `main` has `head_branch: main` and `event: push`, and a scheduled CodeQL run has `event: schedule`, so the expression should be false for both. The `Prefilter result` step prints the evaluated value, and `dependabot-gate` shows skipped for both.

### The `vp pack` bundle as a root `node24` action

**Met locally for the build and the bare-folder run.** Not run on GitHub: owner steps 5 and 13.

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

The option names and defaults come from the installed tsdown types (`@voidzero-dev/vite-plus-core` 1.2.0, `dist/tsdown/index-types.d.ts`). The scaffold's `exports: true` was dropped because it rewrites `package.json` exports, which an action does not use. The `onlyImport` gate was checked: with `neverBundle: ["typescript"]` and an `import ts from "typescript"`, the build failed with "typescript is imported in index.js but is not included in deps.onlyImport option". Without `neverBundle`, `vp pack` bundled the dev dependency into the file instead, so `onlyImport` guards imports, not bundling; `deps.onlyBundle` is the separate allowlist for bundled packages.

Searching `dist/index.js` for `import`, `from`, `require(`, `import(`, and `createRequire` finds exactly three static imports: `node:fs`, `node:path`, and `node:url`. A clean copy of `spikes/1/runtime-probe/` rebuilt with `vp install` and `vp pack` produces a byte-identical `dist/index.js` (SHA-256 `7b6c5223d6bab99b23ca977c029018549fa5cf8f4b8eb282aac3733d5be3817d`).

| Folder contents | Node.js | Output | stderr |
| --- | --- | --- | --- |
| `action.yml`, `dist/index.js` | 24.24.0 (`vp env exec --node 24`) | probe line, `node_modules next to the action=false` | empty |
| `action.yml`, `dist/index.js` | 26.15.0 | same | empty |
| plus `package.json` without `type` | 24.24.0 | same | `MODULE_TYPELESS_PACKAGE_JSON` warning: the file is reparsed as ESM |
| plus `package.json` with `"type": "module"` | 24.24.0 | same | empty |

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

Not run: owner step 5. The owner's own token can read the endpoint from here, but that token is not the scratch repository's `GITHUB_TOKEN`, so it was not substituted. The probe makes the call three ways: with the `observe` job's default token, with a `permissions: {}` token, and with no token. Each prints the status code and `x-ratelimit-limit`, which tells an installation token apart from an anonymous call.

### zizmor on a `workflow_run` workflow

**Met locally.** zizmor 1.33.1 reports, for both `probe.yml` and `probe-environment.yml` (`spikes/1/recorded/lint/`):

```
error[dangerous-triggers]: use of fundamentally insecure workflow trigger
  workflow_run is almost always used insecurely
```

The finding stays in place. The probe does what the [dangerous-triggers audit][zizmor-audits] warns about only in its trigger: it never checks out or runs pull request code, and every payload value reaches the shell through an environment variable. zizmor's docs give the ignore syntax as "`# zizmor: ignore[rulename]`" ([zizmor usage, v1.33.1][zizmor-usage]); a production workflow would write `workflow_run: # zizmor: ignore[dangerous-triggers]` with its reason. The same syntax was proven to work on `runtime-local.yml`, where `uses: ./ # zizmor: ignore[self-repository]` shows as "1 ignored".

The other findings are expected for the spike. `excessive-permissions` flags the `observe` job and the workflow, which deliberately omit `permissions:` to record the default. The auditor persona adds `secrets-outside-env`, `concurrency-limits`, `undocumented-permissions`, and `anonymous-definition`. zizmor's online audits, run with the owner's token, found nothing for the two pinned action SHAs. The initial `dependabot-cooldown` finding was fixed by setting `cooldown.default-days: 7`. actionlint 1.7.12, which ran shellcheck on every `run:` block, reports no errors.

## Owner steps

Run these from a terminal where `gh` 2.106.1 is signed in to your account. Each step says what it settles. Nothing here spends money: both repositories are public, so standard GitHub-hosted runners are free ([Actions billing][billing]), and REST calls, Dependabot, environments, and GitHub Apps carry no charge. The only cost is about two hours of wall-clock time, mostly waiting for the hourly schedules.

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

3. **Create the default-branch-only environment and its secret.** Body keys from the OpenAPI operations `repos/create-or-update-environment` and `repos/create-deployment-branch-policy`. If the API refuses because the repository is still empty, run step 4 first, then this step, then `gh workflow run probe-environment.yml -R "$OWNER/$SCRATCH"` again.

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

5. **Push everything except `dependabot.yml`.** Settles the `./` runtime run (Runtime local), the CodeQL push exclusion (Probe runs after CodeQL on `main`), and the tauri call. The `.gitignore` keeps `node_modules` out.

   ```bash
   mkdir -p ~/dev/scratch/$SCRATCH && cd ~/dev/scratch/$SCRATCH
   git init -b main
   cp -R "$WT/spikes/1/runtime-probe/." .
   mkdir -p .github && cp -R "$WT/spikes/1/scratch-repo/.github/workflows" .github/
   git add -A && git commit -m "Add spike #1 probe action and workflows"
   git remote add origin "https://github.com/$OWNER/$SCRATCH.git"
   git push -u origin main
   ```

6. **Dispatch both probes by hand.** Settles the `workflow_dispatch` secret store and the environment result for a dispatch.

   ```bash
   gh workflow run probe.yml -R "$OWNER/$SCRATCH"
   gh workflow run probe-environment.yml -R "$OWNER/$SCRATCH"
   ```

7. **Enable Dependabot and wait for its pull request.**

   ```bash
   cp "$WT/spikes/1/scratch-repo/.github/dependabot.yml" .github/
   git add .github/dependabot.yml && git commit -m "Enable Dependabot version updates" && git push
   gh pr list -R "$OWNER/$SCRATCH" --json number,author,headRefName,headRefOid,url
   ```

8. **Let CI A, CI B, and CodeQL finish on the pull request.** Settles the first-run payload, the `workflow_run` secret store, the environment result for `workflow_run`, the comment status codes, and whether CI B was still running when CI A's probe run read the checks. Nothing to type; continue when `gh pr checks <number> -R "$OWNER/$SCRATCH"` shows every check complete.

9. **Post a commit status on the head commit.** Settles whether `status` fires and confirms `sha` as the field. Path from OpenAPI operation `repos/create-commit-status`.

   ```bash
   PR=<number from step 7>
   SHA=$(gh pr view "$PR" -R "$OWNER/$SCRATCH" --json headRefOid --jq .headRefOid)
   gh api -X POST "repos/$OWNER/$SCRATCH/statuses/$SHA" -f state=success -f context=dt-spike/external-status -f description="Posted by hand for spike 1"
   ```

10. **Post an external check run.** Settles whether `check_run` fires. Register a GitHub App under Settings, Developer settings, GitHub Apps: any name, any homepage URL, the webhook's **Active** box cleared, repository permission **Checks: Read and write**, installable on your account only. Copy its client ID, generate a private key (a `.pem` download), and install the app on the scratch repository only. Then, from this worktree:

    ```bash
    cd "$WT"
    GH_APP_CLIENT_ID=<client ID> GH_APP_PRIVATE_KEY_PATH=<path to the .pem> \
    TARGET_REPO="$OWNER/$SCRATCH" TARGET_SHA="$SHA" \
    node spikes/1/post-check-run.mjs
    ```

    The script makes at most three requests, prints them and the cost (none) first, and records each exchange in `spikes/1/recorded/check-run/` without the JWT, the installation token, or any `Authorization` header. It reads the key from a file rather than through Varlock because the key is a one-off download for a throwaway app; delete the `.pem` and the app after the spike.

11. **Re-run CI A as yourself.** Settles the re-run payload (`actor` against `triggering_actor`) and the re-run secret store.

    ```bash
    BRANCH=$(gh pr view "$PR" -R "$OWNER/$SCRATCH" --json headRefName --jq .headRefName)
    RUN=$(gh run list -R "$OWNER/$SCRATCH" --workflow ci-a.yml --branch "$BRANCH" --json databaseId --jq '.[0].databaseId')
    gh run rerun "$RUN" -R "$OWNER/$SCRATCH"
    ```

12. **Make the branch fall behind, then ask Dependabot to rebase.** The empty commit gives the rebase something to do, and its push runs are further exclusion checks. Settles the after-rebase payload.

    ```bash
    cd ~/dev/scratch/$SCRATCH
    git commit --allow-empty -m "Move main ahead of the Dependabot branch" && git push
    gh pr comment "$PR" -R "$OWNER/$SCRATCH" --body "@dependabot rebase"
    ```

    Then wait for at least one scheduled run of each of Probe (minute 17), Probe environment (minute 47), and CodeQL (minute 41). Settles the `schedule` secret store, the environment result for `schedule`, and the scheduled CodeQL exclusion.

13. **Run the action from a second repository.** Settles the `<owner>/<repo>@<sha>` runtime run.

    ```bash
    ACTION_SHA=$(git -C ~/dev/scratch/$SCRATCH rev-parse HEAD)
    mkdir -p ~/dev/scratch/$CONSUMER/.github/workflows && cd ~/dev/scratch/$CONSUMER
    git init -b main
    sed "s#OWNER/SCRATCH_REPO@0000000000000000000000000000000000000000#$OWNER/$SCRATCH@$ACTION_SHA#" \
      "$WT/spikes/1/consumer-repo/.github/workflows/runtime-remote.yml" > .github/workflows/runtime-remote.yml
    git add -A && git commit -m "Use the spike #1 action by SHA"
    gh repo create "$OWNER/$CONSUMER" --public --source . --remote origin --push
    ```

14. **Save every run's log and job list into this worktree.** Each log's "Set up job" section shows the effective `GITHUB_TOKEN` permissions; `--json jobs` shows which jobs ran or were skipped.

    ```bash
    cd "$WT" && mkdir -p spikes/1/recorded/runs
    for repo in "$OWNER/$SCRATCH" "$OWNER/$CONSUMER"; do
      gh run list -R "$repo" --limit 100 --json databaseId,workflowName,event,headBranch,headSha,attempt,url \
        > "spikes/1/recorded/runs/${repo#*/}-runs.json"
      for id in $(gh run list -R "$repo" --limit 100 --json databaseId --jq '.[].databaseId'); do
        gh run view "$id" -R "$repo" --log > "spikes/1/recorded/runs/${repo#*/}-$id.log"
        gh run view "$id" -R "$repo" --json jobs,event,attempt,url > "spikes/1/recorded/runs/${repo#*/}-$id.json"
      done
    done
    ```

15. **Stop the schedules.** `gh workflow disable probe.yml -R "$OWNER/$SCRATCH"`, and the same for `probe-environment.yml` and `codeql.yml`. Delete the GitHub App and the two repositories when the write-up is final.

## Unverified

- Every result marked "not run" above, including all predictions from the docs.
- Whether the API accepts an environment and its secrets on an empty repository (step 3 has a fallback).
- Whether `actions/checkout` v5.0.0 and the codeql-action v4.39.7 SHAs still run on the runner image the owner gets; zizmor's online audits found no known vulnerability or impostor commit for either.
- `$/`, GitHub's newer self-repository syntax, which zizmor suggests instead of `./` ([workflow syntax][workflow-syntax]). The docs show only `$/path/to/action`, so the form for a root action is unknown, and actionlint 1.7.12 rejects `uses: $/`. It is worth testing for the production workflow because it needs no checkout.
- The scaffolded `vite.config.ts` sets `dts.generator: "tsrs"`, which is not one of the installed type's values (`"tsc" | "oxc" | "tsgo"`). Why the build then reports a `tsc` failure is not established.

## Sources

Saved copies live in the scratchpad research folder `raw-gh/`; the links point to the published pages.

- [Events that trigger workflows][events]
- [Workflow syntax][workflow-syntax] and its `GITHUB_TOKEN` permissions reusable
- [Metadata syntax][metadata-syntax] (`runs.using: node24`, `runs.main`)
- [Branch requirement reusable][branch-requirement]
- [Dependabot on Actions reference][dependabot-on-actions]
- [Using secrets][use-secrets] and [secrets reference][secrets-reference]
- [Deployments and environments][environments] and [environments for jobs reusable][environment-jobs]
- [Dependabot options reference][dependabot-options] and [configuring version updates][configure-version-updates]
- [Actions billing][billing]
- [Generating a JWT for a GitHub App][app-jwt]
- [GitHub REST API OpenAPI description][openapi]
- [zizmor usage, v1.33.1][zizmor-usage] and [zizmor audits, v1.33.1][zizmor-audits]
- `vp create --help`, `vp pack --help`, `vp env --help`, and `vp env exec --help` from vp 1.2.0; the installed `vite-plus` 1.2.0 `docs/guide/pack.md`
- `gh` 2.106.1 help for `secret set`, `repo create`, `run rerun`, `run list`, `run view`, `pr comment`, `pr list`, `pr view`, `workflow run`, and `api`
- actions/runner-images `Ubuntu2604-Readme.md` (jq 1.8.1, curl, and GitHub CLI on `ubuntu-latest`)

[events]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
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
[app-jwt]: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
[openapi]: https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json
[zizmor-usage]: https://github.com/zizmorcore/zizmor/blob/v1.33.1/docs/usage.md#with-comments
[zizmor-audits]: https://github.com/zizmorcore/zizmor/blob/v1.33.1/docs/audits.md#dangerous-triggers
