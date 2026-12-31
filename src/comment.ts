import type { Bucket, Check, Readiness } from "./core/checks.ts";
import { groupFamilies } from "./core/lockfile.ts";
import { type Block, MAX_FULL_LENGTH, renderReport, type Section } from "./core/report.ts";
import { codeSpan, codeSpans, fence, prose, webLink } from "./core/text.ts";
import { riskImage } from "./core/risk.ts";
import type { Update } from "./core/updates.ts";
import { type Facts, type FailureLog, groupLogs } from "./facts.ts";
import type { Finding } from "./findings.ts";
import type { Investigation } from "./investigate.ts";
import {
  isAboutOthers,
  isBreaking,
  isCalledRoutine,
  isCandidate,
  isFeature,
  isImportant,
  isShown,
  isUncertain,
  isUseful,
} from "./rules.ts";
import { linkOf, placeText, screen } from "./screening.ts";
import { namesOf, ownNames, withOthers } from "./shared-notes.ts";
import type { Triage, TriagedItem } from "./triage.ts";
import { findPackage, hasNoUse, isNotFound } from "./use.ts";

// Turns what the review found into two texts: the comment that post.ts writes, which says whether to
// look further, and the full report for the job summary, which has every release note.

export function renderReview(input: {
  /** The commit that the review is about. */
  commit: string;
  now: Date;
  checks: Check[] | null;
  readiness: Readiness;
  facts: Facts;
  logs: FailureLog[];
  triage: Triage;
  investigation: Investigation;
  /** The page of the workflow run, which shows the job summary. Empty when it is not known. */
  runUrl: string;
  /** The page of the pull request. Empty when it is not known. */
  pullUrl: string;
}): { comment: string; full: string } {
  const { commit, now, checks, facts, logs, triage, investigation, runUrl } = input;
  const bullets = (notes: string[]): Block => ({ items: notes.map((note) => `- ${note}`) });
  const { breaking, important, features, unsettled } = noteBlocks(facts, triage, investigation);
  const summary = [triageResult(triage, facts), investigationResult(investigation)];
  const { risk, short, prompt } = screen(input);
  const screened = { prompt, short: `${riskImage(risk)}\n\n${short}` };
  const origin = `Reviewed commit ${codeSpan(commit.slice(0, 7))} on ${now.toISOString().slice(0, 16).replace("T", " at ")} UTC.`;
  const failures = failureBlocks(logs, facts, investigation);
  const states = stateBlocks(checks ?? []);
  const uses: Block = { items: detailLines(facts) };
  const comment: Section[] = [
    { heading: "Checks", blocks: states },
    { heading: "Why the checks failed", isFolded: true, blocks: failures },
    { heading: "Updates", blocks: updateBlocks(facts) },
    {
      heading: "What was not checked",
      isFolded: true,
      blocks: [
        bullets([...facts.notes, ...triage.notes, ...triage.limits, ...investigation.notes]),
      ],
    },
  ];
  const full: Section[] = [
    { blocks: [{ items: summary.filter(Boolean), separator: " " }] },
    { heading: "Checks", blocks: [...failures, ...states] },
    { heading: "Updates", blocks: [...updateBlocks(facts), uses] },
    {
      heading: "Lockfile changes",
      blocks: [
        {
          lead: "Dependabot does not list these changes in the pull request:\n",
          items: groupFamilies(facts.lockfileOnly).map(lockfileLine),
        },
      ],
    },
    { heading: "Breaking changes", blocks: breaking },
    { heading: "Important or interesting changes", blocks: important },
    { heading: "New features", blocks: features },
    {
      heading: "Workarounds that can be cleaned up",
      blocks: workaroundBlocks(facts, triage, investigation),
    },
    {
      heading: "Could not verify",
      blocks: [
        bullets([
          ...facts.notes,
          ...triage.notes,
          ...facts.limits,
          ...triage.limits,
          ...investigation.notes,
        ]),
        ...unsettled,
      ],
    },
  ];
  const link = runUrl
    ? ` The [full report](${runUrl}), in the summary of the workflow run, has the release notes behind this answer.`
    : "";
  return {
    comment: renderReport({ ...screened, sections: comment, origin: `${origin}${link}` }),
    full: renderReport({ ...screened, sections: full, origin, limit: MAX_FULL_LENGTH }),
  };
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
  const open = items.filter(isCandidate).length;
  const isRoutine = items.every(({ result }) => result === "routine");
  const found = isRoutine
    ? `${provider} found only routine changes in the ${counted(items.length, "release note")} that it read.`
    : `Of the ${counted(items.length, "release note")} that ${provider} read, ${open === 0 ? "none" : open} ${open <= 1 ? "needs" : "need"} a closer look.`;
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

/**
 * Sorts the release notes into the sections, each into the first one that fits. The text model settles
 * only what the triage left uncertain, and a change that is perhaps breaking or a security fix only
 * with a search of the code.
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

  const quote = (items: TriagedItem[]) => ({
    items: items.map((item) => `- ${quoteItem(item, triage, facts)}`),
  });
  const explained = (items: TriagedItem[], impact?: "shown" | "hidden") => ({
    items: items.map((item) => {
      const finding = findings.get(item);
      const words = finding ? explain(finding, reader, impact) : "";
      return `- ${quoteItem(item, triage, facts)}${words && `\n  ${words}`}`;
    }),
  });

  // "Could not verify" counts the others, and nobody has to read them.
  const items = triage.items.filter((item) => !isAboutOthers(item));
  const breaking = items.filter(has(isBreaking));
  const important = items.filter((item) => has(isImportant)(item) && !breaking.includes(item));
  const features = items.filter(has(isFeature));
  const shown = new Set([...breaking, ...important, ...features]);
  const rest = items.filter((item) => !shown.has(item));
  const uncertain = rest.filter(isUncertain);
  const unsettled = uncertain.filter(hasImpact("unable-to-determine"));
  const helps = (item: TriagedItem) => {
    const finding = findings.get(item);
    return finding !== undefined && isUseful(finding);
  };
  const openGroups = Map.groupBy(
    breaking.filter((item) => isOpen(item) && item.breaking === "yes"),
    (item) => useStateOf(item.package, facts),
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
      ...[...openGroups].map(([state, group]) => ({
        lead: `${impactOf(state, [...new Set(group.flatMap((item) => withOthers(item.package, facts)))])}\n`,
        ...quote(group),
      })),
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
        lead: `${reader} says that these collect or send data:\n`,
        ...explained(important.filter(isCollecting), "shown"),
      },
      explained(
        [...important.filter((item) => !isCollecting(item)), ...rest.filter(hasImpact("impacts"))],
        "shown",
      ),
      {
        lead: `${triage.provider} could not settle these, and ${reader} found that they should not affect the project:\n`,
        ...explained(uncertain.filter(hasImpact("not-affected"))),
      },
    ],
    features: [
      {
        lead: `${reader} found code that these would improve:\n`,
        ...explained(features.filter(helps), "hidden"),
      },
      {
        lead: `${reader} did not compare these with the code of the project:\n`,
        ...quote(features.filter(isOpen)),
      },
      {
        lead: `${reader} did not find that these would improve code of the project:\n`,
        ...explained(
          features.filter((item) => !isOpen(item) && !helps(item)),
          "hidden",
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
        ...explained(unsettled.filter(has(isCalledRoutine)), "hidden"),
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
  { impact, said, needsWork, evidence, searched, explanation }: Finding,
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
    impact === "impacts" && needsWork === "no" && show !== "hidden"
      ? `${reader} says that nothing has to change for it.`
      : "",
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

const placeOf = (file: string, line: number) => placeText(`${file}:${line}`);

const MAX_HEADING = 200;

/** Quotes a release note and its heading, with what the provider says about it. */
function quoteItem(item: TriagedItem, { provider }: Triage, facts: Facts): string {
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
  const link = linkOf(item, facts);
  const source = link ? ` (${webLink(link.name, link.url)})` : "";
  return `${namesOf(item.package, facts)} ${codeSpan(item.version)}${source}${place}: ${sentence(item.text)}${said}.`;
}

const kinds: Record<string, string> = {
  new_feature: "a new feature",
  deprecation: "a deprecation",
  uncertain: "the kind of change is not clear",
};

type UseState = "unused" | "not found" | "used";
const useStateOf = (name: string, { use }: Facts): UseState =>
  hasNoUse(use, name) ? "unused" : isNotFound(use, name) ? "not found" : "used";

/**
 * What the use of some packages says about their breaking changes, when no model compared them. They
 * share the text, because a grouped update can have a hundred of them. Each change names its package.
 */
function impactOf(state: UseState, names: string[]): string {
  const [it, runs] = names.length === 1 ? ["this package", "it"] : ["these packages", "them"];
  const start =
    state === "unused"
      ? "so these should not impact the code of this project"
      : `but another package can load ${runs}, so whether these affect the project is not known`;
  return state !== "used"
    ? `No use of ${codeSpans(names)} was found, ${start}: nothing was found that imports or configures ${it}, and no package script runs ${runs}. No workflow or shell script was found that runs ${runs}, but there are ways to run a command that the search does not know. Imports with a computed name, such as \`import(name)\`, short names in a configuration, such as \`react\` for \`eslint-plugin-react\`, the configuration of a tool inside \`package.json\`, and commands that code starts were not searched.`
    : "Whether these affect the project was not checked:";
}

/** Says which release notes were read for each package, and where the project uses it. */
function detailLines(facts: Facts): string[] {
  const { releases, use } = facts;
  return ownNames(facts).flatMap((name) => {
    const own = releases.filter((release) => release.package === name);
    const { length } = own.flatMap(({ items }) => items);
    const used = findPackage(use, name);
    const neededBy = use.undeclared?.find((entry) => entry.name === name)?.neededBy ?? [];
    const action = use.actions.find((entry) => entry.name === name);
    const details = [
      length > 0
        ? `${counted(length, "release note")} for ${codeSpans(own.map(({ version }) => version))}.`
        : "",
      used ? useOf(used) : "",
      neededBy.length > 0 ? `It comes in through ${codeSpans(neededBy)}.` : "",
      action
        ? `Used in ${counted(action.files.length, "workflow file")}: ${codeSpans(action.files)}.`
        : "",
    ].filter(Boolean);
    return details.length > 0 ? [`- ${namesOf(name, facts)}: ${details.join(" ")}`] : [];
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
  facts: Facts,
  triage: Triage,
  { provider: reader, findings }: Investigation,
): Block[] {
  const { workarounds } = facts.use;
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
    return `${quoteItem(item, triage, facts)}${words && `\n  ${words}`}`;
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

/** The lines of the logs, what the text model says about them, and the logs that were not read. */
function failureBlocks(
  logs: FailureLog[],
  facts: Facts,
  { provider, cause }: Investigation,
): Block[] {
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
  ];
}

function stateBlocks(checks: Check[]): Block[] {
  const passed = checks.filter(({ bucket }) => bucket === "pass").length;
  return [
    namedChecks(checks, "Failed", "fail"),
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
