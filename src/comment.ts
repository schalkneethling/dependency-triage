import { type Bucket, type Check, type Readiness, readinessLine } from "./core/checks.ts";
import { groupFamilies, hasMajorBump } from "./core/lockfile.ts";
import { isUpgrade } from "./core/semver.ts";
import { type Block, renderReport } from "./core/report.ts";
import { codeSpan, codeSpans, cut, fence, prose, webLink } from "./core/text.ts";
import type { Update } from "./core/updates.ts";
import type { Facts, FailureLog } from "./facts.ts";
import type { Triage, TriagedItem } from "./triage.ts";

// Turns what the review found into the report, for the job summary and the comment that post.ts
// writes.

export function renderComment({
  checks,
  readiness,
  facts,
  logs,
  triage,
}: {
  checks: Check[] | null;
  readiness: Readiness;
  facts: Facts;
  logs: FailureLog[];
  triage: Triage;
}): string {
  const line = readinessLine(readiness);
  const limits = [...facts.limits, ...triage.limits];
  if (readiness.value === "ready" && !needsACloserLook(facts, triage)) {
    return renderReport({
      verdict: `${PASSED} No update is a major version, a security fix, or a production dependency. ${triageResult(triage)}`,
      sections: { brief: briefBlocks({ ...facts, limits }, checks ?? []) },
      readiness: line,
    });
  }
  const isImportant = ({ security, kind }: TriagedItem) =>
    security === "yes" || kind === "deprecation";
  const other = triage.items.filter((item) => item.breaking === "no" && !isImportant(item));
  return renderReport({
    verdict: `${verdictOf(readiness)} ${triageResult(triage)}`,
    sections: {
      checks: checkBlocks(checks ?? [], logs, facts),
      updates: updateBlocks(facts),
      lockfile: [{ items: groupFamilies(facts.lockfileOnly).map(lockfileLine) }],
      breaking: breakingBlocks(facts, triage),
      important: [quoted(triage.items.filter(isImportant), triage)],
      features: [
        quoted(
          other.filter(({ kind }) => kind === "new_feature"),
          triage,
        ),
      ],
      workarounds: workaroundBlocks(facts, triage),
      notes: [
        { items: [...facts.notes, ...triage.notes, ...limits].map((note) => `- ${note}`) },
        {
          lead: `${triage.provider} could not settle these release notes, so read them yourself:\n`,
          ...quoted(
            other.filter(({ result }) => result === "uncertain"),
            triage,
          ),
        },
      ],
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
      return PASSED;
  }
}

/** Says how much of the release notes was triaged, and what that found. */
function triageResult({ provider, total, items }: Triage): string {
  if (total === 0) {
    return "No release notes were found.";
  }
  if (items.length === 0) {
    return "What the release notes say was not analyzed, so read them before you merge.";
  }
  const open = items.filter(({ result }) => result !== "routine").length;
  const found =
    open === 0
      ? `${provider} found only routine changes in the ${counted(items.length, "release note")} that it read.`
      : `Of the ${counted(items.length, "release note")} that ${provider} read, ${open} ${open === 1 ? "needs" : "need"} a closer look.`;
  const rest = total - items.length;
  return rest === 0
    ? found
    : `${found} Read the other ${rest === 1 ? "one" : rest} before you merge.`;
}

const quoted = (items: TriagedItem[], triage: Triage) => ({
  items: items.map((item) => `- ${quote(item, triage)}`),
});

const MAX_HEADING = 200;

/** Quotes a release note and its heading, with what the provider says about it. */
function quote(item: TriagedItem, { provider }: Triage): string {
  const { breaking, security, kind, touchesUsage, isCut } = item;
  const remarks = [
    { yes: "breaking", uncertain: "perhaps breaking", no: "" }[breaking],
    { yes: "a security fix", uncertain: "perhaps a security fix", no: "" }[security],
    kinds[kind] ?? "",
    touchesUsage === "yes" ? "changes something that the project uses" : "",
    isCut ? "only its start was read" : "",
  ].filter(Boolean);
  const said = remarks.length > 0 ? ` (${provider}: ${remarks.join(", ")})` : "";
  const heading = prose(cut(item.heading, MAX_HEADING));
  const place = heading ? `, under "${heading}"` : "";
  return `${codeSpan(item.package)} ${codeSpan(item.version)}${place}: ${sentence(item.text)}${said}.`;
}

const kinds: Record<string, string> = {
  new_feature: "a new feature",
  deprecation: "a deprecation",
  uncertain: "the kind of change is not clear",
};

/** Groups the breaking changes by what the use of their package says. No model is asked. */
function breakingBlocks(facts: Facts, triage: Triage): Block[] {
  const groups = Map.groupBy(
    triage.items.filter(({ breaking }) => breaking === "yes"),
    (item) => impactOf(item.package, facts),
  );
  const unsure = triage.items.filter(({ breaking }) => breaking === "uncertain");
  return [
    ...[...groups].map(([impact, group]) => ({ lead: `${impact}\n`, ...quoted(group, triage) })),
    {
      lead: `${triage.provider} could not tell whether these are breaking:\n`,
      ...quoted(unsure, triage),
    },
  ];
}

function impactOf(name: string, { use }: Facts): string {
  const used = use.packages.find((entry) => entry.name === name);
  const isUnused =
    used !== undefined &&
    !name.startsWith("@types/") &&
    [used.files, used.opaqueFiles, used.configFiles, used.scripts].every(
      (places) => places.length === 0,
    );
  if (!isUnused) {
    return "Whether these affect the project was not checked:";
  }
  return used.bins?.names && !use.isPartial
    ? `No use of ${codeSpan(name)} was found, so these should not impact the code of this project: nothing imports or configures this package, and no package script runs it. Workflows, shell scripts, and imports with a computed name, such as \`import(name)\`, were not searched.`
    : `${codeSpan(name)}: nothing that imports or configures this package was found, but the search was not complete, as "Could not verify" says.`;
}

function needsACloserLook({ updates, lockfileOnly, notes, use }: Facts, triage: Triage): boolean {
  return (
    updates.length === 0 ||
    updates.some(
      ({ tier, level, from, to }) => tier === "A" || level === "unknown" || !isUpgrade(from, to),
    ) ||
    lockfileOnly.some(hasMajorBump) ||
    notes.length > 0 ||
    use.workarounds.length > 0 ||
    triage.notes.length > 0 ||
    triage.items.some(({ result }) => result !== "routine")
  );
}

function briefBlocks(facts: Facts, checks: Check[]): Block[] {
  const { updates, lockfileOnly, limits } = facts;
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
    { items: detailLines(facts) },
    namedChecks(checks, "Skipped", "skipping"),
    { items: limits.map((limit) => `- ${limit}`) },
  ];
}

/** Says which release notes were read for each package, and where the project uses it. */
function detailLines({ releases, use, updates }: Facts): string[] {
  const names = new Set(updates.map(({ name }) => name));
  return [...names].flatMap((name) => {
    const own = releases.filter((release) => release.package === name);
    const { length } = own.flatMap(({ items }) => items);
    const used = use.packages.find((entry) => entry.name === name);
    const action = use.actions.find((entry) => entry.name === name);
    const details = [
      length > 0
        ? `${counted(length, "release note")} for ${codeSpans(own.map(({ version }) => version))}.`
        : "",
      used ? useOf(used) : "",
      action
        ? `Used in ${counted(action.files.length, "workflow file")}: ${codeSpans(action.files)}.`
        : "",
    ].filter(Boolean);
    return details.length > 0 ? [`- ${codeSpan(name)}: ${details.join(" ")}`] : [];
  });
}

function useOf({
  name,
  files,
  symbols,
  opaqueFiles,
  configFiles,
  scripts,
}: Facts["use"]["packages"][number]): string {
  if (name.startsWith("@types/")) {
    return "It has only types, which code uses without an import.";
  }
  const imported = Object.keys(symbols);
  const parts = [
    files.length > 0 ? `Imported in ${counted(files.length, "file")}: ${codeSpans(files)}.` : "",
    imported.length > 0 ? `Imported names: ${codeSpans(imported)}.` : "",
    opaqueFiles.length > 0
      ? `${counted(opaqueFiles.length, "file")} can use every part of it, because the import does not name one.`
      : "",
    configFiles.length > 0 ? `Configured in ${codeSpans(configFiles)}.` : "",
    scripts.length > 0 ? `Run by the package scripts ${codeSpans(scripts)}.` : "",
  ].filter(Boolean);
  return (
    parts.join(" ") || "No import, configuration file, or package script that uses it was found."
  );
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Untrusted words without a period at their end, because one follows. */
const sentence = (text: string) => prose(text.replace(/\.$/, ""));

function workaroundBlocks({ use: { workarounds } }: Facts, triage: Triage): Block[] {
  const [removable, others] = [true, false].map((isRemovable) =>
    workarounds.filter((workaround) => workaround.isRemovable === isRemovable),
  );
  // The end of a long path says more than its start, and it has the line.
  const place = ({ file, line }: Facts["use"]["workarounds"][number]) => {
    const text = `${file}:${line}`;
    return codeSpan(text.length > 100 ? `…${text.slice(-99)}` : text);
  };
  const about = ({ package: name, description }: Facts["use"]["workarounds"][number]) =>
    `for ${codeSpan(name)}${description ? `: ${sentence(description)}` : ""}`;
  return [
    {
      items: removable!.map(
        (workaround) =>
          `- ${place(workaround)}, ${about(workaround)}. The new version meets its condition, ${codeSpan(workaround.removeWhen!)}, so remove it and run the tests.`,
      ),
    },
    {
      lead: "The new version alone does not decide these, so they need your judgment:\n",
      items: others!.map(
        (workaround) =>
          `- ${place(workaround)}, ${about(workaround)}. ${workaround.removeWhen ? `Its condition: ${sentence(workaround.removeWhen)}` : "It has no condition"}.`,
      ),
    },
    {
      lead: `${triage.provider} matched these to a release note that can make them unnecessary:\n`,
      items: triage.items.flatMap((item) =>
        item.workaround ? [`- ${place(item.workaround)}: ${quote(item, triage)}`] : [],
      ),
    },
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

function updateBlocks(facts: Facts): Block[] {
  const { ecosystem, updates } = facts;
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
    { items: detailLines(facts) },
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
