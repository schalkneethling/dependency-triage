import { createHash } from "node:crypto";
import { cut, visible } from "./text.ts";

const MAX_LINES = 20;
const MAX_LINE_LENGTH = 300;

const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const ERROR = "##[error]";
/** pnpm repeats this line with new numbers, so it hides the error and differs in every run. */
const PROGRESS = /^Progress: resolved \d+, reused \d+/;
/**
 * The forms in which tools name an error, such as `error TS2345:`, `TypeError:`, `ERR_PNPM_…`, and
 * `FAIL`. A word such as "error" alone is not enough, because a log often has it in other places.
 */
const NAMES_AN_ERROR =
  /\b(?:[Ee]rror|ERROR|[Ff]atal|FATAL|[Pp]anic|[Ff]ail(?:ed|ure))\b[^:"]{0,20}:|\w(?:Error|Exception):|\[(?:ERROR|error)\]|\bERR[_!]|\bFAIL(?:ED)?\b|[✗✘×❌]/;

/** What differs between two logs of the same failure. */
const TIMES = /\d{4}-\d\d-\d\dT[\d:.]+Z?|\bin \d+(?:\.\d+)?m?s\b/g;

export interface Excerpt {
  lines: string[];
  /** Equal for logs whose error lines, including the ones left out, differ only in times. */
  identity: string;
}

/**
 * Takes the lines of a GitHub Actions job log that show what failed: the output of the failed step,
 * from the first line that names an error, or its last lines if none does. The runner marks an
 * error with `##[error]`, and starts each step with a `##[group]Run` block. Several steps can have
 * an error, for example when a step may fail or when a later one runs always, and nothing in the
 * log tells which one matters. So the first and the last of them are taken. The result is null when
 * no line is marked as an error.
 */
export function logExcerpt(log: string): Excerpt | null {
  const steps: string[][] = [[]];
  for (const line of log.split(/\r?\n/)) {
    const text = visible(line).replace(TIMESTAMP, "");
    if (text.startsWith("##[group]Run ") || text === "Post job cleanup.") {
      steps.push([]);
    }
    steps.at(-1)!.push(text);
  }

  const failed = steps.filter((step) => step.some(isError)).map(errorLines);
  const [first, last] = [failed[0], failed.at(-1)];
  if (!first || !last) {
    return null;
  }
  const between = failed.length - 2;
  const gap =
    between > 0 ? `… ${between} more failed ${between > 1 ? "steps" : "step"} left out …` : "";
  const lines =
    first === last
      ? shorten(first, MAX_LINES)
      : [...shorten(first, MAX_LINES / 2), gap, ...shorten(last, MAX_LINES / 2 - 1)];
  const identity = createHash("sha256")
    .update(JSON.stringify(failed).replace(TIMES, "<time>"))
    .digest("hex");
  return { lines: lines.map((line) => cut(line, MAX_LINE_LENGTH)), identity };
}

const isError = (line: string) => line.startsWith(ERROR);

/** The output of a failed step up to its last error, without the runner's markers. */
function errorLines(step: string[]): string[] {
  const header = step[0]?.startsWith("##[group]Run ") ? step.indexOf("##[endgroup]") + 1 : 0;
  const output = step
    .slice(header, step.findLastIndex(isError) + 1)
    .filter((line) => line !== "##[endgroup]" && !PROGRESS.test(line))
    .map((line) => line.replace(/^##\[\w+\]/, ""));
  const start = output.findIndex((line) => NAMES_AN_ERROR.test(line));
  return output.slice(Math.max(0, start));
}

/**
 * Keeps the start, the end, and the first lines between them that name an error, because the start
 * can be a harmless message. Says how many lines are missing in each place. When no line names an
 * error, the end is the best guess.
 */
function shorten(lines: string[], limit: number): string[] {
  if (lines.length <= limit) {
    return lines;
  }
  if (!NAMES_AN_ERROR.test(lines[0]!)) {
    const end = lines.slice(1 - limit);
    return [`… ${lines.length - end.length} lines left out …`, ...end];
  }
  // 7 + 3 + 6 lines and up to 4 gaps for 20 lines, and at most 3 + 1 + 3 and 2 gaps for 10 or 9.
  const head = Math.floor(limit * 0.35);
  const tail = lines.length - Math.floor(limit * 0.3);
  const errors = lines
    .keys()
    .filter((index) => index >= head && index < tail && NAMES_AN_ERROR.test(lines[index]!))
    .take(Math.floor(limit * 0.15));
  const middle = new Set(errors);

  const kept: string[] = [];
  let missing = 0;
  for (const [index, line] of lines.entries()) {
    if (index >= head && index < tail && !middle.has(index)) {
      missing++;
      continue;
    }
    if (missing > 0) {
      kept.push(`… ${missing} ${missing > 1 ? "lines" : "line"} left out …`);
      missing = 0;
    }
    kept.push(line);
  }
  return kept;
}
