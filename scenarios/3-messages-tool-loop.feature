Feature: Messages API tool loop and structured findings on Haiku 5.5 and Sonnet 5.5, through Workload Identity Federation
  The probe in spikes/3/probe.mjs runs a three-tool loop with a structured
  final answer through plain `fetch`. It authenticates through Workload
  Identity Federation (WIF): inside a GitHub Actions job with
  "id-token: write", it fetches a GitHub JWT, exchanges it at
  /v1/oauth/token for a short-lived access token, and sends that as
  "authorization: Bearer". No Anthropic API key exists.

  Scenarios tagged @stub are automated in spikes/3/probe.test.mjs against
  spikes/3/stub-server.mjs, which plays GitHub's token endpoint, Anthropic's
  token exchange, and the Messages API. Scenarios tagged @manual run in the
  owner's throwaway repositories dt-spike-1 and dt-spike-1-consumer. They are
  not automated because they need a GitHub-signed JWT, a federation rule in
  the owner's Anthropic organization, and money (at most $0.6380 for the one
  billed run, see docs/spikes/3-messages-tool-loop.md). They are the manual QA
  guide for the owner steps.

  Background:
    Given the fixture project in spikes/3/fixture-project
    And the fictional update of @fixture/tiny-serializer from 2.4.1 to 3.0.0 with items i1, i2 and i3

  @stub
  Scenario: The loop runs the tools in order and returns validated findings
    Given the stub answers with a read_release_notes call, then a search_code and a read_file call in one turn, then a structured answer
    When the probe runs the loop
    Then every request carries "authorization: Bearer" and no x-api-key
    And the second request replays the first assistant turn unchanged, thinking block included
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
      | header                  | wait                           |
      | with retry-after "2"    | 2,000 milliseconds             |
      | without retry-after     | a jittered exponential backoff |

  @stub
  Scenario: A retry-after longer than the wait limit ends the retries
    Given the stub answers the first request with a 429 with retry-after "180"
    When the probe runs the loop
    Then the probe sends no retry
    And the loop reports the 429, with the reason the retry was skipped

  @stub
  Scenario: A finding may cite only lines a tool returned
    Given the tools returned lines 10 to 20 of src/session-store.js and line 1 of src/workarounds/strip-proto.js
    When the final answer cites src/session-store.js at line 999999, or a workaround at line 4 of src/workarounds/strip-proto.js
    Then validation drops that finding and names the unreturned path and line

  @stub
  Scenario: The caps stop the loop before it overspends
    Given the stub always answers with another tool call
    When the probe runs the loop
    Then the probe sends at most 8 requests and reports the request cap

  @stub
  Scenario: A dry run sends nothing and prints the worst-case cost
    When the owner runs the probe without --live outside a workflow
    Then no request is sent
    And the output gives the worst-case cost for the whole run, $0.6380

  @stub
  Scenario: The probe fetches the JWT, prints its claims, and exchanges it
    Given the stub plays GitHub's token endpoint and a federation rule that trusts anthropic-probe.yml on main
    When the probe runs in full mode
    Then it requests "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://api.anthropic.com" with "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN"
    And it prints the JWT's header and claims without the signature, and the rule "match" block they imply, before the exchange
    And it posts grant_type, assertion, federation_rule_id, organization_id, service_account_id and workspace_id to /v1/oauth/token
    And the recorded exchange shows an access_token that starts with "sk-ant-oat01-" and an expires_in, with the token itself replaced

  @stub
  Scenario: No token or federation ID reaches a recording or stdout
    Given the stub records every credential it hands out: the GitHub request token, each JWT and its signature, and each access token
    And the four federation IDs the probe sends
    When the probe runs in full mode or refusal mode
    Then no file under the recording folder and no printed line holds any of them
    And the recorded exchange body shows "[REDACTED]" for each federation ID

  @stub
  Scenario: A refused model lookup does not stop the Messages steps
    Given the stub answers model lookups with a 403
    When the probe runs in full mode
    Then the summary records the refused lookups
    And the tool loop still runs

  @stub
  Scenario: A response body that breaks mid-read is recorded
    Given the exchange response body breaks while it is read
    When the probe authenticates
    Then the exchange recording holds the status and the error, and the probe reports the failure without crashing

  @stub
  Scenario: The trusted workflow's time limit covers the worst case
    Given the probe's worst-case duration computed from its caps and timeouts
    Then each workflow's timeout-minutes is at least 5 minutes above it

  @stub
  Scenario Outline: A JWT the rule does not trust is refused, and no Messages request is sent
    Given the stub issues a JWT from <source>
    When the probe runs in refusal mode
    Then the exchange returns 401 authentication_error "Authentication failed"
    And the recording holds the status, the error body, and whether retry-after is present
    And the stub receives no Messages or Models request

    Examples:
      | source                                                  |
      | anthropic-probe-other.yml in dt-spike-1                 |
      | anthropic-probe-foreign.yml in dt-spike-1-consumer      |

  @stub
  Scenario: Refusal mode fails loudly when the rule accepts a JWT it should refuse
    Given the stub's rule accepts the JWT
    When the probe runs in refusal mode
    Then the probe exits with status 1 and prints a security finding
    And the access token is neither used nor recorded

  @stub
  Scenario: The access token is refreshed with a fresh GitHub JWT after it expires
    Given the stub's access tokens live for the lesser of 900 seconds and twice the JWT's remaining lifetime
    When the probe waits until the token has expired
    Then a Messages request with the old token gets a 401
    And the probe fetches a new JWT with a new jti, exchanges it, and a Messages request with the new token succeeds

  @stub
  Scenario: Before the rule exists, the claims are still printed
    Given the federation rule ID variable is the placeholder "none"
    When the probe runs in full mode
    Then it prints the claims and the rule "match" block
    And the exchange fails with a 400 and no Messages request is sent

  # Manual: needs a GitHub-signed JWT, the owner's federation rule, and money.
  @manual
  Scenario: Recorded request and response pairs for a full loop on each model
    When the owner dispatches anthropic-probe.yml in dt-spike-1 and downloads its artifact
    Then tests/fixtures/recorded/anthropic/anthropic-probe/loop-claude-haiku-5-5 and loop-claude-sonnet-5-5 hold one file per request
    And no file under tests/fixtures/recorded/anthropic holds the GitHub JWT or the access token

  # Manual: needs a GitHub-signed JWT, the owner's federation rule, and money.
  @manual
  Scenario: The exchange succeeds and Messages accepts the bearer token on both models
    Given the federation rule trusts anthropic-probe.yml on main in dt-spike-1
    When the owner dispatches anthropic-probe.yml
    Then the exchange returns an access_token that starts with "sk-ant-oat01-" and an expires_in, recorded with the token removed
    And the Messages calls with "authorization: Bearer" succeed on claude-haiku-5-5 and claude-sonnet-5-5

  # Manual: needs a GitHub-signed JWT from a second workflow file. Free.
  @manual
  Scenario: A second workflow file in the same repository is refused
    When the owner dispatches anthropic-probe-other.yml in dt-spike-1
    Then the exchange returns 401 authentication_error "Authentication failed"
    And the write-up records the body and whether retry-after is present

  # Manual: needs a GitHub-signed JWT from the second repository. Free.
  @manual
  Scenario: The second repository is refused
    When the owner dispatches anthropic-probe-foreign.yml in dt-spike-1-consumer
    Then the exchange returns 401 authentication_error
    And the Console's authentication history page is checked for the reason shown, and the result recorded

  # Manual: needs a live access token to expire inside a running job.
  @manual
  Scenario: A refresh after the access token expires
    Given the anthropic-probe.yml run is still going after its access token's lifetime
    When the probe fetches a fresh GitHub JWT from ACTIONS_ID_TOKEN_REQUEST_URL and exchanges it
    Then the second exchange succeeds and a Messages call with the new token succeeds
    And the write-up records the refresh steps

  # Manual: needs the trusted run, which spends money.
  @manual
  Scenario: The accepted output_config.format object is recorded
    When both loops in the anthropic-probe.yml run end with stop_reason "end_turn"
    Then the write-up gives the output_config.format object from the recorded request, with the docs link it was copied from

  # Manual: needs the trusted run, which spends money.
  @manual
  Scenario: Forced tool_choice on Sonnet 5.5
    Given a request to claude-sonnet-5-5 with tool_choice set to force read_release_notes
    When it is sent
    Then the write-up records the status code and error body
    And the plan's claim is marked verified or struck

  Scenario: The documented context window replaces the unsourced claim
    Given the models overview page read on 2026-12-15
    Then the write-up gives the context window of both models with the link

  # Manual: needs the trusted run, which spends money.
  @manual
  Scenario: The cached prefix is read on the second request
    Given the same system prompt and tool definitions sent twice with cache_control {"type": "ephemeral"}
    When the second response arrives
    Then usage.cache_read_input_tokens is above zero, or the write-up explains why not

  Scenario: Thinking, effort and the client choice are stated
    Then the write-up states the thinking and effort settings used and why
    And it recommends plain fetch or the SDK with the cost of each: the SDK's JWT file or token provider, and the exchange and refresh code plain fetch needs
