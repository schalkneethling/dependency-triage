import { describe, expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";
import { ecosystem, parseUpdates, readUses } from "../src/core/updates.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";

type Input = { message: string; body?: string; diff?: string };
const parse = ({ message, body = "", diff = "" }: Input) =>
  parseUpdates({ message, body, files: parseDiff(diff) });

const recorded = (folder: Parameters<typeof recordedPull>[0]) => {
  const { pull, commits, diff } = recordedPull(folder);
  const message: string = commits[0].commit.message;
  return { message, body: pull.body as string, diff, branch: pull.head.ref as string };
};

/** A commit message as Dependabot writes it. */
const message = (sentence: string, entries: string[]) =>
  `Bump something\n\n${sentence}\n\n---\nupdated-dependencies:\n${entries.join("\n")}\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>`;
const entry = (name: string, version: string, type = "direct:production", more = "") =>
  `- dependency-name: ${name}\n  dependency-version: ${version}\n  dependency-type: ${type}${more}`;
const manifest = (path: string, removed: string, added: string) =>
  `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${removed}\n+${added}\n`;

describe("recorded pull requests", () => {
  test("a single update: devalue 5.9.0 to 5.9.3", () => {
    const { pull, commits, diff } = recordedCase("failing-checks");
    const message = commits[0]!.commit.message;
    expect(parse({ message, body: pull.body, diff })).toEqual({
      updates: [
        {
          name: "devalue",
          from: "5.9.0",
          to: "5.9.3",
          level: "patch",
          type: "direct:development",
          security: false,
          tier: "B",
        },
      ],
      notes: [],
    });
  });

  test("a grouped update, where the diff corrects the commit block", () => {
    const { updates, notes } = parse(recorded("grouped-update"));
    expect(
      updates.map(({ name, from, to, type, level, tier }) => [name, from, to, type, level, tier]),
    ).toEqual([
      ["@tauri-apps/api", "2.12.4", "2.12.5", "direct:production", "patch", "A"],
      ["@tauri-apps/cli", "2.12.4", "2.12.6", "direct:development", "patch", "B"],
      ["@tauri-apps/plugin-notification", "2.8.0", "2.8.1", "direct:production", "patch", "A"],
    ]);
    expect(notes).toEqual([
      "The commit message lists `@tauri-apps/cli` as `2.12.5`, but the diff sets `2.12.6`.",
    ]);
  });

  test("the package.json hunk alone also corrects the commit block", () => {
    const input = recorded("grouped-update");
    const diff = input.diff.slice(0, input.diff.indexOf("diff --git a/pnpm-lock.yaml"));
    const { updates, notes } = parse({ ...input, diff });
    expect(updates[1]).toMatchObject({ name: "@tauri-apps/cli", from: "2.12.4", to: "2.12.6" });
    expect(notes).toHaveLength(1);
  });

  test("a github-actions update carries the version of the trailing comment", () => {
    const input = recorded("actions-update");
    expect(ecosystem(input.branch)).toBe("github-actions");
    const { updates, notes } = parse(input);
    expect(updates).toMatchObject([
      { name: "actions/checkout", from: "5.0.0", to: "7.0.1", level: "major", tier: "A" },
    ]);
    expect(notes).toEqual([]);
  });

  test("an indirect update is tier C", () => {
    expect(parse(recorded("indirect-update")).updates).toMatchObject([
      {
        name: "cross-spawn",
        from: "7.0.6",
        to: "7.1.2",
        type: "indirect",
        level: "minor",
        tier: "C",
      },
    ]);
  });
});

describe("the commit message", () => {
  test("a missing update-type is computed from the versions", () => {
    const text = message("Bumps [a](https://a.example) from 1.9.0 to 2.0.0.", [
      entry("a", "2.0.0"),
    ]);
    expect(parse({ message: text }).updates).toMatchObject([{ from: "1.9.0", level: "major" }]);
  });

  test("the update-type fills in for versions that cannot be compared", () => {
    const more = "\n  update-type: version-update:semver-minor";
    const text = message("Bumps [a](u) from 1.0.post1 to 1.1.post1.", [
      entry("a", "1.1.post1", "direct:development", more),
    ]);
    expect(parse({ message: text }).updates).toMatchObject([{ level: "minor", tier: "B" }]);
  });

  test("a version that is not a version gives the level unknown", () => {
    const text = message("Bumps [a](u) from not-a-version to x.", [entry("a", "x")]);
    expect(parse({ message: text }).updates).toMatchObject([
      { from: "not-a-version", to: "x", level: "unknown" },
    ]);
  });

  test("two versions of one package are matched in order", () => {
    const text = message(
      "Updates `picomatch` from 2.3.1 to 2.3.2\nUpdates `picomatch` from 4.0.1 to 4.0.2",
      [entry("picomatch", "2.3.2"), entry("picomatch", "4.0.2", "indirect")],
    );
    expect(parse({ message: text }).updates).toMatchObject([
      { from: "2.3.1", to: "2.3.2" },
      { from: "4.0.1", to: "4.0.2" },
    ]);
  });

  // Shortened from https://github.com/storybookjs/storybook/pull/38097.
  test("several folders repeat the sentences and the entries in different orders", () => {
    const text = message(
      [
        "Updates `minimatch` from 3.1.2 to 3.1.5",
        "Updates `zod` from 4.6.5 to 4.6.6",
        "Updates `minimatch` from 3.1.2 to 3.1.5",
        "Updates `minimatch` from 10.2.6 to 11.0.18",
        "Updates `zod` from 3.25.76 to 4.6.7",
      ].join("\n"),
      [
        entry("minimatch", "11.0.10"),
        entry("minimatch", "3.1.5", "indirect"),
        entry("minimatch", "3.1.5", "indirect"),
        entry("zod", "4.6.6"),
        entry("zod", "4.6.6"),
        entry("zod", "4.6.7"),
      ],
    );
    const diff =
      manifest("scripts/package.json", '"minimatch": "^10.0.1"', '"minimatch": "^11.0.18"') +
      manifest("scripts/package.json", '"zod": "^3.25.76"', '"zod": "^4.6.7"');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates.map(({ name, from, to, type }) => [name, from, to, type])).toEqual([
      ["minimatch", "3.1.2", "3.1.5", "indirect"],
      ["minimatch", "10.2.6", "11.0.18", "direct:production"],
      ["zod", "4.6.5", "4.6.6", "direct:production"],
      ["zod", "3.25.76", "4.6.7", "direct:production"],
    ]);
    expect(notes).toEqual([
      "The commit message lists `minimatch` as `11.0.10`, but the diff sets `11.0.18`.",
    ]);
  });

  test("the block's version is used when only that one is in the diff", () => {
    const text = message("Updates `a` from 1.0.0 to 1.0.2", [entry("a", "1.0.1")]);
    const diff = manifest("package.json", '"a": "1.0.0"', '"a": "1.0.1"');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ to: "1.0.1" }]);
    expect(notes).toEqual([
      "The commit message describes `a` as `1.0.2`, but the diff sets `1.0.1`.",
    ]);
  });

  test("the same update in two folders is listed once", () => {
    const text = message("Updates `a` from 1.0.0 to 1.0.1\nUpdates `a` from 1.0.0 to 1.0.1", [
      entry("a", "1.0.1"),
      entry("a", "1.0.1"),
    ]);
    expect(parse({ message: text }).updates).toHaveLength(1);
  });

  test("a commit hash in backticks is read without them", () => {
    const text = message("Bumps [a/b](u) from `08c6903` to `3d3c42e`.", [
      entry("a/b", "3d3c42e5aac5ba805825da76410c181273ba90b1"),
    ]);
    expect(parse({ message: text }).updates).toMatchObject([{ from: "08c6903", to: "3d3c42e" }]);
  });

  test("the sentence about a tagged commit does not hide the versions", () => {
    const sentence =
      "Bumps [a](u) from 1.0.0 to 1.0.1. This release includes the previously tagged commit.";
    const text = message(sentence, [entry("a", "1.0.1")]);
    expect(parse({ message: text }).updates).toMatchObject([{ from: "1.0.0", to: "1.0.1" }]);
  });

  // The first two are the titles of darg-labs/aumrie#48 and Vadym-Lopatka/mova-champ#7.
  test.each([
    ["Update a requirement from <2 to <3", "<2", "<3", "major"],
    ["Update a requirement from 3 to 7", "3", "7", "major"],
    ["deps: update a requirement from ^1.0.0 to ^1.2.0", "^1.0.0", "^1.2.0", "minor"],
    ["update a requirement from >=1.0,<2 to >=1.0,<3 in /api", ">=1.0,<2", ">=1.0,<3", "major"],
    ["update a requirement from ^1 || ^2 to ^1 || ^2 || ^3", "^1 || ^2", "^1 || ^2 || ^3", "major"],
    ["update a requirement to ^2.0.0", "", "^2.0.0", "unknown"],
  ])("a change to a version range is shown as it is written: %s", (title, from, to, level) => {
    const text = message("Updates the requirements on [a](u) to permit the latest version.", [
      entry("a", "7.1.0"),
    ]).replace("Bump something", title);
    const { updates, notes } = parse({ message: text });
    expect(updates).toMatchObject([{ from, to, level }]);
    expect(notes).toEqual([]);
  });

  test("a long hostile title is read quickly", () => {
    const title = "update ".repeat(4000) + " requirement from ".repeat(2000) + "1".repeat(6000);
    const text = message("Updates the requirements.", [entry("a", "1.0.0")]);
    const start = performance.now();
    parse({ message: text.replace("Bump something", title) });
    expect(performance.now() - start).toBeLessThan(1000);
  });

  // The ranges of https://github.com/hama-jp/hjks_viewer/pull/37.
  test.each([
    ["a range with only a major version", "^20", "^26", "26.6.12"],
    ["a range with two parts", "~26.5", "~26.6", "26.6.12"],
  ])("%s does not replace the version", (_case, removed, added, to) => {
    const text = message("Bumps [a](u) from 20.19.39 to 26.6.12.", [entry("a", to)]);
    const diff = manifest("package.json", `"a": "${removed}"`, `"a": "${added}"`);
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "20.19.39", to }]);
    expect(notes).toEqual([]);
  });

  test("another copy of the package in the lockfile does not replace the version", () => {
    const text = message("Bumps [a](u) from 10.4.3 to 11.2.0.", [entry("a", "11.2.0")]);
    const diff =
      manifest("package.json", '"a": "^10.4.3"', '"a": "^11.2.0"') +
      "--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@ packages:\n-  a@5.1.0:\n+  a@5.1.1:\n";
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "10.4.3", to: "11.2.0" }]);
    expect(notes).toEqual([]);
  });

  test("a lockfile that replaces the old version with another major decides", () => {
    const text = message("Bumps [a](u) from 1.0.0 to 1.0.1.", [entry("a", "1.0.1", "indirect")]);
    const lock = (...lines: string[]) =>
      `--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1,${lines.filter((line) => line.startsWith("-")).length} +1 @@ packages:\n${lines.join("\n")}\n`;
    const replaced = parse({ message: text, diff: lock("-  a@1.0.0:", "+  a@2.0.0:") });
    expect(replaced.updates).toMatchObject([{ to: "2.0.0", level: "major", tier: "A" }]);
    expect(replaced.notes).toHaveLength(1);

    // Two old copies: the new one can belong to either.
    const unclear = parse({
      message: text,
      diff: lock("-  a@1.0.0:", "-  a@1.9.0:", "+  a@2.0.0:"),
    });
    expect(unclear.updates).toMatchObject([{ to: "1.0.1", tier: "C" }]);
  });

  // The version that the pull request names was already in the lockfile, for another package, so
  // only the projects' own entries show it.
  test.each([
    ["another major version", "  a@1.0.0:", "  a@2.0.0:", []],
    ["another project's version", "  a@1.1.0:", "  a@1.2.0:", ["1.1.0", "1.2.0"]],
  ])("a project's own entry wins over %s", (_case, removed, added, other) => {
    const text = message("Bumps [a](u) from 1.0.0 to 1.0.1.", [entry("a", "1.0.1")]);
    const project = (from: string, to: string) => [
      " a:",
      "-  specifier: ^1",
      `-  version: ${from}(peer@3.0.0)`,
      "+  specifier: ^1",
      `+  version: ${to}(peer@3.0.0)`,
    ];
    const projects = [
      ...project("1.0.0", "1.0.1"),
      ...(other.length > 0 ? project(other[0]!, other[1]!) : []),
    ];
    const count = projects.length === 5 ? 3 : 6;
    const diff = `--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1,${count} +1,${count} @@ importers:\n${projects.join("\n")}\n@@ -20 +20 @@ packages:\n-${removed}\n+${added}\n`;
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "1.0.0", to: "1.0.1", level: "patch" }]);
    expect(notes).toEqual([]);
  });

  test("two folders with the same entry leave no doubt about the version in the diff", () => {
    const sentence = "Updates `a` from 1.0.0 to 1.0.1";
    const text = message(`${sentence}\n\n${sentence}`, [entry("a", "1.0.1"), entry("a", "1.0.1")]);
    const diff = ["x", "y"]
      .map((folder) => manifest(`${folder}/package.json`, '"a": "^1.0.0"', '"a": "^1.1.0"'))
      .join("");
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "1.0.0", to: "1.1.0", level: "minor" }]);
    expect(notes).toHaveLength(1);
  });

  test("two folders with different new versions keep the versions in the message", () => {
    const text = message("Updates `a` from 1.0.0 to 1.0.1\n\nUpdates `a` from 2.0.0 to 2.0.1", [
      entry("a", "1.0.1"),
      entry("a", "2.0.1"),
    ]);
    const diff = manifest("x/package.json", '"a": "^1.0.0"', '"a": "^1.1.0"');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ to: "1.0.1" }, { to: "2.0.1" }]);
    expect(notes).toEqual([]);
  });

  test.each([
    ["package.json", manifest("package.json", '"a": "^1.0.0"', '"a": "^1.0.3"')],
    [
      "the lockfile",
      "--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1 @@ packages:\n-  a@1.0.0:\n+  a@1.0.3:\n",
    ],
  ])("the only version in %s wins over two others in the message", (_case, diff) => {
    const text = message("Updates `a` from 1.0.0 to 1.0.2", [entry("a", "1.0.1")]);
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "1.0.0", to: "1.0.3" }]);
    expect(notes).toEqual([
      "The commit message gives `a` as `1.0.1` and `1.0.2`, but the diff sets `1.0.3`.",
    ]);
  });

  test("a range that fits both versions in the message does not settle it", () => {
    const text = message("Updates `a` from 1.0.0 to 2.0.2", [entry("a", "2.0.1")]);
    const diff = manifest("package.json", '"a": "^1"', '"a": "^2"');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ to: "2.0.2" }]);
    expect(notes).toEqual([expect.stringContaining("the diff does not confirm it")]);
  });

  // The message of https://github.com/beschetnova/mesto_social-network/pull/1, shortened.
  describe("a removed package", () => {
    const text = message("Removes `gone`\n\nUpdates `a` from 5.0.4 to 6.4.1", [
      entry("a", "6.4.1", "direct:development"),
      entry("gone", "", "indirect"),
    ]);

    test("is listed as removed", () => {
      expect(parse({ message: text })).toMatchObject({
        updates: [
          { name: "a", to: "6.4.1" },
          { name: "gone", from: "", to: "", level: "removed", tier: "C" },
        ],
        notes: [],
      });
    });

    test("takes its old version from the lockfile", () => {
      const diff =
        "--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +0,0 @@ packages:\n-  gone@0.7.4:\n";
      expect(parse({ message: text, diff }).updates[1]).toMatchObject({ from: "0.7.4", to: "" });
    });

    test("has its security sentence on the next line", () => {
      const body =
        "Removes `gone`\n **This update includes a security fix.**\nUpdates `a` from 5.0.4 to 6.4.1\n";
      expect(parse({ message: text, body }).updates).toMatchObject([
        { name: "a", security: false },
        { name: "gone", security: true, tier: "A" },
      ]);
    });
  });

  test("an unknown old version and a conflict without a diff are noted", () => {
    const text = message("Updates `a` to 1.0.2", [entry("a", "1.0.1")]);
    const { updates, notes } = parse({ message: text });
    expect(updates).toMatchObject([{ from: "", to: "1.0.2", level: "unknown" }]);
    expect(notes).toEqual([
      "The commit message gives two new versions of `a`, `1.0.1` and `1.0.2`. The second one is shown, and the diff does not confirm it.",
    ]);
  });

  test("an entry without a sentence keeps its version, and the old one is unknown", () => {
    const text = message("Bumps the x group with 2 updates: [a](u) from 1.0.0 to 2.0.0.", [
      entry("a", "1.0.1"),
      entry("b", "2.0.0", "indirect", "\n  update-type: version-update:semver-minor"),
    ]);
    const body = "Bumps [a](u) from 1.0.0 to 2.0.0. **This update includes a security fix.**";
    expect(parse({ message: text, body })).toMatchObject({
      updates: [
        { name: "a", from: "", to: "1.0.1", level: "unknown", security: false },
        { name: "b", from: "", to: "2.0.0", level: "minor", tier: "C" },
      ],
      notes: [],
    });
  });

  test("lines in the block that are not fields are skipped", () => {
    const text = message("Bumps [a](u) from 1.0.0 to 1.0.1.", [
      `# comment: x\n${entry("a", "1.0.1")}\n    nested: value\n  empty:`,
    ]);
    expect(parse({ message: text }).updates).toMatchObject([{ name: "a", to: "1.0.1" }]);
  });

  test("a message without the block gives no updates and says so", () => {
    for (const text of ["Bump a from 1.0.0 to 1.0.1", "", "Text\n---\nupdated-dependencies:\n"]) {
      expect(parse({ message: text })).toEqual({
        updates: [],
        notes: ["The commit message has no list of updated dependencies."],
      });
    }
  });
});

describe("what the diff decides", () => {
  const text = message("Bumps [a](u) from 1.0.0 to 1.1.0.", [entry("a", "1.1.0")]);

  test("a range in package.json gives its version", () => {
    const diff = manifest("package.json", '    "a": "^1.0.0",', '    "a": "~1.2.0",');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ from: "1.0.0", to: "1.2.0" }]);
    expect(notes).toHaveLength(1);
  });

  test.each([
    ["another package", manifest("package.json", '"b": "1.0.0"', '"b": "9.0.0"')],
    ["a range that is not one version", manifest("package.json", '"a": ">=1 <2"', '"a": ">=1 <3"')],
    ["a file that is not a manifest", manifest("data.json", '"a": "1.0.0"', '"a": "9.0.0"')],
    ["a different old version only", manifest("package.json", '"a": "0.9.0"', '"a": "1.1.0"')],
  ])("%s does not change the new version", (_case, diff) => {
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ to: "1.1.0" }]);
    expect(notes).toEqual([]);
  });

  test("two new versions in the diff, neither of them the stated one, are noted", () => {
    const diff =
      manifest("a/package.json", '"a": "1.0.0"', '"a": "1.2.0"') +
      manifest("b/package.json", '"a": "1.0.0"', '"a": "1.3.0"');
    const { updates, notes } = parse({ message: text, diff });
    expect(updates).toMatchObject([{ to: "1.1.0" }]);
    expect(notes).toEqual([
      "The commit message lists `a` as `1.1.0`, but the diff sets `1.2.0` and `1.3.0`.",
    ]);
  });

  describe("a workflow file", () => {
    const text = message("Bumps [github/codeql-action](u) from 3.0.0 to 4.0.0.", [
      entry("github/codeql-action", "4.0.0"),
    ]);
    const [oldHash, newHash] = ["1".repeat(40), "2".repeat(40)];
    const uses = (from: string, to: string, path = ".github/workflows/ci.yml") =>
      manifest(path, `      - uses: ${from}`, `      - uses: ${to}`);
    const newVersion = (diff: string) => parse({ message: text, diff }).updates[0]?.to;
    const action = "github/codeql-action";

    test.each([
      ["a pinned commit", `${action}@${oldHash} # v3.0.0`, `${action}@${newHash} # v4.0.1`],
      [
        "an older comment form",
        `${action}@${oldHash} # tag=v3.0.0`,
        `${action}@${newHash} # tag=v4.0.1`,
      ],
      ["a subfolder", `${action}/init@${oldHash} # v3.0.0`, `${action}/init@${newHash} # v4.0.1`],
      ["a tag", `${action}@v3.0.0`, `${action}@v4.0.1`],
      ["quotes", `"${action}@v3.0.0"`, `"${action}@v4.0.1"`],
      ["spaces before a comment", `${action}@v3   #   v3.0.0`, `${action}@v4   #   v4.0.1`],
    ])("%s gives the version", (_case, from, to) => {
      expect(newVersion(uses(from, to))).toBe("4.0.1");
      expect(newVersion(uses(from, to, "action.yaml"))).toBe("4.0.1");
    });

    test.each([
      ["more spaces after the dash", "-   uses: ", ""],
      ["a step in braces", "- { uses: ", " }"],
      ["a step in braces without spaces", "- {uses: ", "} # x"],
      ["other keys in the braces", "- { name: a, uses: ", ", with: { b: c } }"],
      [
        "a quoted text that looks like a use",
        `- { name: "x, uses: ${action}@v99, done", uses: `,
        ", id: 'a, b' }",
      ],
      ["the same in single quotes", `- { name: 'x, uses: ${action}@v99, done', uses: `, " }"],
    ])("%s is a use", (_case, before, after) => {
      const path = ".github/workflows/ci.yml";
      const lines = ["3.0.0", "4.0.1"].map((version) => `${before}${action}@v${version}${after}`);
      expect(newVersion(manifest(path, lines[0]!, lines[1]!))).toBe("4.0.1");
    });

    test("a comment and another key are not a use, and a long line takes no long time", () => {
      expect(readUses("# uses: a/b@v1", "a/b")).toBeUndefined();
      expect(readUses("- { name: x, reuses: a/b@v1 }", "a/b")).toBeUndefined();
      const start = performance.now();
      for (const part of [" ", ",", "{", '"', "'a\"", ", uses: a/b@v1", "#", " #"]) {
        const long = part.repeat(Math.ceil(125_000 / part.length));
        readUses(`- { ${long}\u2028x`, "a/b");
        readUses(`{${" uses:a@b,".repeat(6_000)}${long}y#`, "a/b");
        readUses(`uses: a/b@v1${long}\u2028x`, "a/b");
      }
      expect(performance.now() - start).toBeLessThan(2_000);
    });

    test.each([
      ["another action", `${action}-other@v3.0.0`, `${action}-other@v4.0.1`],
      ["a commit without a comment", `${action}@${oldHash}`, `${action}@${newHash}`],
      ["a comment that did not change", `${action}@${oldHash} # v3`, `${action}@${newHash} # v3`],
      ["a branch", `${action}@main`, `${action}@next`],
    ])("%s decides nothing", (_case, from, to) => {
      expect(newVersion(uses(from, to))).toBe("4.0.0");
    });

    test("a comment with only a major version does not replace the version", () => {
      const pinned = uses(`${action}@${oldHash} # v3`, `${action}@${newHash} # v4`);
      expect(parse({ message: text, diff: pinned })).toMatchObject({
        updates: [{ to: "4.0.0" }],
        notes: [],
      });
    });

    test("a file of another type decides nothing", () => {
      expect(newVersion(uses(`${action}@v3.0.0`, `${action}@v4.0.1`, "README.md"))).toBe("4.0.0");
    });
  });
});

describe("the security sentence", () => {
  const flag = "**This update includes a security fix.**";
  const flags = "**This update includes security fixes.**";

  test("a single update", () => {
    const text = message("Bumps [a](u) from 1.0.0 to 1.0.1.", [
      entry("a", "1.0.1", "direct:development"),
    ]);
    const body = `Bumps [a](u) from 1.0.0 to 1.0.1. ${flag}\n<details>`;
    expect(parse({ message: text, body }).updates).toMatchObject([{ security: true, tier: "A" }]);
    expect(parse({ message: text }).updates).toMatchObject([{ security: false, tier: "B" }]);
  });

  test("the sentence counts only at the end of Dependabot's own line", () => {
    const text = message("Bumps [a](u) from 1.0.0 to 1.0.1.", [
      entry("a", "1.0.1", "direct:development"),
    ]);
    for (const body of [`<li>${flag}</li>`, `Quoted: ${flag}`, `Bumps a. ${flag} Not.`]) {
      expect(parse({ message: text, body }).updates).toMatchObject([{ security: false }]);
    }
  });

  test("a grouped update flags only the package it names", () => {
    const text = message("Updates `a` from 1.0.0 to 1.0.1\nUpdates `b` from 1.0.0 to 1.0.1", [
      entry("a", "1.0.1", "direct:development"),
      entry("b", "1.0.1", "direct:development"),
    ]);
    const body = `Updates \`a\` from 1.0.0 to 1.0.1\nUpdates \`b\` from 1.0.0 to 1.0.1 ${flags}`;
    expect(parse({ message: text, body }).updates.map(({ security }) => security)).toEqual([
      false,
      true,
    ]);
  });
});

test.each([
  ["dependabot/npm_and_yarn/devalue-5.9.3", "npm"],
  ["dependabot-npm_and_yarn-devalue-5.9.3", "npm"],
  ["dependabot/github_actions/actions/checkout-7.0.1", "github-actions"],
  ["dependabot/uv/uv-58215dea25", "uv"],
  ["deps/docker/node-24", "docker"],
  ["feature", "unknown"],
])("the branch %s belongs to %s", (branch, expected) => {
  expect(ecosystem(branch)).toBe(expected);
});
