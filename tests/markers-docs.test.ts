import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import { parse } from "yaml";
import { parseMarkers } from "../src/core/dependency-map.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const skill = read("skills/workaround-markers/SKILL.md");
/** The first code block that holds a marker, as a reader copies it. */
const example = (text: string) => /```js\n(\/\/ WORKAROUND[^]*?)```/.exec(text)![1]!;

describe("the marker in the docs", () => {
  test.each([
    ["README.md", read("README.md")],
    ["SKILL.md", skill],
  ])("%s has a marker that the parser reads", (_name, text) => {
    expect(parseMarkers(example(text))).toEqual([
      {
        package: "package-name",
        description: "what it compensates for",
        upstream: "https://github.com/owner/repo/issues/123",
        removeWhen: ">=2.0.0",
        line: 1,
      },
    ]);
  });
});

describe("the marker skill", () => {
  test("has a name and a description", () => {
    const frontmatter = parse(/^---\n([^]*?)\n---\n/.exec(skill)![1]!);
    expect(frontmatter).toEqual({
      name: "workaround-markers",
      description: expect.stringContaining("WORKAROUND"),
    });
  });

  test("needs nothing from the plugin", () => {
    expect(skill).not.toMatch(/CLAUDE_PLUGIN_ROOT|plugins\//);
  });
});
