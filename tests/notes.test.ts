import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vite-plus/test";
import type { Update } from "../src/core/updates.ts";
import { createGitHub, type GitHubRelease } from "../src/github.ts";
import { gatherReleaseNotes } from "../src/notes.ts";
import { projectFolder } from "./support/project.ts";
import { recordedCase, recordedPull } from "./support/recorded.ts";

const API = "https://api.github.com";
const { pull, commits } = recordedCase("passing-checks");
const recorded = {
  message: commits.at(-1)!.commit.message,
  body: pull.body,
  releases: readFileSync(
    new URL("fixtures/recorded/shared/devalue-releases.json", import.meta.url),
    "utf8",
  ),
};
const update = (name: string, from: string, to: string, more: Partial<Update> = {}): Update => ({
  name,
  from,
  to,
  level: "patch",
  type: "direct:development",
  security: false,
  tier: "B",
  ...more,
});
const devalue = update("devalue", "5.9.0", "5.9.3");
const release = (tag_name: string, body = "- x", draft = false): GitHubRelease => ({
  tag_name,
  name: null,
  body,
  draft,
});
/** The page of an installed package that names a repository. */
const installed = (name: string, repository: unknown) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ repository }),
});

type Input = Parameters<typeof gatherReleaseNotes>[0];
/** Gathers with a fake API, where `answers` has a response for each path. */
async function gather(
  answers: Record<string, () => Response>,
  { files, ...input }: Partial<Input> & { files?: Record<string, string> } = {},
  apiUrl = API,
) {
  const requests: string[] = [];
  const fetch = async (url: string | URL | Request) => {
    const path = new Request(url).url.replace(apiUrl, "");
    requests.push(path);
    return answers[path]?.() ?? new Response("", { status: 404 });
  };
  const github = createGitHub({ apiUrl, repository: "o/r", token: "t", fetch });
  const result = await gatherReleaseNotes({
    github,
    root: projectFolder(files),
    ecosystem: "npm",
    updates: [devalue],
    message: recorded.message,
    body: "",
    ...input,
  });
  const versions = result.releases.map(({ package: name, version }) => `${name}@${version}`);
  return { ...result, versions, requests };
}
const json =
  (value: unknown, headers = {}) =>
  () =>
    Response.json(value, { headers });
const path = (repository: string) => `/repos/${repository}/releases?per_page=100`;
const all = () => new Response(recorded.releases);
const three = ["devalue@5.9.3", "devalue@5.9.2", "devalue@5.9.1"];

test("complete notes in the pull request need no request", async () => {
  const result = await gather({}, { body: recorded.body });
  expect(result).toMatchObject({ versions: three, requests: [], notes: [] });
});

test("shortened notes are read from the releases", async () => {
  const { pull: action, commits: own } = recordedPull("actions-update");
  const listed = [release("v7.0.1"), release("v6.1.0"), release("v6-beta"), release("v5.0.0")];
  const result = await gather(
    { [path("actions/checkout")]: json(listed) },
    {
      ecosystem: "github-actions",
      updates: [update("actions/checkout", "5.0.0", "7.0.1")],
      message: own[0].commit.message,
      body: action.body,
    },
  );
  expect(result).toMatchObject({
    versions: ["actions/checkout@7.0.1", "actions/checkout@6.1.0", "actions/checkout@6-beta"],
    notes: [],
  });
});

describe("the repository", () => {
  const attacked = recorded.body.replace(
    "https://github.com/sveltejs/devalue/blob/main/CHANGELOG.md",
    "https://github.com/attacker/other",
  );

  test("a link in the body to another one is a gap, and is never followed", async () => {
    const files = installed("devalue", {
      type: "git",
      url: "git+https://github.com/Rich-Harris/devalue.git",
    });
    const body = attacked.replaceAll("sveltejs/devalue", "Rich-Harris/devalue");
    const result = await gather({ [path("Rich-Harris/devalue")]: all }, { files, body });
    expect(result).toMatchObject({ versions: three, requests: [path("Rich-Harris/devalue")] });
    expect(result.notes).toEqual([
      "The pull request links to `https://github.com/attacker/other` for the notes of `devalue`, but the repository of the package is `https://github.com/Rich-Harris/devalue`. The notes in the pull request were not used.",
    ]);
  });

  test("notes of a doubtful pull request are not used, also when nothing else can be read", async () => {
    const result = await gather({}, { body: attacked });
    expect(result.versions).toEqual([]);
    expect(result.requests).toEqual([path("sveltejs/devalue")]);
    expect(result.notes[1]).toBe(
      "The releases of `devalue` could not be read from `https://github.com/sveltejs/devalue`: status 404.",
    );
  });

  test("Dependabot's commit message names it when the package is not installed", async () => {
    const result = await gather({ [path("sveltejs/devalue")]: all });
    expect(result).toMatchObject({ versions: three, notes: [] });
  });

  test("the installed package goes before the commit message", async () => {
    const files = installed("devalue", "someone/fork");
    expect((await gather({}, { files })).requests).toEqual([path("someone/fork")]);
  });

  test("an action is its own repository, whatever the commit message says", async () => {
    const result = await gather(
      {},
      {
        ecosystem: "github-actions",
        updates: [update("actions/cache/restore", "1.0.0", "1.0.1")],
        message: "[actions/cache/restore](https://github.com/attacker/other)",
        files: installed("actions/cache/restore", "attacker/other"),
      },
    );
    expect(result.requests).toEqual([path("actions/cache")]);
  });

  test("node_modules says nothing about a package of another ecosystem", async () => {
    const files = installed("devalue", "someone/fork");
    const result = await gather({}, { ecosystem: "pip", files });
    expect(result.requests).toEqual([path("sveltejs/devalue")]);
  });

  test("an installed package that names no repository leaves it to the commit message", async () => {
    const files = { "node_modules/devalue/package.json": "{}" };
    expect((await gather({}, { files })).requests).toEqual([path("sveltejs/devalue")]);
  });

  test("a link in other upper and lower case leads to the same one", async () => {
    const files = installed("devalue", "SvelteJS/Devalue");
    expect(await gather({}, { files, body: recorded.body })).toMatchObject({
      versions: three,
      notes: [],
    });
  });

  test("a link into a repository whose name only starts the same is another one", async () => {
    const body = recorded.body.replace("sveltejs/devalue/blob", "sveltejs/devalue-evil/blob");
    expect((await gather({}, { body })).notes[0]).toContain("devalue-evil");
  });

  test("the name of a package cannot lead out of node_modules", async () => {
    const files = { "x/package.json": JSON.stringify({ repository: "attacker/other" }) };
    const result = await gather({}, { files, updates: [update("../x", "1.0.0", "1.0.1")] });
    expect(result.requests).toEqual([]);
    expect(result.notes).toEqual([
      "The release notes of `../x` were not looked for, because Dependabot's commit message names no repository for it.",
    ]);
  });

  test("a renamed one is followed inside the API only", async () => {
    const moved = (location: string) => () =>
      new Response("", { status: 301, headers: { location } });
    const inside = await gather({
      [path("sveltejs/devalue")]: moved(`${API}/repositories/1/releases?per_page=100`),
      "/repositories/1/releases?per_page=100": all,
    });
    expect(inside.versions).toEqual(three);
    const outside = await gather({ [path("sveltejs/devalue")]: moved("https://evil.example/") });
    expect(outside.requests).toHaveLength(1);
    expect(outside.notes[0]).toContain("Request refused: https://evil.example is outside");
  });

  test("one outside GitHub gives only what the pull request quotes", async () => {
    const swap = (text: string) => text.replaceAll("github.com/sveltejs", "gitlab.com/group/sub");
    const input = { message: swap(recorded.message), body: swap(recorded.body) };
    expect(await gather({}, input)).toMatchObject({ versions: three, requests: [], notes: [] });
    const result = await gather({}, { ...input, body: "" });
    expect(result.requests).toEqual([]);
    expect(result.notes).toEqual([
      "The releases of `devalue` could not be read from `https://gitlab.com/group/sub/devalue`: only releases on github.com are read.",
    ]);
  });

  test("another GitHub server is never asked for a repository on github.com", async () => {
    const result = await gather({}, {}, "https://github.example/api/v3");
    expect(result.requests).toEqual([]);
    expect(result.notes[0]).toContain("this GitHub server does not have the releases");
  });
});

describe("gaps", () => {
  test("a status is named, with what the pull request quotes", async () => {
    const { pull: action, commits: own } = recordedPull("actions-update");
    const result = await gather(
      {},
      {
        ecosystem: "github-actions",
        updates: [update("actions/checkout", "5.0.0", "7.0.1")],
        message: own[0].commit.message,
        body: action.body,
      },
    );
    expect(result.versions[0]).toBe("actions/checkout@7.0.1");
    expect(result.notes).toEqual([
      "The releases of `actions/checkout` could not be read from `https://github.com/actions/checkout`: status 404. Only the notes that the pull request quotes were read, and they are not complete.",
    ]);
  });

  test("no release up to the new version", async () => {
    const result = await gather({ [path("sveltejs/devalue")]: json([release("v6.0.0")]) });
    expect(result.notes).toEqual([
      "No release of `devalue` after `5.9.0` up to `5.9.3` was found in `https://github.com/sveltejs/devalue`.",
    ]);
  });

  test("no release among the ones that were read does not mean that there is none", async () => {
    const other = (number: number) => json([release(`other@${number}.0.0`)], next(number + 1));
    const result = await gather({
      [path("sveltejs/devalue")]: other(1),
      [page(2)]: other(2),
      [page(3)]: other(3),
    });
    expect(result.notes).toEqual([
      "No release of `devalue` after `5.9.0` up to `5.9.3` was found in the newest 3 releases of `https://github.com/sveltejs/devalue`.",
    ]);
  });

  test("no release for the new version itself", async () => {
    const listed = [release("v5.9.3", "- x", true), release("v5.9.2"), release("v5.9.0")];
    const result = await gather({ [path("sveltejs/devalue")]: json(listed) });
    expect(result.versions).toEqual(["devalue@5.9.2"]);
    expect(result.notes).toEqual([
      "The notes of `devalue` can be incomplete, because no release for `5.9.3` was found in `https://github.com/sveltejs/devalue`.",
    ]);
  });

  test("releases without notes", async () => {
    const empty = { ...release("v5.9.2"), body: null };
    const listed = [release("v5.9.3", ""), empty, release("v5.9.1"), release("v5.9.0")];
    const result = await gather({ [path("sveltejs/devalue")]: json(listed) });
    expect(result.versions).toEqual(three);
    expect(result.notes).toEqual(["These releases of `devalue` have no notes: `5.9.3`, `5.9.2`."]);
  });

  test("releases that only link to their notes", async () => {
    const link = "Please refer to [CHANGELOG.md](https://github.com/a/b/c.md) for details.";
    const listed = [release("v5.9.3", ""), release("v5.9.2", link), release("v5.9.1", link)];
    const result = await gather({
      [path("sveltejs/devalue")]: json([...listed, release("v5.9.0")]),
    });
    expect(result.versions).toEqual(three);
    expect(result.notes).toEqual([
      "These releases of `devalue` link to notes on another page, which was not read: `5.9.2`, `5.9.1`.",
      "These releases of `devalue` have no notes: `5.9.3`.",
    ]);
  });

  test("a new version that is a range or a commit", async () => {
    const updates = [update("devalue", "<2", "<3"), update("devalue", "", "")];
    const result = await gather({}, { updates });
    expect(result.requests).toEqual([]);
    expect(result.notes).toEqual([
      "The release notes of `devalue` were not looked for, because `<3` is not one version.",
      "The release notes of `devalue` were not looked for, because `unknown` is not one version.",
    ]);
  });

  test("an unknown old version, with the notes of the new one", async () => {
    const updates = [update("devalue", "", "5.9.3")];
    const note =
      "Only the notes of `devalue` for `5.9.3` were looked for, because the old version is not known.";
    const quoted = await gather({}, { updates, body: recorded.body });
    expect(quoted).toMatchObject({ versions: ["devalue@5.9.3"], requests: [], notes: [note] });
    const listed = await gather({ [path("sveltejs/devalue")]: all }, { updates });
    expect(listed).toMatchObject({ versions: ["devalue@5.9.3"], notes: [note] });
  });

  test("a removed package has no new release", async () => {
    const updates = [update("devalue", "5.9.0", "", { level: "removed" })];
    expect(await gather({}, { updates })).toEqual({
      releases: [],
      sources: new Map(),
      versions: [],
      notes: [],
      requests: [],
    });
  });

  const page = (number: number) => `/repositories/1/releases?page=${number}`;
  const next = (number: number) => ({ link: `<${API}${page(number)}>; rel="next"` });

  test("only the first pages are read, and the rest is a gap", async () => {
    const result = await gather({
      [path("sveltejs/devalue")]: json([release("v5.9.3")], next(2)),
      [page(2)]: json([release("v5.9.2")], next(3)),
      [page(3)]: json([release("v5.9.1")], next(4)),
    });
    expect(result.versions).toEqual(three);
    expect(result.requests).toHaveLength(3);
    expect(result.notes).toEqual([
      "The notes of `devalue` can be incomplete, because only the newest 3 releases of `https://github.com/sveltejs/devalue` were read.",
    ]);
  });

  test("reading goes past a late fix for the old line", async () => {
    const result = await gather(
      {
        [path("sveltejs/devalue")]: json([release("v7.0.0"), release("v5.4.21")], next(2)),
        [page(2)]: json(
          ["v6.1.0", "v6.0.0", "v5.4.0"].map((tag) => release(tag)),
          next(3),
        ),
      },
      { updates: [update("devalue", "5.4.21", "7.0.0")] },
    );
    expect(result.versions).toEqual(["devalue@7.0.0", "devalue@6.1.0", "devalue@6.0.0"]);
    expect(result.notes).toEqual([]);
  });

  test("releases with the name of another package", async () => {
    const listed = [release("core@5.9.3"), release("core@5.9.0")];
    const result = await gather({ [path("sveltejs/devalue")]: json(listed) });
    expect(result.versions).toEqual(["devalue@5.9.3"]);
    expect(result.notes).toEqual([
      "Some notes of `devalue` can be those of another package, because these releases of `https://github.com/sveltejs/devalue` do not name it: `core@5.9.3`.",
    ]);
  });

  test("reading stops at the old version", async () => {
    const result = await gather({
      [path("sveltejs/devalue")]: json([release("v5.9.3")], next(2)),
      [page(2)]: json([release("v5.9.0")], next(3)),
    });
    expect(result.requests).toHaveLength(2);
    expect(result.notes).toEqual([]);
  });
});

test("each package of a group gets its own part of the pull request", async () => {
  const { pull: group, commits: own } = recordedPull("grouped-update");
  const result = await gather(
    {},
    {
      updates: [
        update("@tauri-apps/api", "2.12.4", "2.12.5"),
        update("@tauri-apps/cli", "2.12.4", "2.12.6"),
      ],
      message: own[0].commit.message,
      body: group.body,
    },
  );
  expect(result).toMatchObject({ requests: [], notes: [] });
  expect(result.versions).toEqual([
    "@tauri-apps/api@2.12.5",
    "@tauri-apps/cli@2.12.6",
    "@tauri-apps/cli@2.12.5",
  ]);
  expect(result.releases[1]!.items[0]!.text).toContain("Serve the built-in development server");
});

test("packages of one repository share its requests", async () => {
  const message =
    "[a](https://github.com/o/mono) and [b](https://github.com/o/mono/tree/HEAD/b) and [c](https://github.com/o/c)";
  const updates = [
    update("a", "1.0.0", "1.1.0"),
    update("b", "2.0.0", "2.1.0"),
    update("c", "3.0.0", "3.1.0"),
  ];
  const mono = ["a@1.1.0", "b@2.1.0", "a@1.0.0", "b@2.0.0"].map((tag) => release(tag));
  const result = await gather(
    {
      // The old version of `a` is on the first page, and that of `b` on the second.
      [path("o/mono")]: json(mono.slice(0, 3), { link: `<${API}/more>; rel="next"` }),
      "/more": json(mono.slice(3)),
      [path("o/c")]: json([release("v3.1.0"), release("v3.0.0")]),
    },
    { message, updates },
  );
  expect(result.requests).toEqual([path("o/mono"), "/more", path("o/c")]);
  expect(result.versions).toEqual(["a@1.1.0", "b@2.1.0", "c@3.1.0"]);
  expect(result.notes).toEqual([]);
});

test("a request that fails again and again is a gap, not the end of the review", async () => {
  vi.useFakeTimers();
  try {
    const down = () => new Response("", { status: 503 });
    let isDone = false;
    const pending = gather({ [path("sveltejs/devalue")]: down }).finally(() => (isDone = true));
    while (!isDone) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect((await pending).notes[0]).toContain("status 503");
  } finally {
    vi.useRealTimers();
  }
});
