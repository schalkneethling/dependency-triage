import type { Thresholds } from "../src/triage.ts";
import { type Measurements, MIN_PRECISION, type Share, verdictOn } from "./thresholds.ts";

const show = ({ of, count }: Share) =>
  of === 0 ? "none" : `${count} of ${of} (${Math.round((count / of) * 100)}%)`;

/** A Markdown table with columns of equal width, which is how the formatter writes it. */
function table(header: string[], rows: string[][]): string {
  const widths = header.map((_name, column) =>
    Math.max(3, ...[header, ...rows].map((row) => row[column]!.length)),
  );
  const line = (row: string[]) =>
    `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join(
    "\n",
  );
}

/** The report of a calibration. All its numbers are about the held-out notes. */
export function renderReport(calibration: {
  provider: string;
  model: string;
  date: string;
  items: number;
  thresholds: Thresholds;
  unreached: string[];
  measurements: Measurements;
}): string {
  const { provider, model, date, items, thresholds, unreached, measurements } = calibration;
  const { noul, kind, fixedWorkaround, caught, caughtOf, missed, results } = measurements;
  const { catchesEnough, staysSelective } = verdictOn(measurements);
  const questions = ["breaking", "security", "touches_usage"] as const;
  const oftenWrong = questions.filter((name) => {
    const { of, count } = noul[name].high.precision;
    return count < of * MIN_PRECISION;
  });
  const verdicts = [
    catchesEnough ? "" : "The target cannot be reached, so the owner decides.",
    staysSelective ? "" : "The model does not earn its place, so the owner decides.",
  ].filter(Boolean);
  const choices = [
    ["`kind`, notes of one kind", kind.one],
    ["`kind`, notes of two or more kinds", kind.more],
    ["`fixed_workaround`", fixedWorkaround],
  ] as const;

  return `${[
    `# Calibration of ${provider} ${model}`,
    `Written by \`calibration/calibrate.ts\` on ${date}, from the ${items} labelled entries of \`calibration/items.jsonl\`. The thresholds come from the notes for tuning, and every number here is about the held-out notes.`,
    "## Targets",
    table(
      ["Target", "Result"],
      [
        ["At least 95% of the breaking changes and security fixes are caught", show(caught)],
        ["Of the breaking changes alone", show(caughtOf.breaking)],
        ["Of the security fixes alone", show(caughtOf.security)],
        ["At most half of the random notes are candidates", show(results.candidate)],
      ],
    ),
    verdicts.join(" ") || "Both targets are reached.",
    ...(missed.length > 0
      ? ["These were not caught:", missed.map((id) => `- \`${id}\``).join("\n")]
      : []),
    `Of the random notes, ${show(results.uncertain)} are uncertain, and ${show(results.routine)} are routine.`,
    "## Yes-or-no questions",
    table(
      ["Question", "Threshold", "Precision", "Recall", "Uncertain"],
      questions.flatMap((name) =>
        (["low", "high"] as const).map((end) => {
          const { precision, recall } = noul[name][end];
          const uncertain = end === "low" ? show(noul[name].uncertain) : "";
          return [
            `\`${name}\``,
            `\`${end}\` ${thresholds.noul[name][end]}`,
            show(precision),
            show(recall),
            uncertain,
          ];
        }),
      ),
    ),
    ...(oftenWrong.length > 0
      ? [
          `On the held-out notes, a yes is wrong too often for ${oftenWrong.map((name) => `\`${name}\``).join(", ")}: fewer than 90% are right.`,
        ]
      : []),
    "## Questions with a choice",
    `\`minConfidence\` is ${thresholds.choice.kind.minConfidence} for \`kind\`, and ${thresholds.choice.fixed_workaround.minConfidence} for \`fixed_workaround\`. An answer with less confidence is uncertain.`,
    table(
      ["Question", "Right, when sure", "Uncertain"],
      choices.map(([name, { right, uncertain }]) => [name, show(right), show(uncertain)]),
    ),
    ...(unreached.length > 0
      ? [
          `No threshold reached 90% for ${unreached.map((name) => `\`${name}\``).join(", ")} on the notes for tuning, so the threshold is 1.`,
        ]
      : []),
  ].join("\n\n")}\n`;
}
