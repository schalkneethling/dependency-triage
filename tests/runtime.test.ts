import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { log, logError, maskSecret, pullUrl, runUrl } from "../src/runtime.ts";

let printed: string[];

beforeEach(() => {
  printed = [];
  vi.spyOn(console, "log").mockImplementation((text: string) => {
    printed.push(...text.split(/\r\n|\r|\n/));
  });
});
afterEach(() => vi.restoreAllMocks());

// The runner reads a line as a command when it starts with "::" after leading white space, or
// when it contains "##[" anywhere (actions/runner, src/Runner.Common/ActionCommand.cs).
const isCommand = (line: string) => /^[\s\u0085]*::/.test(line) || line.includes("##[");

test.each([
  "::set-output name=x::y",
  "::error::boom",
  "  \t::error::boom",
  "\u0085::error::boom",
  "first line\n::error::boom",
  "first line\r::error::boom",
  "first line\r\n::error::boom",
  "##[error]boom",
  "a check named ##[add-mask]x",
])("log prints %j without a workflow command", (text) => {
  log(text);
  expect(printed.filter(isCommand)).toEqual([]);
  expect(printed.join("")).toContain(text.includes("boom") ? "boom" : text.at(-1));
});

test("log leaves ordinary text alone", () => {
  log("a::b 50% done");
  expect(printed).toEqual(["a::b 50% done"]);
});

test("logError writes one error annotation, whatever the text holds", () => {
  logError("100% broken\r\n::set-output name=x::y");
  expect(printed).toEqual(["::error::100%25 broken%0D%0A::set-output name=x::y"]);
});

test("maskSecret writes one command, whatever the secret holds", () => {
  maskSecret("a%\n::error::b");
  expect(printed).toEqual(["::add-mask::a%25%0A::error::b"]);
});

test("the page of a run is the one of its attempt, because a later attempt has another summary", () => {
  const env = {
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_RUN_ID: "7",
    GITHUB_RUN_ATTEMPT: "2",
  };
  expect(runUrl(env)).toBe("https://github.com/o/r/actions/runs/7/attempts/2");
  for (const name of Object.keys(env)) {
    expect(runUrl({ ...env, [name]: undefined })).toBe("");
  }
  expect(pullUrl(env, 5)).toBe("https://github.com/o/r/pull/5");
  expect(pullUrl({ ...env, GITHUB_SERVER_URL: undefined }, 5)).toBe("");
  expect(pullUrl({ ...env, GITHUB_REPOSITORY: undefined }, 5)).toBe("");
});
