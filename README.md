# dependency-triage

A GitHub Action that helps you decide whether to merge a Dependabot update. Once every check on the pull request has finished, it reviews the update and posts one comment: whether the update is ready to merge, which changes could break your own code, which new additions could improve it, and which workarounds the update lets you remove.

The Action is not released yet. The sections below are filled in by the issues they name.

## Setup

Filled in by [#11](https://github.com/schalkneethling/dependency-triage/issues/11): the example workflow, the Anthropic federation rule, and the SubQ key, with additions from [#12](https://github.com/schalkneethling/dependency-triage/issues/12) and [#14](https://github.com/schalkneethling/dependency-triage/issues/14).

## Configuration

The Action reads an optional JSON file, `.github/dependency-triage.json`, from the checkout. The `config-path` input changes the path. Check out the default branch, not the pull request, so that a pull request cannot change its own review.

```json
{
  "requiredChecks": ["Check, test, and build"],
  "maxModelReviews": 5
}
```

| Key               | Default | Meaning                                                                                                                                                                                                                                                                                                                                                             |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requiredChecks`  | `[]`    | Names of checks that must have reported before a review runs. Use it for a check that starts late, because the Action cannot wait for a check that does not exist yet. A job that waits for another job through `needs` is such a check: GitHub creates it only when the other job has finished. A name that never reports stops every review that an event starts. |
| `maxModelReviews` | `5`     | How many reviews of one pull request may use a model. It has no effect until [#12](https://github.com/schalkneethling/dependency-triage/issues/12) adds the first model.                                                                                                                                                                                            |

When a key has the wrong type, the Action uses the default for that key, shows a configuration error in the job summary, and fails the run, whether or not it reviews the pull request. An unknown key or a missing file is only a warning in the job summary.

The inputs and outputs are described in [action.yml](action.yml). [#12](https://github.com/schalkneethling/dependency-triage/issues/12), [#14](https://github.com/schalkneethling/dependency-triage/issues/14), and [#15](https://github.com/schalkneethling/dependency-triage/issues/15) add the model inputs and spend caps.

## The comment

The Action keeps one comment on each pull request, and needs the permission `pull-requests: write` for it. It writes the comment again when the pull request has a new commit or a check has a new result. When neither changed, it writes nothing.

When the checks of a new commit start, the comment first says `outdated: commit 9ab41d2 is being checked`, and its readiness line is marked as stale. This needs a workflow that also runs on the `workflow_run` types `requested` and `in_progress`.

Several runs can work on the same pull request at the same moment. Right before each write, the Action looks again at the commit, the checks, and the comments, and stops when one of them changed. That leaves a gap of one or two requests, which only the workflow can close: give it a [`concurrency` group](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#concurrency) with `queue: max`, so that its runs wait for each other. Without `queue: max`, GitHub cancels a waiting run when a newer one arrives, and the canceled run can be the one that had to write the review.

The comment holds a small block of data that the page does not show, and the Action keeps nothing anywhere else. It counts the reviews of the pull request that used a model, so when you delete the comment, the count for `maxModelReviews` starts again at zero.

The Action changes and deletes only comments by `github-actions[bot]` that start with its own marker. The job summary holds the same report, also when the comment cannot be written.

## What the report says about the checks

The report starts with the checks, because a failed check decides whether the update can be merged. It names each failed check and links to its page. For a job of GitHub Actions, it also reads the log and quotes at most 20 lines from the failed step, starting at the first line that names an error, or the last lines when none does. When more than two steps failed, it quotes only the first and the last. The report says how many lines and steps it leaves out, so open the log for the full account. When a quoted line names a package and version that the update changes, the report says whether the pull request names that change or only the lockfile has it.

The report never guesses a cause. When a log cannot be read, or belongs to another service, it says so. It reads the logs of at most 10 failed jobs, which needs the permission `actions: read`. It downloads logs only from the hosts that github.com uses for them.

When every check passed or was skipped, no update is in tier A, every new version is clearly higher than the old one, and this pull request leaves nothing to verify, the report has a brief form without sections.

The last line is always `Merge readiness: ready`, `not ready`, or `unknown`, followed by the reason.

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

Release notes are text that the authors of a package write, so they never decide which repository is read. For an npm package, that is the repository that the installed `package.json` names, or, when `node_modules` is not in the checkout or that file names no usable repository, the one that Dependabot's commit message names. For an action, it is the action's own repository. When the pull request links to another repository, its notes are not used, and the report says so.

Nothing analyzes the notes yet. [#12](https://github.com/schalkneethling/dependency-triage/issues/12) and [#15](https://github.com/schalkneethling/dependency-triage/issues/15) add that.

### Where the project uses a package

The Action reads the checkout, so the workflow must check out the default branch. For npm packages, the report names the files that import the package, the imported names, its configuration files, and the package scripts that run it. For actions, it names the workflow files. Other ecosystems are not looked up.

Without `node_modules`, the names of the commands that a package installs are not known. The report says so, because a script that runs a package under another name is then not found.

An import whose module name is a variable or an expression, such as `import(name)`, is not found, and the report does not mention it.

Other gaps are listed under "Could not verify", for example releases that could not be read, a package that no `package.json` declares, or commits that Dependabot did not write. Some gaps are the same for every pull request of a project, such as the missing command names. They alone do not prevent the brief form, which shows them as plain list items.

### Workarounds

A comment such as `// WORKAROUND(package): what it works around | remove-when: >=2.0.0` marks code that exists only because of a problem in a package. When the new version meets the condition, the report lists the file and line as a workaround that can be removed. A condition in other words, or no condition, is listed as one that needs your judgment.

A workaround is called removable only when it is also certain that the condition is met where the comment applies. For that, the Action applies the diff to the checkout and reads the result: the nearest `package.json` that declares the package, the entry of that project in its pnpm lockfile, or each step that uses the action. A part of the project that already met the condition before the pull request counts too, because it does not need the workaround either. Otherwise it needs your judgment, for example in another folder of a workspace, for an indirect dependency, and in ecosystems other than npm and GitHub Actions.

## Security

Release notes, check names, and logs are text that other people write, so the report shows them as plain words and code only. Images, HTML, and the addresses of links are removed from prose. A quoted log keeps them as code, where they do nothing. Mentions, commands such as `@dependabot merge`, and references to issues have no effect. A quoted log can still contain a secret that your workflow printed and GitHub did not mask. Everyone who can see the pull request can read the quoted lines, and the comment keeps them after GitHub deletes the log. The review is advisory: text injected into release notes or logs can still make a breaking change look routine.

Filled in by [#11](https://github.com/schalkneethling/dependency-triage/issues/11), including the answer to "Can someone else use my Anthropic credentials?". Until then, see [SECURITY.md](SECURITY.md) and the [setup decision record](docs/adr/0001-setup-and-design.md).

## Workaround markers

[Workarounds](#workarounds) describes how the report uses the markers. [#11](https://github.com/schalkneethling/dependency-triage/issues/11) adds the full convention: every field, and the file types in which markers are found.

## License

[MIT](LICENSE)
