# Recorded fixtures

## Dependabot pull requests

These folders are byte-exact copies of the evaluation data of the `dependency-review` plugin in [`schalkneethling/create-project-calavera`](https://github.com/schalkneethling/create-project-calavera), taken from commit `f7914e3` (`f7914e3ebf81faf033ea2f7dab854a828526d0b4`). They were recorded with the GitHub CLI from the pull request [schalkneethling/schalkneethling.com#1457](https://github.com/schalkneethling/schalkneethling.com/pull/1457); each evaluation case changes the recording to show one situation.

| Folder             | Origin under `plugins/dependency-review/evals/` |
| ------------------ | ----------------------------------------------- |
| `shared/`          | `fixtures/data/`                                |
| `multiple-prs/`    | `multiple-prs/data/`                            |
| `no-checks/`       | `no-checks/data/`                               |
| `passing-checks/`  | `passing-checks/data/`                          |
| `pending-checks/`  | `pending-checks/data/`                          |
| `unreadable-logs/` | `unreadable-logs/data/`                         |
| `project/`         | `fixtures/project/`                             |

The sixth case, `failing-checks`, has no data folder of its own: it uses `shared/` unchanged. `project/` holds two files of the project that the pull request belongs to. A case folder holds only the files that differ from `shared/`, and its `remove.txt` lists the shared files that the case does not have.

Do not edit or format these files. To compare a folder with its origin, check out the commit in a clone of Calavera and run, for example:

```bash
git diff --no-index <calavera>/plugins/dependency-review/evals/fixtures/data tests/fixtures/recorded/shared
```

The recordings have the shape of the GitHub CLI's output, and the Action reads the REST API. `tests/support/recorded.ts` converts the `statusCheckRollup` field of `pr-view.json`, which keeps check runs and commit statuses apart, to the REST shape.

## Pull requests recorded through the REST API

These folders were recorded on 2026-12-22 from public repositories, for the update parsers of issue #7.

| Folder             | Pull request                                                                                                        | Why it is here                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `grouped-update/`  | [create-project-calavera#1072](https://github.com/schalkneethling/create-project-calavera/pull/1072) (`93564d6`)    | A group of three updates. The `updated-dependencies` block gives another version of `@tauri-apps/cli` than the diff. |
| `actions-update/`  | [dt-spike-1#1](https://github.com/schalkneethling/dt-spike-1/pull/1) (`1ff656f`)                                    | A `github-actions` update from one pinned commit to another                                                           |
| `indirect-update/` | [create-project-calavera#1466](https://github.com/schalkneethling/create-project-calavera/pull/1466) (`cb478a0`)    | An update of an indirect dependency that changes only the lockfile                                                    |

`pr.diff` is the unchanged answer of `GET /repos/{owner}/{repo}/pulls/{number}` with the media type `application/vnd.github.diff`. `pull.json` and `commits.json` hold only the fields named in them, from the same endpoint and from its `/commits` list.

## Readiness patterns

`readiness-patterns.json` holds the `pattern` and `flags` of three graders of the `dependency-review` plugin, copied from Calavera's `main` branch at commit `6e7cd18`. Their paths under `plugins/dependency-review/evals/` are `passing-checks/graders/merge-ready.md`, `no-checks/graders/merge-unknown.md`, and `failing-checks/graders/merge-not-ready.md`. The report's readiness line must keep matching them.

## Snap

`snap/` holds the SubQ Snap responses recorded by spike #2. See [the spike's report](../../../docs/spikes/2-snap.md).
