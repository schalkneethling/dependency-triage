# Issue #1: triggers, secrets, tokens, and a root node24 action runtime for Dependabot
# pull requests.
#
# Scenarios tagged @manual-qa need a public scratch repository on GitHub, a Dependabot
# pull request, and live workflow runs. They are not automated because they depend on
# GitHub's hosted platform behavior, which no local stub can stand in for, and because
# they need the owner's repositories, secrets, and (for the check run) a GitHub App.
# The owner steps in docs/spikes/1-triggers-secrets-runtime.md run them in order.
#
# Scenarios tagged @local are settled on this machine; the write-up names the evidence.
# Scenarios tagged @stub are exercised by node --test against spikes/1/stub-server.mjs.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: Trigger, secret, token, and runtime facts for reviewing Dependabot pull requests

  Background:
    Given a public scratch repository built from spikes/1/runtime-probe, spikes/1/scratch-repo, and spikes/1/oidc-claims.mjs
    And the repository secret PROBE is "actions-store"
    And the Dependabot secret PROBE is "dependabot-store"
    And Dependabot has opened a pull request that updates actions/checkout

  @manual-qa
  Scenario: An external check run on a head commit that already has Actions runs
    Given the pull request's head commit has runs from CI A, CI B, and CodeQL
    When spikes/1/post-check-run.mjs creates a completed check run on that commit as a GitHub App
    Then the write-up records whether a check_run run of the Probe workflow started, with its link or the absence of one
    And the trigger design keeps check_run out unless it fired

  @stub
  Scenario: The check-run helper refuses safely before it reaches GitHub
    Given the local stub answers like the GitHub REST API
    When post-check-run.mjs runs with an app that is not installed, or with an unknown commit SHA
    Then it stops at the refusing request, keeps the status code as the cause, and records no token

  @manual-qa
  Scenario: A commit status posted by hand
    When the owner posts a status with state "success" on the pull request's head commit
    Then the write-up records that a status run of the Probe workflow started
    And it names the payload field that holds the commit SHA

  @manual-qa
  Scenario Outline: The secret store each trigger reads
    When a <trigger> run of the Probe workflow prints which prefix PROBE starts with, never the value
    Then the write-up names the store that run read
    And the docs recommend exactly one store

    Examples:
      | trigger           |
      | workflow_run      |
      | schedule          |
      | workflow_dispatch |

  @manual-qa
  Scenario Outline: A default-branch-only environment and its secret
    Given an environment "dt-spike-default-branch" whose deployment branch policy allows only "main"
    And its environment secret PROBE is "environment-store"
    When a <trigger> run of the Probe environment workflow references the environment
    Then the write-up records whether the run received the environment secret

    Examples:
      | trigger      |
      | workflow_run |
      | schedule     |

  @manual-qa
  Scenario: Commenting with pull-requests write only
    Given a workflow_run run triggered by CI A on the Dependabot pull request
    When a job with only "pull-requests: write" lists the comments, creates one, and updates it
    Then the write-up records the status code of each call
    And it records whether "issues: write" is needed as well, using the job that has both

  @stub
  Scenario: The probe's comment calls report status codes without leaking the token
    Given the local stub answers like the GitHub REST API
    When the Probe workflow's shell functions create a comment and the create is refused with 403
    Then the step prints the status code and the x-accepted-github-permissions header
    And it skips the update and never prints the token

  @manual-qa
  Scenario Outline: A GitHub OIDC token for the Anthropic audience after a Dependabot pull request
    Given the Probe workflow's oidc-claims job has "permissions: id-token: write"
    When a <trigger> run requests a GitHub OIDC token for the audience "https://api.anthropic.com"
    Then the write-up records whether the request succeeded
    And when it did, the decoded sub with its format, ref, event_name, workflow_ref, repository_id, repository_owner_id, and runner_environment
    And no log line and no artifact holds the token or its signature

    Examples:
      | trigger           |
      | workflow_run      |
      | schedule          |
      | workflow_dispatch |
      | status            |

  @manual-qa
  Scenario: A Dependabot-triggered pull_request run requests a GitHub OIDC token
    Given CI A's oidc-claims job has "permissions: id-token: write"
    When the pull_request run that Dependabot triggered requests a GitHub OIDC token for "https://api.anthropic.com"
    Then the write-up records whether the request succeeded or failed, with the error text
    And when it succeeded, the same claims as the other runs
    And the write-up says whether the rule template must exclude pull_request

  @manual-qa
  Scenario: The recorded claims give the federation rule's values for dt-spike-1
    Given the claims recorded from a workflow_dispatch run of the Probe workflow on main
    And the repository and owner IDs read with gh api
    When the owner reads the sub and workflow_ref claims from the run log or the downloaded artifact
    Then the write-up shows the exact subject_prefix and workflow_ref for the rule that trusts anthropic-probe.yml
    And the repository_id and repository_owner_id claims equal the IDs read with gh api

  @stub
  Scenario: The claims script prints claims and never a token
    Given the local stub stands in for GitHub's token endpoint and answers with a fake JWT
    When spikes/1/oidc-claims.mjs requests a token, or is refused, or finds no request variables
    Then it prints and records the outcome and, on success, only the decoded claims
    And the test fails if the fake token, its signature, or the request token appears in the output or the recording
    And when a claim would carry the signature, it refuses to print or record anything

  @manual-qa
  Scenario: workflow_run payloads for a first run, a human re-run, and a run after a rebase
    When each workflow_run payload is printed by the Probe workflow
    Then the write-up lists pull_requests, actor.login, triggering_actor.login, head_sha, head_branch, and event for all three
    And it states whether the prefilter selected exactly the Dependabot runs

  @manual-qa
  Scenario: The prefilter excludes CodeQL runs on main
    Given a CodeQL run on a push to main and a scheduled CodeQL run
    When the prefilter "startsWith(github.event.workflow_run.head_branch, 'dependabot/') && github.event.workflow_run.event == 'pull_request'" is evaluated
    Then both runs are excluded

  @local
  Scenario: The vp pack bundle is one self-contained ESM file
    Given src/main.ts imports ./core/probe.ts and uses only Node.js built-ins
    When vp pack builds it with the configuration in spikes/1/runtime-probe/vite.config.ts
    Then dist/index.js is a single ESM file
    And its only imports are node:fs, node:path, and node:url
    And it runs with Node.js 24 and Node.js 26 from a folder that holds only action.yml and dist/index.js

  @manual-qa
  Scenario Outline: The bundle runs as a root node24 action
    Given action.yml declares runs.using "node24" and main "dist/index.js", and there is no node_modules folder
    When a workflow uses the action as <reference>
    Then the write-up records whether the action ran and the line from probe.ts appeared

    Examples:
      | reference          |
      | ./                 |
      | <owner>/<repo>@<sha> |

  @local
  Scenario: Paging check runs
    Given a head commit with more than 100 check runs
    When the check-runs endpoint is requested with per_page=100
    Then the write-up records the Link header form for the next page and the status and conclusion values

  @local
  Scenario: The combined status of a commit with no statuses
    When GET /repos/{owner}/{repo}/commits/{ref}/status is requested for a commit with no statuses
    Then the write-up records the combined state and the empty statuses array
    And later code maps statuses[] and ignores the combined state

  @manual-qa
  Scenario: GITHUB_TOKEN reads another public repository's releases
    When the scratch repository's GITHUB_TOKEN calls GET /repos/tauri-apps/tauri/releases?per_page=3
    Then the write-up records the status code and whether the token's repository scope matters

  @local
  Scenario: zizmor on a workflow_run workflow
    When zizmor audits the Probe workflow
    Then the write-up records the dangerous-triggers finding and the ignore-comment syntax from zizmor's docs, with the link
