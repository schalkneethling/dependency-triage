import { expect, test } from "vite-plus/test";
import { collectPool, type Pull, readPulls } from "../calibration/pool.ts";
import { createGitHub } from "../src/github.ts";
import { projectFolder } from "./support/project.ts";

const pull = (project: string, createdAt: string, body = "", home = "o/lib"): Pull => ({
  title: "Bump lib from 1.0.0 to 1.0.1",
  body,
  url: `https://github.com/${project}/pull/1`,
  createdAt,
  headRefName: "dependabot/npm_and_yarn/lib-1.0.1",
  repository: { nameWithOwner: project },
  commits: {
    nodes: [
      {
        commit: {
          message: `Bump lib from 1.0.0 to 1.0.1

Bumps [lib](https://github.com/${home}) from 1.0.0 to 1.0.1.

---
updated-dependencies:
- dependency-name: lib
  dependency-version: 1.0.1
  dependency-type: direct:production
  update-type: version-update:semver-patch
...`,
        },
      },
    ],
  },
});
const quoted = `<details>
<summary>Release notes</summary>
<p><em>Sourced from <a href="https://github.com/o/lib/releases">lib's releases</a>.</em></p>
<blockquote>
<h2>v1.0.1</h2>
<ul>
<li>Fix a crash</li>
</ul>
</blockquote>
</details>
`;
const releases = [{ tag_name: "v1.0.1", name: null, draft: false, body: "- Fix a crash" }];

/** Collects with a fake API, where `answers` has a response for each path. */
async function collect(
  pulls: Pull[],
  answers: Record<string, () => Response | Promise<Response>> = {},
) {
  const requests: string[] = [];
  const fetch = async (url: string | URL | Request) => {
    const path = new URL(new Request(url).url).pathname;
    requests.push(path);
    return answers[path]?.() ?? new Response("", { status: 404 });
  };
  const apiUrl = "https://api.github.com";
  const github = createGitHub({ apiUrl, repository: "", token: "t", fetch });
  const isPublic = async (name: string) => {
    const response = await fetch(`${apiUrl}/repos/${name}`);
    return response.ok && /"private":false/.test(await response.text());
  };
  return { ...(await collectPool({ pulls, github, isPublic })), requests };
}
const visible = () => Response.json({ private: false });

test("the first pull request with a note supplies the project, also when it waits longer", async () => {
  const slow = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return Response.json(releases);
  };
  const { items } = await collect(
    [pull("me/later", "2026-02-01T00:00:00Z", quoted), pull("me/earlier", "2026-01-01T00:00:00Z")],
    { "/repos/o/lib": visible, "/repos/o/lib/releases": slow },
  );
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    text: expect.stringContaining("Fix a crash"),
    home: "https://github.com/o/lib",
    repository: "me/earlier",
    pull: "https://github.com/me/earlier/pull/1",
  });
});

test("the notes of a repository that is not public are left out, also when it changed during the read", async () => {
  let isPrivate = false;
  const { items, failures } = await collect([pull("me/app", "2026-01-01T00:00:00Z")], {
    "/repos/o/lib": () => Response.json({ private: isPrivate }),
    "/repos/o/lib/releases": () => {
      isPrivate = true;
      return Response.json(releases);
    },
  });
  expect(items).toEqual([]);
  expect([...failures]).toEqual([["o/lib", "it is not a public repository"]]);
});

test("a repository whose releases cannot be read is named once", async () => {
  const { items, failures, requests } = await collect(
    [
      pull("me/a", "2026-01-01T00:00:00Z"),
      pull("me/b", "2026-01-02T00:00:00Z"),
      pull("me/c", "2026-01-03T00:00:00Z", "", "o/other"),
    ],
    {
      "/repos/o/lib": visible,
      "/repos/o/other": visible,
      "/repos/o/other/releases": () => Response.json(releases),
    },
  );
  expect(items.map(({ home }) => home)).toEqual(["https://github.com/o/other"]);
  expect([...failures]).toEqual([
    ["o/lib", "api.github.com answered 404 for /repos/o/lib/releases"],
  ]);
  expect(requests.filter((path) => path === "/repos/o/lib/releases")).toHaveLength(1);
});

test("notes that the Action cannot find are named, and are not a failure", async () => {
  const { items, failures, gaps } = await collect(
    [pull("me/a", "2026-01-01T00:00:00Z"), pull("me/b", "2026-01-02T00:00:00Z")],
    {
      "/repos/o/lib": visible,
      "/repos/o/lib/releases": () => Response.json([{ ...releases[0], tag_name: "v0.9.0" }]),
    },
  );
  expect(items).toEqual([]);
  expect(failures.size).toBe(0);
  expect(gaps).toEqual([
    "No release of `lib` after `1.0.0` up to `1.0.1` was found in `https://github.com/o/lib`.",
  ]);
});

test("the pull requests come from every page in the folder", () => {
  const page = (project: string) =>
    JSON.stringify([
      { data: { search: { nodes: [pull(project, "2026-01-01T00:00:00Z")] } } },
      { data: { search: { nodes: [pull(project, "2026-01-02T00:00:00Z")] } } },
    ]);
  const folder = projectFolder({ "a.json": page("me/a"), "b.json": page("me/b"), "c.txt": "x" });
  expect(readPulls(folder).map(({ repository }) => repository.nameWithOwner)).toEqual([
    "me/a",
    "me/a",
    "me/b",
    "me/b",
  ]);
});

test("a folder without pages, a missing folder, and a file are errors", () => {
  const folder = projectFolder({ "sub/a.json": "[]" });
  expect(() => readPulls(folder)).toThrow("has no pull requests");
  expect(() => readPulls(`${folder}/missing`)).toThrow("ENOENT");
  expect(() => readPulls(`${folder}/sub/a.json`)).toThrow("ENOTDIR");
  expect(() => readPulls(`${folder}/sub`)).toThrow("has no pull requests");
});
