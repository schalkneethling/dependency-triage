import { expect, test } from "vite-plus/test";
import { gatherFacts } from "../src/facts.ts";
import type { GitHub } from "../src/github.ts";
import { recordedPull } from "./support/recorded.ts";

/** A GitHub that answers only the two requests the facts need. */
const github = (commits: unknown, diff: string | null) =>
  ({ commits: async () => commits, diff: async () => diff }) as unknown as GitHub;

test("the recorded github-actions update", async () => {
  const { pull, commits, diff } = recordedPull("actions-update");
  expect(await gatherFacts(github(commits, diff), pull)).toEqual({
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
    notes: [],
  });
});

test("a lockfile that is not read is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const diff = "--- a/web/yarn.lock\n+++ b/web/yarn.lock\n@@ -1 +1 @@\n-a\n+b\n";
  const { notes } = await gatherFacts(github(commits, diff), { ...pull, body: null });
  expect(notes).toEqual([
    "The changes in `web/yarn.lock` are not listed: only pnpm lockfiles are read.",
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
  const { notes, lockfileOnly } = await gatherFacts(github(commits, diff), pull);
  expect(notes).toEqual([
    "The changes in `pnpm-lock.yaml` are not listed: its lockfile version is older than 6.",
    "The changes in `a/pnpm-lock.yaml` are not listed: its lockfile version is older than 6.",
  ]);
  expect(lockfileOnly).toEqual([{ name: "b", removed: ["1.0.0"], added: ["2.0.0"] }]);
});

test("the last Dependabot commit decides", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const [last] = commits;
  const message = last.commit.message.replaceAll("7.0.1", "6.0.0");
  const first = { ...last, commit: { ...last.commit, message } };
  const { updates } = await gatherFacts(github([first, last], null), pull);
  expect(updates).toMatchObject([{ to: "7.0.1" }]);
});

test("a binary lockfile is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const diff = "Binary files a/bun.lockb and b/bun.lockb differ\n";
  const { notes } = await gatherFacts(github(commits, diff), pull);
  expect(notes).toEqual([
    "The changes in `bun.lockb` are not listed: only pnpm lockfiles are read.",
  ]);
});
