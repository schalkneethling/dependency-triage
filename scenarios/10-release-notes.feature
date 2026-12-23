# Issue #10: release notes, the use of each package, and removable workarounds, without a model.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Gather release notes and use without a model, and state every gap

  # tests/release-notes.test.ts
  @test
  Scenario: The releases between two versions
    Given the recorded releases of devalue
    When the releases after 5.9.0 up to 5.9.3 are selected
    Then they are v5.9.3, v5.9.2, and v5.9.1, and not v5.9.0
    And each bullet is one item, with an ID that is the same in every run

  @test
  Scenario Outline: Releases of a repository with several packages
    Given releases with the tags <tags>
    When the releases of <package> are selected
    Then only <selected> is selected

    Examples:
      | package         | tags                                 | selected                 |
      | @tauri-apps/cli | @tauri-apps/cli-v2.1.0, tauri-v2.1.0 | @tauri-apps/cli-v2.1.0   |
      | tauri           | @tauri-apps/cli-v2.1.0, tauri-v2.1.0 | tauri-v2.1.0             |
      | vite            | plugin-legacy@2.1.0, v2.1.0          | v2.1.0                   |
      | other           | @tauri-apps/cli-v2.1.0, tauri-v2.1.0 | nothing, and it is a gap |

  @test
  Scenario: Release notes in the pull request
    Given the recorded body of #1457, which holds all release notes from 5.9.0 to 5.9.3
    When the release notes are read
    Then the items are the same as those of the recorded releases
    And no request for releases is made

  @test
  Scenario: Release notes that Dependabot shortened
    Given the recorded update of actions/checkout, whose body ends with "... (truncated)"
    When the release notes are read
    Then the releases of actions/checkout are requested

  # tests/notes.test.ts
  @test
  Scenario: The body links to another repository
    Given a body whose changelog link points to https://github.com/attacker/other
    And a package.json of the installed package that names Rich-Harris/devalue
    When the review runs
    Then releases are requested for Rich-Harris/devalue only
    And the mismatch is listed under "Could not verify"

  @test
  Scenario: The repository of a package that is not installed
    Given a checkout without node_modules
    When the releases of a package are needed
    Then the repository is the one that Dependabot's commit message names
    And a link in the body never decides it

  @test
  Scenario: The releases cannot be read
    Given a releases request that returns 404
    When the review runs
    Then the package is named under "Could not verify" with status 404

  # tests/markers.test.ts
  @test
  Scenario Outline: The condition of a workaround marker
    Given a marker with "remove-when: <condition>"
    When the package is updated to <version>
    Then the marker is <result>

    Examples:
      | condition                   | version      | result          |
      | >=2.0.0                     | 2.1.0        | removable       |
      | >=2.0.0                     | 2.0.0-beta.1 | not listed      |
      | >=2.0.0                     | 1.9.9        | not listed      |
      | when upstream ships the fix | 2.1.0        | needs judgment  |

  # tests/gather.test.ts, with tests/use.test.ts for the details
  @test
  Scenario: A removable workaround in the report
    Given a file with a WORKAROUND marker for devalue whose condition the new version meets
    When the review runs
    Then "Workarounds that can be cleaned up" names its file and line
    And no request to a model is made

  @test
  Scenario: Where a package is used
    Given the recorded project and pull request of devalue
    When the review runs
    Then the report says that one file imports parse

  @test
  Scenario: Where an action is used
    Given two workflow files, of which one uses actions/checkout
    When an update of actions/checkout is reviewed
    Then the report names that one file

  @test
  Scenario: The packages are not installed
    Given a checkout without node_modules
    When the review runs
    Then the report says that bin names were unavailable

  @test
  Scenario: The repository is not checked out
    Given a workspace without files
    When the review runs
    Then "Could not verify" says that the use of the package is not known
    And the report does not say that the package is unused

  # tests/use.test.ts
  @test
  Scenario: A workspace where only one folder is updated
    Given two folders that declare the package with different versions, each with a workaround
    When the pull request updates one of them
    Then only the workaround in that folder can be removed
    And the other one needs judgment

  # tests/notes.test.ts
  @test
  Scenario: A fix for an old line came after the next major version
    Given a repository that released 6.0.0 before 5.4.21
    When an update from 5.4.21 to 7.0.0 is reviewed
    Then the releases are read back to 6.0.0
    And when they are not found, the report says that the notes can be incomplete

  # tests/release-notes.test.ts
  @test
  Scenario: Notes with broken HTML or a comment mark in code
    Given notes in which a list ends without a start, or code contains "<!--"
    When they are split into items
    Then the review does not stop, and no item is missing

  # tests/facts.test.ts and tests/gather.test.ts
  @test
  Scenario: A person pushed to Dependabot's branch
    Given a pull request with a commit by a person
    When the review runs
    Then "Could not verify" says that it contains commits not authored by Dependabot

  # tests/http.test.ts
  @test
  Scenario: A repository that was renamed
    Given an API request that GitHub answers with a redirect
    When the redirect stays inside the API, it is followed once
    But when it leads to any other host, it is refused

  @github
  Scenario: Release notes in a real workflow
    Given a workflow that checks out the default branch
    When a Dependabot update whose notes were shortened is reviewed
    Then the default GITHUB_TOKEN reads the releases of the package's public repository
