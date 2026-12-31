import { describe, expect, test } from "vite-plus/test";
import { MAX_LENGTH, renderReport, type Section } from "../src/core/report.ts";

const items = (count: number, text = "item") =>
  Array.from({ length: count }, (_, index) => `- ${text} ${index + 1}`);
const LAST = "Origin.\n\n_This review is advisory.";
const render = (sections: Section[], more: { prompt?: string; limit?: number } = {}) =>
  renderReport({ short: "Verdict.", origin: "Origin.", sections, ...more });
const block = [{ items: ["- x"] }];

test("the parts are in their order, and an empty one is left out", () => {
  const report = render([
    { blocks: [{ items: ["Read.", "Compared."], separator: " " }] },
    { heading: "Checks", blocks: block },
    { heading: "Empty", blocks: [{ items: [] }] },
    { heading: "Nothing", isFolded: true, blocks: [] },
    { heading: "Updates", blocks: [...block, { lead: "More:\n", items: ["- y"] }] },
  ]);
  expect(report.split("\n\n---\n\n")[0]).toBe(
    "Verdict.\n\nRead. Compared.\n\n#### Checks\n\n- x\n\n#### Updates\n\n- x\n\nMore:\n\n- y",
  );
  expect(report).not.toContain("<details>");
});

test("the end says what the review cannot promise", () => {
  const report = render([]);
  expect(report).toContain(LAST);
  expect(report).toContain("text injected into them can make a breaking item look routine");
});

test("the prompt is folded, and so is a section that asks for it", () => {
  const report = render([{ heading: "Why", isFolded: true, blocks: block }], {
    prompt: "```text\nx\n```",
  });
  expect(report.split("\n\n---\n\n")[0]).toBe(
    "Verdict.\n\n<details>\n<summary>Prompt for another agent</summary>\n\n```text\nx\n```\n\n</details>\n\n<details>\n<summary>Why</summary>\n\n- x\n\n</details>",
  );
});

describe("a report that is too long", () => {
  const long = (limit?: number) =>
    render(
      [
        {
          heading: "Why",
          isFolded: true,
          blocks: [
            {
              items: Array.from({ length: 9 }, () => `\`\`\`text\n${"x".repeat(6000)}\n\`\`\``),
              separator: "\n\n",
            },
          ],
        },
        {
          heading: "Updates",
          blocks: [
            { lead: "| Package |\n| --- |", items: items(3000) },
            { lead: "Routine: ", items: items(2000), separator: ", " },
          ],
        },
        { blocks: [{ items: ["- the last note"] }] },
      ],
      { limit },
    );

  test("the longest lists are shortened, and say how much is missing", () => {
    const report = long();
    expect(report.length).toBeLessThanOrEqual(MAX_LENGTH);
    expect(report.length).toBeGreaterThan(MAX_LENGTH * 0.85);
    expect(report).toContain("- the last note");
    expect(report).toContain(LAST);
    const shown = report.match(/^- item \d+$/gm)!.length;
    expect(report).toContain(`\n- item ${shown}\n\nand ${3000 - shown} more\n`);
    expect(report).toMatch(/- item \d+, and \d+ more\n/);
    // Every fence that opens also closes.
    expect(report.match(/^```/gm)!.length % 2).toBe(0);
    expect(report.match(/^<\/details>$/gm)).toHaveLength(report.match(/^<details>$/gm)!.length);
  });

  test("the first and the last lines survive a limit that nothing else fits in", () => {
    const report = long(10);
    expect(report).toContain("\n3000 more\n");
    expect(report.startsWith("Verdict.\n")).toBe(true);
    expect(report).toContain(LAST);
  });

  test("a list that loses every item", () => {
    const report = render(
      [
        {
          heading: "Checks",
          isFolded: true,
          blocks: [
            { lead: "Skipped (2): ", items: ["`a`", "`b`"], separator: ", " },
            { items: ["long".repeat(9), "log".repeat(9)], short: ["a failed.", "b failed."] },
          ],
        },
      ],
      { limit: 10 },
    );
    expect(report).toContain("Skipped (2): 2 more\n\na failed.\nb failed.\n\n</details>");
  });

  test("a report that fits is not shortened", () => {
    const report = render([{ blocks: [{ items: items(10) }] }]);
    expect(report).toContain("- item 10");
    expect(report).not.toContain("more");
  });

  test("the limit leaves room below GitHub's own", () => {
    expect(MAX_LENGTH).toBeLessThanOrEqual(65_536 - 500);
  });
});
