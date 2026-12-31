import { expect, test } from "vite-plus/test";
import { gatherFacts } from "../src/facts.ts";
import type { GitHub, PullRequest } from "../src/github.ts";
import { projectFolder } from "./support/project.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";

/** A GitHub without releases, and a project that uses actions/checkout. */
const github = (commits: unknown, diff: string | null) =>
  ({
    commits: async () => commits,
    diff: async () => diff,
    releases: async () => ({ releases: [], isCut: false }),
  }) as unknown as GitHub;
const workflow = { ".github/workflows/ci.yml": "      - uses: actions/checkout@v5\n" };
const gather = (commits: unknown, diff: string | null, pull: PullRequest) =>
  gatherFacts(github(commits, diff), pull, projectFolder(workflow));
const noRelease =
  "No release of `actions/checkout` after `5.0.0` up to `7.0.1` was found in `https://github.com/actions/checkout`.";
const partly = "Only the notes that the pull request quotes were read, and they are not complete.";

test("the recorded github-actions update", async () => {
  const { pull, commits, diff } = recordedPull("actions-update");
  expect(await gather(commits, diff, pull)).toEqual({
    ecosystem: "github-actions",
    updates: [
      {
        name: "actions/checkout",
        from: "5.0.0",
        to: "7.0.1",
        level: "major",
        type: "direct:production",
        security: false,
        tier: "A",
      },
    ],
    lockfileOnly: [],
    releases: expect.any(Array),
    sources: new Map([["actions/checkout", "https://github.com/actions/checkout"]]),
    sharedBy: new Map(),
    use: {
      packages: [],
      projectFiles: [".github/workflows/ci.yml"],
      skippedFolders: [],
      actions: [{ name: "actions/checkout", files: [".github/workflows/ci.yml"] }],
      unreadFiles: [],
      workarounds: [],
    },
    warnings: [],
    notes: [`${noRelease} ${partly}`],
    limits: [],
  });
});

test("a lockfile that is not read is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const diff = "--- a/web/yarn.lock\n+++ b/web/yarn.lock\n@@ -1 +1 @@\n-a\n+b\n";
  const { notes } = await gather(commits, diff, { ...pull, body: null });
  expect(notes).toEqual([
    "The changes in `web/yarn.lock` are not listed: only pnpm lockfiles are read.",
    noRelease,
  ]);
});

test("a pnpm lockfile in a format that is not read is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const file = (path: string, key: string) =>
    `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@ packages:\n-  /${key}1.0.0:\n+  /${key}2.0.0:\n`;
  const diff =
    file("pnpm-lock.yaml", "b/") +
    file("a/pnpm-lock.yaml", "@x/b/") +
    file("b/pnpm-lock.yaml", "b@");
  const { notes, lockfileOnly } = await gather(commits, diff, pull);
  expect(notes).toEqual([
    "The changes in `pnpm-lock.yaml` are not listed: its lockfile version is older than 6.",
    "The changes in `a/pnpm-lock.yaml` are not listed: its lockfile version is older than 6.",
    `${noRelease} ${partly}`,
  ]);
  expect(lockfileOnly).toEqual([{ name: "b", removed: ["1.0.0"], added: ["2.0.0"] }]);
});

test("the last Dependabot commit decides", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const [last] = commits;
  const message = last.commit.message.replaceAll("7.0.1", "6.0.0");
  const first = { ...last, commit: { ...last.commit, message } };
  const { updates } = await gather([first, last], null, pull);
  expect(updates).toMatchObject([{ to: "7.0.1" }]);
});

test("a binary lockfile is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const diff = "Binary files a/bun.lockb and b/bun.lockb differ\n";
  const { notes } = await gather(commits, diff, pull);
  expect(notes).toEqual([
    "The changes in `bun.lockb` are not listed: only pnpm lockfiles are read.",
    `${noRelease} ${partly}`,
  ]);
});

test.each([
  ["a person", { author: { login: "octocat", type: "User" } }, "contains commits not authored by"],
  ["nobody that GitHub knows", { author: null }, "contains commits not authored by Dependabot"],
  [
    "someone who uses Dependabot's address",
    { commit: { message: "x", verification: { verified: false } } },
    "GitHub could not verify its signature",
  ],
])("a commit by %s is named", async (_case, commit, expected) => {
  const { pull, commits } = recordedPull("actions-update");
  const { warnings, updates } = await gather(
    [...commits, { ...commits[0], ...commit }],
    null,
    pull,
  );
  expect(warnings.join("\n")).toContain(expected);
  expect(updates).toHaveLength(1);
});

test("release notes about packages that the project does not install are marked", async () => {
  const { pull, commits, diff } = recordedCase("passing-checks");
  const link = "[devalue](https://github.com/sveltejs/devalue";
  const [commit] = commits as { commit: { message: string } }[];
  const message = commit!.commit.message.replaceAll(link, `${link}/tree/HEAD/packages/lib-devalue`);
  const files = {
    "package.json": JSON.stringify({ devDependencies: { devalue: "5.9.0" } }),
    "pnpm-lock.yaml": "packages:\n\n  devalue@5.9.0: {}\n",
  };
  const notes = "- lib-other: x\n- lib-devalue: y\n";
  const server = {
    ...github([{ ...commit, commit: { ...commit!.commit, message } }], diff),
    releases: async () => ({
      releases: [{ tag_name: "v5.9.3", name: "", body: notes, draft: false, prerelease: false }],
      isCut: false,
    }),
    folders: async () => ["lib-devalue", "lib-other"],
  } as unknown as GitHub;
  const { releases } = await gatherFacts(server, { ...pull, body: "" }, projectFolder(files));
  expect(
    releases.flatMap(({ items }) => items.map(({ text, otherPackages }) => [text, otherPackages])),
  ).toEqual([
    ["lib-other: x", ["lib-other"]],
    ["lib-devalue: y", undefined],
  ]);
});

test("two packages with the same release notes are read as one", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const [commit] = commits as { commit: object }[];
  const names = ["playwright", "@playwright/test"];
  const link = "(https://github.com/microsoft/playwright)";
  const message = [
    `Bumps ${names.map((name) => `[${name}]${link}`).join(" and ")}. These dependencies needed to be updated together.`,
    ...names.map((name) => `Updates \`${name}\` from 1.65.2 to 1.66.1`),
    `---\nupdated-dependencies:\n${names
      .map(
        (name) =>
          `- dependency-name: ${JSON.stringify(name)}\n  dependency-version: 1.66.1\n  dependency-type: direct:development\n  update-type: version-update:semver-minor`,
      )
      .join("\n")}\n...\n`,
  ].join("\n\n");
  const files = {
    "package.json": JSON.stringify({
      devDependencies: Object.fromEntries(names.map((name) => [name, "1.65.2"])),
    }),
    "a.ts": 'import { chromium } from "playwright";',
    "b.ts": 'import { test } from "@playwright/test";',
  };
  const server = {
    ...github([{ ...commit, commit: { ...commit!.commit, message } }], ""),
    releases: async () => ({
      releases: [{ tag_name: "v1.66.1", name: "", body: "- Fixes it\n", draft: false }],
      isCut: false,
    }),
  } as unknown as GitHub;
  const facts = await gatherFacts(
    server,
    { ...pull, body: "", head: { ...pull.head, ref: "dependabot/npm_and_yarn/playwright" } },
    projectFolder(files),
  );
  expect(facts.updates.map(({ name }) => name)).toEqual(names);
  expect(facts.sharedBy).toEqual(new Map([["playwright", ["@playwright/test"]]]));
  expect(facts.releases.map((release) => release.package)).toEqual(["playwright"]);
  expect(facts.use.packages.map(({ name, files: found }) => [name, found])).toEqual([
    ["playwright", ["b.ts", "a.ts"]],
  ]);
});
