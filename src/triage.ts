import type { Release } from "./core/release-notes.ts";
import { codeSpan, firstFew, webLink } from "./core/text.ts";
import type { Facts } from "./facts.ts";
import type { Answers, ChoiceAnswer, TriageProvider } from "./providers/triage/types.ts";
import { ProviderError, reasonOf, type Tokens } from "./providers/types.ts";
import { withOthers } from "./shared-notes.ts";
import thresholdsFile from "./thresholds.json" with { type: "json" };

// Asks a triage provider about each release note, and decides what its answers mean. The provider
// gives only probabilities. The thresholds turn them into yes, no, or uncertain.

/** The answers of different models are not comparable, so each one has its own thresholds. */
export interface Thresholds {
  /** Below `low` is no, `high` and above is yes, and the rest is uncertain. */
  noul: Record<"breaking" | "security" | "touches_usage", { low: number; high: number }>;
  choice: Record<"kind" | "fixed_workaround", { minConfidence: number }>;
}
const calibrated: Record<string, Record<string, Thresholds>> = thresholdsFile;

type Verdict = "yes" | "no" | "uncertain";
type Workaround = Facts["use"]["workarounds"][number];
type Item = Release["items"][number] & { package: string; version: string };

/** A release note, and what the answers about it mean. */
export interface TriagedItem extends Item {
  result: "routine" | "candidate" | "uncertain";
  breaking: Verdict;
  security: Verdict;
  touchesUsage: Verdict;
  kind: string;
  /** The workaround that the change makes unnecessary. */
  workaround?: Workaround;
  /** Only the start of the text was sent. */
  isCut: boolean;
}

export interface Triage {
  /** The name of the provider. */
  provider: string;
  model: string;
  /** How many release notes there are, also those that were not triaged. */
  total: number;
  items: TriagedItem[];
  /** Whether the configuration and the limit of the pull request let a model work. */
  isAllowed: boolean;
  /** Whether the provider answered at least once, also when the answer was not valid. */
  isUsed: boolean;
  tokens: Tokens;
  /** Whole sentences for the "Could not verify" section, as in `Facts`. */
  notes: string[];
  limits: string[];
}

const MAX_TEXT = 2_000;
const MAX_IN_FLIGHT = 5;
// The comment is written after this, so a slow provider must not use up the time limit of the job.
const MAX_MINUTES = 10;

export async function triage({
  facts,
  provider,
  readKey,
  fetch,
  config,
  modelReviews,
  thresholds = calibrated[provider.id]?.[provider.model],
}: {
  facts: Facts;
  provider: TriageProvider;
  readKey: () => string;
  fetch: typeof globalThis.fetch;
  config: { maxItems: number; maxModelReviews: number };
  /** How many earlier reviews of the pull request used a model. */
  modelReviews: number;
  thresholds?: Thresholds;
}): Promise<Triage> {
  const all = byTier(facts);
  const result: Triage = {
    provider: provider.name,
    model: provider.model,
    total: all.length,
    items: [],
    isAllowed: true,
    isUsed: false,
    tokens: { input: 0, output: 0 },
    notes: [],
    limits: [],
  };
  const notAnalyzed = (reason: string) => `The release notes were not analyzed, because ${reason}`;
  result.isAllowed =
    config.maxModelReviews > 0 && config.maxItems > 0 && modelReviews < config.maxModelReviews;
  if (all.length === 0) {
    return result;
  }
  if (config.maxModelReviews === 0 || config.maxItems === 0) {
    result.limits.push(notAnalyzed("the configuration allows no use of a model."));
    return result;
  }
  if (!result.isAllowed) {
    const limit = config.maxModelReviews === 1 ? "1 review" : `${config.maxModelReviews} reviews`;
    result.notes.push(
      notAnalyzed(
        `this pull request reached its limit of ${limit} with a model (\`maxModelReviews\`).`,
      ),
    );
    return result;
  }
  if (!thresholds) {
    result.limits.push(
      notAnalyzed(
        `triage is not calibrated for ${codeSpan(provider.id)} with the model ${codeSpan(provider.model)}.`,
      ),
    );
    return result;
  }
  const key = readKey();
  if (!key) {
    result.limits.push(
      notAnalyzed(
        `no ${provider.name} key reached this run. Store the key in the Actions secrets of the repository, and pass it to the input \`${provider.keyInput}\`.`,
      ),
    );
    return result;
  }

  const ask = provider.connect({ key, fetch });
  // Only the limit uses this order. The result keeps the order of the tiers.
  const wanted = [
    ...all.filter((item) => !item.otherPackages),
    ...all.filter((item) => item.otherPackages),
  ];
  const queue = wanted.slice(0, config.maxItems);
  const missed = wanted.slice(config.maxItems).map((item) => ({
    item,
    reason: `a review sends at most ${config.maxItems} (\`maxItems\`)`,
  }));
  const triaged = new Map<Item, TriagedItem>();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MAX_MINUTES * 60_000);
  const giveUp = (reason: string) => {
    missed.push(...queue.splice(0).map((item) => ({ item, reason })));
  };
  const count = (tokens: Tokens) => {
    result.isUsed = true;
    result.tokens.input += tokens.input;
    result.tokens.output += tokens.output;
  };

  const next = async () => {
    const item = queue.shift()!;
    const { state, questions, workarounds } = questionsAbout(item, facts);
    try {
      const { answers, tokens } = await ask(state, questions, deadline.signal);
      count(tokens);
      triaged.set(item, { ...item, ...decide(answers, thresholds, item, workarounds) });
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        throw error;
      }
      const isTooLate = error.kind === "retryable" && deadline.signal.aborted;
      const reason = isTooLate
        ? `a review spends at most ${MAX_MINUTES} minutes on them`
        : reasonOf(error, provider.name);
      missed.push({ item, reason });
      if (error.kind === "invalid-answer") {
        count(error.tokens);
      } else if (error.kind !== "invalid-item") {
        giveUp(reason); // The next request would fail in the same way, after the same wait.
      }
    }
  };
  const work = async () => {
    while (queue.length > 0) {
      await next();
    }
  };
  try {
    // The first one goes alone, so a key that does not work is tried only once.
    await next();
    await Promise.all(Array.from({ length: MAX_IN_FLIGHT }, work));
  } finally {
    clearTimeout(timer);
  }

  result.items = all.flatMap((item) => triaged.get(item) ?? []);
  const groups = Map.groupBy(missed, ({ item, reason }) => `${item.package}\n${reason}`);
  result.notes = [...groups.values()].map((group) => {
    const { item, reason } = group[0]!;
    const count = group.length === 1 ? "one item" : `${group.length} items`;
    const url = releasesPage(facts.sources.get(item.package));
    const links = withOthers(item.package, facts).map((name) => webLink(name, url));
    return `${firstFew(links)}: ${count} could not be triaged, because ${reason}.`;
  });
  return result;
}

/** The items of all packages. Those of tier A come first, in case that there are too many. */
function byTier({ releases, updates }: Facts): Item[] {
  const tierOf = (name: string) =>
    updates
      .filter((update) => update.name === name)
      .map(({ tier }) => tier)
      .sort()[0] ?? "C";
  return releases
    .toSorted((a, b) => tierOf(a.package).localeCompare(tierOf(b.package)))
    .flatMap(({ package: name, version, items }) =>
      items.map((item) => ({ ...item, package: name, version })),
    );
}

const releasesPage = (source: string | undefined) =>
  source?.startsWith("https://github.com/") ? `${source}/releases` : source;

/**
 * Spike #2 measured these words, and one request for all questions about one item. Asked alone,
 * `breaking` missed an obvious breaking change (docs/spikes/2-snap.md).
 */
function questionsAbout(item: Item, facts: Facts) {
  // A workaround whose condition is met is already in the report.
  const workarounds = facts.use.workarounds.filter(
    (workaround) =>
      withOthers(item.package, facts).includes(workaround.package) && !workaround.isRemovable,
  );
  const options = workarounds.map(({ description }, index) => [`w${index + 1}`, description]);
  return {
    workarounds: new Map(workarounds.map((workaround, index) => [`w${index + 1}`, workaround])),
    state: {
      package: item.package,
      project_usage: describeUse(item.package, facts),
      ...(item.heading && { release_notes_heading: item.heading.slice(0, 200).toWellFormed() }),
      item: item.text.slice(0, MAX_TEXT).toWellFormed(),
    },
    questions: {
      kind: {
        type: "choice" as const,
        instructions: "Which kind of change does `item` describe?",
        criteria: {
          new_feature: "Adds a new function, option, or capability",
          bug_fix: "Corrects behavior that was wrong",
          deprecation:
            "Marks an existing function, option, or behavior as deprecated or removes it",
          other: null,
        },
      },
      breaking: {
        type: "noul" as const,
        instructions:
          "Does `item` require a project that uses this package to change its code, configuration, or runtime for the project to keep working after the upgrade?",
        criteria: {
          true: "The upgrade breaks a project that does not change",
          false: "A project keeps working without changes",
        },
      },
      security: {
        type: "noul" as const,
        instructions:
          "Does `item` fix or mitigate a security weakness, such as prototype pollution, denial of service, code injection, or disclosure of data?",
      },
      touches_usage: {
        type: "noul" as const,
        instructions:
          "Does `item` change the behavior of a function, option, or value type that `project_usage` says the project uses?",
      },
      // A choice needs at least two options.
      ...(workarounds.length > 0 && {
        fixed_workaround: {
          type: "choice" as const,
          instructions:
            "Which of the project's workarounds does `item` make unnecessary, because it fixes the problem the workaround avoids?",
          criteria: {
            none: "It makes none of these workarounds unnecessary",
            ...(Object.fromEntries(options) as Record<string, string>),
          },
        },
      }),
    },
  };
}

type Questions = ReturnType<typeof questionsAbout>["questions"];

/** Says how the project uses a package, without the names of its files. */
function describeUse(name: string, { use, ecosystem }: Facts): string {
  if (use.actions.some((action) => action.name === name)) {
    return "The project uses this action in its GitHub Actions workflows.";
  }
  const used = use.packages.find((entry) => entry.name === name);
  if (!used) {
    return `How the project uses this package is not known. Its ecosystem is ${ecosystem}.`;
  }
  if (name.startsWith("@types/")) {
    return "The package has only types, which code uses without an import.";
  }
  const symbols = Object.keys(used.symbols).slice(0, 100);
  const isNamed = symbols.length > 0 || used.opaqueFiles.length > 0;
  const parts = [
    used.files.length > 0 && !isNamed
      ? "The project imports this package without naming a part of it."
      : "",
    symbols.length > 0
      ? `The project imports ${symbols.map((symbol) => `\`${symbol}\``).join(", ")} from this package.`
      : "",
    used.opaqueFiles.length > 0 ? "The project imports the package as a whole." : "",
    used.configFiles.length > 0 ? "The project has a configuration file for this package." : "",
    used.namedFiles.length > 0
      ? "The configuration of another tool in the project names this package."
      : "",
    used.scripts.length > 0 ? "The project runs this package in its package scripts." : "",
    used.runFiles.length > 0
      ? "The project runs this package in its workflows or shell scripts."
      : "",
  ].filter(Boolean);
  return parts.join(" ") || "No code or configuration that uses this package was found.";
}

function decide(
  answers: Answers<Questions>,
  { noul, choice }: Thresholds,
  { text }: Item,
  workarounds: Map<string, Workaround>,
) {
  const verdictOf = (name: keyof typeof noul): Verdict => {
    const { low, high } = noul[name];
    const probability = answers[name].noul;
    if (probability < low) {
      return "no";
    }
    return probability >= high ? "yes" : "uncertain";
  };
  const isSure = (name: keyof typeof choice, answer: ChoiceAnswer) =>
    answer.confidence >= choice[name].minConfidence;

  const breaking = verdictOf("breaking");
  const security = verdictOf("security");
  const kind = isSure("kind", answers.kind) ? answers.kind.choice : "uncertain";
  const fixed = answers.fixed_workaround;
  const workaround =
    fixed && isSure("fixed_workaround", fixed) ? workarounds.get(fixed.choice) : undefined;
  const isCut = text.length > MAX_TEXT;

  const isCandidate =
    breaking === "yes" ||
    security === "yes" ||
    workaround !== undefined ||
    ["new_feature", "deprecation"].includes(kind);
  // The end of a long text can say anything, so it is not routine.
  const isUncertain = isCut || [breaking, security, kind].includes("uncertain");
  const result: TriagedItem["result"] = isCandidate
    ? "candidate"
    : isUncertain
      ? "uncertain"
      : "routine";
  const touchesUsage = verdictOf("touches_usage");
  return { result, breaking, security, touchesUsage, kind, workaround, isCut };
}
