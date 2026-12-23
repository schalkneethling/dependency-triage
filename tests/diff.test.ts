import { expect, test } from "vite-plus/test";
import { applyHunks, parseDiff } from "../src/core/diff.ts";

const diff = `diff --git a/a.txt b/a.txt
index 1..2 100644
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@ packages:
 one
--- two
+++ three
 four
@@ -9 +9 @@
-x
+y
\\ No newline at end of file
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-z
diff --git a/image.png b/image.png
Binary files a/image.png and b/image.png differ
`;

test("files, hunk headings, and lines are read, and a changed line is not taken for a header", () => {
  expect(parseDiff(diff)).toEqual([
    {
      path: "a.txt",
      hunks: [
        { start: 1, heading: "packages:", lines: [" one", "--- two", "+++ three", " four"] },
        { start: 9, heading: "", lines: ["-x", "+y"] },
      ],
    },
    { path: "gone.txt", hunks: [{ start: 1, heading: "", lines: ["-z"] }] },
    { path: "image.png", hunks: [] },
  ]);
});

test("an empty diff has no files", () => {
  expect(parseDiff("")).toEqual([]);
});

// Git ends an unquoted path that has a space with a tab, and quotes a path with special characters.
test.each([
  ["a/a space/package.json\t", "b/a space/package.json\t", "a space/package.json"],
  [
    String.raw`"a/caf\303\251/package.json"`,
    String.raw`"b/caf\303\251/package.json"`,
    "café/package.json",
  ],
  [String.raw`"a/q\"t\\\t.json"`, String.raw`"b/q\"t\\\t.json"`, 'q"t\\\t.json'],
  [String.raw`"a/caf\303\251/package.json"`, "/dev/null", "café/package.json"],
  ["/dev/null", "b/a space/package.json\t", "a space/package.json"],
])("the path in %s and %s", (from, to, path) => {
  expect(parseDiff(`--- ${from}\n+++ ${to}\n@@ -1 +1 @@\n-1\n+2\n`)).toEqual([
    { path, hunks: [{ start: 1, heading: "", lines: ["-1", "+2"] }] },
  ]);
});

test.each([
  ["a/bun.lockb and b/bun.lockb", "bun.lockb"],
  ["a/a space/bun.lockb and b/a space/bun.lockb", "a space/bun.lockb"],
  [String.raw`"a/caf\303\251/bun.lockb" and "b/caf\303\251/bun.lockb"`, "café/bun.lockb"],
  ["a/bun.lockb and /dev/null", "bun.lockb"],
  ["/dev/null and b/bun.lockb", "bun.lockb"],
  ["a/foo and bar/bun.lockb and b/foo and bar/bun.lockb", "foo and bar/bun.lockb"],
  ["a/foo and b/bun.lockb and b/foo and b/bun.lockb", "foo and b/bun.lockb"],
  ["a/foo and b/bun.lockb and /dev/null", "foo and b/bun.lockb"],
  ["/dev/null and b/foo and b/bun.lockb", "foo and b/bun.lockb"],
  ["a/old.lockb and b/bun.lockb", "bun.lockb"],
])("a binary file has a path and no hunks: %s", (paths, path) => {
  expect(parseDiff(`Binary files ${paths} differ\n`)).toEqual([{ path, hunks: [] }]);
});

test("hunks are applied where their old lines are", () => {
  const hunks = [
    { start: 1, heading: "", lines: [" a", "-b", "+B", "+B2"] },
    { start: 4, heading: "", lines: [" d", "-b"] },
  ];
  expect(applyHunks("a\nb\nc\nd\nb\n", hunks)).toBe("a\nB\nB2\nc\nd\n");
  expect(applyHunks("new\na\nb\nc\nd\nb\n", hunks)).toBe("new\na\nB\nB2\nc\nd\n");
  expect(applyHunks("a", [])).toBe("a");
  // The lines are gone, are at several other places, are in the wrong order, or name no place.
  expect(applyHunks("a\nb\nc\n", hunks)).toBeUndefined();
  expect(applyHunks("new\na\nb\na\nb\nd\nb\n", hunks)).toBeUndefined();
  expect(applyHunks("d\nb\na\nb\n", hunks)).toBeUndefined();
  expect(applyHunks("a\n", [{ start: 0, heading: "", lines: ["+b"] }])).toBeUndefined();
});
