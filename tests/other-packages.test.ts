import { describe, expect, test } from "vite-plus/test";
import { parseDiff } from "../src/core/diff.ts";
import { scopesOf } from "../src/core/release-notes.ts";
import { createGitHub } from "../src/github.ts";
import { markOtherPackages } from "../src/other-packages.ts";
import { projectFolder } from "./support/project.ts";

const REPO = "https://github.com/aws/sdk";
const LOCKFILE = [
  "lockfileVersion: '9.0'",
  "packages:",
  "  '@aws/client-s3@1.0.0':",
  "    engines: {node: '>=20'}",
  "  '@aws/client-iam@1.0.0':",
  "  '@client/parser@7.0.0': {}",
  "",
].join("\n");
const DIFF = [
  "--- a/pnpm-lock.yaml",
  "+++ b/pnpm-lock.yaml",
  "@@ -2,2 +2,2 @@ packages:",
  "-  '@aws/client-old@1.0.0':",
  "+  '@aws/client-new@1.0.0':",
  "",
].join("\n");
const link = (name: string, path: string) => `Bumps [${name}](${REPO}${path}) from 1 to 2.`;
const NAMES = ["ec2", "iam", "kms", "new", "old", "parser", "s3"];
const FOLDERS = [...NAMES.map((name) => `client-${name}`), "core", "lib-a", "lib-base", "types"];

/** Returns the names that each release note of `@aws/client-s3` got, and the requests. */
async function mark(
  texts: string[],
  {
    message = link("@aws/client-s3", "/tree/HEAD/clients/client-s3"),
    source = REPO,
    diff = DIFF,
    files = { "pnpm-lock.yaml": LOCKFILE } as Record<string, string>,
    apiUrl = "https://api.github.com",
    status = 200,
    versions = ["2.0.0"],
    more = [] as string[],
  } = {},
) {
  const requests: string[] = [];
  const github = createGitHub({
    apiUrl,
    repository: "o/r",
    token: "t",
    fetch: async (input) => {
      requests.push(new Request(input).url);
      const entries = [
        ...FOLDERS.map((name) => ({ name, type: "dir" })),
        { name: "client-readme", type: "file" },
      ];
      return Response.json(entries, { status });
    },
  });
  const releases = await markOtherPackages({
    github,
    root: projectFolder(files),
    files: parseDiff(diff),
    message,
    sources: new Map(["@aws/client-s3", ...more].map((name) => [name, source])),
    releases: ["@aws/client-s3", ...more].flatMap((name) =>
      versions.map((version) => ({
        package: name,
        version,
        isElsewhere: false,
        items: texts.map((text) => ({ id: text, heading: "", text })),
      })),
    ),
  });
  const marks = releases.flatMap(({ items }) => items.map(({ otherPackages }) => otherPackages));
  return { marks, requests };
}

describe("a release note", () => {
  test.each([
    ["names a package that is not installed", "**client-ec2:**  Adds a type.", ["client-ec2"]],
    ["names it with its npm scope", "**@aws/client-ec2**: Adds a type.", ["client-ec2"]],
    ["is a commit title", "feat(client-ec2): add a type", ["client-ec2"]],
    ["comes from the pull request", "client-ec2: Adds a type.", ["client-ec2"]],
    ["names two of them", "**client-ec2, client-kms:** x", ["client-ec2", "client-kms"]],
    ["names the updated package too", "**client-ec2, client-s3:** x", undefined],
    ["names the updated package", "**client-s3:** x", undefined],
    ["names an installed package", "**client-iam:** x", undefined],
    ["names an installed package by its folder", "**client-parser:** x", undefined],
    ["names a package that the update brings in", "**client-new:** x", undefined],
    ["names a package that the update removes", "**client-old:** x", undefined],
    ["names a topic", "**client-side:** x", undefined],
    ["names a file next to the packages", "**client-readme:** x", undefined],
    ["names a package and a topic", "**client-ec2, client-side:** x", undefined],
    // Such a folder can be private, and its code a part of the package that is updated.
    ["names a package of another family", "**core:** x", undefined],
    ["starts with the type of a commit", "types: `parse()` returns `unknown`", undefined],
    ["says that the change is breaking", "feat(client-ec2)!: x", undefined],
    [
      "names more in a list",
      "**client-ec2:** x\n- **client-kms:** y\n- z",
      ["client-ec2", "client-kms"],
    ],
    ["names the updated package in a list", "**client-ec2:** x\n- **client-s3:** y", undefined],
    ["names an installed one above a list", "**client-ec2:** x\n- **client-iam:**\n- y", undefined],
    ["names it above a list", "**client-ec2:**\n- x", ["client-ec2"]],
    [
      "mentions the updated package",
      "**client-ec2:** x\n- Deprecates `@aws/client-s3`.",
      undefined,
    ],
    ["names a topic in a list", "**client-ec2:** x\n* css: y", undefined],
    ["names a package only in a list", "Changes:\n- **client-ec2:** y", undefined],
    ["names a package later", "Fixes client-ec2: x", undefined],
    ["names nothing", "Adds a type.", undefined],
  ])("that %s", async (_case, text, expected) => {
    // The first one makes sure that the folders are listed.
    expect((await mark(["**client-kms:** x", text])).marks).toEqual([["client-kms"], expected]);
  });
});

test("the folders are listed once for all releases, and only when a note names something", async () => {
  const { marks, requests } = await mark(["**client-ec2:** x"], { versions: ["2.0.0", "1.1.0"] });
  expect(marks).toEqual([["client-ec2"], ["client-ec2"]]);
  expect(requests).toEqual(["https://api.github.com/repos/aws/sdk/contents/clients"]);
  expect((await mark(["Adds a type.", "**client-iam:** x"])).requests).toEqual([]);
});

test.each<[string, Parameters<typeof mark>[1], number]>([
  ["the folders cannot be read", { status: 404 }, 1],
  ["GitHub is another server", { apiUrl: "https://ghe.example.com/api/v3" }, 0],
  ["the repository is not on GitHub", { source: "https://gitlab.com/aws/sdk" }, 0],
  ["the link leads to another repository", { source: "https://github.com/aws/other" }, 0],
  ["Dependabot links to no folder", { message: link("@aws/client-s3", "") }, 0],
  ["the package is at the root", { message: link("@aws/client-s3", "/tree/HEAD/client-s3") }, 0],
  ["a path leaves its folder", { message: link("@aws/client-s3", "/tree/HEAD/a/../../b/c") }, 0],
  ["no pnpm lockfile changes", { diff: "" }, 0],
  ["the folder has no family", { message: link("@aws/client-s3", "/tree/HEAD/clients/s3") }, 0],
  ["the lockfile cannot be read", { files: {} }, 0],
  [
    "the lockfile has version 5",
    {
      files: {
        "pnpm-lock.yaml":
          "lockfileVersion: 5.4\npatchedDependencies:\n  left-pad@1.3.0:\n    hash: x\npackages:\n  /@aws/client-ec2/1.0.0:\n",
      },
    },
    0,
  ],
])("nothing is marked when %s", async (_case, options, count) => {
  const { marks, requests } = await mark(["**client-ec2:** x"], options);
  expect(marks).toEqual([undefined]);
  expect(requests).toHaveLength(count);
});

test("packages in different folders of a repository are listed apart", async () => {
  const message = [
    link("@aws/client-s3", "/tree/HEAD/clients/client-s3"),
    link("@aws/core", "/tree/HEAD/packages/lib-base/"),
  ].join("\n");
  const texts = ["**client-ec2:** x", "**lib-a:** x", "**lib-base:** x"];
  const { marks, requests } = await mark(texts, { message, more: ["@aws/core"] });
  expect(requests).toEqual([
    "https://api.github.com/repos/aws/sdk/contents/clients",
    "https://api.github.com/repos/aws/sdk/contents/packages",
  ]);
  // The folder of a package can have another name than the package, and counts for every release.
  expect(marks).toEqual([["client-ec2"], undefined, undefined, undefined, ["lib-a"], undefined]);
});

test("a package that the same pull request updates is known by its folder", async () => {
  const message = [
    link("@aws/client-s3", "/tree/HEAD/clients/client-s3"),
    link("@aws/keys", "/tree/HEAD/clients/client-kms"),
  ].join("\n");
  const { marks } = await mark(["**client-kms:** x"], { message, more: ["@aws/keys"] });
  expect(marks).toEqual([undefined, undefined]);
});

test("the updated package is known by its name, also when no lockfile has it", async () => {
  const files = { "pnpm-lock.yaml": "packages:\n  'x@1.0.0':\n" };
  const { marks } = await mark(["**client-s3:** x", "**client-ec2:** x"], { files });
  expect(marks).toEqual([undefined, ["client-ec2"]]);
});

test("a long text without a scope is read quickly", () => {
  const start = performance.now();
  for (const text of ["a, ".repeat(50_000), "a".repeat(100_000), "**" + "a/".repeat(50_000)]) {
    expect(scopesOf(text)).toEqual([]);
  }
  expect(performance.now() - start).toBeLessThan(500);
});
