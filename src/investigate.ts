import type { defaultConfig } from "./config.ts";
import { fields, fits } from "./core/schema.ts";
import { codeSpan } from "./core/text.ts";
import { type Facts, type FailureLog, groupLogs } from "./facts.ts";
import { type Finding, findingsSchema, parse, countNotes, readFindings } from "./findings.ts";
import { createBudget, runLoop } from "./loop.ts";
import { filesOf } from "./package-files.ts";
import { EXPLAIN_FAILURE, INVESTIGATE } from "./prompts.ts";
import { chooseModels } from "./providers/index.ts";
import type { Role, TextProvider } from "./providers/text/types.ts";
import type { Tokens } from "./providers/types.ts";
import type { Env } from "./runtime.ts";
import { createTools } from "./tools.ts";
import type { Triage, TriagedItem } from "./triage.ts";
import { findPackage, hasNoUse } from "./use.ts";

// Lets a text model compare the release notes that need a closer look with the code of the project,
// one package after the other, and say why a check failed. Every limit that cuts something off
// leaves a sentence in the report.

export interface Investigation {
  /** The name of the provider. */
  provider: string;
  /** The models that answered at least once. */
  models: string[];
  tokens: Tokens;
  findings: Map<TriagedItem, Finding>;
  /** Why the checks failed, in the words of the model. Empty when it does not say. */
  cause: string;
  /** Whole sentences for the "Could not verify" section. */
  notes: string[];
}

// The comment is written after this, so a slow provider must not use up the time limit of the job.
const MAX_MINUTES = 10;
// How many release notes one conversation is about. The answer to more of them can be too long, and
// a text model looks less closely at each one.
const BATCH = 8;

export async function investigate({
  facts,
  triage,
  logs,
  root,
  provider,
  env,
  fetch,
  config,
}: {
  facts: Facts;
  triage: Triage;
  logs: FailureLog[];
  root: string;
  provider: TextProvider;
  env: Env;
  fetch: typeof globalThis.fetch;
  config: typeof defaultConfig;
}): Promise<Investigation> {
  const { name } = provider;
  const result: Investigation = {
    provider: name,
    models: [],
    tokens: { input: 0, output: 0 },
    findings: new Map(),
    cause: "",
    notes: [],
  };
  // The items come in the order of the tiers, so the packages do too.
  const candidates = triage.items.filter((item) => item.result !== "routine");
  const packages = [...Map.groupBy(candidates, (item) => item.package)];
  // Only what the report quotes.
  const failures = groupLogs(logs).map((group) => ({
    checks: group.map(({ check }) => check.name),
    lines: group[0]!.excerpt.lines,
  }));
  const isSettled = candidates.length === 0 && triage.items.length === triage.total;
  if (!triage.isAllowed || (isSettled && failures.length === 0)) {
    return result;
  }
  const problem = provider.findProblem(env);
  if (problem) {
    const missing = [
      ...(isSettled ? [] : ["no release note was compared with the code of the project"]),
      ...(failures.length > 0 ? ["no model explained why the checks failed"] : []),
    ].join(", and ");
    result.notes.push(`N${missing.slice(1)}, because ${problem}.`);
    return result;
  }
  if (packages.length === 0 && failures.length === 0) {
    return result;
  }

  const models = chooseModels(provider, env);
  const takeTurn = provider.connect({ env, fetch, models });
  const budget = createBudget({ input: config.maxInputTokens, output: config.maxOutputTokens });
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MAX_MINUTES * 60_000);
  /** Why no other conversation with a model will work. */
  const stopped = new Map<string, string>();
  const ask = async (
    role: Role,
    options: Pick<
      Parameters<typeof runLoop>[0],
      "system" | "question" | "answer" | "tools" | "maxTurns"
    >,
  ) => {
    const outcome = await runLoop({
      provider: { name, takeTurn },
      role,
      budget,
      signal: deadline.signal,
      ...options,
    });
    const { input, output } = outcome.tokens;
    result.tokens.input += input;
    result.tokens.output += output;
    if (input + output > 0 && !result.models.includes(models[role])) {
      result.models.push(models[role]);
    }
    if (outcome.answer === null && outcome.ends !== "none") {
      const ended = outcome.ends === "all" ? Object.values(models) : [models[role]];
      for (const model of ended) {
        stopped.set(model, outcome.problem);
      }
    }
    return outcome;
  };
  // The release notes of one package that have the same reason get one sentence.
  const left = new Map<string, { label: string; count: number; reason: string }>();
  const notInvestigated = (label: string, count: number, reason: string) => {
    const key = JSON.stringify([label, reason]);
    left.set(key, { label, reason, count: count + (left.get(key)?.count ?? 0) });
  };

  try {
    // First, because a failed check decides whether the update can be merged.
    if (failures.length > 0) {
      const { updates } = facts;
      const outcome = await ask("standard", {
        system: EXPLAIN_FAILURE,
        question: inBlock({
          updates: updates.map((update) => `${update.name} ${update.from} to ${update.to}`),
          failures,
        }),
        answer: causeSchema,
        tools: { definitions: [], run: () => ({ text: "there are no tools", isError: true }) },
        maxTurns: 1,
      });
      const answer = outcome.answer === null ? undefined : parse(outcome.answer);
      if (fits(causeSchema, answer)) {
        result.cause = firstSentences(answer.cause ?? "", 2);
      } else {
        const reason =
          outcome.answer === null ? outcome.problem : `the answer of ${name} was not valid`;
        result.notes.push(`${name} did not say why the checks failed, because ${reason}.`);
      }
    }

    // A package that the project does not use itself takes no place from the others.
    const [used, unused] = [false, true].map((isUnused) =>
      packages.filter(([label]) => hasNoUse(facts.use, label) === isUnused),
    );
    for (const [label, { length }] of unused!) {
      notInvestigated(label, length, "nothing in the project was found that uses the package");
    }
    const chosen = used!.slice(0, config.maxPackages).map(([label, all]) => {
      const items = all
        .toSorted((a, b) => urgency(a) - urgency(b) || Number(isUsed(b)) - Number(isUsed(a)))
        .slice(0, config.maxCandidates);
      return { label, all, items };
    });
    for (const [label, { length }] of used!.slice(config.maxPackages)) {
      const limit = config.maxPackages === 1 ? "1 package" : `${config.maxPackages} packages`;
      notInvestigated(label, length, `a review compares at most ${limit} (\`maxPackages\`)`);
    }
    const hard = chosen.filter(({ label, items }) => needsStrongerModel(label, items, facts));
    const escalated = new Set(hard.slice(0, config.maxEscalations).map(({ label }) => label));
    const rounds: { round: number; label: string; batch: TriagedItem[] }[] = [];
    for (const { label, all, items } of chosen) {
      notInvestigated(
        label,
        all.length - items.length,
        `a review compares at most ${config.maxCandidates} of each package (\`maxCandidates\`)`,
      );
      if (!escalated.has(label) && hard.some((other) => other.label === label)) {
        result.notes.push(
          `${codeSpan(label)}: ${codeSpan(models.standard)} compared it, and not the stronger ${codeSpan(models.escalated)}, because a review uses that for at most ${config.maxEscalations} packages (\`maxEscalations\`).`,
        );
      }
      for (let start = 0; start < items.length; start += BATCH) {
        rounds.push({ round: start, label, batch: items.slice(start, start + BATCH) });
      }
    }

    const notes = new Set<string>();
    const counts = new Map(chosen.map(({ label }) => [label, { unknown: 0, missing: 0 }]));
    // The most urgent release notes of every package go before the rest of any, so that the new
    // features of one cannot use up what the security fix of another needs.
    for (const { label, batch } of rounds.toSorted((a, b) => a.round - b.round)) {
      const isHard = escalated.has(label) && needsStrongerModel(label, batch, facts);
      const role = isHard ? "escalated" : "standard";
      const reason = stopped.get(models[role]);
      if (reason) {
        notInvestigated(label, batch.length, reason);
        continue;
      }
      const { files, gaps, typeFiles } = filesOf(label, facts.use);
      const releases = facts.releases.filter((release) => release.package === label);
      // Each conversation gets its own tools, because a line counts only when it was shown there.
      const tools = createTools({ root, files, releases });
      const ids = new Map(batch.map((item, index) => [`n${index + 1}`, item]));
      const outcome = await ask(role, {
        system: INVESTIGATE,
        question: questionAbout(label, ids, { files, gaps, typeFiles }, facts),
        answer: findingsSchema,
        tools,
        maxTurns: config.maxTurns,
      });
      if (outcome.answer === null) {
        notInvestigated(label, batch.length, outcome.problem);
        continue;
      }
      const read = readFindings(outcome.answer, {
        name,
        package: label,
        itemIds: [...ids.keys()],
        tools,
        isComplete: gaps.length === 0,
      });
      if (read.findings === null) {
        notInvestigated(label, batch.length, read.problem);
        continue;
      }
      for (const finding of read.findings) {
        result.findings.set(ids.get(finding.itemId)!, finding);
      }
      for (const note of read.notes) {
        notes.add(note);
      }
      const count = counts.get(label)!;
      count.unknown += read.unknown;
      count.missing += read.missing;
    }
    result.notes.push(
      ...notes,
      ...[...counts].flatMap(([label, count]) => countNotes(label, name, count)),
    );
  } finally {
    clearTimeout(timer);
  }
  for (const { label, count, reason } of left.values()) {
    if (count > 0) {
      const notes = count === 1 ? "1 release note was" : `${count} release notes were`;
      result.notes.push(
        `${codeSpan(label)}: ${notes} not compared with the code of the project, because ${reason}.`,
      );
    }
  }
  return result;
}

const causeSchema = fields({ cause: { anyOf: [{ type: "string" }, { type: "null" }] } });

function firstSentences(text: string, count: number): string {
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" }).segment(text);
  return [...sentences]
    .slice(0, count)
    .map(({ segment }) => segment)
    .join("")
    .trim();
}

/**
 * The two rules for the stronger model: a major update with a change that can be breaking, in a
 * package that a file imports as a whole, so that no import names what it uses. And a release note
 * for which the triage could not settle an answer that decides where the report shows it.
 */
function needsStrongerModel(name: string, items: TriagedItem[], { updates, use }: Facts): boolean {
  const isMajor = updates.some((update) => update.name === name && update.level === "major");
  const isOpaque = (findPackage(use, name)?.opaqueFiles.length ?? 0) > 0;
  return (
    (isMajor && isOpaque && items.some(({ breaking }) => breaking !== "no")) ||
    items.some(
      ({ breaking, security, kind, result }) =>
        breaking === "uncertain" ||
        security === "uncertain" ||
        (kind === "uncertain" && result === "uncertain"),
    )
  );
}

const isUsed = ({ touchesUsage }: TriagedItem) => touchesUsage === "yes";

/**
 * The lower, the sooner it is compared when a package has too many release notes. A change to
 * something that the project uses goes before "perhaps a security fix", because that was right for
 * only 1 of 10 labeled notes. That order is a choice, not a measurement: SubQ rarely says that a
 * note changes something the project uses, and nearly all of those labeled notes are about devalue.
 */
function urgency(item: TriagedItem): number {
  const { breaking, security, workaround, result } = item;
  const order = [
    breaking === "yes",
    security === "yes",
    breaking === "uncertain",
    isUsed(item),
    security === "uncertain",
    workaround !== undefined,
    result === "uncertain",
    true,
  ];
  return order.indexOf(true);
}

const MAX_TEXT = 4_000;
const MAX_FILES = 200;
const MAX_NAMES = 100;

function questionAbout(
  name: string,
  items: Map<string, TriagedItem>,
  { files, gaps, typeFiles }: ReturnType<typeof filesOf>,
  { updates, use }: Facts,
): string {
  const used = findPackage(use, name);
  return inBlock({
    package: name,
    updates: updates
      .filter((update) => update.name === name)
      .map(({ from, to, level, type }) => ({ from, to, level, type })),
    releaseNotes: [...items].map(([id, { version, heading, text }]) => ({
      id,
      version,
      ...(heading && { heading: heading.slice(0, 200).toWellFormed() }),
      text: text.slice(0, MAX_TEXT).toWellFormed(),
      ...(text.length > MAX_TEXT && { isCutOff: true }),
    })),
    files: files.slice(0, MAX_FILES),
    ...(files.length > MAX_FILES && {
      moreFiles: `${files.length - MAX_FILES}, which search_code finds with an empty list of paths`,
    }),
    gaps: gaps.slice(0, 20),
    typesExportedAgainIn: typeFiles.slice(0, MAX_NAMES),
    importedNames: Object.keys(used?.symbols ?? {}).slice(0, MAX_NAMES),
    importedAsWholeIn: (used?.opaqueFiles ?? []).slice(0, MAX_NAMES),
    packageScripts: (used?.scripts ?? []).slice(0, MAX_NAMES),
    workarounds: use.workarounds
      .filter((workaround) => workaround.package === name)
      .slice(0, MAX_NAMES)
      .map(({ file, line, description }) => ({ path: file, line, description })),
  });
}

/** Nothing inside the block can end it, because it holds no `<`. */
const inBlock = (data: object) =>
  `<data>\n${JSON.stringify(data, null, 1).replaceAll("<", "\\u003c")}\n</data>`;
