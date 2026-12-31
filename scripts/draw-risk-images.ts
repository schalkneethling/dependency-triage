import { mkdirSync, writeFileSync } from "node:fs";
import { fileOf, HEIGHT, LEVELS, nameOf, type Risk, WIDTH } from "../src/core/risk.ts";

// Draws the images of the merge risk, which the comment shows:
//
//   pnpm risk:draw

export const MODES = ["light", "dark"] as const;
type Mode = (typeof MODES)[number];

// The colors of GitHub's own interface. A level also has its name, its number, and its bars, so
// nobody has to tell the colors apart.
const INK = {
  light: { title: "#1f2328", detail: "#59636e" },
  dark: { title: "#f0f6fc", detail: "#9198a1" },
};
const FILL = {
  light: ["#1a7f37", "#1a7f37", "#9a6700", "#bc4c00", "#d1242f"],
  dark: ["#3fb950", "#3fb950", "#d29922", "#db6d28", "#f85149"],
};
const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif";

/** Five bars, each higher than the one before, and as many of them filled as the level says. */
export function drawRisk(risk: Risk, mode: Mode): string {
  const { title, detail } = INK[mode];
  const fill = risk === null ? detail : FILL[mode][risk - 1]!;
  const bars = [1, 2, 3, 4, 5].map((bar) => {
    const height = 8 + bar * 6;
    const opacity = bar <= (risk ?? 0) ? "" : ' fill-opacity="0.25"';
    return `  <rect x="${2 + (bar - 1) * 11}" y="${47 - height}" width="8" height="${height}" rx="2" fill="${fill}"${opacity}/>`;
  });
  const name = nameOf(risk);
  const words =
    risk === null
      ? ["Merge risk not rated", "Too little was checked"]
      : [`${name.charAt(0).toUpperCase()}${name.slice(1)} merge risk`, `Level ${risk} of 5`];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT}">
${bars.join("\n")}
  <text x="70" y="27" font-size="18" font-weight="600" fill="${title}">${words[0]}</text>
  <text x="70" y="46" font-size="13" fill="${detail}">${words[1]}</text>
</svg>
`;
}

if (import.meta.main) {
  const folder = new URL("../assets/merge-risk/v1/", import.meta.url);
  mkdirSync(folder, { recursive: true });
  for (const risk of LEVELS) {
    for (const mode of MODES) {
      writeFileSync(new URL(fileOf(risk, mode), folder), drawRisk(risk, mode));
    }
  }
}
