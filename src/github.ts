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
  commit: { message: string };
}

export interface Comment {
  id: number;
  user: Account | null;
  body?: string;
}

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
      url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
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
    comments: (number: number) => getAll(`/issues/${number}/comments`, (page: Comment[]) => page),
    // These three need the permission `pull-requests: write`.
    createComment: (number: number, body: string) =>
      http.write("POST", `${base}/issues/${number}/comments`, headers, { body }),
    updateComment: (id: number, body: string) => change("PATCH", id, body),
    deleteComment: (id: number) => change("DELETE", id),
  };
}

/** JSON.parse puts a part of the text in its message, and errors are printed. */
function parse<T>(text: string): T {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("GitHub's answer is not valid JSON");
  }
}
