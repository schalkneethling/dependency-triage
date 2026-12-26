# Calibration of subq subq-snap-1.3

Written by `calibration/calibrate.ts` on 2026-12-26, from the 415 labelled entries of `calibration/items.jsonl`. The thresholds come from the notes for tuning, and every number here is about the held-out notes.

## Targets

| Target                                                             | Result          |
| ------------------------------------------------------------------ | --------------- |
| At least 95% of the breaking changes and security fixes are caught | 59 of 61 (97%)  |
| Of the breaking changes alone                                      | 37 of 37 (100%) |
| Of the security fixes alone                                        | 24 of 26 (92%)  |
| At most half of the random notes are candidates                    | 22 of 64 (34%)  |

Both targets are reached.

These were not caught:

- `dompurify@3.4.16#2e1f97c7`
- `dompurify@3.4.13#672fe5dc`

Of the random notes, 7 of 64 (11%) are uncertain, and 35 of 64 (55%) are routine.

## Yes-or-no questions

| Question        | Threshold   | Precision      | Recall          | Uncertain        |
| --------------- | ----------- | -------------- | --------------- | ---------------- |
| `breaking`      | `low` 0.4   | 37 of 38 (97%) | 37 of 37 (100%) | 2 of 164 (1%)    |
| `breaking`      | `high` 0.5  | 35 of 36 (97%) | 35 of 37 (95%)  |                  |
| `security`      | `low` 0.05  | 24 of 37 (65%) | 24 of 26 (92%)  | 6 of 164 (4%)    |
| `security`      | `high` 0.25 | 24 of 31 (77%) | 24 of 26 (92%)  |                  |
| `touches_usage` | `low` 0     | 13 of 164 (8%) | 13 of 13 (100%) | 163 of 164 (99%) |
| `touches_usage` | `high` 0.95 | 0 of 1 (0%)    | 0 of 13 (0%)    |                  |

On the held-out notes, a yes is wrong too often for `security`, `touches_usage`: fewer than 90% are right.

## Questions with a choice

`minConfidence` is 0.6 for `kind`, and 0.6 for `fixed_workaround`. An answer with less confidence is uncertain.

| Question                           | Right, when sure  | Uncertain      |
| ---------------------------------- | ----------------- | -------------- |
| `kind`, notes of one kind          | 116 of 116 (100%) | 11 of 127 (9%) |
| `kind`, notes of two or more kinds | 24 of 24 (100%)   | 13 of 37 (35%) |
| `fixed_workaround`                 | 32 of 32 (100%)   | 2 of 34 (6%)   |
