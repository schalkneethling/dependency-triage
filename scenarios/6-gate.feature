# Issue #6: the gate, merge readiness, and the job summary.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# Scenarios tagged @local run on a developer machine; @ci scenarios are settled by the CI workflow.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Review a Dependabot pull request once per state, and only when every check has finished

  Background:
    Given pull request #1457 of owner/repo is open
    And its author is "dependabot[bot]" with type "Bot"
    And its head branch is in owner/repo

  # tests/review.test.ts
  @test
  Scenario: A workflow run on the head commit is reviewed
    Given every check on the head commit has finished and passed
    When a workflow_run event for the head commit arrives
    Then "reviewed" is "true" and "readiness" is "ready"
    And the job summary holds "Merge readiness: ready — 10 checks passed"

  @test
  Scenario: An event for an older commit is stale
    When a workflow_run event arrives whose head_sha is not the head commit
    Then the run exits 0 with skipped-reason "stale-event"
    And it makes no request after reading the pull request

  @test
  Scenario Outline: A pull request that Dependabot did not open from this repository is refused
    Given <difference>
    When any event for the pull request arrives
    Then the run exits 0 with skipped-reason "not-reviewable"
    And no input that holds a key was read

    Examples:
      | difference                                                             |
      | the author is octocat                                                  |
      | the author is named dependabot[bot] but has the type User              |
      | the head repository is fork/repo                                       |
      | the head repository was deleted                                        |
      | the branch dependabot/npm_and_yarn/x is in fork/repo, so the prefilter passes |

  @test
  Scenario: A check run on any other commit is refused
    When a check_run event arrives whose head_sha is not the head of an open Dependabot pull request
    Then the run exits 0 with skipped-reason "not-reviewable"
    And no input that holds a key was read

  @test
  Scenario: A closed pull request is not reviewed
    Given the pull request is closed
    When a workflow_run event arrives
    Then the run exits 0 with skipped-reason "not-open"

  @test
  Scenario Outline: An event that does not mean "a check finished" starts nothing
    When a <event> event arrives
    Then the run exits 0 with skipped-reason "unsupported-event"
    And it makes no request

    Examples:
      | event                                        |
      | workflow_run with the action requested       |
      | workflow_run with the action in_progress     |
      | check_run with the action created            |
      | pull_request                                 |

  @test
  Scenario: A cancelled run that was replaced does not count
    Given Dependabot opened and labeled the pull request, so each workflow ran twice on the commit
    And the first run of each workflow was cancelled and the second one passed
    When readiness is computed
    Then the value is ready
    But when a cancelled run was not replaced by a newer run of the same workflow, it is not ready

  @test
  Scenario Outline: The review waits for every check
    Given <unfinished>
    When a workflow_run event for the head commit arrives
    Then the run exits 0 with skipped-reason "checks-pending"

    Examples:
      | unfinished                                             |
      | one check run has the status in_progress               |
      | one commit status has the state pending                |
      | a name in requiredChecks has not reported              |

  @test
  Scenario: A manual run does not wait
    Given one check has not finished
    When a workflow_dispatch run for pull request 1457 starts
    Then "reviewed" is "true" and "readiness" is "unknown"
    And the reason names the check that has not finished

  @test
  Scenario Outline: Checks that cannot be read stop a run that an event started
    Given GitHub refuses the request for the <list>
    When a workflow_run or check_run event arrives
    Then the run exits 1, "reviewed" is "false", and the job summary gives the cause
    But when a workflow_dispatch run starts, it reviews with "readiness" "unknown"

    Examples:
      | list            |
      | check runs      |
      | commit statuses |

  @test
  Scenario: The same state is reviewed once
    Given a comment by github-actions[bot] holds the head commit and the digest of its check states
    When another event for the head commit arrives
    Then the run exits 0 with skipped-reason "already-reviewed"

  # tests/checks.test.ts
  @test
  Scenario Outline: Check runs map to buckets
    When a check run has the status <status> and the conclusion <conclusion>
    Then its bucket is <bucket>

    Examples:
      | status      | conclusion      | bucket   |
      | completed   | success         | pass     |
      | completed   | skipped         | skipping |
      | completed   | neutral         | skipping |
      | completed   | failure         | fail     |
      | completed   | timed_out       | fail     |
      | completed   | action_required | fail     |
      | completed   | cancelled       | cancel   |
      | completed   | an unknown one  | pending  |
      | queued      | none            | pending  |

  @test
  Scenario Outline: Commit statuses map to buckets
    When an entry of statuses[] has the state <state>
    Then its bucket is <bucket>
    And the combined state is never read

    Examples:
      | state   | bucket  |
      | success | pass    |
      | failure | fail    |
      | error   | fail    |
      | pending | pending |

  @test
  Scenario Outline: The recorded cases give the readiness the plugin's evaluations expect
    When readiness is computed for <case>
    Then the value is <value>

    Examples:
      | case                 | value     |
      | failing-checks       | not ready |
      | unreadable-logs      | not ready |
      | passing-checks       | ready     |
      | pending-checks       | unknown   |
      | no-checks            | unknown   |
      | multiple-prs, #1458  | ready     |
      | multiple-prs, #1459  | unknown   |

  @test
  Scenario Outline: The reason says why
    Given <checks>
    Then the readiness line ends with "<value> — <reason>"

    Examples:
      | checks                                 | value     | reason                    |
      | the recorded checks of #1457           | not ready | 7 checks failed           |
      | two passed checks and one skipped      | ready     | 2 checks passed, 1 skipped |
      | one failed check and one still running | not ready | 1 failed, 1 still running |
      | one cancelled check                    | not ready | 1 check cancelled         |
      | a check list that could not be read    | unknown   | checks could not be read  |

  # tests/review.test.ts
  @test
  Scenario: Every page of check runs is read
    Given 130 check runs on two pages joined by a Link header
    When the checks are read
    Then all 130 are counted

  # tests/http.test.ts
  @test
  Scenario: A request that never answers is aborted and retried
    When GitHub does not answer a request within 20 seconds
    Then the request is aborted and tried again up to 4 times

  @test
  Scenario Outline: Retry-After is honored
    Given GitHub answers 429 with "Retry-After: <value>"
    Then the next try starts 7 seconds later

    Examples:
      | value                                   |
      | 7                                       |
      | an HTTP date 7 seconds from now         |

  @test
  Scenario: The GitHub client reaches only the GitHub API
    When it is asked for https://evil.example/x
    Then it refuses before sending anything

  # tests/runtime.test.ts and tests/review.test.ts
  @test
  Scenario: A check name cannot run a workflow command
    Given checks named "::set-output name=x::y", "::error::boom", and "##[error]boom"
    When the log and the job summary are written
    Then no line is a workflow command

  # tests/config.test.ts and tests/review.test.ts
  @test
  Scenario: An invalid configuration is visible
    Given the configuration file holds "maxModelReviews": "five"
    When the Action runs
    Then the default is used, the job summary shows a configuration error, and the run exits 1

  @local
  Scenario: The recorded fixtures are unchanged copies
    Given a clone of Calavera at commit f7914e3
    When each folder in tests/fixtures/recorded/ is compared with the origin its README names
    Then "git diff --no-index" reports no difference

  @ci
  Scenario: The committed bundle runs
    When CI runs the Action on its own pull request
    Then "reviewed" is "false" and "skipped-reason" is "unsupported-event"
