import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { LEVELS, riskImage } from "../src/core/risk.ts";
import { drawRisk, MODES } from "../scripts/draw-risk-images.ts";

const FOLDER = new URL("../assets/merge-risk/v1/", import.meta.url);

describe("the image of the merge risk", () => {
  test.each([
    [1, "Merge risk: minimal, level 1 of 5"],
    [5, "Merge risk: severe, level 5 of 5"],
    [null, "Merge risk: not rated"],
  ] as const)("level %s has its meaning as text", (level, text) => {
    expect(riskImage(level)).toContain(`alt="${text}"`);
  });

  test("has a light and a dark form, in one line of HTML", () => {
    const base =
      "https://raw.githubusercontent.com/schalkneethling/dependency-triage/main/assets/merge-risk/v1";
    expect(riskImage(3)).toBe(
      `<picture><source media="(prefers-color-scheme: dark)" srcset="${base}/3-dark.svg"><img src="${base}/3-light.svg" width="300" height="56" alt="Merge risk: moderate, level 3 of 5"></picture>`,
    );
    expect(riskImage(null)).toContain(`${base}/unrated-light.svg`);
  });

  test("every file is what the script draws", () => {
    const drawn = LEVELS.flatMap((level) =>
      MODES.map((mode) => [`${level ?? "unrated"}-${mode}.svg`, drawRisk(level, mode)] as const),
    );
    expect(readdirSync(FOLDER).toSorted()).toEqual(drawn.map(([name]) => name).toSorted());
    for (const [name, svg] of drawn) {
      expect(readFileSync(new URL(name, FOLDER), "utf8"), name).toBe(svg);
    }
  });
});
