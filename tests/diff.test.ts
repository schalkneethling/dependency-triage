import { expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";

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
        { heading: "packages:", lines: [" one", "--- two", "+++ three", " four"] },
        { heading: "", lines: ["-x", "+y"] },
      ],
    },
    { path: "gone.txt", hunks: [{ heading: "", lines: ["-z"] }] },
  ]);
});

test("an empty diff has no files", () => {
  expect(parseDiff("")).toEqual([]);
});
