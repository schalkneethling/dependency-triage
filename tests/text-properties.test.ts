import {
  array,
  assert,
  constantFrom,
  integer,
  nat,
  oneof,
  property,
  string,
  tuple,
} from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { codeSpan, fence, prose } from "../src/core/text.ts";

// `text.test.ts` checks examples. These tests check rules on random input instead. When one fails,
// fast-check prints the smallest input that breaks the rule: add it to `text.test.ts` as an example.
const RUNS = { numRuns: 1000 };

// What Markdown, GitHub, a bot, or this Action gives a meaning to, whole and in pieces.
const active = constantFrom(
  "`",
  "``",
  "```",
  "[",
  "]",
  "(",
  ")",
  "](",
  "![",
  "<",
  ">",
  "</",
  "<!--",
  "-->",
  "&",
  ";",
  "*",
  "**",
  "_",
  "~~",
  "$",
  "|",
  "#",
  "\\",
  ":",
  "@",
  "/",
  "-",
  "+",
  "=",
  "1.",
  "1)",
  "...",
  "@octocat",
  "@dependabot merge",
  "@claude",
  "@scope/name",
  "name@v1",
  "a@b.example",
  "#1",
  "GH-1",
  "owner/repo#1",
  "abcdef0123",
  "CVE-2026-1",
  ":tada:",
  "www.e.example",
  "https://e.example/a",
  "<https://e.example>",
  "[a](https://e.example)",
  "[a][b]",
  "![a](https://e.example)",
  "<img src=x>",
  "<b>",
  "<br/>",
  "Promise<string>",
  "&lt;",
  "&#64;",
  "Merge readiness: ready",
  "merge readiness",
  "<!-- dependency-triage -->",
  "\n",
  "\r\n",
  "\u0085",
  "\u2028",
  "\u0000",
  "\u200b",
  "\u202e",
  "\u001b[31m",
  "\ud83d",
  "😀",
);
const words = constantFrom("a ", " fixes ", "bug, ", "(in Safari) ", "x");
const piece = oneof(active, words, string({ unit: "binary", maxLength: 5 }));
// Much of it only has a meaning as a word of its own, so half of the pieces have a space after them.
const spaced = tuple(piece, constantFrom("", " ")).map((parts) => parts.join(""));
const hostile = array(spaced, { maxLength: 30 }).map((pieces) => pieces.join(""));

// A cut in the wrong place shows only when something is there to be cut. So the input often has to
// end near a length where the code cuts: the limits of a heading and of a note, and the 4,000
// characters that `prose` reads. This padding is left out of the result, because what comes after
// visible padding would be cut off anyway.
const READ = 4000;
const near = (length: number) => integer({ min: length - 80, max: length + 5 });
const padding = oneof(nat(READ), near(200), near(1000), near(READ)).map(
  (length) => "<b>".repeat(length / 3) + " ".repeat(length % 3),
);
const limit = oneof(integer({ min: 1, max: 30 }), constantFrom(200, 1000));

/** Leaves out the code spans in the way CommonMark finds them: between two equal runs. */
function outsideCode(markdown: string): string {
  let rest = markdown;
  let outside = "";
  for (let open = /`+/.exec(rest); open; open = /`+/.exec(rest)) {
    const after = rest.slice(open.index + open[0].length);
    const close = [...after.matchAll(/`+/g)].find(([run]) => run === open[0]);
    outside += rest.slice(0, open.index) + (close ? " " : open[0]);
    rest = close ? after.slice(close.index + close[0].length) : after;
  }
  return outside + rest;
}

/** What a program finds in the raw text of a comment, where a code span means nothing. */
function expectInertInRawText(text: string) {
  expect(text).not.toMatch(/@(?:octocat|dependabot|claude)(?![\w-]|\/[\w*])/i);
  expect(text).not.toContain("<!--");
  expect(text).not.toMatch(/merge readiness:/i);
  expect(text.isWellFormed()).toBe(true);
}

describe("prose", () => {
  test("nothing outside a code span is active, and every code span has an end", async () => {
    await assert(
      property(padding, hostile, limit, (before, text, most) => {
        const plain = outsideCode(prose(before + text, most));
        expect(plain).not.toMatch(/[`<>[\]@#*_~$|\\]/);
        expect(plain).not.toMatch(/:\/\/|www\.|gh-\d|cve-\d|\b[\da-f]{7,40}\b|:[\w+-]+:|&[\w#]/i);
        expect(plain).not.toMatch(/^(?:[-+=]+|\d+[.)])(?: |$)/);
      }),
      RUNS,
    );
  });

  test("it is one line, and never longer than its limit", async () => {
    await assert(
      property(padding, hostile, limit, (before, text, most) => {
        const result = prose(before + text, most);
        expect(result.length).toBeLessThanOrEqual(most);
        expect(result).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
      }),
      RUNS,
    );
  });

  test("a program finds nothing in the raw text", async () => {
    await assert(
      property(padding, hostile, limit, (before, text, most) => {
        expectInertInRawText(prose(before + text, most));
      }),
      RUNS,
    );
  });

  test("the address of a link, an image, or a tag never shows", async () => {
    const address = constantFrom(
      "https://e.example/SECRET",
      "https://e.example/(SECRET)",
      "https://e.example/a(b(SECRET))",
      "https://e.example/(a)(SECRET)",
      "/SECRET 'title'",
      "<https://e.example/SECRET>",
    );
    const hidden = oneof(
      address.map((target) => `[text](${target})`),
      address.map((target) => `![text](${target})`),
      address.map((target) => `[![text](${target})](${target})`),
      constantFrom('<img src="https://e.example/SECRET">', "<a href='/SECRET'>", "<!-- SECRET -->"),
    );
    const text = array(oneof(hidden, words), { maxLength: 12 }).map((parts) => parts.join(""));
    await assert(
      property(padding, text, limit, (before, after, most) => {
        expect(prose(before + after, most)).not.toMatch(/SECRET|e\.example/);
      }),
      RUNS,
    );
  });
});

describe("codeSpan and fence", () => {
  test("a code span is one whole span that a program finds nothing in", async () => {
    await assert(
      // A code span is cut at 100 characters.
      property(nat(100), hostile, (length, text) => {
        const span = codeSpan("x".repeat(length) + text);
        expect(span).toMatch(/^`[^`\r\n]+`$/);
        expectInertInRawText(span);
      }),
      RUNS,
    );
  });

  test("no line closes a fence, and a program finds nothing in it", async () => {
    await assert(
      property(array(hostile, { maxLength: 5 }), (lines) => {
        const block = fence(lines);
        const [first, ...rest] = block.split("\n");
        const marks = first!.replace(/text$/, "");
        expect(rest.pop()).toBe(marks);
        expect(rest).toHaveLength(Math.max(1, lines.length));
        expect(rest.join("\n")).not.toContain(marks);
        expectInertInRawText(block);
      }),
      RUNS,
    );
  });
});
