import { type Bucket, type Check, type Readiness, readinessLine } from "./core/checks.ts";
import { groupFamilies, hasMajorBump } from "./core/lockfile.ts";
import { isUpgrade } from "./core/semver.ts";
import { type Block, renderReport, type SectionName } from "./core/report.ts";
import { codeSpan, fence, prose, webLink } from "./core/text.ts";
import type { Update } from "./core/updates.ts";
import type { Facts, FailureLog } from "./facts.ts";

// Turns what the review found into the report. The report goes to the job summary, and issue #9
// posts it as a comment.

/**
 * Sentences for the sections about the release notes, one for each item. A model or a release note
 * wrote them, so they are untrusted. Nothing fills them until issues #10, #12, and #15.
 */
export type Findings = Partial<
  Record<Extract<SectionName, "breaking" | "important" | "features" | "workarounds">, string[]>
>;

export function renderComment({
  checks,
  readiness,
  facts,
  logs,
  findings = {},
}: {
  checks: Check[] | null;
  readiness: Readiness;
  facts: Facts;
  logs: FailureLog[];
  findings?: Findings;
}): string {
  const line = readinessLine(readiness);
  if (readiness.value === "ready" && !needsACloserLook(facts, findings)) {
    return renderReport({
      verdict: `${PASSED} No update is a major version, a security fix, or a production dependency. The release notes were not read.`,
      sections: { brief: briefBlocks(facts, checks ?? []) },
      readiness: line,
    });
  }
  const found = Object.entries(findings).map(([name, texts]) => [
    name,
    [{ items: texts.map((text) => `- ${prose(text)}`) }],
  ]);
  return renderReport({
    verdict: verdictOf(readiness),
    sections: {
      checks: checkBlocks(checks ?? [], logs, facts),
      updates: updateBlocks(facts),
      lockfile: [{ items: groupFamilies(facts.lockfileOnly).map(lockfileLine) }],
      ...Object.fromEntries(found),
      notes: [{ items: facts.notes.map((note) => `- ${note}`) }],
    },
    readiness: line,
  });
}

const PASSED = "**Every check passed or was skipped.**";

function verdictOf({ value, reason }: Readiness): string {
  switch (value) {
    case "not ready":
      return `**This pull request cannot be merged as it is: ${reason}.**`;
    case "unknown":
      return `**It is not known yet whether this pull request can be merged: ${reason}.**`;
    case "ready":
      return `${PASSED} The release notes were not read, so look at the updates before you merge.`;
  }
}

function needsACloserLook({ updates, lockfileOnly, notes }: Facts, findings: Findings): boolean {
  return (
    updates.length === 0 ||
    updates.some(
      ({ tier, level, from, to }) => tier === "A" || level === "unknown" || !isUpgrade(from, to),
    ) ||
    lockfileOnly.some(hasMajorBump) ||
    notes.length > 0 ||
    Object.values(findings).some((texts) => texts.length > 0)
  );
}

function briefBlocks({ updates, lockfileOnly }: Facts, checks: Check[]): Block[] {
  const { length } = lockfileOnly;
  const packages = length === 1 ? "1 package" : `${length} packages`;
  const added = lockfileOnly.filter(({ removed }) => removed.length === 0).length;
  const news = added > 0 ? `, of which ${added} ${added === 1 ? "is" : "are"} new` : "";
  return [
    {
      items: updates.map(({ name, from, to, level, type }) => {
        const kind = [level, types[type]].filter(Boolean).join(", ");
        return `- ${codeSpan(name)}: ${versions([from], [to])} (${kind})`;
      }),
    },
    {
      items:
        length > 0
          ? [`The lockfile also changes ${packages} that the pull request does not name${news}.`]
          : [],
    },
    namedChecks(checks, "Skipped", "skipping"),
  ];
}

function checkBlocks(checks: Check[], logs: FailureLog[], facts: Facts): Block[] {
  const passed = checks.filter(({ bucket }) => bucket === "pass").length;
  return [
    quotedLogs(logs, facts),
    {
      items: logs.flatMap(({ check: { name, url }, problem }) =>
        problem ? [`- ${webLink(name, url)} failed. ${problem}`] : [],
      ),
    },
    namedChecks(checks, "Cancelled", "cancel"),
    namedChecks(checks, "Not finished", "pending"),
    namedChecks(checks, "Skipped", "skipping"),
    { items: passed > 0 ? [`Passed: ${passed}`] : [] },
  ];
}

function namedChecks(checks: Check[], label: string, bucket: Bucket): Block {
  const names = checks.filter((check) => check.bucket === bucket).map(({ name }) => codeSpan(name));
  const items = [...Map.groupBy(names, (name) => name)].map(([name, { length }]) =>
    length > 1 ? `${name} ×${length}` : name,
  );
  return { lead: `${label} (${names.length}): `, items, separator: ", " };
}

/** Quotes the log of each failed check. Logs that differ only in dates and times are quoted once. */
function quotedLogs(logs: FailureLog[], facts: Facts): Block {
  const read = logs.filter((log) => log.excerpt !== undefined);
  const groups = [...Map.groupBy(read, ({ excerpt }) => excerpt.identity).values()].map(
    (group) => ({
      failed: `${listOf(group.map(({ check }) => webLink(check.name, check.url)))} failed.`,
      source:
        group.length > 1
          ? "the first log, and the others have the same error lines, apart from dates and times"
          : "its log",
      warning: group.some(({ isCut }) => isCut)
        ? " Only the end was read, because the log is very long."
        : "",
      lines: group[0]!.excerpt.lines,
    }),
  );
  return {
    items: groups.map(({ failed, warning, source, lines }) =>
      [
        `${failed}${warning} These lines are from ${source}:`,
        fence(lines),
        ...packagesIn(lines, facts),
      ].join("\n\n"),
    ),
    short: groups.map(({ failed }) => `${failed} The report is too long to quote the log.`),
    separator: "\n\n",
  };
}

const listOf = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join();

/** Says for each `name@version` in the lines whether the pull request names that change. */
function packagesIn(lines: string[], { updates, lockfileOnly }: Facts): string[] {
  const text = lines.join("\n");
  const isIn = (name: string, version: string) => {
    const id = `${name}@${version}`;
    const parts = text.split(id);
    return (
      version !== "" &&
      parts.some(
        (after, index) =>
          index > 0 && !/[\w@./-]$/.test(parts[index - 1]!) && !/^(?:[\w+-]|\.\w)/.test(after),
      )
    );
  };
  return [
    ...updates
      .filter(({ name, to }) => isIn(name, to))
      .map(({ name, to }) => `${codeSpan(`${name}@${to}`)} is one of the updates.`),
    ...lockfileOnly
      .flatMap(({ name, added }) => added.map((version) => ({ name, version })))
      .filter(({ name, version }) => isIn(name, version))
      .map(
        ({ name, version }) =>
          `${codeSpan(`${name}@${version}`)} is a lockfile change that the pull request does not name.`,
      ),
  ];
}

// Dependabot itself changes from a sentence to a table at five updates.
const LARGE_GROUP = 5;

function updateBlocks({ ecosystem, updates }: Facts): Block[] {
  const isRoutine = ({ level, tier }: Update) =>
    updates.length >= LARGE_GROUP && level === "patch" && tier !== "A";
  const routine = updates.filter(isRoutine);
  return [
    { items: updates.length > 0 ? [`Ecosystem: ${ecosystem}`] : [] },
    {
      lead: "| Package | From | To | Level | Type | Tier |\n| --- | --- | --- | --- | --- | --- |",
      items: updates.filter((update) => !isRoutine(update)).map(tableRow),
    },
    {
      lead: `Routine patch bumps (${routine.length}): `,
      items: routine.map(({ name, from, to }) => `${codeSpan(name)} ${versions([from], [to])}`),
      separator: ", ",
    },
  ];
}

const types: Record<string, string> = {
  "direct:production": "production",
  "direct:development": "development",
  indirect: "indirect",
};

function tableRow({ name, from, to, level, type, tier, security }: Update): string {
  const newVersion = level === "removed" ? "none" : tableCell(to || "unknown");
  const cells = [tableCell(name), tableCell(from || "unknown"), newVersion];
  const kind = security ? `${level}, security fix` : level;
  return `| ${[...cells, kind, types[type] ?? "unknown", tier].join(" | ")} |`;
}

/** A pipe ends a table cell, even inside a code span. */
const tableCell = (text: string) => codeSpan(text).replaceAll("|", "\\|");

function lockfileLine({
  label,
  count,
  removed,
  added,
}: ReturnType<typeof groupFamilies>[number]): string {
  const packages = count > 1 ? ` (${count} packages)` : "";
  return `- ${codeSpan(label)}${packages}: ${versions(removed, added)}`;
}

function versions(removed: string[], added: string[]): string {
  const [from, to] = [removed, added].map((list) =>
    list.map((version) => codeSpan(version || "unknown")).join(" and "),
  );
  if (!from || !to) {
    return from ? `removed ${from}` : `added ${to}`;
  }
  return `${from} to ${to}`;
}
