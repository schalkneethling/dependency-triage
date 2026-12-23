# Issue #11: the scheduled sweep, the example workflow, the setup guide, and the marker skill.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# Scenarios tagged @ci are settled by the CI workflow, and @github ones on GitHub.
# This repository has no Cucumber runner; these scenarios are the QA guide.
#
# The owner decided on 2026-12-23 that v0.1.0 is released after #12 and #14, so the scenarios for
# the tag, the release, and the Marketplace listing are tagged @release and are not run yet.

Feature: Set the Action up from the README alone, and review also when no event arrives

  # tests/sweep.test.ts
  @test
  Scenario: The sweep reviews only what Dependabot opened from this repository
    Given two open pull requests by "dependabot[bot]" and one by "octocat"
    And one by "dependabot[bot]" whose branch is in a fork
    When a schedule event arrives
    Then the two pull requests by "dependabot[bot]" in this repository are reviewed
    And no check of the other two is read

  @test
  Scenario: The sweep covers a missed event
    Given an open Dependabot pull request whose checks have all finished
    And no event arrived after the last check
    When a schedule event arrives
    Then the review is posted

  @test
  Scenario: The sweep writes nothing when nothing changed
    Given an open Dependabot pull request whose comment holds the current review key
    When a schedule event arrives
    Then no request writes anything
    And "reviewed" is "false"

  @test
  Scenario: The sweep waits for checks like every other event
    Given an open Dependabot pull request with a check that is still running
    When a schedule event arrives
    Then nothing is written for it

  # tests/review.test.ts and tests/sweep.test.ts
  @test
  Scenario Outline: A workflow that is between two jobs is waited for
    Given every check in the list has passed
    And a workflow run on the head commit has not finished
    When <event> arrives
    Then nothing is written

    Examples:
      | event                                             |
      | a schedule event                                  |
      | a workflow_run event for another workflow         |
      | a check_run event for a check of another app      |

  @test
  Scenario: The sweep reviews the newest commit
    Given a Dependabot pull request that got a new commit after the sweep listed it
    When the sweep reaches it
    Then the review is for the new commit

  @test
  Scenario: A problem with one pull request does not stop the sweep
    Given two open Dependabot pull requests, and the checks of the first cannot be read
    When a schedule event arrives
    Then the second one is reviewed
    And the run exits 1 and names the first one

  # tests/example.test.ts
  @test
  Scenario Outline: The filter of the example workflow
    When <event> arrives
    Then the job <result>

    Examples:
      | event                                                                  | result      |
      | a workflow_run event for a pull request from a dependabot/ branch      | starts      |
      | a workflow_run event for a push to main by the CodeQL workflow         | is skipped  |
      | a workflow_run event for a pull request from feature/x                 | is skipped  |
      | a check_run event for a check on a dependabot/ branch                  | starts      |
      | a check_run event for a check on main                                  | is skipped  |
      | a status event for a commit on a dependabot/ branch                    | starts      |
      | a workflow_run event for a pull_request_target run on such a branch     | starts      |
      | a status event for a commit that no dependabot/ branch contains        | is skipped  |
      | a status event with the state "pending"                                | is skipped  |
      | a schedule event                                                       | starts      |
      | a workflow_dispatch event                                              | starts      |

  @test
  Scenario: The example workflow pins and limits what it runs
    When examples/dependency-triage.yml is read
    Then every action is pinned to a commit SHA of 40 characters with a version in a comment
    And it has the permissions that the README lists, and no others
    And every input is one of action.yml, or one that #12 or #14 adds

  # tests/markers-docs.test.ts
  @test
  Scenario: The docs and the parser agree on the marker
    When the marker line of the README and the one of skills/workaround-markers/SKILL.md are parsed
    Then both give the package, the description, the upstream URL, and the condition

  @test
  Scenario: The skill stands on its own
    When skills/workaround-markers/SKILL.md is read
    Then its frontmatter has a name and a description
    And it holds no CLAUDE_PLUGIN_ROOT and no path into plugins/

  # tests/example.test.ts
  @test
  Scenario: The federation rule in the README is the hardened one
    When the JSON rule of the README is read
    Then the subject ends without "*", and the audience is "https://api.anthropic.com"
    And the claims pin the repository, its owner, the workflow file, the branch, and the runner
    And the condition lists the five events that start the example workflow

  @test
  Scenario: No Anthropic API key
    When the README, the example, and action.yml are searched for ANTHROPIC_API_KEY
    Then nothing is found

  # .github/workflows/ci.yml
  @ci
  Scenario: The workflows are checked by zizmor
    When zizmor reads .github/workflows/, examples/, and action.yml
    Then it reports nothing, and the only exception in the example is the one for workflow_run

  @github
  Scenario: A real Dependabot pull request
    Given a repository that uses examples/dependency-triage.yml
    When the last check of a Dependabot pull request finishes
    Then one comment appears
    And after a failed job runs again, the same comment holds the new result

  @release
  Scenario: The release
    Given #12 and #14 are merged
    When v0.1.0 is tagged
    Then the freshness check of dist/ passes on that commit
    And the example names that commit and "v0.1.0"
