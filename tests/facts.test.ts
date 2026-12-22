import { expect, test } from "vite-plus/test";
import type { Update } from "../src/core/updates.ts";
import { type Facts, gatherFacts, updateSections } from "../src/facts.ts";
import type { GitHub } from "../src/github.ts";
import { recordedPull } from "./support/recorded.ts";

const update = (name: string, more: Partial<Update> = {}): Update => ({
  name,
  from: "1.0.0",
  to: "1.0.1",
  level: "patch",
  type: "direct:development",
  security: false,
  tier: "B",
  ...more,
});
const sections = (facts: Partial<Facts>) =>
  updateSections({ ecosystem: "npm", updates: [], lockfileOnly: [], notes: [], ...facts });

test("nothing to report gives no sections", () => {
  expect(sections({})).toEqual([]);
});

test("four updates are all in the table", () => {
  const [, table, ...rest] = sections({
    updates: ["a", "b", "c", "d"].map((name) => update(name)),
  });
  expect(table!.split("\n")).toHaveLength(6);
  expect(rest).toEqual([]);
});

test("from five updates on, the routine patch bumps share one line", () => {
  const updates = [
    update("a"),
    update("b", { tier: "A", type: "direct:production" }),
    update("c", { level: "minor", to: "1.1.0" }),
    update("d", { tier: "C", type: "indirect" }),
    update("e"),
  ];
  const [heading, table, routine] = sections({ updates });
  expect(heading).toBe("### Updates (npm)");
  expect(table!.split("\n").slice(2)).toEqual([
    "| `b` | `1.0.0` | `1.0.1` | patch | production | A |",
    "| `c` | `1.0.0` | `1.1.0` | minor | development | B |",
  ]);
  expect(routine).toBe(
    "Routine patch bumps (3): `a` `1.0.0` to `1.0.1`, `d` `1.0.0` to `1.0.1`, `e` `1.0.0` to `1.0.1`",
  );
});

test("five routine bumps need no table", () => {
  const updates = ["a", "b", "c", "d", "e"].map((name) => update(name));
  expect(sections({ updates })).toEqual(["### Updates (npm)", expect.stringMatching(/^Routine/)]);
});

test("a security fix, missing values, and characters that would break the table", () => {
  const [, table] = sections({
    updates: [update("a|b\n`c`", { security: true, tier: "A", from: "", to: "", type: "" })],
  });
  expect(table!.split("\n")[2]).toBe(
    "| `a\\|b 'c'` | `unknown` | `unknown` | patch, security fix | unknown | A |",
  );
});

test("removed, added, and changed lockfile packages", () => {
  expect(
    sections({
      lockfileOnly: [
        { label: "gone", count: 1, removed: ["1.0.0"], added: [] },
        { label: "two", count: 1, removed: ["1.0.0", "2.0.0"], added: ["2.0.1"] },
        { label: "@x/*", count: 3, removed: [], added: ["1.0.0"] },
      ],
    }),
  ).toEqual([
    "### Lockfile changes the pull request does not name",
    "- `gone`: removed `1.0.0`\n- `two`: `1.0.0` and `2.0.0` to `2.0.1`\n- `@x/*` (3 packages): added `1.0.0`",
  ]);
});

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
  expect(lockfileOnly).toEqual([{ label: "b", count: 1, removed: ["1.0.0"], added: ["2.0.0"] }]);
});

test("the last Dependabot commit decides", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const [last] = commits;
  const message = last.commit.message.replaceAll("7.0.1", "6.0.0");
  const first = { ...last, commit: { ...last.commit, message } };
  const { updates } = await gatherFacts(github([first, last], null), pull);
  expect(updates).toMatchObject([{ to: "7.0.1" }]);
});

test("a removed package", () => {
  const removed = update("gone", { to: "", level: "removed", type: "indirect", tier: "C" });
  expect(sections({ updates: [removed] })[1]!.split("\n")[2]).toBe(
    "| `gone` | `1.0.0` | none | removed | indirect | C |",
  );
});

test("a binary lockfile is named", async () => {
  const { pull, commits } = recordedPull("actions-update");
  const diff = "Binary files a/bun.lockb and b/bun.lockb differ\n";
  const { notes } = await gatherFacts(github(commits, diff), pull);
  expect(notes).toEqual([
    "The changes in `bun.lockb` are not listed: only pnpm lockfiles are read.",
  ]);
});
