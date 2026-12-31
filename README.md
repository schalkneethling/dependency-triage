# dependency-triage

A GitHub Action that helps you decide whether to merge a Dependabot update. When you ask for it, or once every check on the pull request has finished, it reviews the update and posts one short comment that answers one question: is this update worth a closer look? That can be because something has to change before you merge, because a new feature would improve your code, or because you can remove a workaround. When the answer is yes, the comment has a prompt that you can give to another agent. The release notes behind the answer are in the job summary of the run.

The Action is not released yet, so nobody has followed this guide from start to end. It describes the first release, `v0.1.0`. So far, the Action has reviewed nine real pull requests in three repositories, each time started by a person. [How these steps were checked](#how-these-steps-were-checked) says which steps have been run.

## Setup

You need:

- A repository on github.com that Dependabot updates, and admin access to it.
- The [GitHub CLI](https://cli.github.com/). Run the commands in a clone of that repository.
- A SubQ account.
- The admin role in an Anthropic organization, because the setup creates a service account and a federation rule.

### Bring your own credentials

The Action uses two services: SubQ decides which release notes matter, and Anthropic investigates those. You connect your own accounts for each repository, you pay for your own use, and the limits of the Action count for each repository on its own. The Action contains no key and no Anthropic ID, and it sends nothing through a server of ours.

Without the credentials, the Action still posts the sections that need no model: the checks, the updates, where you use each package, and the workarounds.

### Step 1: Store a SubQ key

The Action asks SubQ with each request not to store its text (`store: false`). SubQ can still keep content that it flags for a violation of its terms, or when the law requires it ([data retention](https://docs.subq.ai/using-the-api/data-retention/)). Zero data retention gives you the same for everything that your organization sends, whoever sends it: an organization owner selects **Enable ZDR** on SubQ's [Settings page](https://console.subq.ai/settings), and the organization needs a payment method. [Data that leaves the repository](#data-that-leaves-the-repository) lists what is sent.

[Create a key](https://console.subq.ai/api-keys), and store it as an Actions secret. The command asks for the value, so the key does not end up in the history of your shell:

```bash
gh secret set SUBQ_API_KEY
```

A Dependabot secret is not needed. Each event that starts this workflow reads the Actions secrets, also when Dependabot caused the event. We saw this for every event except `schedule`, for which it follows from GitHub's docs. A comment starts the same manual run as the **Actions** tab does.

Everyone who can push a branch to your repository can write a workflow that reads this secret. An [environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) that only the default branch can use prevents that, but the example does not use one, because we have not tested it with every event. If you add an `environment` to the job, GitHub signs a subject that ends in `environment:` and its name instead of `ref:refs/heads/main`, so change `subject_prefix` in step 2 too.

### Step 2: Let one workflow use your Anthropic organization

There is no Anthropic key to store. GitHub signs a token that says which repository, branch, and workflow file is running, and Anthropic exchanges it for an access token that lives for about 10 minutes. A federation rule in your Anthropic organization says which GitHub tokens it accepts. This is called [Workload Identity Federation](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions).

1. Create a [workspace](https://platform.claude.com/docs/en/manage-claude/workspaces) that only this Action uses, and give it a spend limit.

2. Read the values that the rule needs:

   ```bash
   gh api 'repos/{owner}/{repo}' --jq '{repository_id: .id, repository_owner_id: .owner.id, repository: .full_name, default_branch}'
   ```

   ```bash
   gh api 'repos/{owner}/{repo}/actions/oidc/customization/sub'
   ```

   The rule needs both IDs as text, so put them in quotes. The second answer contains `sub_claim_prefix`, the start of the subject that GitHub signs. It is `repo:octo-org@123456/octo-repo@456789` for a repository that was created, renamed, or transferred after July 15, 2026, and `repo:octo-org/octo-repo` for an older one ([immutable subject claims](https://docs.github.com/en/actions/reference/security/oidc)). When `use_default` is `false`, your repository has its own subject format, and you must take the subject from a real token.

3. Open the [Workload identity](https://platform.claude.com/keys/workload-identity) page of the Claude Console, select **Connect workload**, and choose **GitHub Actions**. The wizard registers GitHub as the issuer, creates a service account, and creates the rule. Give the rule these values, and check on the page of the workspace that the service account is a member of it, because it can act only there. The form calls `subject_prefix` **Subject pattern**, and **Add claim** adds a line under `claims`. It also has a field for a `condition`, which only a rule for several repositories needs. The example is for the repository `octo-org/octo-repo` with the default branch `main`:

   ```json
   {
     "name": "dependency-triage",
     "issuer_id": "fdis_...",
     "match": {
       "subject_prefix": "repo:octo-org@123456/octo-repo@456789:ref:refs/heads/main",
       "audience": "https://api.anthropic.com",
       "claims": {
         "repository_id": "456789",
         "repository_owner": "octo-org",
         "repository_owner_id": "123456",
         "workflow_ref": "octo-org/octo-repo/.github/workflows/dependency-triage.yml@refs/heads/main",
         "ref": "refs/heads/main",
         "runner_environment": "github-hosted",
         "event_name": "workflow_dispatch"
       }
     },
     "target": { "type": "service_account", "service_account_id": "svac_..." },
     "workspace_id": "wrkspc_...",
     "oauth_scope": "workspace:inference",
     "token_lifetime_seconds": 600
   }
   ```

   Keep every field, because each one closes a gap. `subject_prefix` is `sub_claim_prefix` followed by `:ref:refs/heads/` and your default branch. Do not end it with `*`, which would accept every subject that starts the same way. `event_name` stands for a manual run, which is also how a comment starts a review. The Console did not save our rule without this claim. It offers fixed lifetimes, so choose 10 minutes.

4. Store the four IDs as repository variables. They are not secrets, and [Can someone else use my Anthropic credentials?](#can-someone-else-use-my-anthropic-credentials) explains why.

   ```bash
   gh variable set ANTHROPIC_FEDERATION_RULE_ID --body "fdrl_..."
   ```

   ```bash
   gh variable set ANTHROPIC_ORGANIZATION_ID --body "your organization ID"
   ```

   ```bash
   gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body "svac_..."
   ```

   ```bash
   gh variable set ANTHROPIC_WORKSPACE_ID --body "wrkspc_..."
   ```

#### One rule for several repositories

The four IDs belong to your Anthropic organization and not to a repository, so several repositories can use the same ones. To avoid a rule for each repository, create this rule instead. It is for repositories of the same owner whose default branch is `main`. **Never add a repository with another default branch**: anyone who can push to it could create a branch named `main` with their own workflow, and use your Anthropic organization from there.

```json
{
  "name": "dependency-triage",
  "issuer_id": "fdis_...",
  "match": {
    "subject_prefix": "repo:octo-org*",
    "audience": "https://api.anthropic.com",
    "claims": {
      "repository_owner": "octo-org",
      "repository_owner_id": "123456",
      "ref": "refs/heads/main",
      "runner_environment": "github-hosted",
      "event_name": "workflow_dispatch"
    },
    "condition": "claims.repository_id in [\"456789\", \"567890\"] && claims.workflow_ref.endsWith(\"/.github/workflows/dependency-triage.yml@refs/heads/main\")"
  },
  "target": { "type": "service_account", "service_account_id": "svac_..." },
  "workspace_id": "wrkspc_...",
  "oauth_scope": "workspace:inference",
  "token_lifetime_seconds": 600
}
```

To add a repository, check that its default branch is `main`, add its `repository_id` to the list in the condition, and store the secret and the four variables in that repository. To stop trusting one, remove its ID from the list.

The `*` is needed here, because the subject contains the name of the repository. It also accepts the subject of an owner whose name starts with `octo-org`, so the owner's ID and the list of repositories are what keep others out. Never leave out either of them.

One rule is less work, but a mistake in it affects every repository on the list, and all of them share one spend limit. We have not run this rule yet.

### Step 3: Add the workflow

1. Copy [examples/on-request.yml](examples/on-request.yml) to `.github/workflows/dependency-triage.yml`. The federation rule names this path, so another file name is refused.
2. Use the action by the full commit SHA of a release, with the version in a comment, as the example does. A tag can be moved to other code, and a commit cannot.
3. Merge the file into your default branch. GitHub reads these events only from there.

The job that reviews has these permissions, and needs no others:

| Permission             | Why                                                                   |
| ---------------------- | --------------------------------------------------------------------- |
| `contents: read`       | Check out the default branch                                          |
| `pull-requests: write` | Read the pull request, and write the comment                          |
| `actions: read`        | See whether a workflow still runs, and read the logs of failed jobs   |
| `checks: read`         | Read the results of checks                                            |
| `statuses: read`       | Read the results that other services report as commit statuses        |
| `id-token: write`      | Ask GitHub for the signed token. It gives no access to the repository |

A second job reacts to comments. It can start workflows and react to a comment, and it reads no key.

### Step 4: Ask for a review

Write this comment on an open pull request from Dependabot:

```text
dependency-triage review
```

The command must be at the start of the comment. Only people with write access to the repository can use it, because a review can cost you money. An 👀 reaction shows that the run was started. When there is no new report, for example because neither the commit nor the checks have changed since the last review, a [reply](#the-comment) on the pull request gives the reason.

You can also open the **Actions** tab, select **Dependency triage**, and run the workflow with the number of the pull request. The answer appears as a comment on that pull request, and the job summary has the full report.

Every comment on an issue or a pull request creates a run in the **Actions** tab. Without the command, both of its jobs are skipped. When Anthropic refuses the token, its [authentication history](https://platform.claude.com/keys/workload-identity?tab=history) shows why.

### Step 5: Review without being asked (optional)

The Action can also review each pull request by itself once its checks have finished. We have not run this with the Anthropic Console yet, so start with reviews on request.

1. Copy [examples/dependency-triage.yml](examples/dependency-triage.yml) over the workflow file, and use the same commit SHA of the Action as in step 3, because the example has only zeros there. The automatic workflow does not have the comment command.
2. Under `workflow_run`, replace the three names with the `name` of every workflow that runs on your pull requests. GitHub sends no event for a workflow that you leave out. The schedule covers a name that you forget, but later. CodeQL's default setup has no workflow file, so leave it out: its result arrives as a `check_run` event.
3. In the federation rule, replace the claim `event_name` with the condition `claims.event_name in ["workflow_run", "check_run", "schedule", "workflow_dispatch", "status"]`. When the rule already has a condition, connect the two with `&&`. This is the part that the Console refused when we created a rule, and we do not know yet whether it accepts the change afterward.

### How these steps were checked

| Step                                          | Checked against                                                                                                                                                                               | Run                                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Create a SubQ key                             | [SubQ: quickstart](https://docs.subq.ai/)                                                                                                                                                     | Yes                                                                                                                                       |
| Turn on zero data retention                   | [SubQ: data retention](https://docs.subq.ai/using-the-api/data-retention/)                                                                                                                    | **Not run**                                                                                                                               |
| Store the secret                              | [`gh secret set`](https://cli.github.com/manual/gh_secret_set)                                                                                                                                | Yes, with a test value that was passed as an option                                                                                       |
| Create a workspace, and give it a spend limit | [Anthropic: workspaces](https://platform.claude.com/docs/en/manage-claude/workspaces)                                                                                                         | The workspace, yes. The spend limit, **not run**                                                                                          |
| Read the values of the rule                   | [`gh api`](https://cli.github.com/manual/gh_api), [REST API: OIDC](https://docs.github.com/en/rest/actions/oidc)                                                                              | Yes, for a new and an old repository                                                                                                      |
| Create the rule in the wizard                 | [Anthropic: GitHub Actions](https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions), [WIF reference](https://platform.claude.com/docs/en/manage-claude/wif-reference) | Yes, for one repository. **Not run** for several, or with more than one event                                                             |
| Store the variables                           | [`gh variable set`](https://cli.github.com/manual/gh_variable_set)                                                                                                                            | Yes                                                                                                                                       |
| Add the workflow, and run it by hand          | [Workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)                                                                                         | Yes, with a commit of the main branch, because the Action has no release yet. **Not run** with the comment command                        |
| Review on an event                            | [Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)                                                             | The events themselves, yes, except `schedule`: GitHub started no scheduled run during the test. **Not run** with this workflow and Claude |

## What starts a review

The Action reviews a pull request once every check and every workflow run on its newest commit has finished. Each event only makes it look, and the Action itself reads the checks and the runs and decides. This section is about the [automatic workflow](#step-5-review-without-being-asked-optional). A review on request does not wait for the checks. When there is no new report, a [reply](#the-comment) gives the reason. When a person or a fork opened the pull request, it writes nothing, as the last row says.

| Case                                                      | What happens                                                                                                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two workflows run on the pull request                     | Each one starts a run when it finishes. The first finds a check that is still running and stops. The last one posts the review.                                                          |
| A new commit is pushed                                    | When its checks start, the comment is marked as outdated. When they have finished, it is written again.                                                                                  |
| A failed job is run again                                 | The comment is written again when the result changed. It is not marked as outdated in the meantime, because the commit is the same.                                                      |
| A check from outside GitHub Actions finishes              | `check_run` starts a run for a check of a GitHub App, and `status` for a commit status.                                                                                                  |
| A check from outside GitHub Actions never finishes        | The Action waits, and so does every scheduled run. Run the workflow by hand with the number of the pull request: a manual run does not wait, and the report says which check is running. |
| A workflow that `workflow_run` does not name ends last    | No event arrives. The next scheduled run posts the review.                                                                                                                               |
| Nothing changed since the last review                     | Nothing is written.                                                                                                                                                                      |
| A person opened the pull request, or it comes from a fork | Nothing is reviewed.                                                                                                                                                                     |

A check from outside GitHub Actions cannot be waited for before it exists. When one starts late, name it in [`requiredChecks`](#configuration).

GitHub can delay or drop scheduled runs, and it turns them off in a public repository after 60 days without activity ([schedule](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)). The manual run always works.

## Cost

You pay SubQ and Anthropic for what the reviews use, and a review in which nothing needs a closer look and no check failed does not use Anthropic.

SubQ costs very little: we measured about 600 input tokens for each release note, and the regular price of [Snap](https://docs.subq.ai/using-the-api/models/) is $0.04 for a million, so a review of 300 release notes costs less than one cent. The Action sends at most [`maxItems`](#configuration) release notes in one review, and uses a model in at most [`maxModelReviews`](#configuration) reviews of one pull request.

Claude costs more. It compares at most 8 release notes in one conversation, so an update with more release notes that need a closer look has more conversations. In eight reviews of real pull requests, SubQ and Claude together used between 16,000 and 221,000 input tokens. At [Anthropic's prices](https://platform.claude.com/docs/en/about-claude/pricing) of December 2026, the largest one cost less than $0.70, even if Sonnet 5.5 had done all of the work. Haiku 5.5 costs a twentieth of that. Since those reviews, fewer release notes go to Sonnet, and each request reads the earlier part of its conversation from a cache. We have not measured what that saves. The hidden data block of each comment has the tokens of each model. The [limits](#configuration) keep one review below about $1.30, even when Sonnet does all of the work.

GitHub Actions is free for public repositories. In a private repository, each job that starts on a runner costs minutes, rounded up to a whole one ([Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [rounding](https://docs.github.com/en/billing/reference/actions-runner-pricing)):

- **The schedule costs the most.** A run every 30 minutes is about 1,460 runs a month, so at least 1,460 minutes, also when no pull request is open. Use a longer interval in a private repository, such as `cron: "7 6 * * *"` for once a day.
- **Every event on a Dependabot branch starts a job.** Each workflow that you name starts two, one when it is requested and one when it has finished. Each finished check of another app and each finished commit status starts one.
- **Events on other branches cost nothing.** The run appears in the list, but the filter in the workflow skips its job before a runner starts. One case gets through: a commit status on a commit of the default branch that a Dependabot branch contains. That job starts, and the Action stops at once.

## Data that leaves the repository

GitHub's own API receives the comment. When you connect the two services, they receive:

- **SubQ:** the names of the updated packages, each release note (at most 2,000 characters) with the heading above it, the names that your code imports from a package, whether you configure it or run it in a package script, a workflow, or a shell script, and the descriptions in your [workaround markers](#workaround-markers). It does not receive the names of your files.
- **Anthropic:** for each package that needs a closer look, those release notes (at most 4,000 characters each) and what SubQ gets about the package, also the names of the files that have to do with it, the names of the package scripts that run it, the names of the checks, whether they passed, and [the commands that they run](#what-claude-says-about-them), the parts of those files that Claude asks to read, the names of up to 20 other files that contain a text that Claude searches for, and of files and folders that were not searched (also of a file such as `.env`, but never its content), and all release notes of a version when it asks for them. When a check failed, also the names and versions of the updates, the names of the failed checks, and the lines that the report quotes from their logs, also when the report has no room left to show them.

### Keep secrets out of your files

A token or password does not belong in a file that you commit, also in a private repository. Everyone who can read the repository can read it, and it stays in the Git history after you delete it. This Action adds one more reader: Claude can read the configuration of an updated tool, so a token in the `vars` of `wrangler.toml` can reach Anthropic. The Action [leaves out some files](#what-claude-can-do-and-its-limits) that often hold a secret, but that is only a safety net.

Commit the name of a secret or a reference to it, and keep its value somewhere else:

| Where you need the secret  | Where its value belongs                                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In a GitHub workflow       | [GitHub Actions secrets](https://docs.github.com/en/actions/concepts/security/secrets). With an [environment secret](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments), only a job that uses that environment can read it. |
| In the deployed app        | The secret store of your host. For a Cloudflare Worker, that is [`wrangler secret put`](https://developers.cloudflare.com/workers/configuration/secrets/), and not `vars`.                                                                                                       |
| On your computer, or in CI | A password manager. [Varlock](https://varlock.dev/) reads a schema that you commit, and its [1Password plugin](https://varlock.dev/plugins/1password/) gets the values when a command runs.                                                                                      |

With Varlock, the committed `.env.schema` holds only a reference to the 1Password item:

```bash
# @plugin(@varlock/1password-plugin)
# @initOp(token=$OP_TOKEN, allowAppAuth=true)
# ---

# @type=opServiceAccountToken @sensitive @internal
OP_TOKEN=

# @sensitive @required
API_TOKEN=op(op://my-vault/my-item/token)
```

On your computer, the 1Password app unlocks the item, and `OP_TOKEN` stays empty. In CI, `OP_TOKEN` is the token of a 1Password service account, which you store as a GitHub Actions secret.

This repository does the same for its own SubQ key, in [.env.schema](.env.schema). GitHub's [push protection](https://docs.github.com/en/code-security/concepts/secret-security/push-protection) can also stop a push that contains a secret of a known kind.

If a secret is already in a commit, [revoke or rotate it first](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository). Deleting the line is not enough.

## Configuration

The Action reads an optional JSON file, `.github/dependency-triage.json`, from the checkout. The `config-path` input changes the path. Check out the default branch, not the pull request, so that a pull request cannot change its own review.

```json
{
  "requiredChecks": ["Check, test, and build"],
  "maxModelReviews": 5,
  "maxItems": 300,
  "maxPackages": 6,
  "maxCandidates": 40,
  "maxEscalations": 2,
  "maxTurns": 10,
  "maxInputTokens": 400000,
  "maxOutputTokens": 30000
}
```

| Key               | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requiredChecks`  | `[]`     | Names of checks that must have reported before a review runs. Use it for a check from outside GitHub Actions that starts late, because the Action cannot wait for a check that does not exist yet. It does wait for every workflow run on the commit, so a job that waits for another job through `needs` is no such check. A name that never reports stops every review that an event starts. |
| `maxModelReviews` | `5`      | How many reviews of one pull request may use a model. A review counts when a model answered at least once, also when a new commit arrives before the report is written. It is not counted when no earlier report exists that can hold the count, or when GitHub refuses the write. `0` turns all models off.                                                                                   |
| `maxItems`        | `300`    | How many release notes one review sends to SubQ. Those of updates in tier A go first, and the report names the packages of the others. `0` turns all models off.                                                                                                                                                                                                                               |
| `maxPackages`     | `6`      | How many packages Claude compares with your code in one review. Those in tier A go first. Packages with the same repository, versions, and release notes, such as `playwright` and `@playwright/test`, count as one.                                                                                                                                                                           |
| `maxCandidates`   | `40`     | How many release notes of one package Claude compares, 8 in each conversation. Those that SubQ calls breaking, a security fix, or perhaps breaking go first. Then come those that it says change something that the project uses, and then those that are perhaps a security fix. Among equally urgent notes, those about something that the project uses go first.                            |
| `maxEscalations`  | `2`      | How many of the packages can use the stronger and more expensive model. Only the release notes that need it go to it.                                                                                                                                                                                                                                                                          |
| `maxTurns`        | `10`     | How many requests one conversation can take. It is about one package and at most 8 of its release notes.                                                                                                                                                                                                                                                                                       |
| `maxInputTokens`  | `400000` | How many input tokens Claude can use in one review, also those from the cache.                                                                                                                                                                                                                                                                                                                 |
| `maxOutputTokens` | `30000`  | How many output tokens Claude can use in one review. A request needs room for 6,000, so with less than that, nothing is sent.                                                                                                                                                                                                                                                                  |

When a key has the wrong type, the Action uses the default for that key, shows a configuration error in the job summary, and fails the run, whether or not it reviews the pull request. An unknown key or a missing file is only a warning in the job summary.

The inputs and outputs are described in [action.yml](action.yml).

### The inputs for Anthropic

The example workflow passes the four IDs of [step 2](#step-2-let-one-workflow-use-your-anthropic-organization). They have no default.

| Input                          | Needed                                                       |
| ------------------------------ | ------------------------------------------------------------ |
| `anthropic-federation-rule-id` | Yes                                                          |
| `anthropic-organization-id`    | Yes                                                          |
| `anthropic-service-account-id` | No. If you set it, it must be the account of the rule        |
| `anthropic-workspace-id`       | Only when the federation rule allows more than one workspace |

When an ID that is needed is empty, or the job does not have the permission `id-token: write`, the Action asks GitHub for no token and sends nothing to Anthropic. If a release note needs a closer look or a check failed, the comment says under "What was not checked" what is missing.

Claude Haiku 5.5 compares most packages, and Claude Sonnet 5.5 the few that [need a stronger model](#what-claude-says-about-them). `text-model` and `text-model-escalated` replace them with the ID of [another Claude model](https://platform.claude.com/docs/en/models/overview).

### What Claude can do, and its limits

Claude never gets a shell, the network, or the environment of the job. It can call three tools, and they only read:

| Tool                 | What it reads                                                                                                        | Limit                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `read_file`          | One file that has to do with the updated package                                                                     | 80 lines in each call                               |
| `search_code`        | The same files, for a fixed text. For the rest of the project, only which files contain it, and for at most 40 texts | 40 matches and 20 names of other files in each call |
| `read_release_notes` | Release notes that the Action fetched before                                                                         | 20,000 characters                                   |

The files that have to do with a package are those that import it, configure it, name it in the configuration of another tool, declare it, run it in a workflow, a shell script, a Dockerfile, or a Makefile, or have a [workaround marker](#workaround-markers) for it, and the local files that its configuration files load or name. When a configuration file only names a script, Claude can read that script, but not what it imports. Files whose name says that they often hold a secret, such as `.npmrc` and `secrets.json`, are left out, and so is a file that holds a private key. The search of the rest of the project leaves out the same files, lockfiles, and folders such as `dist` and `vendor`. It reads at most 64 MiB, and Claude never gets a line from it. The Action cannot find every secret, so [keep secrets out of your files](#keep-secrets-out-of-your-files).

One review uses at most `maxInputTokens` and `maxOutputTokens`, and one conversation has at most `maxTurns` requests. A review spends at most 10 minutes on them. A request that fails is sent again up to 3 times. The Action does not send a request when the most that it can cost does not fit into the rest, and goes on with the packages that need less. We found no statement from Anthropic on whether a failed request costs something, so each new try counts in full.

## The comment

The Action keeps one comment with its report on each pull request, and needs the permission `pull-requests: write` for it. It writes the comment again when the pull request has a new commit or a check has a new result. When neither changed, it does not review again, so that nobody pays twice for the same answer.

When you asked for that review yourself, a second comment says why there is no new report and links to the one that is there. To get a new report anyway, for example after you moved to a newer version of the Action, delete the comment with the report and request the review again. You also get such a reply when the pull request is closed, or when a new commit or another check result arrived while the review ran. The next reply or report replaces it. A run that fails does not reply, so look for the reason in the log of the run.

When the checks of a new commit start, the comment first says `outdated: commit 9ab41d2 is being checked`, and names the older commit that the review is about. This needs a workflow that also runs on the `workflow_run` type `requested`, as the example does.

Several runs can work on the same pull request at the same moment. Right before each write, the Action looks again at the commit, the checks, and the comments, and stops when one of them changed. That leaves a gap of one or two requests, which only the workflow can close. The example does so with a [`concurrency` group](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency) and `queue: max`, so that its runs wait for each other. GitHub cancels a run when 100 are already waiting, and the schedule then covers its pull request. Without `queue: max`, GitHub cancels a waiting run when a newer one arrives, and the canceled run can be the one that had to write the review.

The comment holds a small block of data that the page does not show, and the Action keeps nothing anywhere else. It counts the reviews of the pull request that used a model, so when you delete the comment, the count for `maxModelReviews` starts again at zero.

The Action changes and deletes only comments by `github-actions[bot]` that start with one of its own markers. The [full report](#what-the-full-report-has) is in the job summary, also when the comment cannot be written. A scheduled run puts the reports of all its pull requests there, and leaves out one that does not fit into GitHub's limit of 1 MiB.

## What the comment says

The comment is a screening test: it says whether to look further, not everything there is to know. It starts with the answer:

| Look further?         | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Yes, before you merge | A check failed, Claude read a line of your code that a change affects and says that somebody has to do something about it, or Claude did not rule out that the update starts to send data                                                                                                                                                                                                                                                                                                                                 |
| Perhaps               | A breaking change is not settled, or Claude says that a change affects your code, but does not know whether that needs work or names no line that it read. Nothing was found that uses a package with a breaking change, but your project declares it. A new major version names no breaking change, the new version is not higher than the old one, a package is removed, some release notes were not read, other than those about packages that your project does not install, or a release note tries to direct Claude |
| Not known             | Most of the release notes were not read, or Claude compared none of those that need a closer look. When this is true for only some packages, the answer names the package or their number                                                                                                                                                                                                                                                                                                                                 |
| Only for ...          | Nothing to do before the merge, but the package sends data and did so before the update too, your project uses something that is deprecated, Claude names a line of your code that a new feature would improve, or a workaround can go. A change that applies by itself is no new feature                                                                                                                                                                                                                                 |
| No                    | None of the above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Above the answer is the merge risk: how likely it is that something goes wrong when you merge the update as it is. Code works it out from the same facts as the answer, and no model chooses the level. A new feature, a deprecation, or a workaround that can go does not raise it.

| Merge risk        | When                                                                                                                                                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Level 1, minimal  | Everything that matters was checked, and nothing was found                                                                                                                                                                                                                                     |
| Level 2, low      | A breaking change needs no work in your project or is in a package that your project does not use, the package already sent data before the update, or a smaller question is open: for example, a security fix that was not compared with your code, or a commit that Dependabot did not write |
| Level 3, moderate | The answer is "Perhaps", the answer is "Not known" for some of the packages, no check has passed, a check has not finished, or a commit claims to be from Dependabot and GitHub could not verify its signature                                                                                 |
| Level 4, high     | A check failed, something in your code has to change, or the update can start to send data                                                                                                                                                                                                     |
| Level 5, severe   | A check failed, and something in your code has to change or the update can start to send data                                                                                                                                                                                                  |
| Not rated         | Most of the release notes of every package were not read, or none of those that matter was compared with your code. This goes before levels 1 to 3, but a failed check still gives level 4                                                                                                     |

A low level does not mean that an update is safe, because the models can be wrong. The meter is an image from this repository, with the same words as alternative text.

A breaking change for which nothing has to be done does not change the answer, but the comment names it, so you can disagree. It quotes the release note when Claude did not look at your code for it, and Claude has to look when the note is too long to quote whole. Changes that Claude explains with the same words are one point. Below the answer are at most three points of each kind, each with a link to its pull request when the release note names one, and the lines of your code. "Nothing found" does not mean that an update is safe: when something that matters was not checked, this part says so. Packages that your project does not use itself share one sentence. For a single one, it names the packages that bring it in when a changed `pnpm-lock.yaml` says so. A package counts as unused only when no `package.json` declares it, the pull request calls it indirect, and a search of every file found nothing.

Then come these parts:

- **Prompt for another agent**, folded, links to the pull request and repeats the points as tasks. Its quoted parts come from release notes, logs, and Claude, so it tells the agent to treat them, and the text of the pull request, as data. Addresses with a scheme, a path, or a query are removed from the quotes, but no code can remove every instruction, so read the prompt before you use it, and give the agent no more access than it needs.
- **Checks** names the checks that did not pass, and counts those that passed. The lines from the logs of failed checks are folded.
- **Updates** has a table of the updates. The full report also says how many release notes were found for each one, and where your project uses the package.
- **What was not checked**, folded, has the reasons, for example a key that is missing or a limit that was reached. It also counts the new features and fixes that were not compared with your code. The answer leaves out the minor ones: SubQ is sure that they are not breaking, not a security fix, and not a deprecation, and does not say that they change something that your project uses.

The last lines name the commit and the time of the review, and link to the full report.

## What the full report has

The full report is in the job summary, on the page of the workflow run. It has the same first part, and then the evidence: the checks, the updates, the changes in the lockfile, every release note that is not routine, what Claude said about it, and what could not be verified. Look there when you doubt an answer. Everybody who can see the workflow runs of the repository can see it. It is gone when the run is deleted. The next sections describe it.

## What the report says about the checks

The full report starts with the checks, because a failed check decides whether the update can be merged. It names each failed check and links to its page. For a job of GitHub Actions, it also reads the log and quotes at most 20 lines from the failed step, starting at the first line that names an error, or the last lines when none does. When more than two steps failed, it quotes only the first and the last. The report says how many lines and steps it leaves out, so open the log for the full account. When a quoted line names a package and version that the update changes, the report says whether the pull request names that change or only the lockfile has it.

When at least one log was read, Claude Haiku says in at most two sentences what the quoted lines mean. It sees only those lines and the list of updates, and the report says that it can be wrong. Without a readable log, the report gives no cause. When a log cannot be read, or belongs to another service, it says so. It reads the logs of at most 10 failed jobs, which needs the permission `actions: read`. It downloads logs only from the hosts that github.com uses for them.

## What the report says about the updates

Plain code reads Dependabot's commit message and the diff, and lists each update with its old and new version, its semantic version level, its dependency type, and a tier:

| Tier | Updates                                                             |
| ---- | ------------------------------------------------------------------- |
| A    | Production dependencies, every major update, and every security fix |
| B    | Development dependencies                                            |
| C    | Indirect dependencies                                               |

When the commit message and the diff give different versions, the report uses the one in the diff. When the commit message contradicts itself and the diff settles nothing, it uses the version in the sentence. Both cases are listed under "Could not verify".

For each update, the report also says how many release notes were read, and where the project uses the package. The next sections describe both.

The report also lists the packages that change only in the lockfile. This works for pnpm lockfiles (`lockfileVersion` 6 and 9). For another lockfile, the report says that its changes are not listed.

### Release notes

The Action collects the release notes after the old version, up to and including the new one. It starts with the notes that Dependabot quotes in the pull request. When Dependabot shortened them, or they can belong to another package of the same repository, it reads the releases of the package's repository on GitHub instead. The `GITHUB_TOKEN` needs no permission for the releases of a public repository. It reads at most 300 releases of a repository.

A repository can hold several packages. The Action uses the releases that name the package. When none does, it uses those that have only a version, as Dependabot does, and these can describe another package of the repository. When the releases have another name, the report says so.

The packages of one repository can also share the notes of each release. The AWS SDK does that for more than 400 clients. A note is left out when it starts with the name of a package that your project does not install, such as `client-ec2:`. That takes four things: Dependabot's commit message links to the folder of the updated package, the repository has a folder with that name next to it, both names start with the same word, such as `client-`, and the `pnpm-lock.yaml` that the pull request changes has no such package. SubQ still reads the note, and it is never left out when SubQ calls it breaking or a security fix, or perhaps one of them, when it is too long for SubQ to read whole, or when it can make a workaround unnecessary. "What was not checked" counts the rest.

Some releases have no notes of their own and only link to another page, for example to a changelog or a blog post. The Action does not read that page. The comment says so, and "Could not verify" names those releases.

Release notes are text that the authors of a package write, so they never decide which repository is read. For an npm package, that is the repository that the installed `package.json` names, or, when `node_modules` is not in the checkout or that file names no usable repository, the one that Dependabot's commit message names. For an action, it is the action's own repository. When the pull request links to another repository, its notes are not used, and the report says so.

### What SubQ says about the release notes

SubQ's decision model Snap answers up to five questions about each release note: which kind of change it is, whether it breaks a project that does not change, whether it fixes a security weakness, whether it changes something that your project uses, and which of your [workarounds](#workaround-markers) for the package it makes unnecessary. It writes no text. It gives probabilities, and code compares them with fixed thresholds:

| Result              | When                                                                                                           | Where the report shows it                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Routine             | A bug fix or another small change that is not breaking, no security fix, and does not clearly fit a workaround | Only in the number of release notes                                                      |
| Needs a closer look | A breaking change, a security fix, a deprecation, a new feature, or a fix for a workaround                     | Quoted in the section for it                                                             |
| Uncertain           | An answer is between the thresholds, or the release note is longer than 2,000 characters                       | Quoted under "Could not verify", or under "Breaking changes" when it is perhaps breaking |

A quoted release note starts with the package, the version, and the heading that it stands under. The words in parentheses after it, such as `(SubQ: perhaps breaking)`, are SubQ's answers. They can be wrong. The thresholds come from 185 labelled release notes, and another 164 measured them. Of those, SubQ caught 37 of 37 breaking changes and 24 of 26 security fixes ([report](calibration/reports/subq/subq-snap-1.3.md)). It misses a security fix whose text does not say so, and about a quarter of the changes that it calls a security fix are something else, such as a memory leak. Do not rely on the words "changes something that the project uses", because SubQ was not good at that question. They only decide which release notes Claude compares first when a package has too many. A match with a workaround that is below its threshold is ignored, and the report does not mention it. No answer changes the output `readiness`, which only the checks decide.

When nothing compares a breaking change with your code, the report uses only what it knows about the use of the package. If nothing imports or configures the package and no package script, workflow, or shell script runs it, the report says that nothing was found. Only for a package that comes in through others does it add that the change should not impact the code of your project. A package that your project declares can be loaded by another one, as Next.js does with `react-dom`, so there the question stays open. The search does not know every way to run a command: it misses one that code starts, and a YAML list that has the command and its arguments on separate lines. It also misses an import with a computed name, such as `import(name)`. The report says that too.

When SubQ rejects the key, does not answer, or refuses a release note, the report says how many release notes of each package were not triaged and links to the releases. It does the same with what is not answered after 10 minutes, and stops the requests that are still open. No other model takes over. The Action does not review the same commit with the same check results twice, so to try again after you have fixed the key, delete the comment with the report and run the workflow by hand.

### What Claude says about them

Claude compares the release notes that are not routine with your code, at most 8 of one package in one conversation. The first conversation runs alone, and then up to 5 run at the same time. The most urgent release notes of every package go first. It skips a package that your [project does not use itself](#what-the-comment-says). For each one, it says which kind of change it is, whether it affects your project, which lines show that, and whether somebody has to do something. Code then checks the answer:

- "It affects the project" counts only with a line that Claude read.
- "It does not affect the project" counts only when Claude searched every file that has to do with the package, and that list is complete. It is not complete when a file exports a part of the package again, or when a folder such as `vendor` was not searched. A file that exports only types, as in `export type Own = Options | null`, does not make it incomplete, because types do not exist when the code runs. Claude is asked not to settle a release note that changes such a type, or that changes what a method of an exported object does, as in `export const client = new Client()`. No code checks that. Claude gets a list of the files that export types, but the list misses an alias with type parameters, a type that is made with another one, such as `Partial<Options>`, an interface that extends a type, and a function that has one in its signature. The report shows the words that it searched for, because nothing checks that they are the right ones. A change inside the package, such as in how it validates input, can reach a project that never names what changed. Claude is told that a search that finds nothing does not settle such a change, and no code checks that either. The list never counts as complete for a package that has a configuration file, that the configuration of another tool names, or that runs in a script or a workflow. A test runner, a linter, or a bundler is such a package, and it works on files that do not name it. The list can count as complete by mistake when a workflow or a shell script runs the package in a way that the [search does not know](#what-subq-says-about-the-release-notes).
- Everything else becomes "could not determine", and the report says why.

Whether somebody has to do something is Claude's judgment, and no code can check it. A change that applies by itself, such as most fixes, needs no work. Neither does a function, an option, or a setting that no file of your project names, so Claude learns which files outside its list contain a text. And neither does a change that a check already tried out. Claude gets the names of the checks, whether they passed with the new version, and the commands that they run, and is asked to rely on a check only when these commands or your files show what it runs.

To find these commands, the Action follows each job of a workflow through the scripts in your `package.json` files, such as `pnpm check` to `pnpm --recursive test` to `playwright test`. It knows `pnpm`, `npm run`, `yarn run`, `bun run`, `vp run`, and `node --run`. A script of your own that starts other scripts, such as `node scripts/each.mjs lint test`, is followed when all it gets are names of scripts. Anything that it cannot follow for certain, such as an `if`, a `||`, or a step in PowerShell, stays as it is written, and Claude is told that it proves nothing. The Action reads the scripts of your default branch. A job of a reusable workflow, a composite action, and a workflow with YAML anchors are not followed, so Claude does not know what these run.

When SubQ calls a change breaking or a security fix, it stays in that section, whatever Claude says. In this way, a release note that directs Claude cannot hide it. Claude can add a change to a section, and it settles those that SubQ was not certain about. For a change that is perhaps breaking or a security fix, that takes a search of every file. Claude also looks for an update that starts to collect or send data. It is asked to say what is sent, to whom, whether this update starts it, and how to turn it off. The comment also shows it when the package sent the same data before, because you may not know that.

Claude Haiku compares a release note, unless one of these is true. Then Claude Sonnet, which costs 20 times more, compares it instead:

- The change is or can be breaking, the update is a major version, and a file imports the package as a whole, so that no import says which parts it uses.
- SubQ was not certain whether it is breaking or a security fix.

The report names everything that a limit left out, and every package that Haiku compared because `maxEscalations` was reached. No answer changes the output `readiness`.

### Where the project uses a package

The Action reads the checkout, so the workflow must check out the default branch. For npm packages, the report names the files that import the package, the imported names, its configuration files, and the package scripts, workflows, and shell scripts that run it. A configuration file is found by its name: `eslint.config.js` and `.eslintrc.json` in any folder, and a data file with the name of the command, such as `wrangler.jsonc`, in a folder with a `package.json`. The report also names the configuration files of other tools that name the package, such as `.stylelintrc.json` for `stylelint-order`. It knows the common names of configuration files, and it does not look at the configuration of a tool inside `package.json`. It looks for the full name, so it does not find `eslint-plugin-react` when the configuration says only `react`. When code imports the package too, only a name that the tool loads counts, as in `plugins`, and not one in a list such as `external`. For actions, it names the workflow files. Other ecosystems are not looked up.

A package script can run a package under another name: `tsc` belongs to `typescript`. Without `node_modules`, the Action gets the names of these commands from two places:

- **The lockfile.** `package-lock.json` names the commands of each package. `pnpm-lock.yaml` says only whether a package has any. The lockfiles of Yarn and Bun are not read.
- **A list of common packages,** in [`known-commands.json`](src/core/known-commands.json). It comes from the npm registry, and it counts only up to the version that it was made from. To update it, run `pnpm commands:update`, or `pnpm commands:update <package>` to add a package.

When neither settles the names, the report says so, and Claude cannot conclude that a change does not affect the project.

An import whose module name is a variable or an expression, such as `import(name)`, is not found.

Other gaps are listed under "Could not verify", for example releases that could not be read, a package that no `package.json` declares, or a lockfile that is not read. Commits that Dependabot did not write are named in the comment.

### Workarounds

A comment such as `// WORKAROUND(package): what it works around | remove-when: >=2.0.0` marks code that exists only because of a problem in a package. When the new version meets the condition, the report lists the file and line as a workaround that can be removed. A condition in other words, or no condition, is listed as one that needs your judgment.

A workaround is called removable only when it is also certain that the condition is met where the comment applies. For that, the Action applies the diff to the checkout and reads the result: the nearest `package.json` that declares the package, the entry of that project in its pnpm lockfile, or each step that uses the action. A part of the project that already met the condition before the pull request counts too, because it does not need the workaround either. Otherwise it needs your judgment, for example in another folder of a workspace, for an indirect dependency, and in ecosystems other than npm and GitHub Actions.

## Security

Release notes, check names, and logs are text that other people write, so the report shows them as plain words and code only. Images, HTML, and the addresses of links are removed from prose. A quoted log keeps them as code, where they do nothing. Mentions, commands such as `@dependabot merge`, and references to issues have no effect. A quoted log can still contain a secret that your workflow printed and GitHub did not mask. Everyone who can see the pull request can read the quoted lines, and the comment keeps them after GitHub deletes the log. The review is advisory: text injected into release notes or logs can still make a breaking change look routine.

### Can someone else use my Anthropic credentials?

No. The Action is public, and so are the IDs in your workflow runs, but neither gives access to your organization:

1. The Action contains no Anthropic ID and has no default for one. Whoever uses it has to configure their own organization.
2. The IDs of your rule and organization are not secrets, and copying them does not help. Anthropic accepts only a token that GitHub signed, and GitHub signs your `repository_id` and `workflow_ref` only for your workflow file in your repository. We tested this: a run in another repository and a run of another workflow file in the same repository were both refused.
3. A run in a fork is refused, because the fork has its own `repository_id`. A run for a pull request in your repository is refused, because its `ref`, `workflow_ref`, and `event_name` differ from the ones in the rule.
4. The [authentication history](https://platform.claude.com/keys/workload-identity?tab=history) in the Claude Console shows every exchange, so you can see who tried.

People with write access to your repository can start a review, with a comment or from the **Actions** tab, and you pay for it.

One risk remains. Whoever can change your default branch, or can run code inside this one workflow, can use the connection. Keep it small:

- Let the job that reviews run only `actions/checkout` and this Action, both by their full commit SHA. Add no install step, and never check out the code of a pull request.
- Protect the default branch, so that nobody can change the workflow without a review.
- Keep the scope `workspace:inference`, and a separate workspace with a spend limit.

[SECURITY.md](SECURITY.md) says what the Action holds while it runs and how to report a vulnerability. The [setup decision record](docs/adr/0001-setup-and-design.md) has the evidence.

## Workaround markers

A marker is one comment line next to code that exists only because a package misbehaves:

```js
// WORKAROUND(package-name): what it compensates for | upstream: https://github.com/owner/repo/issues/123 | remove-when: >=2.0.0
```

| Field              | Required | Meaning                                                                                                                    |
| ------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `package-name`     | Yes      | The name as `package.json` has it, or `owner/repo` for an action                                                           |
| The text after `:` | Yes      | What the code works around                                                                                                 |
| `upstream`         | No       | The address of the issue or pull request that has the fix                                                                  |
| `remove-when`      | No       | The versions that have the fix, such as `>=2.0.0`. Without a range, the report cannot say that the workaround is removable |

Keep the marker on one line, and put one space on each side of a pipe. Use the comment syntax of the file: `//`, `#`, `/* */`, or `<!-- -->`.

The Action finds markers in JavaScript, TypeScript, Vue, Svelte, Astro, HTML, stylesheet, shell, YAML, TOML, Python, and Ruby files, in Dockerfiles, and in `.npmrc`. It does not read files over 1 MiB, or folders with installed or built code, such as `node_modules` and `dist`.

[Workarounds](#workarounds) describes what the report does with the markers. If you use a coding agent, copy [skills/workaround-markers](skills/workaround-markers/SKILL.md) into the skills folder of the agent, so that it adds the markers for you.

## Preview a comment

In a clone of this repository, this command prints the comment for a pull request and writes nothing to GitHub:

```bash
GITHUB_TOKEN="$(gh auth token)" pnpm preview owner/repo 123 path/to/checkout
```

The checkout is a clone of `owner/repo` on its default branch. The command reads the SubQ key through Varlock, as [.env.schema](.env.schema) describes, and SubQ is asked as in a review. Claude is not asked, and the comment says so.

## License

[MIT](LICENSE)
