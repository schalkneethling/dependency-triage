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

The sixth case, `failing-checks`, has no data folder of its own: it uses `shared/` unchanged. A case folder holds only the files that differ from `shared/`, and its `remove.txt` lists the shared files that the case does not have.

Do not edit or format these files. To compare a folder with its origin, check out the commit in a clone of Calavera and run, for example:

```bash
git diff --no-index <calavera>/plugins/dependency-review/evals/fixtures/data tests/fixtures/recorded/shared
```

The recordings have the shape of the GitHub CLI's output, and the Action reads the REST API. `tests/support/recorded.ts` converts the `statusCheckRollup` field of `pr-view.json`, which keeps check runs and commit statuses apart, to the REST shape.

## Snap

`snap/` holds the SubQ Snap responses recorded by spike #2. See [the spike's report](../../../docs/spikes/2-snap.md).
