import type { ChoiceAnswer } from "../src/providers/triage/types.ts";
import type { Thresholds } from "../src/triage.ts";
import type { Outcome } from "./items.ts";

// Chooses the thresholds of a model from the notes for tuning, and measures them on those that are
// held out. calibration/README.md has the rules, which were written before the first live run.

type Noul = keyof Thresholds["noul"];
type Choice = keyof Thresholds["choice"];

/** How many of a group have a property. The report shows both numbers, because groups are small. */
export interface Share {
  of: number;
  count: number;
}

const STEPS = 20; // The thresholds are multiples of 0.05.
const WIDTH = 2; // In steps, so a band is at least 0.1 wide.
const MIN_RECALL = 0.95;
const MIN_CONFIDENCE = 12; // In steps, so 0.6. Spike #2 recorded a wrong match at 0.26.
export const MIN_PRECISION = 0.9;

const share = <T>(group: T[], has: (entry: T) => boolean): Share => ({
  of: group.length,
  count: group.filter(has).length,
});
const reaches = ({ of, count }: Share, target: number) => of > 0 && count / of >= target;

/** A note of the group `workaround` repeats one of another group, so it answers only one question. */
const notesFor = (question: Noul | Choice, outcomes: Outcome[]) =>
  outcomes.filter(({ item: { source, labels } }) =>
    question === "fixed_workaround"
      ? labels.fixed_workaround !== undefined
      : source !== "workaround",
  );

const isRight = (question: Choice, { item: { labels } }: Outcome, { choice }: ChoiceAnswer) =>
  question === "kind" ? labels.kind.includes(choice) : labels.fixed_workaround === choice;

/** `unreached` names the questions for which no threshold is right often enough. */
export function chooseThresholds(outcomes: Outcome[]): {
  thresholds: Thresholds;
  unreached: string[];
} {
  const tuning = outcomes.filter(({ item }) => item.split === "tuning");
  const unreached: string[] = [];
  /** The lowest step from `first` at which enough of the entries are right, or 1. */
  const lowestStep = <T>(
    name: string,
    first: number,
    entries: T[],
    valueOf: (entry: T) => number,
    isCorrect: (entry: T) => boolean,
  ) => {
    for (let step = first; step <= STEPS; step++) {
      const left = entries.filter((entry) => valueOf(entry) >= step / STEPS);
      if (reaches(share(left, isCorrect), MIN_PRECISION)) {
        return step / STEPS;
      }
    }
    unreached.push(name);
    return 1;
  };

  const band = (name: Noul) => {
    const notes = notesFor(name, tuning);
    const noul = ({ answers }: Outcome) => answers[name].noul;
    const labelled = notes.filter(({ item }) => item.labels[name]);
    let low = STEPS - WIDTH;
    while (
      low > 0 &&
      !reaches(
        share(labelled, (note) => noul(note) >= low / STEPS),
        MIN_RECALL,
      )
    ) {
      low--;
    }
    const high = lowestStep(name, low + WIDTH, notes, noul, ({ item }) => item.labels[name]);
    return { low: low / STEPS, high };
  };

  const confidence = (name: Choice) => {
    const notes = notesFor(name, tuning).flatMap((outcome) => {
      const answer = outcome.answers[name];
      return answer ? [{ answer, right: isRight(name, outcome, answer) }] : [];
    });
    return {
      minConfidence: lowestStep(
        name,
        MIN_CONFIDENCE,
        notes,
        ({ answer }) => answer.confidence,
        ({ right }) => right,
      ),
    };
  };

  const thresholds = {
    noul: {
      breaking: band("breaking"),
      security: band("security"),
      touches_usage: band("touches_usage"),
    },
    choice: { kind: confidence("kind"), fixed_workaround: confidence("fixed_workaround") },
  };
  return { thresholds, unreached };
}

export type Measurements = ReturnType<typeof measure>;

/** The provider earns its place only when both are true. Otherwise, the owner decides. */
export const verdictOn = ({ caught, results: { candidate } }: Measurements) => ({
  catchesEnough: reaches(caught, MIN_RECALL),
  staysSelective: candidate.count <= candidate.of / 2,
});

/** Measures the held-out notes. `outcomes` must be triaged with the same thresholds. */
export function measure(outcomes: Outcome[], { noul, choice }: Thresholds) {
  const heldOut = outcomes.filter(({ item }) => item.split === "held-out");
  const notes = notesFor("breaking", heldOut);

  const measureNoul = (name: Noul) => {
    const { low, high } = noul[name];
    const value = ({ answers }: Outcome) => answers[name].noul;
    const hasLabel = ({ item }: Outcome) => item.labels[name];
    const at = (threshold: number) => ({
      precision: share(
        notes.filter((note) => value(note) >= threshold),
        hasLabel,
      ),
      recall: share(notes.filter(hasLabel), (note) => value(note) >= threshold),
    });
    return {
      low: at(low),
      high: at(high),
      uncertain: share(notes, (note) => value(note) >= low && value(note) < high),
    };
  };

  const measureChoice = (name: Choice, group: Outcome[]) => {
    const answered = group.flatMap((outcome) => {
      const answer = outcome.answers[name];
      return answer ? [{ outcome, answer }] : [];
    });
    const isSure = ({ answer }: { answer: ChoiceAnswer }) =>
      answer.confidence >= choice[name].minConfidence;
    return {
      right: share(answered.filter(isSure), ({ outcome, answer }) =>
        isRight(name, outcome, answer),
      ),
      uncertain: share(answered, (entry) => !isSure(entry)),
    };
  };

  const { one = [], more = [] } = Object.groupBy(notes, ({ item }) =>
    item.labels.kind.length === 1 ? "one" : "more",
  );
  const random = notes.filter(({ item }) => item.source === "random");
  const resultIs = (result: Outcome["triaged"]["result"]) =>
    share(random, ({ triaged }) => triaged.result === result);

  const toCatch = notes.filter(({ item: { labels } }) => labels.breaking || labels.security);
  const isCaught = ({ triaged }: Outcome) => triaged.breaking !== "no" || triaged.security !== "no";

  return {
    noul: {
      breaking: measureNoul("breaking"),
      security: measureNoul("security"),
      touches_usage: measureNoul("touches_usage"),
    },
    kind: { one: measureChoice("kind", one), more: measureChoice("kind", more) },
    fixedWorkaround: measureChoice("fixed_workaround", notesFor("fixed_workaround", heldOut)),
    /** Of the breaking changes and security fixes, those that a reader of the comment sees. */
    caught: share(toCatch, isCaught),
    /** Apart, because the breaking changes can hide the misses of the security fixes. */
    caughtOf: {
      breaking: share(
        toCatch.filter(({ item }) => item.labels.breaking),
        isCaught,
      ),
      security: share(
        toCatch.filter(({ item }) => item.labels.security),
        isCaught,
      ),
    },
    missed: toCatch.filter((note) => !isCaught(note)).map(({ item }) => item.id),
    results: {
      candidate: resultIs("candidate"),
      uncertain: resultIs("uncertain"),
      routine: resultIs("routine"),
    },
  };
}
