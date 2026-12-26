import { describe, expect, test } from "vite-plus/test";
import {
  findProvider,
  hashOf,
  type LabelledItem,
  type Outcome,
  readItems,
  readRecordings,
  readReport,
  replay,
  splitOf,
} from "../calibration/items.ts";
import { renderReport } from "../calibration/report.ts";
import { chooseThresholds, measure, verdictOn } from "../calibration/thresholds.ts";
import { triageProviders } from "../src/providers/index.ts";
import calibrated from "../src/thresholds.json" with { type: "json" };

const labels = { kind: ["other"], breaking: false, security: false, touches_usage: false };
const answers = {
  kind: { choice: "other", probabilities: {}, confidence: 1 },
  breaking: { noul: 0 },
  security: { noul: 0 },
  touches_usage: { noul: 0 },
};
/** A note that is right in every answer, apart from what `more` changes. */
const outcome = (
  more: {
    id?: string;
    source?: LabelledItem["source"];
    split?: LabelledItem["split"];
    labels?: Partial<LabelledItem["labels"]>;
    answers?: Partial<Outcome["answers"]>;
    triaged?: Partial<Outcome["triaged"]>;
  } = {},
): Outcome => ({
  item: {
    id: more.id ?? "note",
    source: more.source ?? "random",
    split: more.split ?? "tuning",
    labels: { ...labels, ...more.labels },
  },
  answers: { ...answers, ...more.answers },
  triaged: {
    result: "routine",
    breaking: "no",
    security: "no",
    touchesUsage: "no",
    kind: "other",
    ...more.triaged,
  },
});
const times = (count: number, more: Parameters<typeof outcome>[0]) =>
  Array.from({ length: count }, () => outcome(more));
const breaking = (label: boolean, noul: number) => ({
  labels: { breaking: label },
  answers: { breaking: { noul } },
});

describe("the choice of the thresholds", () => {
  test("low keeps 95% of the notes with the label, and high is right for 90%", () => {
    const { thresholds } = chooseThresholds([
      ...times(19, breaking(true, 0.72)),
      ...times(1, breaking(true, 0.1)),
      ...times(30, breaking(false, 0.05)),
      ...times(3, breaking(false, 0.81)),
      ...times(9, breaking(true, 0.97)),
    ]);
    // 28 of 29 have 0.7 or more. At 0.85, only the nine that are right are left.
    expect(thresholds.noul.breaking).toEqual({ low: 0.7, high: 0.85 });
  });

  test("one more miss than 5% moves low down", () => {
    const at = (misses: number) =>
      chooseThresholds([
        ...times(40 - misses, breaking(true, 0.9)),
        ...times(misses, breaking(true, 0.33)),
      ]).thresholds.noul.breaking.low;
    expect(at(2)).toBe(0.9);
    expect(at(3)).toBe(0.3);
  });

  test("an answer that is equal to high counts for it", () => {
    const { thresholds } = chooseThresholds([
      ...times(9, breaking(true, 0.75)),
      ...times(3, breaking(false, 0.72)),
      ...times(1, breaking(true, 0.5)),
      ...times(1, breaking(true, 0.55)),
    ]);
    // 10 of 11 reach 0.55, which is less than 95%.
    expect(thresholds.noul.breaking).toEqual({ low: 0.5, high: 0.75 });
  });

  test("the band is at least 0.1 wide, also when low could be higher", () => {
    const { thresholds } = chooseThresholds(times(10, breaking(true, 1)));
    expect(thresholds.noul.breaking).toEqual({ low: 0.9, high: 1 });
  });

  test("high is 1 and is named when no value is right often enough", () => {
    const { thresholds, unreached } = chooseThresholds([
      ...times(5, breaking(true, 0.9)),
      ...times(5, breaking(false, 0.9)),
    ]);
    expect(thresholds.noul.breaking.high).toBe(1);
    expect(unreached).toContain("breaking");
  });

  test("minConfidence accepts either kind of a note that has two", () => {
    const kind = (choice: string, confidence: number) => ({
      labels: { kind: ["bug_fix", "other"] },
      answers: { kind: { choice, probabilities: {}, confidence } },
    });
    const { thresholds } = chooseThresholds([
      ...times(9, kind("bug_fix", 0.82)),
      ...times(9, kind("other", 0.82)),
      ...times(9, kind("new_feature", 0.71)),
    ]);
    expect(thresholds.choice.kind.minConfidence).toBe(0.75);
  });

  test("minConfidence is at least 0.6, also when every weaker answer is right", () => {
    expect(chooseThresholds(times(20, {})).thresholds.choice.kind.minConfidence).toBe(0.6);
  });

  test("the held-out notes have no effect", () => {
    const tuning = times(10, breaking(true, 0.8));
    const heldOut = times(90, { ...breaking(true, 0.1), split: "held-out" });
    expect(chooseThresholds([...tuning, ...heldOut])).toEqual(chooseThresholds(tuning));
  });

  test("the notes with an invented workaround decide only fixed_workaround", () => {
    const fixed = (choice: string, confidence: number) => ({
      source: "workaround" as const,
      labels: { breaking: true, fixed_workaround: "w1" },
      answers: { fixed_workaround: { choice, probabilities: {}, confidence } },
    });
    const notes = times(10, breaking(true, 0.8));
    const { thresholds } = chooseThresholds([
      ...notes,
      ...times(10, fixed("w1", 0.9)),
      ...times(10, fixed("w2", 0.72)),
    ]);
    expect(thresholds.choice.fixed_workaround.minConfidence).toBe(0.75);
    expect(thresholds.noul).toEqual(chooseThresholds(notes).thresholds.noul);
  });
});

test("a note of the spike decides fixed_workaround and the other questions", () => {
  const { thresholds } = chooseThresholds(
    times(10, {
      source: "spike",
      labels: { breaking: true, fixed_workaround: "none" },
      answers: {
        breaking: { noul: 0.8 },
        fixed_workaround: { choice: "none", probabilities: {}, confidence: 0.7 },
      },
    }),
  );
  expect(thresholds.noul.breaking.low).toBe(0.8);
  expect(thresholds.choice.fixed_workaround.minConfidence).toBe(0.6);
});

describe("the measurements", () => {
  const heldOut = "held-out" as const;
  const thresholds = {
    noul: {
      breaking: { low: 0.3, high: 0.7 },
      security: { low: 0.3, high: 0.7 },
      touches_usage: { low: 0.3, high: 0.7 },
    },
    choice: { kind: { minConfidence: 0.5 }, fixed_workaround: { minConfidence: 0.5 } },
  };

  test("it has the precision, the recall, and the uncertain share of a question", () => {
    const { noul } = measure(
      [
        ...times(3, { ...breaking(true, 0.9), split: heldOut }),
        ...times(1, { ...breaking(true, 0.5), split: heldOut }),
        ...times(1, { ...breaking(false, 0.7), split: heldOut }),
        ...times(5, { ...breaking(false, 0.29), split: heldOut }),
        ...times(50, breaking(false, 0.9)),
      ],
      thresholds,
    );
    expect(noul.breaking).toEqual({
      low: { precision: { of: 5, count: 4 }, recall: { of: 4, count: 4 } },
      high: { precision: { of: 4, count: 3 }, recall: { of: 4, count: 3 } },
      uncertain: { of: 10, count: 1 },
    });
  });

  test("an answer that is equal to low is uncertain, and one that is equal to high is not", () => {
    const { noul } = measure(
      [0.3, 0.7].map((noul) => outcome({ ...breaking(true, noul), split: heldOut })),
      thresholds,
    );
    expect(noul.breaking.uncertain).toEqual({ of: 2, count: 1 });
    expect(noul.breaking.low.recall).toEqual({ of: 2, count: 2 });
    expect(noul.breaking.high.recall).toEqual({ of: 2, count: 1 });
  });

  test("a breaking change is caught when one of the two answers is not no", () => {
    const { caught, caughtOf, missed } = measure(
      [
        outcome({ split: heldOut, labels: { breaking: true }, triaged: { security: "uncertain" } }),
        outcome({ split: heldOut, labels: { security: true }, triaged: { security: "yes" } }),
        outcome({ id: "a@1", split: heldOut, labels: { breaking: true } }),
        outcome({ id: "b@1", split: heldOut, triaged: { breaking: "yes" } }),
      ],
      thresholds,
    );
    expect(caught).toEqual({ of: 3, count: 2 });
    expect(caughtOf).toEqual({ breaking: { of: 2, count: 1 }, security: { of: 1, count: 1 } });
    expect(missed).toEqual(["a@1"]);
  });

  test("only the notes that were picked at random give the share of candidates", () => {
    const { results } = measure(
      [
        outcome({ split: heldOut, triaged: { result: "candidate" } }),
        outcome({ split: heldOut, triaged: { result: "uncertain" } }),
        outcome({ split: heldOut }),
        outcome({ split: heldOut, source: "breaking", triaged: { result: "candidate" } }),
      ],
      thresholds,
    );
    expect(results).toEqual({
      candidate: { of: 3, count: 1 },
      uncertain: { of: 3, count: 1 },
      routine: { of: 3, count: 1 },
    });
  });

  test("notes with one kind and with more kinds are apart", () => {
    const said = (kind: string[], choice: string, confidence: number) =>
      outcome({
        split: heldOut,
        labels: { kind },
        answers: { kind: { choice, probabilities: {}, confidence } },
      });
    const { kind } = measure(
      [
        said(["bug_fix"], "bug_fix", 0.9),
        said(["bug_fix"], "other", 0.9),
        said(["bug_fix", "other"], "other", 0.5),
        said(["bug_fix", "other"], "bug_fix", 0.4),
        said(["bug_fix", "new_feature", "other"], "deprecation", 0.9),
      ],
      thresholds,
    );
    expect(kind).toEqual({
      one: { right: { of: 2, count: 1 }, uncertain: { of: 2, count: 0 } },
      more: { right: { of: 2, count: 1 }, uncertain: { of: 3, count: 1 } },
    });
  });
});

describe("the report", () => {
  const report = (outcomes: Outcome[]) => {
    const { thresholds, unreached } = chooseThresholds(outcomes);
    const measurements = measure(outcomes, thresholds);
    return renderReport({
      provider: "subq",
      model: "subq-snap-1.3",
      date: "2026-12-26",
      items: outcomes.length,
      thresholds,
      unreached,
      measurements,
    });
  };
  const heldOut = "held-out" as const;
  const found = {
    ...breaking(true, 0.9),
    split: heldOut,
    source: "breaking" as const,
    triaged: { breaking: "yes" as const },
  };

  test("it says that the targets are reached, and shows the numbers", () => {
    const text = report([...times(19, found), ...times(3, { split: heldOut })]);
    expect(text).toContain("19 of 19 (100%)");
    expect(text).toContain("0 of 3 (0%)");
    expect(text).toContain("Both targets are reached.");
  });

  test("it says that the owner decides when too few breaking changes are caught", () => {
    const lost = { ...found, id: "lost@2.0.0#1", triaged: {} };
    const text = report([...times(18, found), outcome(lost), outcome({ split: heldOut })]);
    expect(text).toContain("The target cannot be reached, so the owner decides.");
    expect(text).toContain("- `lost@2.0.0#1`");
  });

  test("it says that the owner decides when more than half are candidates", () => {
    const candidate = { split: heldOut, triaged: { result: "candidate" as const } };
    const text = report([...times(20, found), ...times(2, candidate), outcome({ split: heldOut })]);
    expect(text).toContain("The model does not earn its place, so the owner decides.");
  });

  test("it shows the breaking changes and the security fixes apart", () => {
    const fix = { ...found, labels: { security: true }, triaged: {} };
    const text = report([...times(20, found), outcome(fix), outcome({ split: heldOut })]);
    expect(text).toMatch(/\| Of the breaking changes alone +\| 20 of 20 \(100%\)/);
    expect(text).toMatch(/\| Of the security fixes alone +\| 0 of 1 \(0%\)/);
  });

  test("it names a question whose yes is wrong too often on the held-out notes", () => {
    const wrong = { split: heldOut, answers: { breaking: { noul: 0.95 } } };
    // So low is 0.7, and high is 0.8.
    const tuning = [...times(20, breaking(true, 0.9)), ...times(2, breaking(true, 0.7))];
    expect(report([...tuning, ...times(9, found), outcome(wrong)])).not.toContain(
      "wrong too often",
    );
    expect(report([...tuning, ...times(8, found), outcome(wrong)])).toContain(
      "On the held-out notes, a yes is wrong too often for `breaking`",
    );
  });

  test("exactly half of the random notes may be candidates", () => {
    const candidate = { split: heldOut, triaged: { result: "candidate" as const } };
    expect(
      report([...times(20, found), outcome(candidate), outcome({ split: heldOut })]),
    ).toContain("Both targets are reached.");
  });

  test("it names the questions without a threshold that is right often enough", () => {
    expect(report(times(3, found))).toContain("No threshold reached 90% for `breaking`");
  });
});

describe("the labelled notes and the recorded answers", () => {
  const items = readItems();

  test("there are at least 150 release notes, and each has a label for each question", () => {
    expect(items.filter(({ source }) => source !== "workaround").length).toBeGreaterThan(149);
    expect(new Set(items.map(({ id }) => id)).size).toBe(items.length);
    for (const { source, labels: given } of items) {
      expect(given.kind.length).toBeGreaterThan(0);
      expect(["new_feature", "bug_fix", "deprecation", "other"]).toEqual(
        expect.arrayContaining(given.kind),
      );
      for (const name of ["breaking", "security", "touches_usage"] as const) {
        expect(given[name]).toBeTypeOf("boolean");
      }
      if (source === "workaround") {
        expect(given.fixed_workaround).toBeTypeOf("string");
      }
    }
  });

  test("no repository has notes for tuning and held-out notes", () => {
    const homes = (split: string) =>
      new Set(items.filter((item) => item.split === split).map(({ home }) => home));
    expect([...homes("tuning").intersection(homes("held-out"))]).toEqual([]);
    expect(items.filter((item) => item.split !== splitOf(item.home))).toEqual([]);
  });

  test("a model that no adapter uses stops the calibration", () => {
    expect(() => findProvider("subq", "subq-snap-9")).toThrow(
      'No adapter in src/providers uses "subq subq-snap-9". Known: subq subq-snap-1.3.',
    );
  });

  test("each recorded answer belongs to the request that the Action sends today", async () => {
    const provider = findProvider("subq", "subq-snap-1.3");
    const recordings = readRecordings(provider.id, provider.model);
    expect(recordings.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
    expect(await replay(items, { provider, recordings })).toHaveLength(items.length);

    const [first] = recordings;
    const changed = [{ ...first!, request: hashOf("another question") }];
    await expect(replay([items[0]!], { provider, recordings: changed })).rejects.toThrow(
      "Repeat the live run",
    );
  });

  // Every model with committed thresholds has to pass this, also one that is added later.
  const models = Object.entries(calibrated).flatMap(([provider, entries]) =>
    Object.entries(entries).map(([model, entry]) => ({ provider, model, entry })),
  );

  test("each adapter has thresholds", () => {
    expect(models.map(({ provider, model }) => `${provider} ${model}`)).toEqual(
      triageProviders.map(({ id, model }) => `${id} ${model}`),
    );
  });

  test.each(models)(
    "the thresholds of $provider $model follow the rules and reach the targets",
    async ({ provider: id, model, entry }) => {
      const provider = findProvider(id, model);
      const recordings = readRecordings(id, model);
      const { thresholds, unreached } = chooseThresholds(
        await replay(items, { provider, recordings }),
      );
      const { date, items: count, ...committed } = entry;
      expect(committed).toEqual(thresholds);
      expect(count).toBe(items.length);
      for (const { low, high } of Object.values(committed.noul)) {
        expect(high - low).toBeGreaterThan(0.0999);
      }

      const outcomes = await replay(items, { provider, recordings, thresholds: committed });
      const measurements = measure(outcomes, committed);
      expect(verdictOn(measurements)).toEqual({ catchesEnough: true, staysSelective: true });
      expect(readReport(id, model)).toBe(
        renderReport({
          provider: id,
          model,
          date,
          items: count,
          thresholds,
          unreached,
          measurements,
        }),
      );
    },
  );
});
