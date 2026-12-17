Feature: SubQ Snap on release-note items (spike #2)
  The spike measures how SubQ Snap answers five questions about one
  release-note item: kind, breaking, security, touches_usage, and
  fixed_workaround. The probe in spikes/2/probe.mjs sends the requests and
  records them; spikes/2/analyze.mjs turns the recordings into the numbers
  these scenarios ask for.

  The scenarios tagged @stub run automatically in spikes/2/probe.test.mjs
  against the local stub server in spikes/2/stub-server.mjs. They prove that
  the probe sends, caps, records, and analyzes correctly. They say nothing
  about Snap itself, because the stub's probabilities are made up.

  The scenarios tagged @manual-qa are the guide for the owner's live run.
  They are not automated because each needs a real SubQ key from 1Password
  and a counted run that may be billed. The commands are in the "Owner steps"
  section of docs/spikes/2-snap.md.

  Background:
    Given the labelled item set in spikes/2/items.json
    And the question set built by spikes/2/questions.mjs

  # Safety of the probe itself

  @stub
  Scenario: The probe prints the plan and the worst-case cost before sending
    When the probe starts with --send
    Then it prints the number of requests, the estimated input tokens, and the cost under each published price
    And it prints all of this before the first request leaves the machine

  @stub
  Scenario: The probe never sends more requests than the cap
    Given a cap of 5 requests
    When the probe runs a plan of more than 5 requests
    Then exactly 5 requests reach the server
    And the probe reports that it stopped at the cap

  @stub
  Scenario: The probe stops on an error that a retry cannot fix
    Given the server answers a planned request with 401
    When the probe sends that request
    Then the probe records the response and stops without sending more

  @stub
  Scenario: The probe retries rate limits and server errors inside the cap
    Given the server answers the first attempt with 429 and the second with 529
    When the probe sends that request
    Then the third attempt succeeds
    And each attempt counts toward the request cap

  @stub
  Scenario: No recording contains the API key
    When the probe records every request and response
    Then no file under the recording folder contains the key
    And no recorded request has an Authorization or x-api-key header

  # Acceptance criteria from issue #2

  @stub @manual-qa
  Scenario: Repeat spread of each noul probability
    Given one item repeated in 20 identical requests
    When the probability for each noul question is collected
    Then the write-up gives minimum, maximum, and standard deviation per question
    And the write-up states the width the uncertain band must have

  @stub @manual-qa
  Scenario: Per-item, extra-question, and batched requests
    Given the same item sent alone, with the other four questions, and inside a batch of five items
    When the breaking probabilities are compared
    Then the write-up states whether they differ by more than the repeat spread
    And the write-up recommends per-item or batched requests

  @manual-qa
  Scenario: Observed price per million input tokens
    # Not automated: the account bill lives in the SubQ console, which only
    # the owner can read, and the run that produces it may cost money.
    Given a counted run of 200 requests
    When the account bill is read afterwards
    Then the write-up gives the charge per 1 million input tokens, or says the bill could not be read
    And the write-up replaces the unverified price with the observed value

  @stub @manual-qa
  Scenario: Confidence against the top probability on a choice answer
    Given a fixed_workaround request with options none, w1, w2
    When the answer is collected
    Then the write-up records what confidence does against the top probability
    And the write-up says plainly that noul answers carry no confidence

  @stub @manual-qa
  Scenario Outline: Invalid requests
    Given a request with <problem>
    When it is sent once
    Then the write-up records the status code and the error body shape

    Examples:
      | problem                       |
      | questions holding 257 entries |
      | an empty state                |
      | an invalid key                |

  @manual-qa
  Scenario: Final question wording and granularity
    Then the write-up ends with the final question wording and the recommendation on request granularity

  @stub @manual-qa
  Scenario: Every request and response is recorded without the key
    Then every request and response is saved under tests/fixtures/recorded/snap/
    And no file contains the API key
