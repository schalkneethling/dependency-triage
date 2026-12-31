# Issue #9: one comment with the report for each pull request, replaced on a new review key, and marked as outdated.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# Scenarios tagged @github need a real pull request; they are settled by the first release (#11).
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Keep exactly one report on a pull request, for its current commit

  Background:
    Given pull request #1457 is open, by Dependabot, with the head commit c3e07ef
    And a report is a comment by "github-actions[bot]" with type "Bot"
    And its body starts with "<!-- dependency-review:report -->"

  # tests/post.test.ts
  @test
  Scenario: The first review
    Given the pull request has no report
    When the review runs
    Then one comment is posted, which starts with the marker and holds the data block
    And the data block has schema, headSha, checksDigest, readiness, engines, tokens, and modelReviews
    And the last line of the comment is the readiness line

  @test
  Scenario: A new review key replaces the report
    Given a report for another commit, or for other check states
    When the review runs
    Then that comment is updated with PATCH, and no comment is posted

  @test
  Scenario: A person pasted the marker
    Given a comment by octocat with type "User" whose body starts with the marker
    When the review runs
    Then that comment is left alone, and a new comment is posted

  @test
  Scenario: The same review key
    Given a report with the head commit and the digest of the current check states
    When an event starts the review
    Then nothing is written, and skipped-reason is "already-reviewed"

  @test
  Scenario Outline: A person asked for a review that does not run
    Given a workflow_dispatch run that ends with skipped-reason "<reason>"
    When the run ends
    Then a second comment says why there is no new report and what to do
    And it replaces the replies to earlier requests
    And the next report deletes it

    Examples:
      | reason           |
      | already-reviewed |
      | head-moved       |
      | checks-changed   |
      | not-open         |

  @test
  Scenario: A report appears while the requested review runs
    When a workflow_dispatch run finds a report with its review key right before it writes
    Then there is no reply, because that report is new

  @test
  Scenario: A person asked for a review of a pull request that is not from Dependabot
    When a workflow_dispatch run ends with skipped-reason "not-reviewable"
    Then nothing is written

  @test
  Scenario: The head moves while the review runs
    Given the head moves from c3e07ef to 9ab41d2 while the commits and the diff are read
    When the Action is about to write
    Then nothing is written, and skipped-reason is "head-moved"

  @test
  Scenario: The pull request is merged while the review runs
    When the Action is about to write
    Then nothing is written, and skipped-reason is "not-open"

  @test
  Scenario: A check gets another result while the review runs
    Given every check had passed when the run read them
    And one of them has failed since
    When the Action is about to write
    Then nothing is written, and skipped-reason is "checks-changed"

  @test
  Scenario Outline: The pull request changes while a refused write waits
    Given GitHub refuses the <method> with a rate limit, and a new commit arrives during the wait
    When the wait is over
    Then the Action looks at the head again and does not send the old report

    Examples:
      | method |
      | POST   |
      | PATCH  |

  @test
  Scenario: The pull request changes while the last look waits
    Given a rate limit delays the list of comments, and a new commit arrives during the wait
    When the Action is about to write
    Then nothing is written, because the head is read last

  @test
  Scenario: The report is deleted while it is updated
    Given the PATCH answers 404
    When the Action tries again
    Then it first looks at the head, the checks, and the comments again

  @test
  Scenario: Another run posted before this one writes
    Given two runs for two commits that both listed no report when they started
    When the second lists the comments again before it writes, and finds the report of the first
    Then the second updates it instead of posting

  @test
  Scenario: Another run for the same review key finished first
    Given the list before the write holds a report with the same review key
    When the Action is about to write
    Then nothing is written, and skipped-reason is "already-reviewed"

  @test
  Scenario: Two runs post at the same moment
    Given another run posts between this run's list and this run's POST
    When this run lists the comments after its POST
    Then the older report is deleted, and the newest is kept
    And a report that the other run already deleted is not an error

  @test
  Scenario: Two reports exist when a review starts
    When the review runs
    Then the newest report is updated, and the older one is deleted
    And the older one is also deleted when the newest already has the review key
    And the same holds when a PATCH that answered 502 was applied

  @test
  Scenario Outline: A POST that may have been applied
    Given the POST <outcome>
    When the write is handled
    Then it is not sent again, and the run exits 1 and names the failure
    And the job summary still holds the report
    And the next review can write again

    Examples:
      | outcome                         |
      | answers 502                     |
      | ends with a network error       |

  @test
  Scenario: A rate limit refuses the POST
    Given the POST answers 403 with Retry-After
    When the write is handled
    Then it is sent again after that time, because GitHub did not apply it

  @test
  Scenario Outline: Checks start on a new commit
    Given a report for c3e07ef, and the head is now 9ab41d2
    When a workflow_run event with the action <action> arrives for 9ab41d2
    Then the first lines of the report read "outdated: commit 9ab41d2 is being checked"
    And its readiness line is marked as stale, so that no reader takes it for the current one
    And no check is read, and no input that holds a key is read
    And skipped-reason is "checks-pending"

    Examples:
      | action      |
      | requested   |
      | in_progress |

  @test
  Scenario Outline: The report is not marked as outdated
    Given <situation>
    When a workflow_run event with the action requested arrives
    Then nothing is written

    Examples:
      | situation                                                      |
      | the pull request has no report                                 |
      | the report is for the head commit, and a job runs again        |
      | the report is already marked for this commit                   |
      | the event is for a commit that is not the head                 |
      | the head moves while a refused PATCH waits                     |
      | the pull request is not by Dependabot                          |

  @test
  Scenario: The branch returns to a commit that was reviewed
    Given a report for c3e07ef that was marked as outdated for 9ab41d2
    And the head is c3e07ef again, with the same check states
    When the review runs
    Then the report is replaced, and the outdated lines are gone

  @test
  Scenario: A person deletes the report
    Given the report counted 3 model reviews
    When the next review runs
    Then a new comment is posted, and its model-review count is 0

  @github
  Scenario: Runs of the same workflow wait for each other
    Given a workflow with a concurrency group and "queue: max"
    When the last checks of a pull request finish at the same moment
    Then the runs work one after the other, and no waiting run is canceled

  @test
  Scenario: The count of model reviews survives a new review and the outdated mark
    Given the report counted 3 model reviews
    When a new review key replaces it, or a new commit marks it as outdated
    Then the data block still says 3

  @test
  Scenario: Nothing secret is written
    When a review posts its comment
    Then no token, key, or request header is in the comment, the log, or the job summary

  @github
  Scenario: The Action posts on a real pull request
    Given a consumer repository whose workflow grants "pull-requests: write"
    When the last check of a Dependabot pull request finishes
    Then one comment appears, and a new push marks it as outdated
