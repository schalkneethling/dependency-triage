import { describe, expect, test } from "vite-plus/test";
import { MAX_LENGTH, renderReport } from "../src/core/report.ts";

const READINESS = "Merge readiness: ready — 1 check passed";
const items = (count: number, text = "item") =>
  Array.from({ length: count }, (_, index) => `- ${text} ${index + 1}`);

test("the sections have a fixed order, and an empty one is left out", () => {
  const block = [{ items: ["- x"] }];
  const report = renderReport({
    short: "Verdict.",
    origin: "",
    sections: {
      notes: block,
      workarounds: block,
      features: block,
      important: [{ items: [] }],
      breaking: block,
      lockfile: [],
      updates: block,
      checks: block,
    },
    readiness: READINESS,
  });
  expect(report.startsWith("Verdict.\n\n")).toBe(true);
  expect(report.match(/^#### .*/gm)).toEqual([
    "#### Checks",
    "#### Updates",
    "#### Breaking changes",
    "#### New features",
    "#### Workarounds that can be cleaned up",
    "#### Could not verify",
  ]);
  expect(report.endsWith(`\n\n${READINESS}`)).toBe(true);
});

test("the headings that the first case leaves out", () => {
  const block = [{ items: ["- x"] }];
  const report = renderReport({
    short: "",
    origin: "",
    sections: { important: block, lockfile: block },
    readiness: READINESS,
  });
  expect(report.match(/^#### .*/gm)).toEqual([
    "#### Lockfile changes",
    "#### Important or interesting changes",
  ]);
});

test("the footer says what the review cannot promise", () => {
  const report = renderReport({ short: "", origin: "", sections: {}, readiness: READINESS });
  expect(report).toContain("This review is advisory.");
  expect(report).toContain("text injected into them can make a breaking item look routine");
});

test("the prompt and the evidence are folded, and the short part is not", () => {
  const report = renderReport({
    short: "Short.",
    prompt: "```text\nx\n```",
    origin: "Origin.",
    sections: {
      summary: [{ items: ["Read.", "Compared."], separator: " " }],
      notes: [{ items: ["- x"] }],
    },
    readiness: READINESS,
  });
  expect(report.split("\n\n---\n\n")[0]).toBe(
    "Short.\n\n<details>\n<summary>Prompt for another agent</summary>\n\n```text\nx\n```\n\n</details>\n\n<details>\n<summary>Evidence</summary>\n\nRead. Compared.\n\n#### Could not verify\n\n- x\n\n</details>",
  );
  const empty = renderReport({ short: "Short.", origin: "", sections: {}, readiness: READINESS });
  expect(empty).not.toContain("<details>");
});

describe("a report that is too long", () => {
  const long = (limit?: number) =>
    renderReport({
      short: "Verdict.",
      origin: "",
      sections: {
        checks: [
          {
            items: Array.from({ length: 9 }, () => `\`\`\`text\n${"x".repeat(6000)}\n\`\`\``),
            separator: "\n\n",
          },
        ],
        updates: [
          { lead: "| Package |\n| --- |", items: items(3000) },
          { lead: "Routine: ", items: items(2000), separator: ", " },
        ],
        notes: [{ items: ["- the last note"] }],
      },
      readiness: READINESS,
      limit,
    });

  test("the longest lists are shortened, and say how much is missing", () => {
    const report = long();
    expect(report.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(report.length).toBeGreaterThan(MAX_LENGTH * 0.85);
    expect(report.endsWith(READINESS)).toBe(true);
    expect(report).toContain("- the last note");
    expect(report).toContain("This review is advisory.");
    const shown = report.match(/^- item \d+$/gm)!.length;
    expect(report).toContain(`\n- item ${shown}\n\nand ${3000 - shown} more\n`);
    expect(report).toMatch(/- item \d+, and \d+ more\n/);
    // Every fence that opens also closes.
    expect(report.match(/^```/gm)!.length % 2).toBe(0);
    expect(report.match(/^<\/details>$/gm)).toHaveLength(report.match(/^<details>$/gm)!.length);
  });

  test("the readiness line survives a limit that nothing else fits in", () => {
    const report = long(10);
    expect(report).toContain("\n3000 more\n");
    expect(report.endsWith(READINESS)).toBe(true);
  });

  test("a list that loses every item", () => {
    const report = renderReport({
      short: "",
      origin: "",
      sections: {
        checks: [
          { lead: "Skipped (2): ", items: ["`a`", "`b`"], separator: ", " },
          { items: ["long".repeat(9), "log".repeat(9)], short: ["a failed.", "b failed."] },
        ],
      },
      readiness: READINESS,
      limit: 10,
    });
    expect(report).toContain("Skipped (2): 2 more\n\na failed.\nb failed.\n\n</details>");
  });

  test("a report that fits is not shortened", () => {
    const report = renderReport({
      short: "",
      origin: "",
      sections: { notes: [{ items: items(10) }] },
      readiness: READINESS,
    });
    expect(report).toContain("- item 10");
    expect(report).not.toContain("more");
  });

  test("the limit leaves room below GitHub's own", () => {
    expect(MAX_LENGTH).toBeLessThanOrEqual(65_536 - 500);
  });
});
