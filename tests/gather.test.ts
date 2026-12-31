import { describe, expect, test } from "vite-plus/test";
import { recordedCase, recordedProject, recordedPull } from "./support/recorded.ts";
import { REPO, Reply, runAction } from "./support/run.ts";

const passing = recordedCase("passing-checks");
const SHA = passing.pull.head.sha;
const project = recordedProject();

/** Reviews the recorded pull request #1457, or one with other parts, in a checkout with `files`. */
async function review({
  files,
  pull,
  commits = passing.commits,
  diff = passing.diff,
  extra,
}: {
  files: Record<string, string>;
  pull?: object;
  commits?: unknown;
  diff?: string;
  extra?: Record<string, unknown>;
}) {
  const result = await runAction({
    event: "workflow_dispatch",
    inputs: { "pull-request": "1457" },
    files,
    routes: {
      "/pulls/1457": { ...passing.pull, ...pull },
      [`/commits/${SHA}/check-runs?per_page=100`]: { check_runs: passing.checkRuns },
      [`/commits/${SHA}/status?per_page=100`]: { statuses: passing.statuses },
      "/issues/1457/comments?per_page=100": [],
      "/pulls/1457/commits?per_page=100": commits,
      "/pulls/1457 as a diff": new Reply({ raw: diff }),
      ...extra,
    },
  });
  expect(result.exitCode).toBe(0);
  expect(result.writes).toHaveLength(1);
  const comment = result.writes[0]!.body;
  const full = result.summary;
  const gaps = full.split("### Could not verify\n\n")[1]?.split("\n\n---\n")[0];
  return { ...result, comment, full, gaps };
}

test("the evidence of a routine update has its use and its limits", async () => {
  const { comment, full } = await review({ files: project });
  expect(comment).not.toContain("release notes for");
  expect(full).toContain("11 release notes for `5.9.3`, `5.9.2`, `5.9.1`.");
  expect(full).toContain(
    "Imported in 1 file: `scripts/generate-standard-site-records.ts`. Imported names: `parse`.",
  );
  expect(full).toContain("Bin names were unavailable for `devalue`");
});

test("a removable workaround is listed with its file and line, without a model", async () => {
  const marker = "\n// WORKAROUND(devalue): keeps -0 | remove-when: >=5.9.1\n";
  const files = { ...project, "src/zero.ts": marker };
  const { full, requests } = await review({ files });
  expect(full).toContain(
    "### Workarounds that can be cleaned up\n\n- `src/zero.ts:2`, for `devalue`: keeps -0. The new version meets its condition, `>=5.9.1`, so remove it and run the tests.",
  );
  // Only paths of the GitHub API are left after its host is cut off.
  expect(requests.filter((request) => !/^(?:POST )?\/repos\//.test(request))).toEqual([]);
});

test("a workaround with a condition in words is not called removable", async () => {
  const marker = "// WORKAROUND(devalue): x | remove-when: when upstream ships the fix";
  const { full } = await review({ files: { ...project, "a.ts": marker } });
  expect(full).toContain("they need your judgment:\n\n- `a.ts:1`, for `devalue`: x.");
  expect(full).not.toContain("so remove it");
});

test("a link to another repository in the body is a gap, and is never followed", async () => {
  const link = "https://github.com/sveltejs/devalue/blob/main/CHANGELOG.md";
  const body = passing.pull.body.replace(link, "https://github.com/attacker/other");
  const { gaps, requests } = await review({ files: project, pull: { body } });
  expect(gaps).toContain("The pull request links to `https://github.com/attacker/other`");
  expect(requests).toContain("/repos/sveltejs/devalue/releases?per_page=100");
  expect(requests.join("\n")).not.toContain("attacker");
});

test("everyone sees that a person has added a commit", async () => {
  const person = { commit: { message: "x" }, author: { login: "octocat", type: "User" } };
  const { comment } = await review({ files: project, commits: [...passing.commits, person] });
  expect(comment.split("<details>")[0]).toContain("contains commits not authored by Dependabot");
});

test.each([
  ["an empty workspace", {}],
  ["a package.json without dependencies", { "package.json": "{}" }],
])("%s does not make a package look unused", async (_case, files) => {
  const { full, gaps } = await review({ files });
  expect(gaps).toContain("Where the project uses `devalue` is not known");
  expect(full).not.toContain("No import");
});

describe("an action whose notes Dependabot shortened", () => {
  const { pull, commits, diff } = recordedPull("actions-update");
  const files = {
    ".github/workflows/ci.yml": "      - uses: actions/checkout@v5\n",
    ".github/workflows/other.yml": "      - uses: actions/cache@v5\n",
  };
  const action = {
    files,
    commits,
    diff,
    pull: { body: pull.body, head: { ...passing.pull.head, ref: pull.head.ref } },
  };
  const route = "/repos/actions/checkout/releases?per_page=100";

  test("its releases are read, and the workflow that uses it is named", async () => {
    const releases = [
      { tag_name: "v7.0.1", name: null, draft: false, body: "* a\r\n* b @octocat" },
      { tag_name: "v5.0.0", name: null, draft: false, body: "* c" },
    ];
    const { comment, full, gaps } = await review({ ...action, extra: { [route]: releases } });
    // This one has a prompt for another agent, because it is a new major version.
    expect(comment).toContain(`\nThe pull request: https://github.com/${REPO}/pull/1457\n`);
    expect(full).toContain(
      "- `actions/checkout`: 2 release notes for `7.0.1`. Used in 1 workflow file: `.github/workflows/ci.yml`.",
    );
    expect(gaps).toBeUndefined();
  });

  test("a 404 is named", async () => {
    const { gaps, requests } = await review(action);
    expect(requests).toContain(route);
    expect(gaps).toContain(
      "The releases of `actions/checkout` could not be read from `https://github.com/actions/checkout`: status 404.",
    );
  });
});
