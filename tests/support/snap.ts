import { readdirSync, readFileSync } from "node:fs";

const folder = new URL("../fixtures/recorded/snap/2026-12-21T17-40-32-329Z/", import.meta.url);

/** A recorded exchange with SubQ. `label` is the ID of a release note, or the name of an error. */
export function recordedSnap(label: string) {
  const file = readdirSync(folder).find((name) =>
    new RegExp(`^\\d+-(?:labelled|invalid)-${RegExp.escape(label)}-a1\\.json$`).test(name),
  );
  const { request, response } = JSON.parse(readFileSync(new URL(file!, folder), "utf8"));
  return { request: request.body, status: response.status, body: response.body } as {
    request: SnapRequest;
    status: number;
    body: any; // oxlint-disable-line typescript/no-explicit-any
  };
}

/** The IDs of the recorded release notes. */
export const recordedItems = () =>
  readdirSync(folder).flatMap((name) => /^\d+-labelled-(.+)-a1\.json$/.exec(name)?.[1] ?? []);

export interface SnapRequest {
  model: string;
  store?: boolean;
  state: { package: string; project_usage: string; item: string; release_notes_heading?: string };
  questions: Record<string, { type: string; criteria?: Record<string, string | null> }>;
}

/** Values for the answers. Each one that is left out is the answer for a routine bug fix. */
export type Said = {
  breaking?: unknown;
  security?: unknown;
  touches_usage?: unknown;
  /** The option, or the option and the confidence. */
  kind?: string | [string, number];
  fixed_workaround?: string | [string, number];
};

/** A body with the form of SubQ's answers, for the questions of a request. */
export function snapBody({ model, questions }: SnapRequest, said: Said = {}) {
  const answers = Object.entries(questions).map(([name, { type, criteria }]) => {
    const value = said[name as keyof Said];
    if (type === "noul") {
      return [name, { type, noul: value === undefined ? 0.01 : value }];
    }
    const [choice, confidence] = [value ?? (name === "kind" ? "bug_fix" : "none"), 0.99].flat();
    const options = Object.keys(criteria!);
    // The top probability that gives this confidence, by the formula in types.ts.
    const top = (1 + Number(confidence) * (options.length - 1)) / options.length;
    const probabilities = Object.fromEntries(
      options.map((option) => [option, option === choice ? top : (1 - top) / (options.length - 1)]),
    );
    return [name, { type, choice, probabilities, confidence }];
  });
  return {
    model,
    answers: Object.fromEntries(answers),
    usage: { input_tokens: 100, output_tokens: 0 },
  };
}
