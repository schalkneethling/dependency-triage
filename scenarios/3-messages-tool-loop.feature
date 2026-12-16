Feature: Messages API tool loop and structured findings on Haiku 5.5 and Sonnet 5.5
  The probe in spikes/3/probe.mjs runs a three-tool loop with a structured
  final answer through plain `fetch`. Scenarios tagged @stub are automated in
  spikes/3/probe.test.mjs against the local stub in spikes/3/stub-server.mjs.
  Scenarios tagged @manual need live calls with the owner's Anthropic key.
  They are not automated because each run costs money (at most $0.6379, see
  docs/spikes/3-messages-tool-loop.md) and needs a key that only the owner
  holds. They are the manual QA guide for the owner step.

  Background:
    Given the fixture project in spikes/3/fixture-project
    And the fictional update of @fixture/tiny-serializer from 2.4.1 to 3.0.0 with items i1, i2 and i3

  @stub
  Scenario: The loop runs the tools in order and returns validated findings
    Given the stub answers with a read_release_notes call, then a search_code and a read_file call in one turn, then a structured answer
    When the probe runs the loop
    Then the second request replays the first assistant turn unchanged, thinking block included
    And the third request answers both tool calls in one user message, in call order
    And the findings for i1, i2 and i3 pass validation

  @stub
  Scenario Outline: The loop stops without findings on a stop reason it cannot use
    Given the stub answers the first request with stop_reason "<stop reason>"
    When the probe runs the loop
    Then the loop status is "<status>"
    And no findings are returned

    Examples:
      | stop reason | status     |
      | max_tokens  | max_tokens |
      | refusal     | refusal    |

  @stub
  Scenario Outline: A 429 is retried within the request cap
    Given the stub answers the first request with a 429 <header>
    When the probe runs the loop
    Then the probe waits <wait> before it sends the request again
    And the 429 counts toward the loop's request cap

    Examples:
      | header                  | wait                          |
      | with retry-after "2"    | 2,000 milliseconds            |
      | without retry-after     | a jittered exponential backoff |

  @stub
  Scenario: The caps stop the loop before it overspends
    Given the stub always answers with another tool call
    When the probe runs the loop
    Then the probe sends at most 8 requests and reports the request cap

  @stub
  Scenario: A dry run sends nothing and prints the worst-case cost
    When the owner runs the probe without --live
    Then no request is sent
    And the output gives the worst-case cost for the whole run

  # Manual: needs the owner's key and spends money.
  @manual
  Scenario: Recorded request and response pairs for a full loop on each model
    When the owner runs the probe with --live
    Then tests/fixtures/recorded/anthropic/loop-claude-haiku-5-5 and loop-claude-sonnet-5-5 hold one file per request
    And no file under tests/fixtures/recorded/anthropic holds the API key

  # Manual: needs the owner's key and spends money.
  @manual
  Scenario: The accepted output_config.format object is recorded
    When the owner runs the probe with --live
    And both loops end with stop_reason "end_turn"
    Then the write-up gives the output_config.format object from the recorded request, with the docs link it was copied from

  # Manual: needs the owner's key and spends money.
  @manual
  Scenario: Forced tool_choice on Sonnet 5.5
    Given a request to claude-sonnet-5-5 with tool_choice set to force read_release_notes
    When it is sent
    Then the write-up records the status code and error body
    And the plan's claim is marked verified or struck

  Scenario: The documented context window replaces the unsourced claim
    Given the models overview page read on 2026-12-15
    Then the write-up gives the context window of both models with the link

  # Manual: needs the owner's key and spends money.
  @manual
  Scenario: The cached prefix is read on the second request
    Given the same system prompt and tool definitions sent twice with cache_control {"type": "ephemeral"}
    When the second response arrives
    Then usage.cache_read_input_tokens is above zero, or the write-up explains why not

  # Manual: needs a live endpoint; the request itself is rejected before billing.
  @manual
  Scenario: An invalid key returns a 401
    Given a request with the key sk-invalid
    When it is sent
    Then the write-up records the 401 status, the error body, and whether a retry-after header is present

  Scenario: Thinking, effort and the client choice are stated
    Then the write-up states the thinking and effort settings used and why
    And it recommends plain fetch or the SDK with the reasons
