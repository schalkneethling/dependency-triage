import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";
import {
  notesInBody,
  reachesStart,
  repositoryUrl,
  selectReleases,
  sourceOf,
  splitNotes,
  toRelease,
} from "../src/core/release-notes.ts";
import { prose } from "../src/core/text.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";

const recordedReleases: { tag_name: string; name: string; body: string }[] = JSON.parse(
  readFileSync(new URL("fixtures/recorded/shared/devalue-releases.json", import.meta.url), "utf8"),
);
const devalue = { name: "devalue", from: "5.9.0", to: "5.9.3" };
const fromApi = selectReleases(
  recordedReleases.map(({ tag_name, name, body }) => ({ titles: [tag_name, name], body })),
  devalue,
).map((release) => toRelease("devalue", release));

describe("the recorded releases of devalue", () => {
  test("only those between the two versions are selected", () => {
    expect(fromApi.map(({ version, items }) => [version, items.length])).toEqual([
      ["5.9.3", 7],
      ["5.9.2", 1],
      ["5.9.1", 3],
    ]);
  });

  test("each bullet is an item with a stable ID", () => {
    expect(fromApi[1]).toEqual({
      package: "devalue",
      version: "5.9.2",
      items: [
        {
          id: "devalue@5.9.2#0f9d1593",
          heading: "Patch Changes",
          text: "8b2a456: fix: reject out-of-bounds indices",
        },
      ],
      isElsewhere: false,
    });
    const ids = fromApi.flatMap(({ items }) => items.map(({ id }) => id));
    expect(new Set(ids).size).toBe(11);
  });

  test("the body of the pull request gives the same items", () => {
    const body = recordedCase("passing-checks").pull.body;
    const { links, releases, isComplete } = notesInBody(body, devalue, true);
    expect(links).toEqual([
      "https://github.com/sveltejs/devalue/releases",
      "https://github.com/sveltejs/devalue/blob/main/CHANGELOG.md",
    ]);
    expect(isComplete).toBe(true);
    expect(
      selectReleases(releases, devalue).map((release) => toRelease("devalue", release)),
    ).toEqual(fromApi);
  });
});

describe("selecting releases", () => {
  const select = (tags: string[], name: string, from = "1.0.0", to = "2.1.0") =>
    selectReleases(
      tags.map((tag) => ({ titles: [tag], body: "" })),
      { name, from, to },
    ).map(({ titles }) => titles[0]);

  test.each([
    ["@tauri-apps/cli", ["@tauri-apps/cli-v2.1.0", "tauri-v2.1.0"], ["@tauri-apps/cli-v2.1.0"]],
    ["tauri", ["@tauri-apps/cli-v2.1.0", "tauri-v2.1.0"], ["tauri-v2.1.0"]],
    ["vite", ["plugin-legacy@2.1.0", "v2.1.0", "create-vite@2.1.0"], ["v2.1.0"]],
    ["@scope/a", ["a@2.1.0", "a-b@2.1.0", "v2.0.0"], ["a@2.1.0"]],
    ["other", ["@tauri-apps/cli-v2.1.0", "tauri-v2.1.0"], []],
    // Every release of the repository has the same words before its version.
    [
      "other",
      ["release-2.1.0", "release-2.0.0", "release-1.0.0"],
      ["release-2.1.0", "release-2.0.0"],
    ],
    ["other", ["release-2.0.0-rc.12+build.7"], ["release-2.0.0-rc.12+build.7"]],
    ["other", ["RELEASE-V2.0.10"], ["RELEASE-V2.0.10"]],
    ["other", ["release-2.0.0 is not ready"], []],
    ["http2", ["http2-v2.0.0"], ["http2-v2.0.0"]],
    ["a", ["a - v2.0.0"], ["a - v2.0.0"]],
    ["a", ["v2.0.0 - A name", "v2.0.1 (2026-01-01)"], ["v2.0.0 - A name", "v2.0.1 (2026-01-01)"]],
    ["actions/checkout", ["checkout-v2.0.0"], ["checkout-v2.0.0"]],
    ["A", ["a 2.0.0"], ["a 2.0.0"]],
    ["a", ["nightly", "V2.0.0"], ["V2.0.0"]],
  ])("%s from %j", (name, tags, selected) => {
    expect(select(tags, name)).toEqual(selected);
  });

  test("a release for the package goes before one without a name, also when it is too old", () => {
    expect(select(["a@1.0.0", "v2.0.0"], "a")).toEqual([]);
  });

  test("prereleases before the new version are part of the range", () => {
    expect(select(["v2.1.0", "v2.1.0-rc.1", "v2.2.0-rc.1"], "a")).toEqual([
      "v2.1.0",
      "v2.1.0-rc.1",
    ]);
  });

  test("a version that names only the major number stands for all of its releases", () => {
    const tags = ["v8.0.0", "v7.1.0", "v7", "v6.0.0", "v5.1.0", "v5.0.0"];
    expect(select(tags, "a", "5", "7")).toEqual(["v7.1.0", "v7", "v6.0.0"]);
  });

  test.each([
    ["the old version is not known", ""],
    ["the new version is lower", "2.1.1"],
  ])("only the new version counts when %s", (_case, from) => {
    expect(select(["v2.2.0", "v2.1.0", "v2.0.0"], "a", from)).toEqual(["v2.1.0"]);
  });

  test("the name of a release helps when its tag has no version", () => {
    const releases = [{ titles: ["latest", "v2.0.0"], body: "" }];
    expect(selectReleases(releases, { name: "a", from: "1.0.0", to: "2.0.0" })).toMatchObject([
      { version: "2.0.0" },
    ]);
  });
});

describe("splitting notes into items", () => {
  const texts = (markdown: string) => splitNotes(markdown).map(({ text }) => text);

  test("bullets, paragraphs, and headings", () => {
    const markdown =
      "Intro one\nstill one\n\nIntro two\n\n## Breaking changes ##\n\n* a\r\n* b\r\n\n### Fixes\n1. c\n2) d\n+ e";
    expect(splitNotes(markdown)).toEqual([
      { heading: "", text: "Intro one\nstill one" },
      { heading: "", text: "Intro two" },
      { heading: "Breaking changes", text: "a" },
      { heading: "Breaking changes", text: "b" },
      { heading: "Fixes", text: "c" },
      { heading: "Fixes", text: "d" },
      { heading: "Fixes", text: "e" },
    ]);
  });

  test("a nested bullet and an indented paragraph belong to their bullet", () => {
    expect(texts("-   a\n    - b\n\n    more\n\n-   c\n\nd")).toEqual(["a\n- b\nmore", "c", "d"]);
    expect(texts("  * a\n  * b\n    * c")).toEqual(["a", "b\n* c"]);
    expect(texts("- a\n - b\n10. c\nd - e")).toEqual(["a", "b", "c\nd - e"]);
    expect(texts("a\n\n  b")).toEqual(["a", "b"]);
  });

  test("a comment mark in code or inside a line hides nothing", () => {
    const markdown =
      "- Fix `<!--` in ``a ` <!-- b``\n- see <!-- here\n- a <!-- x --> b\n```\n<!--\n```\n- **Breaking:** c";
    expect(texts(markdown)).toEqual([
      "Fix `<!--` in ``a ` <!-- b``",
      "see <!-- here",
      "a  b\n```\n<!--\n```",
      "**Breaking:** c",
    ]);
    expect(texts("- a\n- <!-- b\n\n  c\n  --> d `e\n- f")).toEqual(["a", "d `e", "f"]);
    // A comment in a list item ends with the item.
    expect(texts("- <!-- a\n- **Breaking:** b\n## C\n- d")).toEqual(["**Breaking:** b", "d"]);
    expect(texts("- a\n  <!-- b\n  c\n- d")).toEqual(["a", "d"]);
    expect(texts("a\n\n  <!-- b\nc\n--> d")).toEqual(["a", "d"]);
    // A closed comment is text in code, and is left out everywhere else on the line.
    const line = "a `<!-- b -->` c <!-- d --> e `` ` <!-- f --> `` g ` h <!-- i --> j";
    expect(texts(line)).toEqual(["a `<!-- b -->` c  e `` ` <!-- f --> `` g ` h  j"]);
    expect(texts("<!-- a\n--> b `<!-- c -->`")).toEqual(["b `<!-- c -->`"]);
    expect(texts("10.  <!-- a\n     --> b")).toEqual(["b"]);
  });

  test("a line with a mark in it is no heading, bullet, or rule", () => {
    expect(splitNotes("see # one\n--- a\n~~two~~\n\n#  C# notes")).toEqual([
      { heading: "", text: "see # one\n--- a\n~~two~~" },
    ]);
    expect(splitNotes("#  C# notes\nx")).toEqual([{ heading: "C# notes", text: "x" }]);
  });

  test("a code block belongs to the text before it", () => {
    expect(texts("- a\n\n  ```js\n  - x\n\n  # y\n  ```\n- b")).toEqual([
      "a\n```js\n- x\n\n# y\n```",
      "b",
    ]);
    expect(texts("~~~\n```x\n~~~")).toEqual(["~~~\n```x\n~~~"]);
    expect(texts("````\n```\n- x\n````\ny")).toEqual(["````\n```\n- x\n````", "y"]);
  });

  test("text that says nothing about a change is left out", () => {
    expect(
      texts(
        "<!-- a\n- b -->\n---\n* * *\n<details>\n**Full Changelog**: https://github.com/a/b/compare/v1...v2\n\nNo release notes provided.\n\n- c",
      ),
    ).toEqual(["c"]);
    expect(texts("a\n<!-- never closed\n- b")).toEqual(["a"]);
    expect(texts("See the **Full Changelog**: it has more")).toHaveLength(1);
    expect(texts("**Full Changelog**: x\nand more")).toHaveLength(1);
    expect(texts("- 42\n- ...")).toEqual(["42"]);
  });

  test.each([
    "Please refer to [CHANGELOG.md](https://a.b/CHANGELOG.md) for details.",
    "Please refer to CHANGELOG.md for details.",
    "See GitHub Releases for more information.",
    "For release notes, check out the [release announcement](https://a.b/c).",
    "Release notes: https://a.b/c/\n\nDownloads are available on [npm](https://a.b).",
    "https://a.b/c/\n\nDownloads are available on npm.",
    "https://a.b/c/\n\nThis tag was originally released at: https://a.b/d",
    "[diff](https://a.b/compare/3.6.2...3.7.0)\n\n\u{1F517} [Release note](https://a.b/3.7.0)",
    "diff\n\n\u{1F517} Release note",
    "\u{1F517} Changelog",
    "See the [3.0 release notes](https://a.b/3).",
    "Announcing Tool 7.1: https://a.b",
    "See what's new in Tool 7.1-beta.2: https://a.b",
    "Read the blog post.",
    "See https://a.b/advisories/GHSA-xxxx-yyyy-zzzz",
    "## 8.59.3 (2026-05-11)\n\nSee [here](https://a.b).",
    "See [here](./notes.md).",
    "See here.",
    "See what's new in Tool 7.1.0+build.2: https://a.b",
    "See what's new in Tool 7.1.0-beta-build.2: https://a.b",
    "See `CHANGELOG.md` for details.",
    "Announcing npm 11.0.0: https://a.b",
  ])("a release that only leads to another page: %j", (body) => {
    expect(toRelease("tool", { version: "1.0.0", body })).toMatchObject({
      items: [],
      isElsewhere: true,
    });
  });

  test.each([
    "",
    "Downloads are available on [npm](https://a.b).",
    "Downloads are available on:\n\n- [npm](https://a.b)",
    "Tool 7.1",
  ])("a release that has no notes and leads to none: %j", (body) => {
    expect(toRelease("tool", { version: "1.0.0", body })).toMatchObject({
      items: [],
      isElsewhere: false,
    });
  });

  test("the notes of TypeScript 7.1.2, as Dependabot quotes them", () => {
    const page = "https://devblogs.microsoft.com/typescript/announcing-typescript-7-1";
    const downloads = "Downloads are available on npm.";
    const body = `${downloads}\n\n## TypeScript 7.1.1 RC\n\nRelease notes: ${page}-rc/\n\n${downloads}\n\n## TypeScript 7.1 Beta\n\n${page}-beta/\n\n${downloads}`;
    expect(toRelease("typescript", { version: "7.1.2", body })).toMatchObject({
      items: [],
      isElsewhere: true,
    });
  });

  // One word that such a sentence does not need is enough, in the text or in its heading.
  test.each([
    "See the release notes for the removed options.",
    "Read the changelog: Node 20 is required.",
    "Fix for https://a.b/advisories/GHSA-1",
    "[Remove `x`](https://a.b/pull/1)",
    "[#12](https://a.b/pull/12)",
    "Downloads are no longer available on npm",
    "![Breaking: new config](https://a.b/x.png)",
    "42",
    "New `--diff`",
    "New `changes`",
    "## New `--diff`\n\nSee the changelog",
    "## Node 18 is no longer supported\n\nSee the changelog",
    "## Security\n\nSee https://a.b/advisories/GHSA-1",
  ])("a release with one note that can name a change: %j", (body) => {
    const { items, isElsewhere } = toRelease("tool", { version: "1.0.0", body });
    expect(items).toHaveLength(1);
    expect(isElsewhere).toBe(false);
  });

  test.each([
    ["[Changelog](https://a.b/CHANGELOG.md)", false],
    ["More information: https://a.b/advisories/GHSA-1", false],
    ["https://a.b/video", false],
    ["Release notes:", false],
    // Here, the release says that its notes are on another page.
    ["For release notes, check out the [announcement](https://a.b/c).", true],
    ["For release notes, check out the release announcement.", true],
    ["Release notes: https://a.b/c", true],
  ])("next to other notes, a link stays a note: %j", (link, isElsewhere) => {
    const release = toRelease("tool", { version: "1.0.0", body: `${link}\n\n- Fix x` });
    expect(release.items.map(({ text }) => text)).toEqual([link, "Fix x"]);
    expect(release.isElsewhere).toBe(isElsewhere);
  });

  test("the same text twice is one item", () => {
    const { items } = toRelease("a", { version: "1.0.0", body: "- Fix `x`\n- fix x\n- y" });
    expect(items.map(({ text }) => text)).toEqual(["Fix `x`", "y"]);
  });

  test("a long, hostile text takes no long time", () => {
    const start = performance.now();
    for (const part of [
      "<!--",
      "- ",
      "`",
      "#",
      " ",
      "* ",
      "<",
      "```\n",
      "1.",
      "a\n\n",
      "` <!-- ",
    ]) {
      const long = part.repeat(Math.ceil(125_000 / part.length));
      // A long run is slow when a pattern reads it again from each place, because its end fails.
      for (const markdown of [long, `# ${long}x`, `# ${long}\u2028x`, `- ${long}\rx`]) {
        splitNotes(markdown);
        selectReleases([{ titles: [markdown], body: "" }], devalue);
      }
    }
    expect(performance.now() - start).toBeLessThan(4_000);
  });
});

describe("the notes in the body of a pull request", () => {
  const details = (html: string, summary = "Release notes") =>
    `<details>\n<summary>${summary}</summary>\n<p><em>Sourced from <a href="https://github.com/o/r/releases">a's releases</a>.</em></p>\n<blockquote>\n${html}\n</blockquote>\n</details>\n`;
  const read = (body: string, name = "a", isOnly = true, from = "", to = "") =>
    notesInBody(body, { name, from, to }, isOnly);

  test("a group has a part for each package", () => {
    const { pull } = recordedPull("grouped-update");
    const { releases, isComplete } = read(pull.body, "@tauri-apps/cli", false);
    expect(isComplete).toBe(true);
    const range = { name: "@tauri-apps/cli", from: "2.12.4", to: "2.12.6" };
    const selected = selectReleases(releases, range);
    expect(selected.map(({ version }) => version)).toEqual(["2.12.6", "2.12.5"]);
    expect(selected[1]!.body).toContain("## [2.12.5]");
    expect(read(pull.body, "not-there", false)).toEqual({
      links: [],
      releases: [],
      isComplete: false,
    });
  });

  test("releases of another package in the same repository make the part incomplete", () => {
    const { pull } = recordedPull("grouped-update");
    const { releases, isComplete } = read(pull.body, "@tauri-apps/plugin-notification", false);
    expect(isComplete).toBe(false);
    const range = { name: "@tauri-apps/plugin-notification", from: "2.8.0", to: "2.8.1" };
    expect(selectReleases(releases, range)).toEqual([]);
  });

  test("a shortened part is incomplete, and its releases can be read", () => {
    const { pull } = recordedPull("actions-update");
    const { releases, isComplete } = read(pull.body, "actions/checkout");
    expect(isComplete).toBe(false);
    expect(releases.map(({ titles }) => titles[0])).toEqual([
      "v7.0.1",
      "v7.0.0",
      "v6.1.0",
      "v6.0.3",
      "v6.0.2",
    ]);
  });

  test("a part that the end of the body cuts off is incomplete", () => {
    const cut = details("<h2>v1.0.1</h2>\n<ul>\n<li>x</li>").replace("</details>\n", "");
    expect(read(cut)).toEqual({
      links: ["https://github.com/o/r/releases"],
      releases: [],
      isComplete: false,
    });
  });

  test("a heading with another version can be another package", () => {
    const notes = details(
      "<h2>v1.0.1</h2>\n<ul>\n<li>x</li>\n</ul>\n<h2>Upgrade to Node 24.1</h2>",
    );
    expect(read(notes).isComplete).toBe(false);
    expect(read(notes.replaceAll("h2>Up", "h3>Up")).isComplete).toBe(true);
  });

  test("a heading with a date, a number, or a version that is not new is part of the notes", () => {
    const html =
      "<h2>v1.0.1</h2>\n<p>a</p>\n<h2>2025-01-02</h2>\n<p>b</p>\n<h2>3 - Removed</h2>\n<p>c</p>\n<h2>99.0.0</h2>\n<p>d</p>\n<h2>v1.0.0</h2>\n<p>e</p>";
    const { releases, isComplete } = read(details(html), "a", true, "1.0.0", "1.0.1");
    expect(isComplete).toBe(true);
    expect(releases).toHaveLength(1);
    expect(splitNotes(releases[0]!.body).map(({ text }) => text)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
  });

  test("a numbered heading is no release, also inside the range", () => {
    const html = "<h2>v4.0.0</h2>\n<p>a</p>\n<h2>3 - Removed</h2>\n<p>b</p>\n<h2>v3</h2>\n<p>c</p>";
    const { releases } = read(details(html), "a", true, "2.0.0", "4.0.0");
    expect(releases.map(({ titles }) => titles[0])).toEqual(["v4.0.0", "v3"]);
  });

  test("notes without a link to their source are not used", () => {
    const html = details("<h2>v1.0.1</h2>\n<p>a</p>");
    for (const body of [
      html.replace('<a href="https://github.com/o/r/releases">', "<a href='https://x.example'>"),
      html.replace(/<a href.*<\/a>/, "a's releases"),
    ]) {
      expect(read(body)).toEqual({ links: [], releases: [], isComplete: false });
    }
  });

  test("tags without a start or an end do not stop the review", () => {
    const html =
      '<h2>v1.0.1</h2>\n<li>a</li>\n</ul>\n</ul>\n<ul>\n<li>b\n<pre lang="diff"><code>+ x\n<ul>\n<li></code></pre>\n</li>\n</ul>\n</li>\n</ol>\n<li>c</li>';
    const { releases } = read(details(html));
    expect(splitNotes(releases[0]!.body).map(({ text }) => text)).toEqual([
      "a",
      "b\n```\n+ x\n```",
      "c",
    ]);
  });

  test("code about HTML stays code, and is safe once it is shown", () => {
    const html =
      '<h2>v1.0.1</h2>\n<pre><code><span class="x">&lt;script&gt;</span>a()&lt;<b>/script&gt;</b></code></pre>';
    const [item] = splitNotes(read(details(html)).releases[0]!.body);
    expect(item!.text).toBe("```\n<script>a()</script>\n```");
    expect(prose(item!.text)).toBe("`<script>a()</script>`");
  });

  test("a comment mark that is text hides nothing", () => {
    const html =
      "<h2>v1.0.1</h2>\n<p>&lt;!-- a</p>\n<ul>\n<li>Fix <code>&lt;!--</code></li>\n<li>b</li>\n</ul>";
    const { releases } = read(details(html));
    expect(splitNotes(releases[0]!.body)).toHaveLength(3);
  });

  test("a package with two old versions has two parts", () => {
    const part = (from: string, html: string) =>
      `Updates \`a\` from ${from} to 2.5.0\n${details(html)}\n`;
    const first = part("2.4.0", "<h2>v2.5.0</h2>\n<p>x</p>");
    const second = part("1.0.0", "<h2>v2.5.0</h2>\n<p>x</p>\n<h2>v2.0.0</h2>\n<p>BREAKING</p>");
    const { releases, isComplete } = read(first + second, "a", false, "1.0.0", "2.5.0");
    expect(isComplete).toBe(true);
    expect(releases.map(({ titles }) => titles[0])).toEqual(["v2.5.0", "v2.5.0", "v2.0.0"]);
    // Each part has its own range, so 2.0.0 is not a part of 2.5.0 for the other folder.
    expect(read(second, "a", false, "2.4.0", "2.5.0")).toMatchObject({
      releases: [{ titles: ["v2.5.0"] }, { titles: ["v2.0.0"] }],
    });
    const cut = part("1.0.0", "<h2>v2.5.0</h2>\n<p>... (truncated)</p>");
    expect(read(first + cut, "a", false).isComplete).toBe(false);
  });

  test("a release of another package is left out", () => {
    const { releases } = read(details("<h2>b v1.0.1</h2>\n<p>x</p>\n<h2>a v1.0.1</h2>\n<p>y</p>"));
    expect(releases).toEqual([{ titles: ["a v1.0.1"], body: expect.stringContaining("y") }]);
  });

  test("a body with Windows line breaks reads the same", () => {
    const body = `Updates \`a\` from 1.0.0 to 1.0.1\n${details("<h1>v1.0.1</h1>\n<p>See Updates `a` below</p>")}`;
    const expected = read(body, "a", false);
    expect(expected).toMatchObject({ releases: [{ titles: ["v1.0.1"] }], isComplete: true });
    expect(expected.releases[0]!.body).toContain("below");
    expect(read(body.replaceAll("\n", "\r\n"), "a", false)).toEqual(expected);
  });

  test("a heading in a code block is code", () => {
    const { releases } = read(
      details("<h2>v1.0.1</h2>\n<pre><code>## v9.0.0\n</code></pre>\n<h2>v1.0.0</h2>\n<p>x</p>"),
    );
    expect(releases.map(({ titles }) => titles[0])).toEqual(["v1.0.1", "v1.0.0"]);
  });

  test("a second title for the same version does not start a new release", () => {
    const { releases } = read(details("<h2>a v1.0.1</h2>\n<h1>1.0.1 (2026-01-01)</h1>\n<p>x</p>"));
    expect(releases).toHaveLength(1);
    expect(releases[0]!.body).toContain("x");
  });

  test("HTML becomes the Markdown it was made from", () => {
    const { releases } = read(
      details(
        [
          "<h2>v1.0.1</h2>",
          '<p>One <strong>bold</strong> &lt;b&gt; &amp;lt; line<br />\nand <a href="https://x.example">a link</a></p>',
          "<p>&quot;x&quot; &#39;y&#39;</p>",
          "<ol>\n<li>numbered</li>\n</ol>",
          "<ul>",
          "<li>\n<p>loose</p>\n<p>second</p>\n</li>",
          "<li>outer <!-- raw HTML omitted -->\n<ul>\n<li>inner</li>\n</ul>\n</li>",
          "</ul>",
          '<pre lang="js"><code>- not a bullet\n\n&lt;x&gt; ```\n</code></pre>',
          "<p>end</p>",
        ].join("\n"),
      ),
    );
    expect(splitNotes(releases[0]!.body).map(({ text }) => text)).toEqual([
      "One bold <b> &lt; line\nand a link",
      "\"x\" 'y'",
      "numbered",
      "loose\nsecond",
      "outer\n- inner\n````\n- not a bullet\n\n<x> ```\n````",
      "end",
    ]);
  });
});

describe("the repository of a package", () => {
  test.each([
    ["npm/example", "https://github.com/npm/example"],
    ["github:npm/example", "https://github.com/npm/example"],
    [{ type: "git", url: "git+https://github.com/npm/cli.git" }, "https://github.com/npm/cli"],
    ["git://github.com/npm/cli.git#main", "https://github.com/npm/cli"],
    ["git@github.com:npm/cli.git", "https://github.com/npm/cli"],
    ["git+ssh://git@github.com/npm/cli.git", "https://github.com/npm/cli"],
    ["https://www.github.com/npm/cli/tree/main/packages/a", "https://github.com/npm/cli"],
    ["http://github.com/npm/cli/issues/1", "https://github.com/npm/cli"],
    ["https://github.com/npm/x.github.io", "https://github.com/npm/x.github.io"],
    ["https://github.com/owner/...git", undefined],
    ["https://gitlab.com/a/../..", undefined],
    ["https://github.com/o/src", "https://github.com/o/src"],
    ["https://github.com/tags/x/tags", "https://github.com/tags/x"],
    ["https://gitlab.com/a/b/c/releases", "https://gitlab.com/a/b/c"],
    ["see github.com/npm/cli", undefined],
    ["https://gitlab.com/a/b/c.git", "https://gitlab.com/a/b/c"],
    ["https://gitlab.com/a/b/c/-/tree/main/x", "https://gitlab.com/a/b/c"],
    ["gitlab:a/b", undefined],
    ["gist:11081aaa281", undefined],
    ["https://github.com/npm", undefined],
    ["https://github.com/npm/%2e%2e/%2e%2e/user", undefined],
    ["https://github.com/a/b%2f..%2fc", undefined],
    ["../..", undefined],
    ["npm/..", undefined],
    ["file:///etc/passwd", undefined],
    [42, undefined],
    [null, undefined],
    [{ url: 1 }, undefined],
  ])("%j is %s", (field, url) => {
    expect(repositoryUrl(field)).toBe(url);
  });

  test("Dependabot's commit message names it, in a sentence and in a table", () => {
    const { commits } = recordedPull("grouped-update");
    const { message } = commits[0].commit;
    expect(sourceOf(message, "@tauri-apps/plugin-notification")).toBe(
      "https://github.com/tauri-apps/plugins-workspace",
    );
    expect(sourceOf("| [a](https://github.com/o/r/tree/HEAD/packages/a) | `1` |", "a")).toBe(
      "https://github.com/o/r",
    );
    expect(sourceOf(message, "tauri-apps/cli")).toBeUndefined();
    expect(sourceOf("Bumps a from 1 to 2.", "a")).toBeUndefined();
  });
});

const listOf = (...tags: string[]) => tags.map((tag) => ({ titles: [tag], body: "" }));

describe("the start of the range", () => {
  // Each list has the newest release first, as GitHub gives it.
  test.each([
    ["the old version in the same line", "1.2.3", "1.2.5", ["v1.2.5", "v1.2.3"], true],
    ["a later fix for the old line", "5.4.21", "7.0.0", ["v7.0.0", "v5.4.21"], false],
    [
      "the first of the next major",
      "5.4.21",
      "7.0.0",
      ["v7.0.0", "v5.4.21", "v6.0.0", "v5.4.0"],
      true,
    ],
    ["the first of the old line alone", "5.4.21", "7.0.0", ["v5.4.21", "v5.4.0"], false],
    ["the first of the next minor", "1.2.3", "1.4.0", ["v1.4.0", "v1.2.3"], false],
    ["both", "1.2.3", "1.4.0", ["v1.4.0", "v1.2.3", "v1.3.0"], true],
    ["only the next line", "1.2.3", "2.0.0", ["v2.0.0", "v1.2.0"], false],
    ["a prerelease of the next line", "1.2.3", "1.3.0-rc.1", ["v1.3.0-rc.1", "v1.2.3"], true],
    ["a minor line after the old one", "6.1.6", "7.0.0", ["v7.0.0", "v6.1.6"], false],
    ["its first release too", "6.1.6", "7.0.0", ["v7.0.0", "v6.1.6", "v6.2.0"], true],
    ["no such line", "6.4.6", "7.0.0", ["v6.4.6", "v6.4.0", "v7.0.0"], true],
    ["a moving tag", "v6", "v7", ["v7.0.0", "v6.1.0"], true],
    ["a new version without a minor", "7.0.0", "7", ["v7.1.0", "v7.0.0"], true],
    ["an old version without a minor", "4", "4.2.2", ["v4.2.2", "v4.1.0", "v4.0.1"], false],
    ["its first release", "4", "4.2.2", ["v4.2.2", "v4.1.0", "v4.0.0"], true],
    ["a downgrade", "2.0.0", "1.0.0", ["v2.0.0"], false],
    ["the target of a downgrade", "2.0.0", "1.0.0", ["v2.0.0", "v1.0.0"], true],
  ])("%s", (_case, from, to, tags, expected) => {
    expect(reachesStart(listOf(...tags), { name: "a", from, to })).toBe(expected);
  });

  test("an old version with fewer parts can be every release of its line", () => {
    const releases = listOf("v4.2.2", "v4.2.1", "v4.0.0", "v3.0.0");
    const selected = selectReleases(releases, { name: "a", from: "4", to: "4.2.2" });
    expect(selected.map(({ version }) => version)).toEqual(["4.2.2", "4.2.1"]);
  });
});

describe("releases that do not name the package", () => {
  const guesses = (name: string, ...tags: string[]) =>
    selectReleases(listOf(...tags), { name, from: "1.9.0", to: "2.1.0" }).map(
      ({ version, isGuess }) => [version, isGuess],
    );

  test("older tags with only a version are used when the tags changed", () => {
    expect(guesses("x", "x@2.1.0", "v2.1.0", "v2.0.0", "v1.9.0")).toEqual([
      ["2.1.0", false],
      ["2.0.0", true],
    ]);
    expect(guesses("x", "x@2.1.0", "v2.0.0", "v1.8.0")).toHaveLength(2);
    expect(guesses("x", "x@2.1.0", "x@1.9.0", "v2.0.0", "v1.9.0")).toEqual([["2.1.0", false]]);
  });

  test("another name can be another package, and a word such as release cannot", () => {
    expect(guesses("@o/cli", "core@2.1.0")).toEqual([["2.1.0", true]]);
    expect(guesses("@o/cli", "release-2.1.0")).toEqual([["2.1.0", false]]);
    expect(guesses("@o/cli", "v2.1.0")).toEqual([["2.1.0", false]]);
  });
});

test("an item has the same ID with and without the addresses of its links", () => {
  const idOf = (body: string) => toRelease("a", { version: "1.0.0", body }).items[0]!;
  const linked = idOf("- Fix [parser](https://example.test/parser) ![x](y.png).");
  expect(linked.id).toBe(idOf("- Fix parser.").id);
  expect(linked.text).toContain("https://example.test/parser");
  const nested =
    "- Fix [![x](y_(z).png)](https://example.test) [parser](https://example.test/a_(b)).";
  expect(idOf(nested).id).toBe(linked.id);
  // The same item, as Dependabot quotes it.
  const html = `<li>Fix <a href="https://example.test/a_(b)">parser</a>.</li>`;
  const body = `<details>\n<summary>Release notes</summary>\n<p><em>Sourced from <a href="https://github.com/o/r/releases">a's releases</a>.</em></p>\n<blockquote>\n<h2>v1.0.0</h2>\n<ul>\n${html}\n</ul>\n</blockquote>\n</details>\n`;
  const [release] = notesInBody(body, { name: "a", from: "0.9.0", to: "1.0.0" }, true).releases;
  expect(idOf(release!.body).id).toBe(linked.id);
});

test("items that differ only in signs or in their heading are all kept", () => {
  const body = "- Node 22\n- Node <22\n- Node  22\n## Breaking\n- Node 22\n## Breaking\n- Node 22";
  const { items } = toRelease("a", { version: "1.0.0", body });
  expect(items.map(({ heading, text }) => [heading, text])).toEqual([
    ["", "Node 22"],
    ["", "Node <22"],
    ["Breaking", "Node 22"],
  ]);
  const start = performance.now();
  const similar = Array.from(
    { length: 12_000 },
    (_, index) => `- x${index.toString(2).replaceAll("0", "!").replaceAll("1", "?")}`,
  );
  expect(toRelease("a", { version: "1", body: similar.join("\n") }).items).toHaveLength(12_000);
  expect(performance.now() - start).toBeLessThan(2_000);
  const [first] = items;
  expect(items.map(({ id }) => id)).toEqual([first!.id, `${first!.id}-2`, `${first!.id}-3`]);
});
