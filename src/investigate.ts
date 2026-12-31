import type { defaultConfig } from "./config.ts";
import { type Command, commandsOfChecks, groupCommands } from "./core/check-commands.ts";
import type { Check, WorkflowRun } from "./core/checks.ts";
import { fields, fits } from "./core/schema.ts";
import { codeSpan, codeSpans } from "./core/text.ts";
import { type Facts, type FailureLog, groupLogs } from "./facts.ts";
import { type Finding, findingsSchema, parse, countNotes, readFindings } from "./findings.ts";
import { createBudget, runLoop } from "./loop.ts";
import { filesOf, otherFilesOf } from "./package-files.ts";
import { EXPLAIN_FAILURE, INVESTIGATE } from "./prompts.ts";
import { chooseModels } from "./providers/index.ts";
import type { Role, TextProvider } from "./providers/text/types.ts";
import { namesOf, withOthers } from "./shared-notes.ts";
import { addTokens, type Tokens } from "./providers/types.ts";
import { isAboutOthers, isCandidate } from "./rules.ts";
import type { Env } from "./runtime.ts";
import { createProjectSearch, createTools } from "./tools.ts";
import type { Triage, TriagedItem } from "./triage.ts";
import { findPackage, hasNoUse } from "./use.ts";

// Lets a text model compare the release notes that need a closer look with the code of the project,
// in several conversations at the same time, and say why a check failed. Every limit that cuts something off
// leaves a sentence in the report.

export interface Investigation {
  /** The name of the provider. */
  provider: string;
  /** The models that answered at least once. */
  models: string[];
  /** What each model used. */
  tokens: Record<string, Tokens>;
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
const MAX_IN_FLIGHT = 5;

export async function investigate({
  facts,
  triage,
  logs,
  root,
  provider,
  env,
  fetch,
  config,
  checks,
  readRuns,
}: {
  facts: Facts;
  triage: Triage;
  logs: FailureLog[];
  root: string;
  provider: TextProvider;
  env: Env;
  fetch: typeof globalThis.fetch;
  config: typeof defaultConfig;
  checks: Check[];
  /** Reads the workflow runs of the commit. */
  readRuns: () => Promise<WorkflowRun[]>;
}): Promise<Investigation> {
  const { name } = provider;
  const result: Investigation = {
    provider: name,
    models: [],
    tokens: {},
    findings: new Map(),
    cause: "",
    notes: [],
  };
  // The items come in the order of the tiers, so the packages do too.
  const candidates = triage.items.filter(isCandidate);
  const packages = [...Map.groupBy(candidates, (item) => item.package)];
  // Only what the report quotes.
  const failures = groupLogs(logs).map((group) => ({
    checks: group.map(({ check }) => check.name),
    lines: group[0]!.excerpt.lines,
  }));
  const others = triage.items.filter(isAboutOthers);
  for (const [label, items] of Map.groupBy(others, (item) => item.package)) {
    const names = [...new Set(items.flatMap(({ otherPackages = [] }) => otherPackages))];
    result.notes.push(
      `${namesOf(label, facts)}: ${items.length === 1 ? "1 release note is" : `${items.length} release notes are`} about other packages of the same repository, which this project does not install: ${codeSpans(names)}.`,
    );
  }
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
    const { tokens } = outcome;
    if (tokens.input + tokens.output > 0) {
      const model = models[role];
      if (!result.models.includes(model)) {
        result.models.push(model);
      }
      addTokens((result.tokens[model] ??= { input: 0, output: 0 }), tokens);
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
    const rounds: { round: number; label: string; role: Role; batch: TriagedItem[] }[] = [];
    for (const { label, all, items } of chosen) {
      notInvestigated(
        label,
        all.length - items.length,
        `a review compares at most ${config.maxCandidates} of each package (\`maxCandidates\`)`,
      );
      if (!escalated.has(label) && hard.some((other) => other.label === label)) {
        result.notes.push(
          `${namesOf(label, facts)}: ${codeSpan(models.standard)} compared it, and not the stronger ${codeSpan(models.escalated)}, because a review uses that for at most ${config.maxEscalations} packages (\`maxEscalations\`).`,
        );
      }
      // The stronger model costs many times more, so it gets only what needs it.
      const isHard = (item: TriagedItem) =>
        escalated.has(label) && needsStrongerModel(label, [item], facts);
      const batches = [
        ...batchesOf(items.filter(isHard)).map((batch) => ({ batch, role: "escalated" as const })),
        ...batchesOf(items.filter((item) => !isHard(item))).map((batch) => ({
          batch,
          role: "standard" as const,
        })),
      ].toSorted((a, b) => items.indexOf(a.batch[0]!) - items.indexOf(b.batch[0]!));
      rounds.push(...batches.map((entry, round) => ({ ...entry, round, label })));
    }

    // In the order of the release notes, whichever conversation ends first.
    const notes = new Map(rounds.map((entry) => [entry, [] as string[]]));
    const counts = new Map(chosen.map(({ label }) => [label, { unknown: 0, missing: 0 }]));
    const searchProject = createProjectSearch(root);
    const ranJobs = findJobs(checks, packages.length > 0 ? await readRuns() : []);
    const found = commandsOfChecks(ranJobs, { root, files: facts.use.projectFiles ?? [] });
    const commands = ranJobs.flatMap(({ name, events }) =>
      found.has(name) ? [{ name, events, list: found.get(name)! }] : [],
    );
    const compare = async (entry: (typeof rounds)[number]) => {
      const { label, role, batch } = entry;
      const reason = stopped.get(models[role]);
      if (reason) {
        notInvestigated(label, batch.length, reason);
        return;
      }
      const { files, gaps, typeFiles } = filesOf(label, facts.use, withOthers(label, facts));
      const own = facts.releases.filter((release) => release.package === label);
      const releases = withOthers(label, facts).flatMap((packageName) =>
        own.map((release) => ({ ...release, package: packageName })),
      );
      // Each conversation gets its own tools, because a line counts only when it was shown there.
      const { open, closed, folders } = otherFilesOf(facts.use, files);
      const searchOthers = (text: string, ignoreCase: boolean) => {
        const { found, unread } = searchProject(open, text, ignoreCase);
        return { found, unread: [...unread, ...closed], folders };
      };
      const tools = createTools({ root, files, releases, searchOthers });
      const ids = new Map(batch.map((item, index) => [`n${index + 1}`, item]));
      const outcome = await ask(role, {
        system: INVESTIGATE,
        question: questionAbout(label, ids, { files, gaps, typeFiles }, facts, checks, commands),
        answer: findingsSchema,
        tools,
        maxTurns: config.maxTurns,
      });
      if (outcome.answer === null) {
        notInvestigated(label, batch.length, outcome.problem);
        return;
      }
      const read = readFindings(outcome.answer, {
        name,
        label: namesOf(label, facts),
        itemIds: [...ids.keys()],
        tools,
        isComplete: gaps.length === 0,
      });
      if (read.findings === null) {
        notInvestigated(label, batch.length, read.problem);
        return;
      }
      for (const finding of read.findings) {
        result.findings.set(ids.get(finding.itemId)!, finding);
      }
      notes.set(entry, read.notes);
      const count = counts.get(label)!;
      count.unknown += read.unknown;
      count.missing += read.missing;
    };
    // The most urgent release notes of every package are done before the rest of any starts, so that
    // the new features of one cannot use up what the security fix of another needs. The first
    // conversation goes alone, so a sign-in that does not work is tried only once.
    const urgent = rounds.filter(({ round }) => round === 0);
    for (const group of [
      urgent.splice(0, 1),
      urgent,
      rounds.filter(({ round }) => round > 0).toSorted((a, b) => a.round - b.round),
    ]) {
      const work = async () => {
        for (let next = group.shift(); next; next = group.shift()) {
          await compare(next);
        }
      };
      const results = await Promise.allSettled(
        Array.from({ length: MAX_IN_FLIGHT }, async () => {
          try {
            await work();
          } catch (error) {
            // A mistake in the code. No other conversation goes on, because each one costs money.
            deadline.abort();
            group.length = 0;
            throw error;
          }
        }),
      );
      const failed = results.find((settled) => settled.status === "rejected");
      if (failed) {
        throw failed.reason;
      }
    }
    result.notes.push(
      ...new Set([...notes.values()].flat()),
      ...[...counts].flatMap(([label, count]) => countNotes(namesOf(label, facts), name, count)),
    );
  } finally {
    clearTimeout(timer);
  }
  const order = packages.map(([label]) => label);
  const ordered = [...left.values()].toSorted(
    (a, b) => order.indexOf(a.label) - order.indexOf(b.label),
  );
  result.models.sort((a, b) => Object.values(models).indexOf(a) - Object.values(models).indexOf(b));
  for (const { label, count, reason } of ordered) {
    if (count > 0) {
      const notes = count === 1 ? "1 release note was" : `${count} release notes were`;
      result.notes.push(
        `${namesOf(label, facts)}: ${notes} not compared with the code of the project, because ${reason}.`,
      );
    }
  }
  return result;
}

const batchesOf = (items: TriagedItem[]) =>
  Array.from({ length: Math.ceil(items.length / BATCH) }, (_, index) =>
    items.slice(index * BATCH, (index + 1) * BATCH),
  );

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
 * that is perhaps breaking or a security fix. A kind that is not clear is no reason: it was true for
 * up to half of the release notes of an update, and it only tells a feature from a fix.
 */
function needsStrongerModel(name: string, items: TriagedItem[], { updates, use }: Facts): boolean {
  const isMajor = updates.some((update) => update.name === name && update.level === "major");
  const isOpaque = (findPackage(use, name)?.opaqueFiles.length ?? 0) > 0;
  return (
    (isMajor && isOpaque && items.some(({ breaking }) => breaking !== "no")) ||
    items.some(({ breaking, security }) => breaking === "uncertain" || security === "uncertain")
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
  { updates, use, sharedBy }: Facts,
  checks: Check[],
  commands: CheckCommands[],
): string {
  const used = findPackage(use, name);
  const names = withOthers(name, { sharedBy });
  return inBlock({
    package: name,
    ...(sharedBy.has(name) && { sameNotesFor: sharedBy.get(name) }),
    updates: updates
      .filter((update) => names.includes(update.name))
      .map((update) => ({
        ...(names.length > 1 && { package: update.name }),
        from: update.from,
        to: update.to,
        level: update.level,
        type: update.type,
      })),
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
    passedChecks: checksIn(checks, ["pass"]).map(({ check }) => check),
    otherChecks: checksIn(checks, ["fail", "cancel", "pending"]),
    checkCommands: commandsFor([name, ...(used?.commandNames ?? [])], commands),
    workarounds: use.workarounds
      .filter((workaround) => names.includes(workaround.package))
      .slice(0, MAX_NAMES)
      .map(({ file, line, description }) => ({ path: file, line, description })),
  });
}

interface CheckCommands {
  name: string;
  /** What started its workflow, such as pull_request. */
  events: string[];
  list: Command[];
}

/**
 * Finds the workflow of each check that ran as a job of GitHub Actions. Two workflows can have a job
 * with the same name, and then one can be skipped while the other passes. The name alone does not
 * show which of them a finding is about, so such a check is left out.
 */
function findJobs(checks: Check[], runs: WorkflowRun[]) {
  const known = new Map(runs.map((run) => [run.id, run]));
  return [...Map.groupBy(checks, ({ name }) => name)].flatMap(([name, same]) => {
    const runOf = ({ runId }: Check) => (runId === undefined ? undefined : known.get(runId));
    const [workflow, other] = new Set(same.map((check) => runOf(check)?.path ?? ""));
    const [skipped, ran] = [true, false].map((isSkipped) =>
      same.filter(({ bucket }) => (bucket === "skipping") === isSkipped),
    ) as [Check[], Check[]];
    const events = ran.flatMap((check) => runOf(check)?.event ?? []);
    // GitHub skips a whole job, so these are two jobs of one run.
    const isShared = skipped.some(({ runId }) => ran.some((check) => check.runId === runId));
    return workflow && other === undefined && events.length > 0 && !isShared
      ? [{ name, workflow, events: [...new Set(events)] }]
      : [];
  });
}

// About 1,500 tokens. The commands of one check with many scripts need about a third of it.
const MAX_COMMANDS_LENGTH = 6_000;

/** The commands of the checks, first of those that run the package, until the limit is reached. */
function commandsFor(tools: string[], commands: CheckCommands[]) {
  const runs = (list: Command[]) =>
    list.some(({ text }) => text.split(/[\s"'=]+/).some((word) => tools.includes(word)));
  const sorted = commands.toSorted((a, b) => Number(runs(b.list)) - Number(runs(a.list)));
  let length = 0;
  return sorted
    .map(({ name, events, list }) => ({
      check: name.slice(0, 200).toWellFormed(),
      events,
      runs: groupCommands(list),
    }))
    .filter((entry) => (length += JSON.stringify(entry).length) <= MAX_COMMANDS_LENGTH);
}

const RESULTS: Partial<Record<Check["bucket"], string>> = {
  fail: "failed",
  cancel: "was cancelled",
  pending: "has not finished",
};
const checksIn = (checks: Check[], buckets: Check["bucket"][]) =>
  checks
    .filter(({ bucket }) => buckets.includes(bucket))
    .slice(0, MAX_NAMES)
    .map(({ name, bucket }) => ({
      check: name.slice(0, 200).toWellFormed(),
      result: RESULTS[bucket] ?? "passed",
    }));

/** Nothing inside the block can end it, because it holds no `<`. */
const inBlock = (data: object) =>
  `<data>\n${JSON.stringify(data, null, 1).replaceAll("<", "\\u003c")}\n</data>`;
