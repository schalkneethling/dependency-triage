# Issue #5: the dependency map, copied from Calavera's dependency-review plugin and hardened so
# that a caller can trust "no importing files" and the marker list without reading the code.
#
# "The map runs" means: node src/core/dependency-map.ts --root <project> [--packages <names>].
# Every scenario tagged @local, except the last, has a test in tests/dependency-map.test.ts.
# Scenarios tagged @review are checked by reading the named file or the PR description.
# This repository has no Cucumber runner; these scenarios are the QA guide.

Feature: A dependency map that can run without a person checking its answers

  @local
  Scenario: Import text inside a string is not usage
    Given a test file whose strings contain: import { useState } from "react"
    When the map runs with "--packages react"
    Then react has no importing files

  @local
  Scenario: A regular expression does not start a comment
    Given a file that holds: const u = /\/\//; import a from "react";
    When the map runs with "--packages react"
    Then react is reported as imported by that file

  @local
  Scenario: Import text inside a template literal is not usage
    Given a file that holds: const t = `import x from "react"`;
    When the map runs with "--packages react"
    Then react has no importing files

  @local
  Scenario: Code inside a template literal substitution is usage
    Given a file that holds: const t = `${require("react").version}`;
    When the map runs with "--packages react"
    Then react is reported as imported by that file

  @local
  Scenario: Text between JSX tags does not hide the code after it
    Given a component whose JSX text holds an apostrophe, a backtick, and "//"
    And a later line in the same file that calls import("react")
    When the map runs with "--packages react"
    Then react is reported as imported by that file

  @local
  Scenario: The map does not list its own documentation or test fixtures as markers
    Given this repository's src/core/dependency-map.ts and tests/dependency-map.test.ts
    When the map runs on this repository
    Then the other workaround markers list neither file

  @local
  Scenario: Markers are read from comments only
    Given files that hold a WORKAROUND marker in a comment, and the same text in a string
    When the map runs
    Then only the markers in comments are listed, each with its file and line

  @local
  Scenario Outline: A flag with no value is an error
    When the map runs with "<arguments>"
    Then it exits with code 2
    And the message on standard error names "<flag>"

    Examples:
      | arguments         | flag       |
      | --root            | --root     |
      | --packages        | --packages |
      | --root --json     | --root     |
      | --packages --json | --packages |

  @local
  Scenario: Git mode and walk mode scan the same files
    Given a project with source files in src/, build/, and vendor/
    When the map runs once with a .git folder and once without it
    Then both runs scan the same file list
    And neither reads the files in build/ or vendor/
    And both name build and vendor under skipped folders

  @local
  Scenario: A failed Git command is visible in the output
    Given a project with a .git entry that Git cannot read
    When the map runs
    Then it walks the folders and reports the scan as "walk-git-failed"

  @local
  Scenario: A "*" range hides only workspace members
    Given a root package.json that declares a and b as "*" and has the workspaces field ["packages/*"]
    And a is the name of a package in packages/, and b the name of a test fixture
    When the map runs
    Then the output lists b and leaves out a

  @local
  Scenario: A file over the size limit is reported
    Given a source file of 1 MiB plus one byte
    When the map runs
    Then the output lists the file under skipped files with its size, 1048577 bytes
    And a source file of exactly 1 MiB is read and not listed

  @local
  Scenario: A tracked file that is not checked out is reported
    Given a Git repository that tracks a source file, and a checkout without that file
    When the map runs
    Then the output lists the file under skipped files with the reason "not checked out"

  @local
  Scenario: Missing bin names are reported
    Given a project with no node_modules and no lockfile that declares a package
    And the list of known commands does not have the package
    When the map runs
    Then the output says that the bin names were unavailable

  @local
  Scenario: The lockfile of npm names the commands
    Given a project with no node_modules, and a package-lock.json with the bin tsc for typescript
    And a package.json script that runs "tsc"
    When the map runs with "--packages typescript"
    Then the script is listed for typescript
    And the output says the bin name tsc came from package-lock.json

  @local
  Scenario: The lockfile of pnpm says that a package has commands
    Given a project with no node_modules, and a pnpm-lock.yaml with "hasBin: true" for vite-plus
    And a package.json script that runs "vp test"
    When the map runs with "--packages vite-plus"
    Then the script is listed for vite-plus
    And the output says the bin name vp came from the list of known commands

  @local
  Scenario: The lockfile of pnpm says that a package has no commands
    Given a project with no node_modules, and a pnpm-lock.yaml without "hasBin" for devalue
    When the map runs with "--packages devalue"
    Then the output says that devalue has no bin names, from pnpm-lock.yaml

  @local
  Scenario: A lockfile that leaves out commands is not believed
    Given a project with no node_modules, and a pnpm-lock.yaml without "hasBin" for typescript
    When the map runs with "--packages devalue"
    Then the output says that the bin names of devalue were unavailable

  @local
  Scenario: The list of known commands is older than the version in use
    Given a project with no node_modules, and a pnpm-lock.yaml with a newer typescript than the list
    And a package.json script that runs "tsc"
    When the map runs with "--packages typescript"
    Then the script is listed for typescript
    And the output says that the bin names were unavailable

  @local
  Scenario: Installed bin names match scripts
    Given the same project with node_modules/vite-plus/package.json, which declares the bin vp
    When the map runs with "--packages vite-plus"
    Then the script is listed for vite-plus
    And the output says the bin name vp came from node_modules/vite-plus/package.json

  @review
  Scenario: The Node.js version claim matches CI
    Given the header comment of src/core/dependency-map.ts
    When it is compared with node-version in .github/workflows/ci.yml
    Then both name Node.js 24

  @review
  Scenario: The PR records the origin and the reasons
    Given the PR description
    When it is read
    Then it names plugins/dependency-review/scripts/dependency-map.mjs, its test, and the Calavera commit they were copied at
    And it explains every change to the 63 copied tests
    And it says the lexer is hand-written because the job runs no third-party runtime code

  @local
  Scenario: The checks pass and dist/ does not change
    When "vp check", "vp test", and "vp pack" run
    Then all three exit with status 0
    And "git status" shows no change to dist/
