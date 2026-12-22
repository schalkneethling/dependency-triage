# Issue #7: the updates, their level and tier, and the lockfile-only changes.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Say in plain code what a Dependabot pull request changes

  # tests/updates.test.ts
  @test
  Scenario: A single update
    Given the recorded pull request #1457, which bumps devalue from 5.9.0 to 5.9.3
    When the updates are parsed
    Then there is one update: devalue, 5.9.0 to 5.9.3, patch, direct:development, tier B

  @test
  Scenario: A grouped update where the commit message contradicts itself
    Given the commit message of 93564d6, whose block lists @tauri-apps/cli as 2.12.5
    And its "Updates" sentence and the package.json hunk say 2.12.6
    When the updates are parsed
    Then there are three updates, and @tauri-apps/cli goes from 2.12.4 to 2.12.6
    And a note for the could-not-verify section says that the block lists 2.12.5

  @test
  Scenario: The two versions in the message differ and the diff shows none
    When the updates are parsed
    Then the version in the "Updates" sentence is used, and a note names both

  @test
  Scenario: The two versions in the message differ and the diff shows a third one
    When the updates are parsed
    Then the version in the diff is used, and a note names all three

  @test
  Scenario: One package is updated in several folders
    Given the block and the sentences list minimatch and zod several times, in different orders
    When the updates are parsed
    Then each old version is paired with its own new version, and repeats are listed once

  @test
  Scenario: The lockfile gets another copy of the package for another dependency
    Given Dependabot bumps "a" from 1.0.0 to 1.0.1, which the lockfile already had
    And the lockfile adds a@2.0.0 for another dependency
    When the updates are parsed
    Then the project's own entry in the lockfile decides: the new version is 1.0.1

  @test
  Scenario: A github-actions update
    Given a pull request that moves actions/checkout from one pinned commit to another
    When the updates are parsed
    Then the ecosystem is github-actions
    And the versions are 5.0.0 and 7.0.1, as in the trailing comments

  @test
  Scenario: A security fix
    Given Dependabot's sentence for a package ends with "This update includes a security fix."
    When the updates are parsed
    Then that package is tier A, whatever its type is

  @test
  Scenario: package.json holds a range with only a major version
    Given Dependabot bumps @types/node from 20.19.39 to 26.6.12
    And the package.json hunk goes from "^20" to "^26"
    When the updates are parsed
    Then the new version is 26.6.12, and there is no note

  @test
  Scenario: A package that is no longer needed
    Given the commit message says "Removes `websocket-driver`"
    When the updates are parsed
    Then websocket-driver is listed as removed

  @test
  Scenario: A change to a version range
    Given the title "Update numpy requirement from <2 to <3"
    When the updates are parsed
    Then the ranges are shown as they are written, the level is major, and there is no note

  # tests/semver.test.ts
  @test
  Scenario Outline: The level comes from the two versions
    When the level of <from> to <to> is computed
    Then it is <level>, and nothing is thrown

    Examples:
      | from          | to           | level      |
      | 1.9.0         | 2.0.0        | major      |
      | 4.13.0        | 4.14.0       | minor      |
      | 5.9.0         | 5.9.3        | patch      |
      | 1.0.0-beta.1  | 1.0.0-beta.2 | prerelease |
      | not-a-version | 1.0.0        | unknown    |

  # tests/tiers.test.ts
  @test
  Scenario Outline: The tier says how much attention an update gets
    When a <type> update of level <level> is given a tier
    Then the tier is <tier>

    Examples:
      | type               | level | tier |
      | direct:production  | patch | A    |
      | direct:development | patch | B    |
      | direct:development | major | A    |
      | indirect           | minor | C    |
      | indirect           | major | A    |

  # tests/lockfile.test.ts
  @test
  Scenario: Lockfile changes that the pull request does not name
    Given the recorded diff of #1457
    When the lockfile-only changes are listed
    Then they include postcss 8.5.28 to 8.5.31, rolldown, and nanoid
    And they include the additions shiki, smol-toml, and source-map-js
    And 15 @rolldown/binding-* packages share one line, with their count
    And devalue is not in the list

  # tests/facts.test.ts
  @test
  Scenario: A large group
    Given a pull request with five or more updates
    When the job summary is written
    Then the patch updates that are not tier A share one line, and the others are in the table

  @test
  Scenario: A lockfile that is not read
    Given the diff changes yarn.lock, or a pnpm lockfile older than version 6
    When the job summary is written
    Then the could-not-verify section names that lockfile

  # tests/review.test.ts
  @test
  Scenario: The diff is too large for GitHub to send
    Given GitHub answers the request for the diff with 406
    When the review runs
    Then the versions come from the commit message, and the summary says so

  @test
  Scenario: The commits or the diff cannot be read for another reason
    When the review runs
    Then the run exits 1 and "reviewed" is "false"

  @test
  Scenario: A new commit arrives while the commits and the diff are read
    When the review runs
    Then the run exits 0 with skipped-reason "stale-event", and no updates are listed

  @test
  Scenario: A person pushed a commit to Dependabot's branch
    Given that commit's message also holds an updated-dependencies block
    When the review runs
    Then only the block in Dependabot's own commit is read
