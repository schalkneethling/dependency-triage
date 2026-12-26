# Issue #13: The thresholds of a triage model come from labelled release notes.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# Scenarios tagged @manual are steps for a person, and CI never runs them.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Choose the thresholds of a triage model, and prove that they work

  @manual
  Scenario: The live run
    Given the labelled notes in "calibration/items.jsonl"
    When "calibration/record.ts" runs with a provider, a model, and "--send"
    Then it asks the provider about each note with the requests of the Action
    And it sends at most 10% more requests than there are notes
    And the answers are recorded without the key

  @manual
  Scenario: A collection that lacks notes
    Given a repository whose releases cannot be read
    When "calibration/collect.ts" runs
    Then it names the repository, and writes no pool
    And it writes the pool when it is started with "--allow-missing"

  @manual
  Scenario: The review of the labels
    Given the labels that were written before the provider saw a note
    When the owner reviews them
    Then the thresholds are chosen only after that review

  # tests/calibration-pool.test.ts
  @test
  Scenario: The project of a collected note
    Given two pull requests with the same release note
    When the notes are collected
    Then the note belongs to the project of the first pull request, whichever request ends first

  @test
  Scenario: A repository that is not public
    Given a package whose repository is private, or becomes private while its releases are read
    When the notes are collected
    Then the notes of that repository are left out, and the repository is named

  @test
  Scenario: Releases that cannot be read
    When the releases of a repository cannot be read
    Then the repository is named with the reason

  @test
  Scenario: Notes that the Action cannot find
    Given an update without a release for its new version
    When the notes are collected
    Then a message names the package, and it does not count as a failure

  @test
  Scenario: A folder without pull requests
    When the folder with the pages is missing, is a file, or has no pull requests
    Then the collection stops with an error

  # tests/calibration.test.ts
  @test
  Scenario: The labelled notes
    When "calibration/items.jsonl" is read
    Then it has at least 150 release notes, each with a label for each question
    And no repository has notes in both the tuning set and the held-out set

  @test
  Scenario: An unknown model
    When a calibration is started for a model that no adapter uses
    Then it stops before a request is sent, and names the known models

  @test
  Scenario: The recorded answers belong to the current questions
    When the labelled notes are triaged with the recorded answers
    Then each request has the hash that was recorded with its answer
    And a changed question fails the test until the live run is repeated

  @test
  Scenario: The thresholds follow the written rules
    Given the recorded answers of the tuning set
    When the thresholds are chosen
    Then they are those in "src/thresholds.json"
    And each band from "low" to "high" is at least 0.1 wide
    And no answer with a confidence below 0.6 counts
    And the file names the provider, the model, the date, and the number of notes

  @test
  Scenario: Breaking changes and security fixes in the held-out set
    Given the recorded answers and the committed thresholds
    When the held-out notes are triaged
    Then "breaking" or "security" is yes or uncertain for at least 95% of the breaking changes and security fixes
    And otherwise the report says that the target cannot be reached, and the owner decides
    And the test fails until the owner approves an exception for the model in the test

  @test
  Scenario: The share of candidates
    Given the held-out notes that were picked at random
    When they are triaged
    Then at most half of them are candidates
    And otherwise the report says that the model does not earn its place, and the owner decides

  @test
  Scenario: The report
    When the report is written
    Then it has the precision and the recall of each question at "low" and at "high", on the held-out set
    And the share of the notes that are uncertain
    And how many breaking changes and how many security fixes were caught, each on its own
    And the questions for which a yes is wrong too often
    And how "kind" answers for notes that are two kinds of change
