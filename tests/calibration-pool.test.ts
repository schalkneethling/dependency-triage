import { expect, test } from "vite-plus/test";
import { collectPool, type Pull } from "../calibration/pool.ts";
import { createGitHub } from "../src/github.ts";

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

test("the releases of a repository that is not public are never read", async () => {
  const { items, failures, requests } = await collect([pull("me/app", "2026-01-01T00:00:00Z")], {
    "/repos/o/lib": () => Response.json({ private: true }),
    "/repos/o/lib/releases": () => Response.json(releases),
  });
  expect(items).toEqual([]);
  expect(requests).toEqual(["/repos/o/lib"]);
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
