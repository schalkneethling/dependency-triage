# Issue #4: repository setup with Calavera, a Vite+ library, repository controls, CI, and the ADR.
#
# Scenarios tagged @local run on a developer machine from a clean clone.
# Scenarios tagged @ci are settled by the CI workflow on a pull request; the PR links the run.
# Scenarios tagged @owner need the owner's GitHub settings or 1Password, and the PR marks each
# one "not run" until the owner reports the result.
# Scenarios tagged @review are checked by reading the named file.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: A repository that builds, checks, and ships the Action as one committed bundle

  @local
  Scenario: A fresh clone passes every check and leaves dist/ unchanged
    Given a fresh clone on Node.js 24
    When "pnpm install", "vp check", "vp test", and "vp pack" run in order
    Then all four exit with status 0
    And "git status" shows no change to dist/

  @local
  Scenario Outline: Each check fails on a deliberate mistake
    Given <mistake>
    When "<command>" runs
    Then it exits with a non-zero status
    And its message names "<file>"

    Examples:
      | mistake                                                          | command  | file               |
      | the stub test expects text that startMessage does not return     | vp test  | tests/main.test.ts |
      | the line const n: number = "x"; is added to src/main.ts           | vp check | src/main.ts        |
      | a debugger statement is added to src/main.ts                     | vp check | src/main.ts        |

  @review
  Scenario: The PR records what the template wrote
    Given the scaffold from "create-project-calavera --new vite:library"
    When the PR description is read
    Then it records the vite-plus catalog entry pinned to 1.11.1, the vp scripts, the dts.generator "tsrs" line, vite.config.ts, and where Vitest finds its tests
    And each is copied from the generated files in the first commit

  @local
  Scenario: The bundle has no type declarations
    Given vite.config.ts sets dts to false and Vite+ is 1.11.1
    When "vp pack" runs
    Then it writes dist/index.js and exits with status 0
    And dist/ holds no declaration files

  @local
  Scenario: The bundle imports only Node.js built-ins
    Given the committed dist/index.js
    When it is read
    Then it is one ES module that imports nothing except Node.js built-in modules
    And tests/bundle.test.ts fails if it imports anything else
    And package.json has no "dependencies" field

  @local
  Scenario: Calavera writes the repository controls
    Given calavera.config.json selects github-repository-controls, knip, varlock, stryker, and skill-calavera
    When the dry run and then apply run
    Then the PR shows the dry-run output
    And the written files include .github/repository-controls.json, .github/dependabot.yml, scripts/repository-controls.mjs, and docs/repository-controls.md

  @owner
  Scenario: The SubQ key resolves from 1Password and nothing else is stored
    Given the edited .env.schema and the 1Password item op://dev/SUBQ_API_KEY/SUBQ_API_KEY
    When the owner runs "pnpm env:load"
    Then SUBQ_API_KEY resolves and is shown as sensitive
    And the committed .env.schema holds only op:// references and declares no Anthropic key
    And no .env file with a key value is committed

  @ci
  Scenario: A source change committed without a rebuild fails the freshness check
    Given a change to src/main.ts committed without running vp pack
    When CI runs
    Then the step "Check that dist/ is fresh" fails and names dist/index.js
    And it passes once vp pack has run and the new dist/index.js is committed

  @ci
  Scenario: CI runs every check with read-only permissions and pinned actions
    Given a pull request against main
    When CI runs
    Then the workflow runs vp check, vp test, vp pack, the freshness check, and the committed bundle as "uses: ./"
    And the workflow sets "permissions: contents: read"
    And every third-party "uses:" line pins a 40-character commit SHA

  @review
  Scenario: The action metadata sits at the repository root
    Given the committed action.yml
    When it is read
    Then it is at the repository root with runs.using "node24" and runs.main "dist/index.js"

  @owner
  Scenario: The owner applies the repository controls after the setup pull request merges
    Given the setup pull request has merged, so main has the workflow files in .github/workflows/
    When the owner runs "pnpm repo:controls:check" and then "pnpm repo:controls:apply" on main
    Then CodeQL default setup is configured for both actions and javascript-typescript
    And "pnpm repo:controls:check" afterwards reports no drift
    And the PR links the drift report and the apply result, marked "not run" until the owner reports

  @review
  Scenario: A required check is named only after CI has reported it
    Given CI has reported "Check, test, and build" and "Run the committed bundle" on the setup pull request
    When requiredChecks in calavera.config.json is read
    Then it names exactly those two checks
    And .github/repository-controls.json, regenerated by applying the recipe, names the same two

  @owner
  Scenario: Applying before the merge would block the merge
    Given main has no workflow files in .github/workflows/
    When the repository controls are applied
    Then GitHub does not detect the actions language, so CodeQL default setup is skipped
    And the ruleset still requires CodeQL results, which blocks every merge until the rule is removed by hand
    And the controls are therefore applied only after the setup pull request merges

  @review
  Scenario: Dependabot keeps the Action's own dependencies current
    Given the repository after setup
    When .github/dependabot.yml is read
    Then it is the file Calavera generated, so Dependabot opens pull requests that the Action can review

  @review
  Scenario: The license and the security policy
    Given LICENSE and SECURITY.md
    When they are read
    Then the license is the MIT text in pr-triage's LICENSE with the same holder
    And SECURITY.md says the job holds one API key (SubQ) and a short-lived Anthropic token from federation, runs no third-party runtime code, and names how to report a vulnerability

  @review
  Scenario: The ADR names alternatives and sources for each decision
    Given docs/adr/0001-setup-and-design.md
    When each decision is read
    Then it names the alternatives considered and links the spike write-up or vendor page it rests on
    And every "unverified" mark in the plan is resolved with a link or carried into a named issue

  @review
  Scenario: The ADR records the secrets, setup, Stryker, and tag decisions
    Given the ADR
    When it is read
    Then it names one secret store for the SubQ key, says whether an environment restricted to the default branch is recommended, and says that the copy in the Dependabot store was only the interim setup
    And it records setup with Calavera and Vite+, the bundle with its freshness check, pnpm, and whether Stryker with runner vitest is adopted, each with the reason
    And it names v0.1.0, says whether a moving v0 tag exists and who moves it, and says consumers should pin a full commit SHA

  @review
  Scenario: The ADR states the limits of the review and the follow-ups
    Given the ADR
    When it is read
    Then it says the review is advisory and that release-note text can contain injected instructions that make a breaking item look routine
    And it records the owner decisions, the dropped dependency notes, the two Calavera follow-ups, and the pr-triage follow-ups

  @review
  Scenario: The README has a heading for each section later issues fill
    Given README.md
    When it is read
    Then it has one heading each for setup, configuration, security, and workaround markers
    And each heading names the issue that fills it

  @review
  Scenario: Federation is the only route to Anthropic
    Given the sixth ADR decision
    When it is read
    Then it states that no Anthropic API key exists in any secret store
    And it lists the rule fields subject_prefix without a trailing "*", audience "https://api.anthropic.com", the claims repository_id, repository_owner_id, workflow_ref, ref, and runner_environment, a condition on event_name, oauth_scope "workspace:inference", token_lifetime_seconds 600, and a dedicated workspace
    And it gives four reasons nobody else can use the owner's credentials, names the residual trust and its mitigations, and names an API key in secrets as the rejected alternative
