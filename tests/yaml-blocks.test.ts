import { globSync, readFileSync } from "node:fs";
import { array, assert, constantFrom, property, tuple } from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { parse, parseDocument } from "yaml";
import { listOf, readYaml, type Yaml } from "../src/core/yaml-blocks.ts";

/** What the yaml package reads, in the form of `readYaml`: every value is a text. */
function asTexts(value: unknown): Yaml {
  if (Array.isArray(value)) {
    return value.map(asTexts);
  }
  if (typeof value === "object" && value !== null) {
    return new Map(Object.entries(value).map(([key, entry]) => [key, asTexts(entry)]));
  }
  // The schema below knows no other values.
  return typeof value === "string" ? value : "";
}
const expected = (source: string) => asTexts(parse(source, { schema: "failsafe" }));

test.each([
  ...globSync(".github/workflows/*.yml"),
  ...globSync("examples/*.yml"),
  "pnpm-workspace.yaml",
])("reads %s as the yaml package does", (path) => {
  const source = readFileSync(path, "utf8");
  expect(withFlow(readYaml(source)!)).toEqual(expected(source));
});

/** Reads the lists in brackets and the objects in braces, which this reader keeps as a text. */
function withFlow(value: Yaml): Yaml {
  if (value instanceof Map) {
    return new Map([...value].map(([key, entry]) => [key, withFlow(entry)]));
  }
  if (Array.isArray(value)) {
    return value.map(withFlow);
  }
  return /^[[{]/.test(value) ? expected(value) : value;
}

describe("a value", () => {
  test.each([
    ["plain", "a: b c"],
    ["with a comment", "a: b # c"],
    ["with a hash inside", "a: b#c"],
    ["with an address", "a: https://x.y/z"],
    ["over several lines", "a: b\n  c\n  d\ne: f"],
    ["that starts in the next line", "a:\n  b c\nd: e"],
    ["in double quotes", 'a: "b: \\"c\\" # d" # e'],
    ["in single quotes", "a: 'it''s: # b'"],
    ["in quotes over two lines", 'a: "b\n  c"\nd: e'],
    ["that is empty", "a:\nb: c"],
    ["with a list of two lines", "a: [b, 'c]',\n  d] # e\nf: g"],
    ["with an object", "a: { b: { c: d }, e: [f] }\ng: h"],
    ["with a key in quotes", "\"on: x\": b\n'c': d"],
    ["that keeps its lines", "a: |\n  b\n    c\n\n  # d\nb: c"],
    ["that keeps no last line break", "a: |-\n  b\n  c\n\nd: e"],
    ["that is folded", "a: >\n  b\n  c\n\n  d\nb: e"],
    ["that is folded, with lines that are further in", "a: >\n  b\n    c\n    d\n  e\n\n\n  f"],
    ["that is folded without a last line break", "a: >-\n  b\n  c"],
    ["after three dashes", "---\na: b"],
    ["after a comment", "# a\n\na: b"],
  ])("%s", (_name, source) => {
    expect(withFlow(readYaml(source)!)).toEqual(expected(source));
  });
});

describe("a list", () => {
  test.each([
    ["of texts", "a:\n  - b\n  - c"],
    ["with the indent of its key", "a:\n- b\n- c\nd: e"],
    ["of objects", "a:\n  - b: c\n    d: e\n\n  # f\n  - b: g\n    h:\n      i: j"],
    ["of lists", "a:\n  - - b\n    - c\n  - d"],
    ["with an object below the dash", "a:\n  -\n    b: c\n  - d"],
    ["with a text of several lines", "a:\n  - run: |\n      b\n      c\n    d: e"],
    ["at the top", "- a\n- b: c"],
  ])("%s", (_name, source) => {
    expect(readYaml(source)).toEqual(expected(source));
  });
});

test.each([
  ["an anchor", "a: &x b"],
  ["an alias", "a: *x"],
  ["a merge", "a:\n  <<: *x"],
  ["a tag", "a: !!str b"],
  ["a tab", "a:\n\tb: c"],
  ["a second document", "a: b\n---\nc: d"],
  ["the same key twice", "a: b\na: c"],
  ["a wrong indent", "a: b\n  c: d"],
  ["a key that is too far left", "  a: b\nc: d"],
  ["an item in an object", "a: b\n- c"],
  ["a quote without an end", 'a: "b'],
  ["text after a quote", 'a: "b" c'],
  ["a text block that keeps every line break", "a: |+\n  b"],
  ["an item in the line of a key", "a: - b"],
  ["a text block with its own indent", "a: |2\n    b"],
  ["text after a list", "a: [b] c"],
  ["a list without an end", "a: [b, 'c]"],
  ["an escape that JSON does not know", 'a: "\\x41"'],
  ["a complex key", "? a\n: b"],
  ["only text", "a"],
  ["too many levels", `${"- ".repeat(200)}a`],
])("%s makes the file unreadable", (_name, source) => {
  expect(readYaml(source)).toBeNull();
});

test.each(['"', "["])("a very long value after %s is refused quickly", (start) => {
  const value = `${start}${"\n  xxxxxxxxxxxxxxxxxxxx".repeat(40_000)}${start === "[" ? "]" : start}`;
  const from = performance.now();
  expect(readYaml(`a: ${value}`)).toBeNull();
  expect(performance.now() - from).toBeLessThan(2_000);
});

test("an empty file has nothing", () => {
  expect(readYaml("# a\n")).toBe("");
});

test.each<[Yaml | undefined, string[]]>([
  [undefined, []],
  ["", []],
  ["push", ["push"]],
  ["[push, 'a/*', \"b\"]", ["push", "a/*", "b"]],
  ["[]", []],
  [`['a/*', '!{b,c}', "d,\\"e", 'it''s, f' , g,]`, ["a/*", "!{b,c}", 'd,"e', "it's, f", "g"]],
  // Half of a list could leave out the package that it excludes.
  ["[a, [b, c]]", []],
  ["[a,, b]", []],
  ["[a, {b: c}]", []],
  ['[a, "\\x41"]', []],
  ["['a' b, c]", []],
  [["a", new Map()], ["a"]],
  [new Map(), []],
])("the texts of %j are %j", (value, texts) => {
  expect(listOf(value)).toEqual(texts);
});

test("reads random lines as the yaml package does, or not at all", async () => {
  const line = constantFrom(
    ..."a:|b:|c: d|e: f g|- h|- i: j|-|- - k|# l||l # m|n#o|p: q # r|w: 'x'|y: \"z\"".split("|"),
    ..."\"k\": v|'q': r|x y|c: 'a|b'|d: \"e|f\"|- 'z' # a|- \"a: b\"|e: it's|g: a:b|h: - x".split(
      "|",
    ),
    ..."i: a: b|a : b|k: ''|m: \"\" # x|- # c|r: # c|- a # b|---|a: [b, c]|? a|&a b|: a".split("|"),
    "s: |",
    "s: >",
    "t: |-",
    "u: >-",
    "u: |+",
    "- |",
    "v: | # c",
  );
  let count = 0;
  const lines = array(tuple(constantFrom(0, 0, 1, 2, 2, 3, 4), line), { maxLength: 6 });
  await assert(
    property(lines, (parts) => {
      const source = parts.map(([indent, text]) => text && " ".repeat(indent) + text).join("\n");
      const value = readYaml(source);
      if (value !== null) {
        count += 1;
        const document = parseDocument(source, { schema: "failsafe" });
        expect(document.errors, source).toEqual([]);
        expect(withFlow(value), source).toEqual(asTexts(document.toJS()));
      }
    }),
    { numRuns: 20_000 },
  );
  // Otherwise, a reader that refuses everything would pass.
  expect(count).toBeGreaterThan(2_000);
});
