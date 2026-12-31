import type { CheckRun, CommitStatus, WorkflowRun } from "./core/checks.ts";
import { createHttpClient, HttpError } from "./http.ts";

export interface Account {
  login: string;
  type: string;
}

/** The fields read from a pull request in the REST API. `user` and `head.repo` can be deleted. */
export interface PullRequest {
  number: number;
  state: string;
  user: Account | null;
  body: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}

export interface Commit {
  author: Account | null;
  commit: { message: string; verification?: { verified: boolean } };
}

export interface Comment {
  id: number;
  html_url: string;
  user: Account | null;
  body?: string;
}

/** The fields read from a release. `name` and `body` can be empty. */
export interface GitHubRelease {
  tag_name: string;
  name: string | null;
  draft: boolean;
  body: string | null;
}

// Some repositories have thousands of releases, and the newest ones come first.
const MAX_RELEASE_PAGES = 3;

// The hosts that https://api.github.com/meta lists for the logs of GitHub Actions.
const LOG_HOST = /^productionresultssa\d+\.blob\.core\.windows\.net$/;

export type GitHub = ReturnType<typeof createGitHub>;

export function createGitHub({
  apiUrl,
  repository,
  token,
  fetch,
}: {
  apiUrl: string;
  repository: string;
  token: string;
  fetch: typeof globalThis.fetch;
}) {
  // A token that cannot be sent as a header would otherwise show up in fetch's error message.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("The github-token input is empty or holds a character that no token has.");
  }
  const http = createHttpClient({ allowed: apiUrl, fetch });
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "dependency-triage",
  };
  const base = `${apiUrl}/repos/${repository}`;

  async function getJson<T>(url: string) {
    const response = await http.get(url, headers);
    return { data: parse<T>(response.body), link: response.headers.get("link") ?? "" };
  }

  /** Changes a comment, and returns false when it does not exist anymore. */
  async function change(method: "PATCH" | "DELETE", id: number, body?: string) {
    try {
      await http.write(method, `${base}/issues/comments/${id}`, headers, body && { body });
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return false;
      }
      throw error;
    }
  }

  /** Follows the `next` link as GitHub gives it, because it names the repository by its ID. */
  async function getAll<Page, Item>(path: string, items: (page: Page) => Item[]) {
    const all: Item[] = [];
    let url: string | undefined = `${base}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (url) {
      const { data, link }: { data: Page; link: string } = await getJson<Page>(url);
      all.push(...items(data));
      url = nextPage(link);
    }
    return all;
  }

  return {
    repository,
    async pullRequest(number: number) {
      return (await getJson<PullRequest>(`${base}/pulls/${number}`)).data;
    },
    commits: (number: number) => getAll(`/pulls/${number}/commits`, (page: Commit[]) => page),
    /** The unified diff, or null when it has more files or lines than GitHub sends. */
    async diff(number: number): Promise<string | null> {
      try {
        const accept = "application/vnd.github.diff";
        return (await http.get(`${base}/pulls/${number}`, { ...headers, accept })).body;
      } catch (error) {
        if (error instanceof HttpError && error.status === 406) {
          return null;
        }
        throw error;
      }
    },
    openPullRequests: () => getAll("/pulls?state=open", (page: PullRequest[]) => page),
    pullRequestsForCommit: (sha: string) =>
      getAll(`/commits/${sha}/pulls`, (page: PullRequest[]) => page),
    checkRuns: (sha: string) =>
      getAll(`/commits/${sha}/check-runs`, (page: { check_runs: CheckRun[] }) => page.check_runs),
    workflowRuns: (sha: string) =>
      getAll(
        `/actions/runs?head_sha=${sha}`,
        (page: { workflow_runs: WorkflowRun[] }) => page.workflow_runs,
      ),
    // The combined `state` beside this list is ignored: it is "pending" for a commit that has no
    // statuses at all.
    statuses: (sha: string) =>
      getAll(`/commits/${sha}/status`, (page: { statuses: CommitStatus[] }) => page.statuses),
    /** The log of a job, or the end of a very long one. It needs the permission `actions: read`. */
    jobLog: (id: number) =>
      http.download(`${base}/actions/jobs/${id}/logs`, headers, (host) => LOG_HOST.test(host)),
    /**
     * The newest releases of a public repository on github.com, until `isEnough`. `isCut` is true
     * when there are more and they were not enough. This needs no permission.
     */
    async releases(name: string, isEnough: (releases: GitHubRelease[]) => boolean) {
      if (new URL(apiUrl).host !== "api.github.com") {
        throw new Error("this GitHub server does not have the releases of github.com");
      }
      const releases: GitHubRelease[] = [];
      let url: string | undefined = `${apiUrl}/repos/${name}/releases?per_page=100`;
      for (let page = 0; url && page < MAX_RELEASE_PAGES; page++) {
        const { data, link }: { data: GitHubRelease[]; link: string } = await getJson(url);
        releases.push(...data.filter(({ draft }) => !draft));
        url = isEnough(releases) ? undefined : nextPage(link);
      }
      return { releases, isCut: url !== undefined };
    },
    /** The folders inside a folder of a public repository on github.com. This needs no permission. */
    async folders(source: string, path: string): Promise<string[]> {
      const prefix = "https://github.com/";
      if (new URL(apiUrl).host !== "api.github.com" || !source.startsWith(prefix)) {
        return [];
      }
      const { data } = await getJson<{ name: string; type: string }[]>(
        `${apiUrl}/repos/${source.slice(prefix.length)}/contents/${path}`,
      );
      return data.filter(({ type }) => type === "dir").map(({ name }) => name);
    },
    comments: (number: number) => getAll(`/issues/${number}/comments`, (page: Comment[]) => page),
    // These three need the permission `pull-requests: write`.
    createComment: (number: number, body: string) =>
      http.write("POST", `${base}/issues/${number}/comments`, headers, { body }),
    updateComment: (id: number, body: string) => change("PATCH", id, body),
    deleteComment: (id: number) => change("DELETE", id),
  };
}

const nextPage = (link: string) => /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];

/** JSON.parse puts a part of the text in its message, and errors are printed. */
function parse<T>(text: string): T {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("GitHub's answer is not valid JSON");
  }
}
