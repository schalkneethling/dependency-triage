import { describe, expect, test } from "vite-plus/test";
import { countNotes, readFindings } from "../src/findings.ts";

const finding = (more: object = {}) => ({
  itemId: "i1",
  change: "The parser has another name.",
  kind: "breaking",
  impact: "impacts",
  evidence: [{ path: "a.js", line: 1 }],
  searched: ["parse("],
  explanation: "It calls parse().",
  needsWork: "yes",
  improvesCode: false,
  workaround: null,
  ...more,
});
/** A finding after the checks, which keep what the model said. */
const checked = () => ({ ...finding(), said: "impacts" });
/** Reads findings after tools that showed line 1 of a.js, and searched for "parse(". */
const read = (
  findings: unknown,
  {
    itemIds = ["i1"],
    isComplete = true,
    unreadable = [] as string[],
    answer = JSON.stringify({ findings }),
  } = {},
) =>
  readFindings(answer, {
    name: "Claude",
    label: "`devalue`",
    itemIds,
    isComplete,
    tools: {
      hasShown: (path, line) => path === "a.js" && line === 1,
      hasSearched: (text) => text === "parse(",
      findUnreadable: () => unreadable,
    },
  });
const first = (more: object, options = {}) => read([finding(more)], options).findings![0]!;

test("a finding that the tools support stays as it is", () => {
  expect(read([finding()])).toEqual({
    findings: [checked()],
    notes: [],
    unknown: 0,
    missing: 0,
  });
});

describe("evidence", () => {
  test.each<[string, object[]]>([
    ["is missing", []],
    ["names a file that no tool showed", [{ path: "b.js", line: 1 }]],
    ["names a line that no tool showed", [{ path: "a.js", line: 2 }]],
  ])("that %s makes `impacts` unable to determine", (_case, evidence) => {
    expect(first({ evidence })).toMatchObject({ impact: "unable-to-determine", evidence: [] });
  });

  test("that is partly wrong keeps only the right part", () => {
    const evidence = [
      { path: "b.js", line: 1 },
      { path: "a.js", line: 1 },
    ];
    expect(first({ evidence })).toMatchObject({
      impact: "impacts",
      evidence: [{ path: "a.js", line: 1 }],
    });
  });
});

describe("the impact", () => {
  test.each(["does-not-impact", "not-applicable"])("%s means not affected", (impact) => {
    expect(first({ impact, evidence: [] }).impact).toBe("not-affected");
  });

  test.each(["does-not-impact", "not-applicable"])(
    "%s is unable to determine when the list of files is not complete",
    (impact) => {
      expect(first({ impact }, { isComplete: false }).impact).toBe("unable-to-determine");
    },
  );

  test.each(["does-not-impact", "not-applicable"])(
    "%s is unable to determine when the model did not search",
    (impact) => {
      const nothing = { impact, evidence: [], searched: ["never searched"] };
      expect(first(nothing).impact).toBe("unable-to-determine");
      // A line that the model read says nothing about the other files.
      const read = { ...nothing, evidence: [{ path: "a.js", line: 1 }] };
      expect(first(read).impact).toBe("unable-to-determine");
    },
  );

  test("is unable to determine when the tools refuse a file of the list", () => {
    const calm = finding({ impact: "does-not-impact" });
    expect(read([calm], { unreadable: ["key.js"] })).toMatchObject({
      findings: [{ impact: "unable-to-determine" }],
      notes: ["`devalue`: `key.js` could not be read by Claude."],
    });
  });

  test("stays when the list is not complete, but a tool showed the evidence", () => {
    expect(first({}, { isComplete: false }).impact).toBe("impacts");
  });

  test.each([
    ["work before none", { needsWork: "no" }, { needsWork: "yes" }],
    ["a doubt about the work before none", { needsWork: "no" }, { needsWork: "unknown" }],
    [
      "work before a line of code that needs none",
      { needsWork: "no" },
      { impact: "unable-to-determine", evidence: [], needsWork: "yes" },
    ],
    [
      "a line of code before a doubt about the work",
      { impact: "does-not-impact", needsWork: "unknown" },
      { needsWork: "no" },
    ],
  ])("of two findings about one release note, %s", (_case, less, more) => {
    const both = [finding(less), finding(more)];
    for (const findings of [both, both.toReversed()]) {
      expect(read(findings).findings).toMatchObject([{ needsWork: more.needsWork }]);
    }
  });

  test("of two findings about one release note is the more serious one", () => {
    const calm = finding({ impact: "does-not-impact", evidence: [] });
    for (const findings of [
      [calm, finding()],
      [finding(), calm],
    ]) {
      expect(read(findings).findings).toEqual([checked()]);
    }
    const unsure = finding({ impact: "unable-to-determine" });
    expect(read([calm, unsure]).findings).toMatchObject([{ impact: "unable-to-determine" }]);
  });
});

test("a workaround counts only on a line that a tool showed", () => {
  const workaround = { path: "a.js", line: 1, confidence: "high" };
  expect(first({ workaround }).workaround).toEqual(workaround);
  expect(first({ workaround: { ...workaround, line: 9 } }).workaround).toBeNull();
});

test("a search that never ran is not repeated in the finding", () => {
  expect(first({ searched: ["parse(", "stringify("] }).searched).toEqual(["parse("]);
});

describe("release notes", () => {
  test("that were not sent have their findings dropped, and are counted", () => {
    const some = [finding(), finding({ itemId: "i8" }), finding({ itemId: "i9" })];
    expect(read(some)).toEqual({ findings: [checked()], notes: [], unknown: 2, missing: 0 });
  });

  test("that have no finding are counted", () => {
    const itemIds = ["i1", "i2"];
    expect(read([finding()], { itemIds })).toMatchObject({ unknown: 0, missing: 1 });
    expect(read([], { itemIds })).toMatchObject({ findings: [], missing: 2 });
  });

  test("have one sentence for each count", () => {
    const notes = (unknown: number, missing: number) =>
      countNotes("`devalue`", "Claude", { unknown, missing });
    expect(notes(0, 0)).toEqual([]);
    expect(notes(1, 1)).toEqual([
      "`devalue`: one finding of Claude was dropped, because no release note with that ID was sent.",
      "`devalue`: Claude said nothing about one release note that it was asked about.",
    ]);
    expect(notes(2, 3)).toEqual([
      "`devalue`: 2 findings of Claude were dropped, because no release note with that ID was sent.",
      "`devalue`: Claude said nothing about 3 release notes that it was asked about.",
    ]);
  });
});

const { workaround: _workaround, ...incomplete } = finding();
test.each<[string, string]>([
  ["is no JSON", "Here are the findings:"],
  ["is empty", ""],
  ["has no list", "{}"],
  ["has a field more", JSON.stringify({ findings: [], note: "x" })],
  ["has a finding without a field", JSON.stringify({ findings: [incomplete] })],
  ["has an unknown impact", JSON.stringify({ findings: [finding({ impact: "maybe" })] })],
  [
    "has a line that is no number",
    JSON.stringify({ findings: [finding({ evidence: [{ path: "a.js", line: "1" }] })] }),
  ],
])("an answer that %s gives no findings", (_case, answer) => {
  expect(read(null, { answer })).toEqual({
    findings: null,
    problem: "the findings of Claude do not have the form that was asked for",
  });
});
