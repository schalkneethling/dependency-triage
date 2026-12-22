import { describe, expect, test } from "vite-plus/test";
import { logExcerpt as takeExcerpt } from "../src/core/log-excerpt.ts";
import { recordedLog } from "./support/recorded.ts";

const logExcerpt = (text: string) => takeExcerpt(text)?.lines ?? [];

/** A log as the runner writes it: a byte order mark, and a timestamp before each line. */
const log = (...lines: string[]) =>
  `\ufeff${lines.map((line) => `2026-12-22T20:27:50.1689535Z ${line}`).join("\n")}\n`;
const step = (name: string, ...lines: string[]) => [
  `##[group]Run ${name}`,
  "shell: /usr/bin/bash -e {0}",
  "##[endgroup]",
  ...lines,
];
const EXIT = "##[error]Process completed with exit code 1.";
const numbered = (count: number, text = "line") =>
  Array.from({ length: count }, (_, index) => `${text} ${index + 1}`);

test.each([117999264017, 117999264170, 117999264595])("the recorded log of job %i", (job) => {
  const lines = logExcerpt(recordedLog(job));
  expect(lines[0]).toMatch(/^✗ Lockfile failed supply-chain policy check/);
  expect(lines).toContain(
    "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:",
  );
  expect(lines.some((line) => line.startsWith("  postcss@8.5.31 was published at"))).toBe(true);
  expect(lines.at(-1)).toBe("Process completed with exit code 1.");
  expect(lines.length).toBeLessThanOrEqual(20);
  expect(lines.join("\n")).not.toContain("Progress:");
});

describe("which lines are taken", () => {
  test("only those of the failed step, from its first error on", () => {
    const text = log(
      ...step("one", "error in a step that passed"),
      ...step("two", "starting", "\u001b[31mTypeError: x\u001b[39m", "  at y", EXIT),
      ...step("three", "uploading"),
      "Post job cleanup.",
      "cleaning",
    );
    expect(logExcerpt(text)).toEqual([
      "TypeError: x",
      "  at y",
      "Process completed with exit code 1.",
    ]);
  });

  test("a step without a line that names an error gives its last lines", () => {
    const lines = logExcerpt(log(...step("a", ...numbered(50), EXIT)));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("… 32 lines left out …");
    expect(lines[1]).toBe("line 33");
    expect(lines.at(-2)).toBe("line 50");
  });

  test.each([
    "src/x.ts(4,8): error TS1192: no default export",
    "[ERR_PNPM_OUTDATED_LOCKFILE] Cannot install",
    "npm ERR! code ELIFECYCLE",
    "[ERROR] The build could not read 1 project",
    "E   AssertionError: assert 1 == 2",
    "--- FAIL: TestX (0.00s)",
    "FAILED tests/test_x.py::test_y",
    "fatal: not a git repository",
    "ERROR: Cannot find module",
    "Build failed with 2 errors:",
    " × a test that failed",
  ])("the excerpt starts at %j", (line) => {
    const text = log(...step("a", "the start", line, "after", EXIT));
    expect(logExcerpt(text)).toEqual([line, "after", "Process completed with exit code 1."]);
  });

  test.each([
    '{"status":403,"outcome":"client_error"}',
    "crashes with an unhandled URIError when x is y",
    "0 errors, 2 warnings",
    "installing error-stack-parser",
  ])("%j does not name an error", (line) => {
    const text = log(...step("a", line, ...numbered(30), "Error: x", EXIT));
    expect(logExcerpt(text)).toEqual(["Error: x", "Process completed with exit code 1."]);
  });

  test("a long failure keeps its start, its end, and the errors between them", () => {
    const output = ["Error: harmless", ...numbered(40), "TypeError: the cause", ...numbered(50)];
    expect(logExcerpt(log(...step("a", ...output, EXIT)))).toEqual([
      "Error: harmless",
      ...numbered(6),
      "… 34 lines left out …",
      "TypeError: the cause",
      "… 45 lines left out …",
      ...numbered(50).slice(-5),
      "Process completed with exit code 1.",
    ]);
  });

  test("a log full of errors is not longer than the limit", () => {
    const lines = logExcerpt(log(...step("a", ...numbered(100, "Error:"), EXIT)));
    expect(lines).toHaveLength(17);
    expect(lines[0]).toBe("Error: 1");
    expect(lines).toContain("Error: 10");
    expect(lines).toContain("… 85 lines left out …");
    expect(lines.at(-2)).toBe("Error: 100");
  });

  test("one missing line", () => {
    const lines = logExcerpt(
      log(
        ...step(
          "a",
          "Error: x",
          ...numbered(8),
          "Error: y",
          ...numbered(1),
          "Error: z",
          ...numbered(9),
          EXIT,
        ),
      ),
    );
    expect(lines).toContain("… 1 line left out …");
  });

  test("the first and the last of several failed steps", () => {
    const text = log(
      ...step("a", "Error: first", EXIT),
      ...step("b", "Error: second", EXIT),
      ...step("c", "Error: third", EXIT),
    );
    expect(logExcerpt(text)).toEqual([
      "Error: first",
      "Process completed with exit code 1.",
      "… 1 more failed step left out …",
      "Error: third",
      "Process completed with exit code 1.",
    ]);
  });

  test("two long failures share the limit", () => {
    const failure = (name: string) => step(name, "Error: x", ...numbered(100, name), EXIT);
    const lines = logExcerpt(log(...failure("a"), ...failure("b")));
    expect(lines).toHaveLength(14);
    expect(lines.filter((line) => line.endsWith("lines left out …"))).toHaveLength(2);
  });

  test("three failed steps of ten lines are not longer than the limit either", () => {
    const failure = (name: string) => step(name, "Error: x", ...numbered(8, name), EXIT);
    const lines = logExcerpt(log(...failure("a"), ...failure("b"), ...failure("c")));
    expect(lines.length).toBeLessThanOrEqual(20);
    expect(lines).toContain("… 1 more failed step left out …");
    expect(lines).toContain("a 8");
    expect(lines).toContain("c 8");
  });

  test("the command of a step is not output, even when it names an error", () => {
    const text = log("##[group]Run echo 'Error: x'", "FAIL", "##[endgroup]", "out", EXIT);
    expect(logExcerpt(text)).toEqual(["out", "Process completed with exit code 1."]);
  });

  test("the cleanup after the last step is a step of its own", () => {
    const text = log(...step("a", "Error: x", EXIT), "Post job cleanup.", "##[error]cleanup");
    expect(logExcerpt(text)).toEqual([
      "Error: x",
      "Process completed with exit code 1.",
      "",
      "Post job cleanup.",
      "cleanup",
    ]);
  });

  test("exactly 20 lines are all shown", () => {
    const lines = logExcerpt(log(...step("a", "Error: x", ...numbered(18), EXIT)));
    expect(lines).toHaveLength(20);
    expect(lines).toContain("line 11");
    expect(lines.join()).not.toContain("left out");
  });

  test("groups inside a step, and lines without a timestamp", () => {
    const text = `${log(...step("a", "##[group]Tests", "Error: x")).trimEnd()}\nmore\n\n${log("##[endgroup]", "##[error]boom").slice(1)}`;
    expect(logExcerpt(text)).toEqual(["Error: x", "more", "", "boom"]);
  });

  test("a failure before the first step, and Windows line endings", () => {
    expect(logExcerpt("2026-12-22T20:27:50Z ##[error]No runner\r\n")).toEqual(["No runner"]);
  });

  test("a long line is cut", () => {
    const [line] = logExcerpt(log(`##[error]${"x".repeat(1000)}`));
    expect(line).toBe(`${"x".repeat(299)}…`);
  });

  test.each(["", "no error here\n", log(...step("a", "error: but the step passed"))])(
    "no failed step gives nothing: %j",
    (text) => {
      expect(logExcerpt(text)).toEqual([]);
    },
  );

  test("a log of four megabytes is read quickly", () => {
    const start = performance.now();
    logExcerpt(log(...step("a", ...numbered(80_000, "Error: something"), EXIT)));
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("whether two logs show the same failure", () => {
  const identity = (...lines: string[]) => takeExcerpt(log(...step("a", ...lines, EXIT)))!.identity;

  test("times do not matter, and what comes before the first error does not either", () => {
    expect(identity("one", "Error: x at 2026-01-01T00:00:00.1Z in 1.5s")).toBe(
      identity("two", "Error: x at 2026-01-02T00:00:00Z in 20ms"),
    );
  });

  test("everything else does", () => {
    const long = (text: string) => ["Error: x", ...numbered(50), text, ...numbered(50)];
    expect(identity(...long("a"))).not.toBe(identity(...long("b")));
    expect(identity("Error: took 5s")).not.toBe(identity("Error: took 6s"));
  });
});
