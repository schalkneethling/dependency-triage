// The merge risk: how likely it is that something goes wrong when somebody merges the update as it
// is. The code computes it from the answer of the report, so no model chooses a number.

export type Risk = 1 | 2 | 3 | 4 | 5 | null;

/** `null` means that too little was checked to say anything. */
export const LEVELS: Risk[] = [1, 2, 3, 4, 5, null];

export const nameOf = (risk: Risk) =>
  risk === null
    ? "not rated"
    : ({ 1: "minimal", 2: "low", 3: "moderate", 4: "high", 5: "severe" } as const)[risk];

export const WIDTH = 300;
export const HEIGHT = 56;

export const fileOf = (risk: Risk, mode: string) => `${risk ?? "unrated"}-${mode}.svg`;

// GitHub removes an inline SVG from a comment, so the image has an address. Old comments keep it, so
// a new design gets a new folder, and the files here never move.
const FOLDER =
  "https://raw.githubusercontent.com/schalkneethling/dependency-triage/main/assets/merge-risk/v1";

/** The image for a comment. Its text says the same to a reader who does not see it. */
export function riskImage(risk: Risk): string {
  const text = `Merge risk: ${nameOf(risk)}${risk === null ? "" : `, level ${risk} of 5`}`;
  return `<picture><source media="(prefers-color-scheme: dark)" srcset="${FOLDER}/${fileOf(risk, "dark")}"><img src="${FOLDER}/${fileOf(risk, "light")}" width="${WIDTH}" height="${HEIGHT}" alt="${text}"></picture>`;
}
