# Issue #12: SubQ Snap sorts the release notes, and code decides what its answers mean.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Sort release notes into routine changes and changes that need a closer look

  # tests/triage.test.ts
  @test
  Scenario: The recorded answers for devalue
    Given the recorded SubQ answers for the devalue 5.9.1, 5.9.2, and 5.9.3 items
    When the decision rules run
    Then each item has the result that the test lists
    And routine, candidate, and uncertain are each represented

  @test
  Scenario: The questions are the ones that the spike measured
    Given a project with the two workarounds of the spike
    When an item is triaged
    Then the questions are the same as in the recorded request

  @test
  Scenario Outline: The thresholds of a yes-or-no question
    # Example values. Those of a review are in src/thresholds.json (issue #13).
    Given the thresholds low 0.2 and high 0.8
    When the probability of "breaking" is <probability>
    Then the answer is <answer>

    Examples:
      | probability | answer    |
      | 0.19        | no        |
      | 0.2         | uncertain |
      | 0.5         | uncertain |
      | 0.8         | yes       |

  @test
  Scenario: The kind of change is not clear
    Given an answer for "kind" whose confidence is below the minimum
    When the decision rules run
    Then the item is uncertain, whatever option the answer picked

  @test
  Scenario: A long item is never called routine
    Given a release note with more than 2,000 characters
    When SubQ answers that the first 2,000 are routine
    Then the item is uncertain

  @test
  Scenario Outline: SubQ answers an item with an error
    When SubQ answers <status> for one item
    Then the item is skipped and the others are triaged
    And the comment says "one item could not be triaged" for its package

    Examples:
      | status |
      | 400    |
      | 413    |
      | 422    |

  @test
  Scenario Outline: An answer that is not valid
    When the answer for "breaking" is <value>
    Then it is rejected
    And the item is listed as not triaged, not as routine

    Examples:
      | value                 |
      | null                  |
      | a noul of text, "0.9" |

  @test
  Scenario: More items than one review may send
    Given 400 items and a "maxItems" of 300
    When triage runs
    Then 300 requests are sent, for the packages of tier A first
    And the other items are listed as not triaged, with a link to the releases

  @test
  Scenario: Several requests at a time
    When 50 items are triaged
    Then no more than 5 requests are in flight at any time

  @test
  Scenario: A slow provider
    When the items take more than 10 minutes
    Then the open requests and the waits between tries are stopped, and no further item is sent
    And the items without an answer are listed as not triaged

  @test
  Scenario: The rules depend only on the interface
    Given a fake provider that returns the recorded probabilities
    When the decision rules run
    Then the results are the same as those of the SubQ adapter

  # tests/providers.test.ts
  @test
  Scenario: The shared suite of every triage adapter
    Given the SubQ adapter with the recorded responses
    When the shared suite runs
    Then valid answers have the shape of the interface
    And 401 is "auth", 503 is "retryable", 422 is "invalid-item", and a mistyped answer is "invalid-answer"

  @test
  Scenario: The SubQ client reaches only SubQ
    When SubQ answers with a redirect to another host
    Then the redirect is not followed

  @test
  Scenario: A key with a line break
    When a request would be sent with it
    Then it is rejected without a request, and no message quotes the key

  @test
  Scenario: A 403 with a Retry-After header
    When SubQ answers 403 with a Retry-After header
    Then the key counts as rejected, and it is not tried again

  @test
  Scenario: An error whose body cannot be read
    When SubQ answers 401 and the connection breaks before the end of the body
    Then the key counts as rejected

  @test
  Scenario: SubQ is asked not to store the text
    When a request is sent
    Then it holds "store": false

  @test
  Scenario: Only the providers folder knows a provider
    When the source files outside src/providers are read
    Then none imports an adapter, names the SubQ host, or contains a model ID

  # tests/comment.test.ts
  @test
  Scenario: A breaking change in a package that the project does not use
    Given a "breaking" answer of 0.93 for a package that the map shows as unused
    When the report is written
    Then it says that no use was found, so the change should not impact the code of the project
    And it names what was not searched: workflows, shell scripts, and imports with a computed name
    And no model is asked about it

  @test
  Scenario: A breaking change when the search was not complete
    Given a folder that was not searched, or a package whose commands are not known
    When the report is written
    Then it says only that nothing was found

  @test
  Scenario: A change that is perhaps breaking
    Given a new feature with a "breaking" answer between the thresholds
    When the report is written
    Then it is quoted under "Breaking changes", not under "New features"

  @test
  Scenario: The heading of a quoted release note
    Given a release note below a heading in the release
    When the report quotes it
    Then the heading follows the version, as plain words and code
    And a release note without a heading has none

  # tests/snap.test.ts, which runs the whole Action
  @test
  Scenario: Only routine changes
    Given that every item is routine and every check passed
    When the review runs
    Then the brief overview is posted
    And no request goes to Anthropic

  @test
  Scenario: No SubQ key
    Given an empty "subq-api-key"
    When the review runs
    Then the comment says that the release notes were not analyzed, because no SubQ key reached the run
    And it names the Actions secrets as the place for the key
    And the sections that need no model are still posted

  @test
  Scenario Outline: SubQ rejects the key
    When SubQ answers <status>
    Then exactly one request is sent
    And the comment says that SubQ rejected the key, with the status and the error type

    Examples:
      | status |
      | 401    |
      | 402    |
      | 403    |

  @test
  Scenario: SubQ is down
    When SubQ answers 503 five times in a row
    Then no further item is sent
    And the comment says that SubQ did not answer (503), and links to the release notes
    And no other model is asked instead

  @test
  Scenario: The limit of reviews with a model
    Given a comment whose data block has "modelReviews": 5, and a "maxModelReviews" of 5
    When the review runs
    Then no request is sent to SubQ
    And the comment says that the limit was reached

  @test
  Scenario: A review with a model that is not posted
    Given a report whose data block has "modelReviews": 4
    When SubQ answers, and a new commit arrives before the report is written
    Then the report keeps its text, and its data block has "modelReviews": 5

  @test
  Scenario: An unknown provider
    Given a "triage-provider" that is not registered
    When the review starts
    Then it stops with a configuration error that lists the known providers
    And no key was read

  @test
  Scenario: A provider without thresholds
    Given a provider and model without an entry in thresholds.json
    When the review runs
    Then no request is sent to the provider
    And the comment says that triage is not calibrated for it

  # By hand, with a real key. Not run.
  @github
  Scenario: A real pull request
    Given a repository with the Actions secret SUBQ_API_KEY
    When the review runs on a Dependabot pull request
    Then the comment shows what SubQ found
    And the SubQ console shows the requests, without their text
