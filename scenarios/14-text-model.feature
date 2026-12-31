# Issue #14: the connection to Claude, three read-only tools, and the checks on its findings.
#
# Scenarios tagged @test run under "vp test", in the file the tag's comment names.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Let a text model look at the code of the project, within fixed limits

  # tests/tools.test.ts
  @test
  Scenario Outline: read_file refuses what is outside its limits
    When the model calls read_file with <input>
    Then the result is an error, and it holds nothing from the file

    Examples:
      | input                                   |
      | the path "../.env"                      |
      | the path "/etc/passwd"                  |
      | the path of a symlink in the repository |
      | a path behind a symlinked folder        |
      | a path that is not in the file list     |
      | the lines 1 to 200                      |

  @test
  Scenario: search_code stays in the files of the package
    When the model calls search_code with a path outside the file list
    Then the result is an error, and no file is searched

  @test
  Scenario: search_code never treats its text as a pattern
    Given a file with the lines "a.*b" and "axxb"
    When the model searches for ".*"
    Then only the first line is a match

  @test
  Scenario: A tool has no way to the network, to a program, or to the environment
    When a test reads the module of the tools and everything that it imports
    Then none of them imports a module for the network or for programs, calls fetch, or reads process

  # tests/findings.test.ts and tests/package-files.test.ts
  @test
  Scenario Outline: A project that is not affected needs proof
    Given the model says that a change does not affect the project
    And <case>
    When the findings are checked
    Then the finding becomes "unable-to-determine"

    Examples:
      | case                                                            |
      | only the configuration of the project names the package         |
      | a file loads the package without a name, as in import "package" |
      | the tools refuse to read a file of the list                     |
      | the finding rests on no line and no search of the tools         |

  # tests/dependency-map.test.ts and tests/package-files.test.ts
  @test
  Scenario: The local files of a configuration file count as files of the package
    Given an "eslint.config.js" that imports "./rules/no-foo.js", which imports nothing from ESLint
    When search_code and read_file are called for "rules/no-foo.js"
    Then both can read it, with the same limits as for the other files

  # tests/package-files.test.ts and tests/findings.test.ts
  @test
  Scenario: A local import that cannot be followed
    Given a configuration file with an import whose path is computed
    When the files of the package are listed
    Then the list says that it is not complete, and why
    And a verdict that the project is not affected becomes "unable-to-determine"

  # tests/loop.test.ts
  @test
  Scenario Outline: A recorded loop is replayed
    Given the recorded loop of <model>
    When it is replayed
    Then the tools run in the recorded order, and give the recorded results
    And the findings pass every check

    Examples:
      | model             |
      | claude-haiku-5-5  |
      | claude-sonnet-5-5 |

  @test
  Scenario Outline: The model gives nothing that can be used
    When the loop ends with <end>
    Then there is no finding, and the result says why

    Examples:
      | end                                |
      | the stop reason "refusal"          |
      | the stop reason "max_tokens"       |
      | findings that do not fit the schema |

  @test
  Scenario: A fake adapter drives the loop
    Given a text-model adapter in the test that replays a list of tool calls
    When the loop runs
    Then the tools run, and their results go back in the same order
    And the limit of turns and the budget apply
    And no code for Anthropic is involved

  @test
  Scenario: The budget
    Given a budget of 400,000 input tokens, of which 399,000 are used
    When the next request could use more than the rest
    Then it is not sent

  @test
  Scenario: A request that is sent again costs again
    Given a budget that has room for one request
    When Anthropic answers 529
    Then the request is not sent a second time

  # tests/findings.test.ts
  @test
  Scenario: Evidence that no tool showed
    Given a finding "impacts" whose evidence names a line that no tool returned
    When the findings are checked
    Then the finding becomes "unable-to-determine"

  @test
  Scenario: A release note that was not sent
    Given a finding for a release note that was never sent
    When the findings are checked
    Then the finding is dropped, and the "Could not verify" section says so

  @test
  Scenario: Two words for one outcome
    When one finding says "does-not-impact" and another says "not-applicable"
    Then both become "not-affected"

  # tests/text-providers.test.ts
  @test
  Scenario Outline: An answer that is worth another try
    When Anthropic answers <status> <header> a "retry-after" header
    Then the request is sent again up to 3 times, after <wait>

    Examples:
      | status | header  | wait                        |
      | 429    | with    | the time that it says       |
      | 529    | with    | the time that it says       |
      | 429    | without | a random time that can grow |
      | 529    | without | a random time that can grow |

  # tests/http.test.ts
  @test
  Scenario Outline: The allowlist
    When a client for Anthropic is asked for <address>
    Then nothing is sent

    Examples:
      | address                               |
      | https://api.openai.com/v1/messages    |
      | https://attacker.example/             |

  # tests/text-providers.test.ts
  @test
  Scenario: A federation rule that refuses the run
    Given the recorded exchange that Anthropic answered with 401 "authentication_error"
    When the adapter takes a turn
    Then nothing is sent again
    And the reason for the comment says that the federation rule refused the run, and links to the authentication history

  @test
  Scenario: An access token that is about to expire
    Given an exchange with "expires_in" 120, and a clock that is 119 seconds further
    When the next request is prepared
    Then a new GitHub token is requested and exchanged first
    And the request carries the new access token

  @test
  Scenario: The tokens stay secret
    Given a fake GitHub token and a fake access token
    When a whole recorded loop runs
    Then the log has each token only in the command that masks it
    And no result, no reason for the comment, no request body, and no recording in the repository has one of them

  @test
  Scenario: Another adapter must pass the same tests
    When the shared suite runs against the Anthropic adapter
    Then text, tool calls, stop reasons, and errors have the form of the interface

  @test
  Scenario: Another model
    Given the input "text-model-escalated" with "claude-opus-5-5"
    When a turn has the role "escalated"
    Then the request names that model

  # tests/investigate.test.ts
  @test
  Scenario: Federation is not configured
    Given the four inputs for Anthropic are empty
    When a review runs
    Then the comment has every section that needs no model
    And it says that Anthropic federation is not configured
    And nothing is sent to GitHub's token service or to Anthropic

  @test
  Scenario: The gate does not pass
    When a run ends before the review
    Then nothing was sent to GitHub's token service, and the run did not read its address

  # tests/providers.test.ts
  @test
  Scenario: The Action has no Anthropic ID
    When a test reads the source, action.yml, and the bundle
    Then none has a rule, service account, workspace, or organization ID
    And none of the four inputs has a default

  @test
  Scenario: Only the adapters know their provider
    When a test reads every module outside src/providers/
    Then none imports an adapter, names the host of Anthropic, or has the ID of a Claude model

  # tests/tools.test.ts and tests/package-files.test.ts
  @test
  Scenario: A name that no listed file has
    Given a release note removes an option
    When Claude searches every listed file for it
    Then code also searches the other files of the project
    And Claude gets the names of at most 20 of them that have the text, and no line
    And a file that can hold a secret is named as not searched

  # tests/check-commands.test.ts
  @test
  Scenario: A check that runs a tool through other scripts
    Given a job runs "pnpm check", which leads to "playwright test" in one package
    When Claude gets the checks of the pull request
    Then it also gets that command and the folder where it runs

  @test
  Scenario: A step that code cannot follow for certain
    When a step or a script has an "if", a "||", or an option that is not known
    Then its text stays as it is, and no command behind it is named
