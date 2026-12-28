# Calibration

The Action asks a triage provider about each release note, and gets probabilities. The thresholds in `src/thresholds.json` turn them into yes, no, or uncertain. This folder holds the labelled release notes and the scripts that choose those thresholds. The Action does not ship it.

## Files

| File                                     | What it is                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `items.jsonl`                            | The labelled release notes, one on each line                                                   |
| `answers/<provider>/`                    | The recorded answers of each model for those notes, with a hash of the request for each answer |
| `pulls.graphql`, `collect.ts`, `pool.ts` | Collect the release notes from Dependabot pull requests                                        |
| `select.ts`                              | Picks the notes to label                                                                       |
| `record.ts`                              | The live run: asks a provider about each note, and records the answers                         |
| `calibrate.ts`                           | Chooses the thresholds from the recorded answers, and writes the report                        |
| `reports/<provider>/`                    | The report of each model                                                                       |

## Where the release notes come from

The notes come from 2,166 Dependabot pull requests in the public repositories of the owner, from January 1 to December 24, 2026. A search returns at most 1,000 results, so each of these periods has a file of its own: January 1 to April 30, May 1 to June 30, July 1 to August 31, September 1 to October 31, and November 1 to December 24. These commands stop at the first error, so `select.ts` never reads the pool of an earlier run:

```bash
(
  set -e
  mkdir -p pages
  for period in 2026-01-01..2026-04-30 2026-05-01..2026-06-30 2026-07-01..2026-08-31 \
    2026-09-01..2026-10-31 2026-11-01..2026-12-24; do
    gh api graphql --paginate --slurp -f query="$(cat calibration/pulls.graphql)" \
      -f q="user:schalkneethling is:pr is:public author:app/dependabot created:$period" \
      > "pages/$period.json"
  done
  GITHUB_TOKEN=$(gh auth token) node calibration/collect.ts pages pool.jsonl
  node calibration/select.ts pool.jsonl checkouts picked.jsonl
)
```

`collect.ts` splits the notes with the code of the Action. It reads the releases of public repositories only, because the dataset is public and your token may read more than that. When the releases of a repository cannot be read, it names the repository and writes nothing. Run it again, or accept the missing notes with `--allow-missing`. It also lists the notes that the Action itself cannot find, for example those of a repository on GitLab, or those that are older than the newest 300 releases. These do not stop it, because another run finds no more.

`select.ts` needs a checkout of each project in `checkouts/<owner>/<repository>`, because the provider is told how the project uses the package.

The order of the notes is that of a hash of their IDs, so nobody chose them. The field `source` says why a note is here:

- `random`: 120 notes from the whole pool, at most 3 for each package. They show what a project gets, so only they measure how many notes become candidates.
- `breaking` and `security`: 200 notes that match a list of words, because breaking changes and security fixes are rare. They measure how many of those are caught.
- `spike`: the 30 notes about devalue from [spike #2](../docs/spikes/2-snap.md).
- `workaround`: 33 notes about bugs that are also in another group, each with an invented workaround of the project. An ID that ends with `-w` has a workaround that the note makes unnecessary, next to one for another bug of the same feature. An ID that ends with `-near` has only the other one. They measure only `fixed_workaround`.

## Labels

A label says what is true, also when the text of the note does not say it.

- `kind` has more than one value when a note describes several kinds of change, and then each of them is right.
- `breaking` is about the change, not about this project. A removed key in `@mdn/browser-compat-data` is not breaking, because each of its releases removes some.
- `security` is true for a fix of a weakness, and for an update of a dependency that the note gives a security reason for. A new protection that names no weakness is not one.
- `touches_usage` is true only when the note can change how a name that the project imports behaves, without a change to the project. That includes what the name creates, such as the client from `createClient`. A new option that the project must set first does not count, and neither does a change of speed alone. The provider knows only the names.

Claude wrote the labels before the live run, apart from those of the spike, which SubQ had already answered in spike #2. The owner reviewed the labels on December 26, 2026, after the live run, but nobody had compared them with its answers, except those of the spike. That review made the rule for `touches_usage` clearer, which changed that label for 12 notes, and changed `breaking` for two notes and `kind` for one. The field `note` explains each label that is a judgment call.

## Splits

Half of the notes are for tuning, and the others are held out. The split is by the repository of the package, because packages of one repository often share a note. `splitOf` in `items.ts` takes it from a hash of the address of the repository. The notes of the spike are all for tuning, because the first thresholds came from them.

## How the thresholds are chosen

These rules were written before the first live run, except the start at 0.6 for `minConfidence`. That was added after the first report. Without it, both values were 0, because these notes hold too few weak answers that are wrong, although spike #2 recorded a wrong match of a workaround at 0.26. The last two rules were added after the live run, but before anyone saw a result. The rules use only the notes for tuning, and the report uses only those that are held out.

- `low` for `breaking` and for `security` is the highest multiple of 0.05 at which at least 95% of the notes with that label have an answer of `low` or more.
- `high` is the lowest multiple of 0.05 at which at least 90% of the notes with an answer of `high` or more have the label. It is at least 0.1 above `low`, because spike #2 found that the context of a question moves an answer by up to 0.1.
- `touches_usage` follows the same rules. It decides the words of the report, and which release notes Claude compares first when a package has too many.
- `minConfidence` is the lowest multiple of 0.05, from 0.6, at which at least 90% of the answers with that confidence or more are right.
- `low` is at most 0.9, so that there is room for the band. When no value of `high` or `minConfidence` is right often enough, it is 1, and the report names the question.
- `fixed_workaround` uses every note that has a label for it. The other questions leave out the notes of the group `workaround`, because those repeat a note of another group.

A held-out note that is breaking or a security fix is caught when its `breaking` or its `security` answer is yes or uncertain. The provider earns its place only when at least 95% of those are caught, and at most half of the held-out `random` notes become candidates. Otherwise, the owner decides, and CI fails until then: `tests/calibration.test.ts` requires both targets for every model. To accept a model that misses one, the owner approves a pull request that adds an exception for that model to the test, and the reason to this file. No model has an exception.

For `subq-snap-1.3`, both targets are reached when breaking changes and security fixes count together. The security fixes alone are at 24 of 26 (92%). The owner accepted that on December 26, 2026, because the text of the two that were missed does not mention security.

## The live run

The live run costs money, so it is a manual step. In CI it is **not run**: `tests/calibration.test.ts` replays the recorded answers instead. Without `--send`, it only counts the requests.

```bash
pnpm exec varlock run -- node calibration/record.ts subq subq-snap-1.3 --send
```

The thresholds then come from the recorded answers, without a request. Without `--write`, the script only prints the report.

```bash
node calibration/calibrate.ts subq subq-snap-1.3 --write
```

The provider and the model must be those of an adapter in `src/providers`. The key comes from the variable `<PROVIDER>_API_KEY`.

## What the numbers do not show

- The groups are small. 59 of 61 caught fits a true share from about 89% to 99%.
- Most breaking changes and security fixes here were found with a list of words, so a note that does not announce itself is caught less often than the report says.
- The Action cannot find the notes of some updates, so no such note is here. For these pull requests, it says so in 442 different messages, mostly because no release belongs to the new version.
- The labels, the choice of the notes from the pool, and the notes with an invented workaround are the work of Claude. The scripts do not repeat that part.
