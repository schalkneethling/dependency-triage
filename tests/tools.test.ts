import { fileURLToPath } from "node:url";
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { array, assert, constantFrom, property } from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { stripComments } from "../src/core/dependency-map.ts";
import { createProjectSearch, createTools, toolDefinitions } from "../src/tools.ts";
import { projectFolder } from "./support/project.ts";

const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
const SECRET = "TOP-SECRET";
const release = {
  package: "a",
  version: "2.0.0",
  items: [
    { id: "1", heading: "Breaking", text: "Removes parse()." },
    { id: "2", heading: "Breaking", text: "Drops Node.js 18." },
    { id: "3", heading: "Fixes", text: "Fixes a leak." },
    { id: "4", heading: "", text: "Thanks." },
  ],
  isElsewhere: false,
};

function project(files: Record<string, string>, listed = Object.keys(files)) {
  const root = projectFolder({ ...files, ".env": SECRET, "other.js": SECRET });
  const tools = createTools({ root, files: listed, releases: [release] });
  const read = (path: unknown, start: unknown = 1, end: unknown = 1) =>
    tools.run("read_file", { path, start_line: start, end_line: end });
  const search = (text: string, paths: string[] = [], ignoreCase = false) =>
    tools.run("search_code", { text, paths, ignore_case: ignoreCase });
  return { root, tools, read, search };
}

describe("read_file", () => {
  test("gives the lines with their numbers, and remembers which ones it showed", () => {
    const { tools, read } = project({ "src/a.js": "one\r\ntwo\nthree\n" });
    expect(read("src/a.js", 2, 3)).toEqual({ text: "2: two\n3: three", isError: false });
    expect([1, 2, 3, 4].map((line) => tools.hasShown("src/a.js", line))).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(tools.hasShown("src/b.js", 2)).toBe(false);
    expect(read("src/a.js", 1, 1).text).toBe("1: one");
  });

  test("gives at most 80 lines, and stops at the end of the file", () => {
    const { read, tools } = project({ "a.js": lines(100) });
    expect(read("a.js", 1, 80).text.split("\n")).toHaveLength(80);
    expect(read("a.js", 95, 174).text.split("\n")).toHaveLength(6);
    expect(tools.hasShown("a.js", 101)).toBe(false);
    expect(read("a.js", 101, 110)).toEqual({ text: "the file has only 100 lines", isError: false });
  });

  test.each([
    ["../.env", "in the file list"],
    ["/etc/passwd", "in the file list"],
    [".env", "in the file list"],
    ["./a.js", "in the file list"],
    ["", "in the file list"],
  ])("refuses the path %j", (path, reason) => {
    const { read } = project({ "a.js": lines(100) });
    const { text, isError } = read(path);
    expect(isError).toBe(true);
    expect(text).toContain(reason);
    expect(text).not.toContain(SECRET);
  });

  test.each([
    [1, 200, "at most 80 lines"],
    [1, 81, "at most 80 lines"],
    [0, 5, "start_line must be 1"],
    [-5, -1, "start_line must be 1"],
    [5, 4, "start_line must be 1"],
  ])("refuses the lines %i to %i, and shows none", (start, end, reason) => {
    const { read, tools } = project({ "a.js": lines(100) });
    const { text, isError } = read("a.js", start, end);
    expect(isError).toBe(true);
    expect(text).toContain(reason);
    expect(text).not.toContain("line 1\n");
    expect(tools.hasShown("a.js", 1)).toBe(false);
  });

  test("refuses a symlink, and a file behind a symlinked folder, also when they are listed", () => {
    const outside = projectFolder({ "a.js": SECRET, "deep/b.js": SECRET });
    const { root, read, search } = project({ "src/x.js": "x" }, ["link.js", "folder/b.js"]);
    symlinkSync(join(outside, "a.js"), join(root, "link.js"));
    symlinkSync(join(outside, "deep"), join(root, "folder"));
    for (const path of ["link.js", "folder/b.js"]) {
      expect(read(path)).toEqual({ text: `"${path}" is a symbolic link`, isError: true });
      expect(search("SECRET", [path]).text).toBe(
        `no matches\nnot searched: "${path}" is a symbolic link`,
      );
    }
  });

  test("works in a project whose own folder is behind a symlink", () => {
    const root = projectFolder({ "a.js": "one" });
    const links = projectFolder();
    symlinkSync(root, join(links, "work"));
    const tools = createTools({ root: join(links, "work"), files: ["a.js"], releases: [] });
    const input = { path: "a.js", start_line: 1, end_line: 1 };
    expect(tools.run("read_file", input)).toEqual({ text: "1: one", isError: false });
  });

  test("refuses a listed path that leads out of the project", () => {
    const { root } = project({ "a.js": "x" });
    const outside = projectFolder({ "b.js": SECRET });
    const files = [relative(root, join(outside, "b.js")), "src/../.env", "", "."];
    const tools = createTools({ root, files, releases: [] });
    for (const path of files) {
      const result = tools.run("read_file", { path, start_line: 1, end_line: 1 });
      expect(result.isError, path).toBe(true);
      expect(result.text).not.toContain(SECRET);
    }
  });

  test("names no path of the runner when a file is gone, is a folder, or is too large", () => {
    const files = { "a/b.js": "x", "big.js": "x".repeat(1024 * 1024 + 1) };
    const { root, read } = project(files, ["gone.js", "a", "big.js"]);
    for (const path of ["gone.js", "a", "big.js"]) {
      const { text, isError } = read(path);
      expect(isError, path).toBe(true);
      expect(text).toContain(JSON.stringify(path));
      expect(text).not.toContain(root);
    }
  });

  test("reads a file once, so a change during the review cannot mix two versions", () => {
    const { root, read, search } = project({ "a.js": "before" });
    expect(read("a.js").text).toBe("1: before");
    writeFileSync(join(root, "a.js"), "after");
    expect(read("a.js").text).toBe("1: before");
    unlinkSync(join(root, "a.js"));
    expect(search("before").text).toBe("a.js:1: before");
  });

  test("refuses a file that holds a private key", () => {
    const { read, search } = project({
      "a.js": `const key = "-----BEGIN RSA PRIVATE KEY-----${SECRET}";`,
    });
    expect(read("a.js")).toEqual({ text: '"a.js" holds a private key', isError: true });
    expect(search("key").text).not.toContain(SECRET);
  });

  test("shows a line of 300 characters whole", () => {
    const { read } = project({ "a.js": "x".repeat(300) });
    expect(read("a.js").text).toBe(`1: ${"x".repeat(300)}`);
  });

  test("shortens a very long line", () => {
    const { read } = project({ "a.js": "x".repeat(5000) });
    expect(read("a.js").text).toBe(`1: ${"x".repeat(300)} …`);
  });

  test("never reads a path that is not exactly on the list", async () => {
    const { read, root } = project({ "src/a.js": "allowed", "src/b.js": SECRET }, ["src/a.js"]);
    symlinkSync(join(root, "src"), join(root, "link"));
    const part = constantFrom(
      "..",
      ".",
      "",
      "src",
      "link",
      "a.js",
      "b.js",
      ".env",
      "other.js",
      "%2e%2e",
      "\0",
      "~",
    );
    await assert(
      property(array(part, { maxLength: 6 }), constantFrom("", "/"), (parts, start) => {
        const path = start + parts.join("/");
        const { text, isError } = read(path);
        expect(text).not.toContain(SECRET);
        expect(isError).toBe(path !== "src/a.js");
      }),
      { numRuns: 1000 },
    );
  });
});

describe("search_code", () => {
  test("gives each match with its path and line, in the order of the files", () => {
    const files = { "b.js": "x\nparse(1)\n", "a.js": "parse(2) + parse(3)" };
    const { search, tools } = project(files);
    expect(search("parse(")).toEqual({
      text: "b.js:2: parse(1)\na.js:1: parse(2) + parse(3)",
      isError: false,
    });
    expect(tools.hasShown("b.js", 2)).toBe(true);
    expect(tools.hasShown("b.js", 1)).toBe(false);
    expect(search("parse(", ["a.js", "a.js"]).text).toBe("a.js:1: parse(2) + parse(3)");
  });

  test("takes its text as it is, never as a pattern", () => {
    const { search } = project({ "a.js": "a.*b\naxxb\n[a-z]" });
    expect(search(".*").text).toBe("a.js:1: a.*b");
    expect(search("[a-z]").text).toBe("a.js:3: [a-z]");
    expect(search("a.b").text).toBe("no matches");
  });

  test("ignores the case only when it is asked to", () => {
    const { search } = project({ "a.js": "Parse" });
    expect(search("parse").text).toBe("no matches");
    expect(search("pARSE", [], true).text).toBe("a.js:1: Parse");
  });

  test.each([[["other.js"]], [["a.js", "../.env"]], [["/etc/passwd"]]])(
    "refuses the paths %j, and searches none",
    (paths) => {
      const { search, tools } = project({ "a.js": SECRET });
      const { text, isError } = search(SECRET, paths);
      expect(isError).toBe(true);
      expect(text).toContain("is not in the file list");
      expect(tools.hasShown("a.js", 1)).toBe(false);
      expect(tools.hasSearched(SECRET)).toBe(false);
    },
  );

  test.each([[""], ["a\nb"], ["a\rb"], ["x".repeat(301)]])("refuses the text %j", (text) => {
    const { search } = project({ "a.js": "a\nb" });
    expect(search(text)).toEqual({
      text: "text must be a part of one line, with at most 300 characters",
      isError: true,
    });
  });

  test("gives at most 40 matches, and says when there are more", () => {
    const { search, tools } = project({ "a.js": lines(40), "b.js": lines(1) });
    expect(search("line", ["a.js"]).text.split("\n")).toHaveLength(40);
    const all = search("line").text.split("\n");
    expect(all).toHaveLength(41);
    expect(all.at(-1)).toBe("there are more matches than these 40");
    expect(tools.hasShown("b.js", 1)).toBe(false);
  });

  test("shows the match in a very long line, with at most 300 characters", () => {
    const { search } = project({ "a.js": `${"x".repeat(5000)}parse(${"y".repeat(5000)}` });
    const { text } = search("parse(");
    expect(text).toContain("parse(");
    expect(text.length).toBeLessThan(330);
    const end = project({ "a.js": `${"x".repeat(5000)}parse(` }).search("parse(").text;
    expect(end.endsWith("parse(")).toBe(true);
    expect(end.startsWith("a.js:1: … x")).toBe(true);
  });

  test("remembers what was searched, also without a match", () => {
    const { search, tools } = project({ "a.js": "x" });
    search("nothing");
    expect(tools.hasSearched("nothing")).toBe(true);
    expect(tools.hasSearched("noth")).toBe(false);
  });
});

describe("the files that are not listed", () => {
  const FOUND = "other files of the project have this text, and you cannot read them:";
  const NONE = "no other file of the project has this text";
  function projectWith(files: Record<string, string>, listed: string[], folders: string[] = []) {
    const root = projectFolder(files);
    const others = Object.keys(files).filter((file) => !listed.includes(file));
    const searchOthers = createProjectSearch(root);
    const tools = createTools({
      root,
      files: listed,
      releases: [],
      searchOthers: (text, ignoreCase) => ({
        ...searchOthers(others, text, ignoreCase),
        folders,
      }),
    });
    const search = (text: string, paths: string[] = [], ignoreCase = false) =>
      tools.run("search_code", { text, paths, ignore_case: ignoreCase }).text;
    return { root, tools, search };
  }

  test("are named when they have the text, without a line of them", () => {
    const { search, tools } = projectWith(
      { "a.js": "x", "b.js": `parse(${SECRET})`, "c.js": "y", "docs/d.md": "parse(" },
      ["a.js"],
    );
    expect(search("parse(")).toBe(`no matches\n${FOUND} b.js, docs/d.md`);
    expect(tools.hasShown("b.js", 1)).toBe(false);
    expect(tools.run("read_file", { path: "b.js", start_line: 1, end_line: 1 }).isError).toBe(true);
  });

  test("are ruled out when none has the text", () => {
    const { search } = projectWith({ "a.js": "parse(", "b.js": "Parse(" }, ["a.js"]);
    expect(search("parse(")).toBe(`a.js:1: parse(\n${NONE}`);
    expect(search("parse(", [], true)).toBe(`a.js:1: parse(\n${FOUND} b.js`);
  });

  test("are searched only together with every listed file", () => {
    const { search } = projectWith({ "a.js": "x", "b.js": "x", "c.js": "x" }, ["a.js", "b.js"]);
    expect(search("new", ["a.js"])).toBe("no matches");
    expect(search("new", ["a.js", "b.js"])).toBe(`no matches\n${NONE}`);
  });

  test("are named when they could not be searched, so nothing is ruled out", () => {
    const { search } = projectWith(
      {
        "a.js": "x",
        "big.js": "x".repeat(1024 * 1024 + 1),
        "key.js": "-----BEGIN PRIVATE KEY-----",
        "z.js": "new",
      },
      ["a.js"],
    );
    const unread = "2 other files were not searched: big.js, key.js";
    expect(search("none")).toBe(
      `no matches\nno other file that was searched has this text\n${unread}`,
    );
    expect(search("new")).toBe(`no matches\n${FOUND} z.js\n${unread}`);
    expect(search("PRIVATE")).not.toContain("have this text");
  });

  test("are not ruled out in a folder that was not searched", () => {
    const { search } = projectWith({ "a.js": "x" }, ["a.js"], ["build", "vendor"]);
    expect(search("none")).toBe(
      "no matches\nno other file that was searched has this text\nthese folders were not searched: build, vendor",
    );
  });

  test("are searched for at most 40 texts, so that nobody can spell out what is in them", () => {
    const { search } = projectWith({ "a.js": "x", "settings.py": "ariaSnapshot = 1" }, ["a.js"]);
    const refusal =
      "the other files of the project were not searched, because the text has fewer than 3 characters, or you already searched them for 40 texts";
    expect(search("ar")).toBe(`no matches\n${refusal}`);
    expect(search("ari")).toContain(`${FOUND} settings.py`);
    for (let index = 1; index < 40; index += 1) {
      expect(search(`name${index}`)).toContain(NONE);
    }
    expect(search("name40")).toBe(`no matches\n${refusal}`);
    // The same text again tells nothing new.
    expect(search("ARI", [], true)).toContain(FOUND);
  });

  test("are named before texts for people, which can hide them behind the limit", () => {
    const names = Array.from({ length: 25 }, (_, index) => `docs/${index}.md`);
    const files = Object.fromEntries(
      [...names, "CHANGELOG", "src/w.js", "tests/x.js"].map((name) => [name, "parse("]),
    );
    const { search } = projectWith({ "a.js": "", ...files }, ["a.js"]);
    expect(search("parse(")).toContain(`${FOUND} src/w.js, tests/x.js, docs/0.md,`);
  });

  test("are at most 20 names, and a count of the rest", () => {
    const names = Array.from({ length: 21 }, (_, index) => `f${String(index).padStart(2, "0")}.js`);
    const files = Object.fromEntries(names.map((name) => [name, "parse("]));
    const twenty = projectWith({ "a.js": "", ...files, "f20.js": "" }, ["a.js"]).search("parse(");
    expect(twenty.endsWith(" f18.js, f19.js")).toBe(true);
    const all = projectWith({ "a.js": "", ...files }, ["a.js"]).search("parse(");
    expect(all.endsWith(" f18.js, f19.js, and 1 more")).toBe(true);
  });

  test("are read once, for every conversation about the pull request", () => {
    const root = projectFolder({ "b.js": "before" });
    const search = createProjectSearch(root);
    expect(search(["b.js"], "before", false).found).toEqual(["b.js"]);
    writeFileSync(join(root, "b.js"), "after");
    expect(search(["b.js"], "before", false).found).toEqual(["b.js"]);
  });

  test("are not all read when they are too large together", () => {
    const names = ["a.js", "b.js", "c.js"];
    const root = projectFolder(Object.fromEntries(names.map((name) => [name, "x".repeat(10)])));
    expect(createProjectSearch(root, 20)(names, "x", false)).toEqual({
      found: ["a.js", "b.js"],
      unread: ["c.js"],
    });
  });

  test("count with their size in bytes, before they are read", () => {
    const root = projectFolder({ "a.js": "€€€€", "b.js": "€€€€", "c.js": "x" });
    expect(createProjectSearch(root, 20)(["a.js", "b.js", "c.js"], "", false)).toEqual({
      found: ["a.js", "c.js"],
      unread: ["b.js"],
    });
  });

  test.each(["utf-16le", "utf-16be"])("are searched when they are in %s", (encoding) => {
    const root = projectFolder({ "a.cs": "" });
    const bytes = Buffer.from("\uFEFFparse()", "utf16le");
    writeFileSync(join(root, "a.cs"), encoding === "utf-16le" ? bytes : bytes.swap16());
    const search = createProjectSearch(root);
    expect(search(["a.cs"], "parse(", false).found).toEqual(["a.cs"]);
  });

  test("a link among them is not followed", () => {
    const outside = projectFolder({ "a.js": SECRET });
    const { root, search } = projectWith({ "a.js": "x" }, ["a.js"]);
    symlinkSync(join(outside, "a.js"), join(root, "link.js"));
    expect(createProjectSearch(root)(["link.js"], SECRET, false)).toEqual({
      found: [],
      unread: ["link.js"],
    });
    expect(search("new")).toContain(NONE);
  });
});

describe("read_release_notes", () => {
  test("gives the notes that were fetched, under their headings", () => {
    const { tools } = project({});
    expect(tools.run("read_release_notes", { package: "a", version: "2.0.0" })).toEqual({
      text: "# a 2.0.0\n\n\n## Breaking\n\n- Removes parse().\n- Drops Node.js 18.\n\n## Fixes\n\n- Fixes a leak.\n- Thanks.",
      isError: false,
    });
  });

  test.each([
    ["a", "3.0.0"],
    ["b", "2.0.0"],
  ])("refuses %s %s, which nobody fetched", (name, version) => {
    const { tools } = project({});
    expect(tools.run("read_release_notes", { package: name, version })).toEqual({
      text: "no release notes were fetched for this package and version",
      isError: true,
    });
  });

  test("shortens very long notes", () => {
    const items = [{ id: "1", heading: "", text: "x".repeat(50_000) }];
    const releases = [{ package: "a", version: "1.0.0", items, isElsewhere: false }];
    const tools = createTools({ root: "/", files: [], releases });
    const { text } = tools.run("read_release_notes", { package: "a", version: "1.0.0" });
    expect(text.length).toBeLessThan(20_100);
    expect(text).toContain("(the rest is too long to show)");
  });
});

test.each<[string, unknown]>([
  ["read_file", { path: "a.js" }],
  ["read_file", { path: "a.js", start_line: "1", end_line: 1 }],
  ["read_file", { path: "a.js", start_line: 1.5, end_line: 2 }],
  ["read_file", { path: ["a.js"], start_line: 1, end_line: 1 }],
  ["read_file", null],
  ["search_code", { text: "x", paths: "a.js", ignore_case: false }],
  ["read_release_notes", "a"],
  ["run_shell", { command: "env" }],
  ["constructor", {}],
  ["__proto__", {}],
])("%s with the input %j is an error, and never throws", (name, input) => {
  const { tools } = project({ "a.js": "x" });
  expect(tools.run(name, input).isError).toBe(true);
});

describe("the module of the tools", () => {
  /** Reads a module and every module that it imports for more than a type. */
  function modules(path: string, found = new Map<string, string>()) {
    if (!found.has(path)) {
      const code = stripComments(readFileSync(path, "utf8"), false);
      found.set(path, code);
      for (const [, name] of code.matchAll(
        /^(?:import|export) (?!type\b)[^;]*?from "(\.[^"]+)"/gms,
      )) {
        modules(join(dirname(path), name!), found);
      }
    }
    return found;
  }
  const found = modules(fileURLToPath(new URL("../src/tools.ts", import.meta.url)));

  // Stryker adds code of its own to the files that it changes.
  const isInstrumented = [...found.values()].some((code) => code.includes("stryNS_"));
  test.skipIf(isInstrumented)("can only read files", () => {
    expect([...found.keys()].map((path) => path.replace(/.*\/src\//, ""))).toEqual([
      "tools.ts",
      "core/schema.ts",
    ]);
    for (const [path, code] of found) {
      const names = [...code.matchAll(/from "([^."][^"]*)"/g)].map(([, name]) => name);
      expect(["node:fs", "node:path"], path).toEqual(expect.arrayContaining(names));
      // No other way to the network, to a program, or to the environment.
      expect(code, path).not.toMatch(
        /\b(?:fetch|process|global|globalThis|require|eval|Function|WebSocket|EventSource|XMLHttpRequest)\b/,
      );
      expect(code, path).not.toMatch(
        /\bimport\s*\(|child_process|\b(?:write|append|rm|unlink)\w*Sync/,
      );
    }
  });

  test("the definitions are objects that both sides can check", () => {
    expect(toolDefinitions.map(({ name }) => name)).toEqual([
      "read_file",
      "search_code",
      "read_release_notes",
    ]);
    for (const { parameters } of toolDefinitions) {
      expect(parameters.additionalProperties).toBe(false);
      expect(parameters.required).toEqual(Object.keys(parameters.properties));
    }
  });
});

test("a text counts as searched only when every file with code was searched", () => {
  const files = { "a.js": "x", "b.js": "y", "package.json": "{}" };
  const tools = createTools({
    root: projectFolder(files),
    files: Object.keys(files),
    releases: [],
  });
  const search = (paths: string[]) =>
    tools.run("search_code", { text: "x", paths, ignore_case: false });
  search(["a.js"]);
  expect(tools.hasSearched("x")).toBe(false);
  search(["b.js"]);
  expect(tools.hasSearched("x")).toBe(true);
  expect(tools.findUnreadable()).toEqual([]);
});

test("a manifest that holds the text must be searched too", () => {
  const files = { "a.js": "", "package.json": '{ "scripts": { "a": "tool --Old" } }' };
  const tools = createTools({
    root: projectFolder(files),
    files: Object.keys(files),
    releases: [],
  });
  const search = (paths: string[]) =>
    tools.run("search_code", { text: "--old", paths, ignore_case: true });
  search(["a.js"]);
  expect(tools.hasSearched("--old")).toBe(false);
  search([]);
  expect(tools.hasSearched("--old")).toBe(true);
});

test.each([
  [40, true],
  [41, false],
])("a file with %i matches counts as searched: %s", (count, expected) => {
  const files = { "a.js": "x\n".repeat(count) };
  const tools = createTools({
    root: projectFolder(files),
    files: Object.keys(files),
    releases: [],
  });
  tools.run("search_code", { text: "x", paths: [], ignore_case: false });
  expect(tools.hasSearched("x")).toBe(expected);
});

test("a match after letters that are longer in lowercase is shown", () => {
  const files = { "a.js": `${"İ".repeat(400)}Parse(${"y".repeat(400)}` };
  const tools = createTools({
    root: projectFolder(files),
    files: Object.keys(files),
    releases: [],
  });
  const { text } = tools.run("search_code", { text: "parse(", paths: [], ignore_case: true });
  expect(text).toContain("Parse(");
});

test("a file with a private key is not searched, and the tools name it", () => {
  const files = { "a.js": "x", "key.js": "-----BEGIN PRIVATE KEY-----" };
  const tools = createTools({
    root: projectFolder(files),
    files: Object.keys(files),
    releases: [],
  });
  tools.run("search_code", { text: "x", paths: [], ignore_case: false });
  expect(tools.hasSearched("x")).toBe(false);
  expect(tools.findUnreadable()).toEqual(["key.js"]);
});
