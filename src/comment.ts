import { type Bucket, type Check, type Readiness, readinessLine } from "./core/checks.ts";
import { groupFamilies, hasMajorBump } from "./core/lockfile.ts";
import { isUpgrade } from "./core/semver.ts";
import { type Block, renderReport } from "./core/report.ts";
import { codeSpan, codeSpans, fence, prose, webLink } from "./core/text.ts";
import type { Update } from "./core/updates.ts";
import { type Facts, type FailureLog, groupLogs } from "./facts.ts";
import type { Finding } from "./findings.ts";
import type { Investigation } from "./investigate.ts";
import type { Triage, TriagedItem } from "./triage.ts";

// Turns what the review found into the report, for the job summary and the comment that post.ts
// writes.

export function renderComment({
  checks,
  readiness,
  facts,
  logs,
  triage,
  investigation,
}: {
  checks: Check[] | null;
  readiness: Readiness;
  facts: Facts;
  logs: FailureLog[];
  triage: Triage;
  investigation: Investigation;
}): string {
  const line = readinessLine(readiness);
  const limits = [...facts.limits, ...triage.limits, ...investigation.notes];
  if (readiness.value === "ready" && !needsACloserLook(facts, triage)) {
    return renderReport({
      verdict: `${PASSED} No update is a major version, a security fix, or a production dependency. ${triageResult(triage, facts)}`,
      sections: { brief: briefBlocks({ ...facts, limits }, checks ?? []) },
      readiness: line,
    });
  }
  const notes = [...facts.notes, ...triage.notes, ...limits].map((note) => `- ${note}`);
  const { breaking, important, features, unsettled } = noteBlocks(facts, triage, investigation);
  return renderReport({
    verdict: [verdictOf(readiness), triageResult(triage, facts), investigationResult(investigation)]
      .filter(Boolean)
      .join(" "),
    sections: {
      checks: checkBlocks(checks ?? [], logs, facts, investigation),
      updates: updateBlocks(facts),
      lockfile: [
        {
          lead: "Dependabot does not list these changes in the pull request:\n",
          items: groupFamilies(facts.lockfileOnly).map(lockfileLine),
        },
      ],
      breaking,
      important,
      features,
      workarounds: workaroundBlocks(facts, triage, investigation),
      notes: [{ items: notes }, ...unsettled],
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
function triageResult({ provider, total, items }: Triage, { releases }: Facts): string {
  const elsewhere = releases.filter(({ isElsewhere }) => isElsewhere).length;
  if (total === 0) {
    return elsewhere === 0
      ? "No release notes were found."
      : "The release notes are on another page, which was not read, so read them before you merge.";
  }
  const linked =
    elsewhere === 0
      ? ""
      : ` ${counted(elsewhere, "release")} ${elsewhere === 1 ? "links" : "link"} to notes on another page, which was not read, so read those before you merge.`;
  if (items.length === 0) {
    return `What the release notes say was not analyzed, so read them before you merge.${linked}`;
  }
  const open = items.filter(({ result }) => result !== "routine").length;
  const found =
    open === 0
      ? `${provider} found only routine changes in the ${counted(items.length, "release note")} that it read.`
      : `Of the ${counted(items.length, "release note")} that ${provider} read, ${open} ${open === 1 ? "needs" : "need"} a closer look.`;
  const rest = total - items.length;
  return `${found}${rest === 0 ? "" : ` Read the other ${rest === 1 ? "one" : rest} before you merge.`}${linked}`;
}

/** Says how much of that was compared with the code. */
function investigationResult({ provider, findings }: Investigation): string {
  if (findings.size === 0) {
    return "";
  }
  const impacts = [...findings].map(([item, finding]) =>
    isFeature(item, finding) ? "not-affected" : finding.impact,
  );
  const affecting = impacts.filter((impact) => impact === "impacts").length;
  const open = impacts.filter((impact) => impact === "unable-to-determine").length;
  const affected =
    affecting === 0
      ? "none was found to affect"
      : `${affecting} ${affecting === 1 ? "affects" : "affect"}`;
  const rest = open > 0 ? `, and ${open} ${open === 1 ? "is" : "are"} not settled` : "";
  return `${provider} compared ${counted(findings.size, "release note")} with the files that have to do with each package: ${affected} the project${rest}.`;
}

const isBreaking = (item: TriagedItem, finding?: Finding) =>
  item.breaking === "yes" ||
  finding?.kind === "breaking" ||
  (item.breaking === "uncertain" && finding?.impact !== "not-affected");

const IMPORTANT = new Set<Finding["kind"] | undefined>([
  "security",
  "deprecation",
  "data-collection",
]);
const isImportant = (item: TriagedItem, finding?: Finding) =>
  item.security === "yes" || item.kind === "deprecation" || IMPORTANT.has(finding?.kind);

/** Whether the triage left open whether a release note is something that a reviewer must know. */
const isSensitive = ({ breaking, security }: TriagedItem) =>
  breaking === "uncertain" || security === "uncertain";

/** Whether a release note only offers something, so its impact does not count. */
const isFeature = (item: TriagedItem, finding?: Finding) =>
  !isBreaking(item, finding) &&
  !isImportant(item, finding) &&
  !isSensitive(item) &&
  (finding?.kind === "feature" || (item.kind === "new_feature" && finding?.impact !== "impacts"));

const isUncertain = (item: TriagedItem) => item.result === "uncertain" || isSensitive(item);

/** Whether a section other than the one for workarounds shows the release note. */
const isShown = (item: TriagedItem, finding?: Finding) =>
  isBreaking(item, finding) ||
  isImportant(item, finding) ||
  isFeature(item, finding) ||
  isUncertain(item) ||
  finding?.impact === "impacts";

/** A change that the text model calls routine, for which no search of the code was needed. */
const isCalledRoutine = (item: TriagedItem, finding?: Finding) =>
  !isSensitive(item) &&
  finding?.kind === "routine" &&
  finding.said === "not-applicable" &&
  finding.impact === "unable-to-determine";

/**
 * Sorts the release notes into the sections. A "yes" of either model counts, so a text that directs
 * one of them cannot hide a change. The text model settles only what the triage left uncertain, and a
 * change that is perhaps breaking or a security fix only with a search of the code.
 */
function noteBlocks(facts: Facts, triage: Triage, investigation: Investigation) {
  const { provider: reader, findings } = investigation;
  const has =
    (rule: (item: TriagedItem, finding?: Finding) => boolean) =>
    (item: TriagedItem): boolean =>
      rule(item, findings.get(item));
  const hasImpact = (impact: Finding["impact"]) => (item: TriagedItem) =>
    findings.get(item)?.impact === impact;
  const isOpen = (item: TriagedItem) => !findings.has(item);
  const isCollecting = (item: TriagedItem) => findings.get(item)?.kind === "data-collection";

  const quote = (items: TriagedItem[]) => quoted(items, triage);
  const explained = (
    items: TriagedItem[],
    { impact, isRepeated = false }: { impact?: "shown" | "hidden"; isRepeated?: boolean } = {},
  ) => ({
    items: items.map((item) => {
      const finding = findings.get(item);
      // The section "Breaking changes" already explains a breaking change.
      const words =
        finding && !(isRepeated && isBreaking(item, finding))
          ? explain(finding, reader, impact)
          : "";
      return `- ${quoteItem(item, triage)}${words && `\n  ${words}`}`;
    }),
  });

  const breaking = triage.items.filter(has(isBreaking));
  const important = triage.items.filter(has(isImportant));
  const features = triage.items.filter(has(isFeature));
  const shown = new Set([...breaking, ...important, ...features]);
  const rest = triage.items.filter((item) => !shown.has(item));
  const uncertain = rest.filter(isUncertain);
  const unsettled = uncertain.filter(hasImpact("unable-to-determine"));
  const isUseful = (item: TriagedItem) => (findings.get(item)?.evidence.length ?? 0) > 0;
  const openGroups = Map.groupBy(
    breaking.filter((item) => isOpen(item) && item.breaking === "yes"),
    (item) => impactOf(item.package, facts),
  );
  return {
    breaking: [
      {
        lead: "These affect the project:\n",
        ...explained(breaking.filter(hasImpact("impacts"))),
      },
      {
        lead: `${reader} could not determine whether these affect the project:\n`,
        ...explained(breaking.filter(hasImpact("unable-to-determine"))),
      },
      ...[...openGroups].map(([impact, group]) => ({ lead: `${impact}\n`, ...quote(group) })),
      {
        lead: `${triage.provider} could not tell whether these are breaking:\n`,
        ...quote(breaking.filter((item) => isOpen(item) && item.breaking === "uncertain")),
      },
      {
        lead: `${reader} found that these should not affect the project:\n`,
        ...explained(breaking.filter(hasImpact("not-affected"))),
      },
    ],
    important: [
      {
        lead: `${reader} says that these collect or send data that they did not before:\n`,
        ...explained(important.filter(isCollecting), { impact: "shown", isRepeated: true }),
      },
      explained(
        [...important.filter((item) => !isCollecting(item)), ...rest.filter(hasImpact("impacts"))],
        { impact: "shown", isRepeated: true },
      ),
      {
        lead: `${triage.provider} could not settle these, and ${reader} found that they should not affect the project:\n`,
        ...explained(uncertain.filter(hasImpact("not-affected"))),
      },
    ],
    features: [
      {
        lead: `${reader} found code that could use these:\n`,
        ...explained(features.filter(isUseful), { impact: "hidden" }),
      },
      quote(features.filter(isOpen)),
      {
        lead: `${reader} named no code that could use these:\n`,
        ...explained(
          features.filter((item) => !isOpen(item) && !isUseful(item)),
          { impact: "hidden" },
        ),
      },
    ],
    unsettled: [
      {
        lead: `${triage.provider} could not settle these release notes, so read them yourself:\n`,
        ...quote(uncertain.filter(isOpen)),
      },
      {
        lead: `${triage.provider} could not settle these release notes, and ${reader} could not determine whether they affect the project:\n`,
        ...explained(unsettled.filter((item) => !has(isCalledRoutine)(item))),
      },
      {
        lead: `${triage.provider} could not settle these release notes, and ${reader} says that they are routine:\n`,
        ...explained(unsettled.filter(has(isCalledRoutine)), { impact: "hidden" }),
      },
    ],
  };
}

const MAX_EXPLANATION = 500;

/**
 * What the text model says about a release note, the lines that it cites, and what it searched for.
 * Most sections say in their first line what the impact is, so only a doubt about it is added.
 */
function explain(
  { impact, said, evidence, searched, explanation }: Finding,
  reader: string,
  show?: "shown" | "hidden",
): string {
  const doubt =
    impact === "unable-to-determine" && said !== impact && show !== "hidden"
      ? {
          impacts: `${reader} says that this affects the project, but cites no line that it read.`,
          "does-not-impact": `${reader} says that this does not affect the project, but not every file was searched for it.`,
          "not-applicable": `${reader} says that this cannot affect a project, but not every file was searched for it.`,
        }[said]
      : "";
  const verdict = {
    impacts: "This affects the project.",
    "not-affected": "This should not affect the project.",
    "unable-to-determine": doubt
      ? ""
      : `${reader} could not determine whether this affects the project.`,
  }[impact];
  const words = prose(explanation, MAX_EXPLANATION);
  const places = evidence.slice(0, MAX_PLACES).map(({ path, line }) => placeOf(path, line));
  const more = evidence.length - places.length;
  return [
    show === "shown" ? verdict : "",
    doubt,
    words ? `${reader}: ${/[.!?…]$/.test(words) ? words : `${words}.`}` : "",
    places.length > 0 ? `See ${listOf(more > 0 ? [...places, `${more} more`] : places)}.` : "",
    // With these words, a reviewer can see whether the search could find the change at all.
    impact === "not-affected" && show !== "hidden"
      ? `${reader} searched for ${codeSpans(searched)}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const MAX_PLACES = 5;

/** The end of a long path says more than its start, and it has the line. */
function placeOf(file: string, line: number): string {
  const text = `${file}:${line}`;
  return codeSpan(text.length > 100 ? `…${text.slice(-99)}` : text);
}

const quoted = (items: TriagedItem[], triage: Triage) => ({
  items: items.map((item) => `- ${quoteItem(item, triage)}`),
});

const MAX_HEADING = 200;

/** Quotes a release note and its heading, with what the provider says about it. */
function quoteItem(item: TriagedItem, { provider }: Triage): string {
  const { breaking, security, kind, touchesUsage, isCut } = item;
  const remarks = [
    { yes: "breaking", uncertain: "perhaps breaking", no: "" }[breaking],
    { yes: "a security fix", uncertain: "perhaps a security fix", no: "" }[security],
    kinds[kind] ?? "",
    touchesUsage === "yes" ? "changes something that the project uses" : "",
    isCut ? "only its start was read" : "",
  ].filter(Boolean);
  const said = remarks.length > 0 ? ` (${provider}: ${remarks.join(", ")})` : "";
  const heading = prose(item.heading, MAX_HEADING);
  const place = heading ? `, under "${heading}"` : "";
  return `${codeSpan(item.package)} ${codeSpan(item.version)}${place}: ${sentence(item.text)}${said}.`;
}

const kinds: Record<string, string> = {
  new_feature: "a new feature",
  deprecation: "a deprecation",
  uncertain: "the kind of change is not clear",
};

/** What the use of a package says about its breaking changes, when no model compared them. */
function impactOf(name: string, { use }: Facts): string {
  const used = use.packages.find((entry) => entry.name === name);
  const isUnused =
    used !== undefined &&
    !name.startsWith("@types/") &&
    [
      used.files,
      used.opaqueFiles,
      used.configFiles,
      used.namedFiles,
      used.scripts,
      used.runFiles,
    ].every((places) => places.length === 0);
  if (!isUnused) {
    return "Whether these affect the project was not checked:";
  }
  return used.bins?.names && !use.isPartial
    ? `No use of ${codeSpan(name)} was found, so these should not impact the code of this project: nothing was found that imports or configures this package, and no package script runs it. No workflow or shell script was found that runs it, but there are ways to run a command that the search does not know. Imports with a computed name, such as \`import(name)\`, short names in a configuration, such as \`react\` for \`eslint-plugin-react\`, the configuration of a tool inside \`package.json\`, and commands that code starts were not searched.`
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
          ? [`The lockfile also has changes to ${packages} that Dependabot does not list${news}.`]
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
  namedFiles,
  runFiles,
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
    namedFiles.length > 0 ? `Named in ${codeSpans(namedFiles)}.` : "",
    scripts.length > 0 ? `Run by the package scripts ${codeSpans(scripts)}.` : "",
    runFiles.length > 0 ? `Run in ${codeSpans(runFiles)}.` : "",
  ].filter(Boolean);
  return (
    parts.join(" ") ||
    "It was not found in an import, a configuration file, a package script, or a workflow, but the search does not know every way to use a package."
  );
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Untrusted words without a period at their end, because one follows. */
const sentence = (text: string) => prose(text.replace(/\.$/, ""));

function workaroundBlocks(
  { use: { workarounds } }: Facts,
  triage: Triage,
  { provider: reader, findings }: Investigation,
): Block[] {
  const [removable, others] = [true, false].map((isRemovable) =>
    workarounds.filter((workaround) => workaround.isRemovable === isRemovable),
  );
  const place = ({ file, line }: Facts["use"]["workarounds"][number]) => placeOf(file, line);
  const about = ({ package: name, description }: Facts["use"]["workarounds"][number]) =>
    `for ${codeSpan(name)}${description ? `: ${sentence(description)}` : ""}`;
  // Another section already explains most release notes.
  const quoteOnce = (item: TriagedItem) => {
    const finding = findings.get(item);
    const words = finding && !isShown(item, finding) ? explain(finding, reader, "shown") : "";
    return `${quoteItem(item, triage)}${words && `\n  ${words}`}`;
  };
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
        item.workaround ? [`- ${place(item.workaround)}: ${quoteOnce(item)}`] : [],
      ),
    },
    {
      lead: `${reader} found this code, which a release note can make unnecessary:\n`,
      items: triage.items.flatMap((item) => {
        const found = findings.get(item)?.workaround;
        // The marker is a comment next to the code, so the two can differ by a line.
        const isKnown = [item.workaround, ...removable!].some(
          (known) => known && known.file === found?.path && Math.abs(known.line - found.line) <= 1,
        );
        return found && !isKnown
          ? [
              `- ${placeOf(found.path, found.line)}, with ${found.confidence} confidence: ${quoteOnce(item)}`,
            ]
          : [];
      }),
    },
  ];
}

function checkBlocks(
  checks: Check[],
  logs: FailureLog[],
  facts: Facts,
  { provider, cause }: Investigation,
): Block[] {
  const passed = checks.filter(({ bucket }) => bucket === "pass").length;
  return [
    quotedLogs(logs, facts),
    {
      items: cause
        ? [`${provider} reads these lines as follows, and it can be wrong: ${prose(cause)}`]
        : [],
    },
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
  const groups = groupLogs(logs).map((group) => ({
    failed: `${listOf(group.map(({ check }) => webLink(check.name, check.url)))} failed.`,
    source:
      group.length > 1
        ? "the first log, and the others have the same error lines, apart from dates and times"
        : "its log",
    warning: group.some(({ isCut }) => isCut)
      ? " Only the end was read, because the log is very long."
      : "",
    lines: group[0]!.excerpt.lines,
  }));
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
        ({ name, version }) => `${codeSpan(`${name}@${version}`)} changes only in the lockfile.`,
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
