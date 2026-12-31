import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Facts } from "../src/facts.ts";
import { triageProviders } from "../src/providers/index.ts";
import type { Ask, ChoiceAnswer } from "../src/providers/triage/types.ts";
import { type Thresholds, triage, type TriagedItem } from "../src/triage.ts";

// Sends the labelled release notes through the triage of the Action itself, so a calibration
// measures the requests that a review sends. `fetch` is either the real one or a replay.

/** One line of items.jsonl. calibration/README.md explains the fields. */
export interface LabelledItem {
  id: string;
  source: "random" | "breaking" | "security" | "spike" | "workaround";
  split: "tuning" | "held-out";
  package: string;
  version: string;
  ecosystem: string;
  /** The repository of the package. It decides the split. */
  home: string;
  heading: string;
  text: string;
  use:
    | "action"
    | "unknown"
    | {
        symbols: string[];
        isImported: boolean;
        isOpaque: boolean;
        hasConfig: boolean;
        hasScripts: boolean;
      };
  workarounds?: string[];
  labels: {
    /** More than one when the note describes several kinds of change, and then each one is right. */
    kind: string[];
    breaking: boolean;
    security: boolean;
    touches_usage: boolean;
    fixed_workaround?: string;
    note?: string;
  };
}

/** An answer of the provider. `request` is the hash of the body that it belongs to. */
export interface Recording {
  id: string;
  request: string;
  response: unknown;
}

/** What the provider said about an item, and what the Action makes of it. */
export interface Outcome {
  item: Pick<LabelledItem, "id" | "source" | "split" | "labels">;
  answers: Record<"breaking" | "security" | "touches_usage", { noul: number }> & {
    kind: ChoiceAnswer;
    fixed_workaround?: ChoiceAnswer;
  };
  triaged: Pick<TriagedItem, "result" | "breaking" | "security" | "touchesUsage" | "kind">;
}

const readLines = (file: string) =>
  readFileSync(new URL(file, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

export const readItems = (): LabelledItem[] => readLines("items.jsonl");

export const recordingFile = (provider: string, model: string) =>
  `answers/${provider}/${model}.jsonl`;
export const readRecordings = (provider: string, model: string): Recording[] =>
  readLines(recordingFile(provider, model));

export const reportFile = (provider: string, model: string) => `reports/${provider}/${model}.md`;
export const readReport = (provider: string, model: string) =>
  readFileSync(new URL(reportFile(provider, model), import.meta.url), "utf8");

export const hashOf = (body: string) => createHash("sha256").update(body).digest("hex");

const DEVALUE = "https://github.com/sveltejs/devalue";

/**
 * The split of all notes of a repository. The hash decides it, so nobody chooses. The notes of
 * spike #2 are about devalue, and the first thresholds came from them, so they are for tuning.
 */
export const splitOf = (home: string): LabelledItem["split"] =>
  home === DEVALUE || Number.parseInt(hashOf(home).slice(0, 8), 16) % 2 === 1
    ? "tuning"
    : "held-out";

/** The thresholds of a model belong to that model, so another one needs a change of its adapter. */
export function findProvider(id: string | undefined, model: string | undefined) {
  const provider = triageProviders.find((entry) => entry.id === id && entry.model === model);
  if (!provider) {
    const known = triageProviders.map((entry) => `${entry.id} ${entry.model}`).join(", ");
    throw new Error(`No adapter in src/providers uses "${id} ${model}". Known: ${known}.`);
  }
  return provider;
}

export function triageItem(
  item: LabelledItem,
  options: {
    provider: ReturnType<typeof findProvider>;
    key: string;
    fetch: typeof fetch;
    thresholds: Thresholds;
  },
) {
  const { provider, key, fetch, thresholds } = options;
  return triage({
    facts: factsOf(item),
    provider,
    readKey: () => key,
    fetch,
    config: { maxItems: 1, maxModelReviews: 1 },
    modelReviews: 0,
    thresholds,
  });
}

/** The answers are recorded whole, so a run that only reads them can use any thresholds. */
export const anyThresholds: Thresholds = {
  noul: {
    breaking: { low: 0, high: 1 },
    security: { low: 0, high: 1 },
    touches_usage: { low: 0, high: 1 },
  },
  choice: { kind: { minConfidence: 0 }, fixed_workaround: { minConfidence: 0 } },
};

/** Triages the items with recorded answers. An answer to another request than today's is an error. */
export async function replay(
  items: LabelledItem[],
  options: {
    provider: ReturnType<typeof findProvider>;
    recordings: Recording[];
    thresholds?: Thresholds;
  },
): Promise<Outcome[]> {
  const { provider, recordings, thresholds = anyThresholds } = options;
  const byId = new Map(recordings.map((recording) => [recording.id, recording]));
  const outcomes: Outcome[] = [];
  for (const item of items) {
    const recording = byId.get(item.id);
    let isCurrent = false;
    let answers: Outcome["answers"] | undefined;
    const reader: typeof provider = {
      ...provider,
      connect: (connection) => {
        const ask = provider.connect(connection);
        const read: Ask = async (...question) => {
          const answered = await ask(...question);
          // The questions are those of src/triage.ts, which has the same names.
          answers = answered.answers as unknown as Outcome["answers"];
          return answered;
        };
        return read;
      },
    };
    const {
      items: [triaged],
      notes,
    } = await triageItem(item, {
      provider: reader,
      key: "replay",
      fetch: async (_url, init) => {
        isCurrent = hashOf(init!.body as string) === recording?.request;
        return isCurrent ? Response.json(recording!.response) : new Response("", { status: 422 });
      },
      thresholds,
    });
    if (!isCurrent) {
      throw new Error(`${item.id}: no answer to today's request is recorded. Repeat the live run.`);
    }
    if (!triaged || !answers) {
      throw new Error(`${item.id}: ${notes.join(" ")}`);
    }
    outcomes.push({ item, answers, triaged });
  }
  return outcomes;
}

/** What the Action would know about the item in a pull request of the project. */
function factsOf(item: LabelledItem): Facts {
  const { package: name, use } = item;
  const files = ["file"];
  return {
    ecosystem: item.ecosystem,
    updates: [],
    lockfileOnly: [],
    releases: [
      {
        package: name,
        version: item.version,
        items: [{ id: item.id, heading: item.heading, text: item.text }],
        isElsewhere: false,
      },
    ],
    sources: new Map(),
    sharedBy: new Map(),
    use: {
      packages:
        typeof use === "string"
          ? []
          : [
              {
                name,
                declared: [],
                files: use.isImported ? files : [],
                symbols: Object.fromEntries(use.symbols.map((symbol) => [symbol, 1])),
                opaqueFiles: use.isOpaque ? files : [],
                subpaths: [],
                configFiles: use.hasConfig ? files : [],
                configImports: [],
                namedFiles: [],
                unfollowedImports: [],
                unnamedFiles: [],
                reexportFiles: [],
                typeFiles: [],
                scripts: use.hasScripts ? files : [],
                bins: null,
                commandNames: [],
                runFiles: [],
                fingerprint: "",
                markers: [],
              },
            ],
      actions: use === "action" ? [{ name, files }] : [],
      workarounds: (item.workarounds ?? []).map((description, index) => ({
        package: name,
        description,
        upstream: null,
        removeWhen: null,
        file: "file",
        line: index + 1,
        isRemovable: false,
        versions: [],
      })),
    },
    warnings: [],
    notes: [],
    limits: [],
  };
}
