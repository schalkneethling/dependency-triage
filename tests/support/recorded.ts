import { readFileSync } from "node:fs";

const root = new URL("../fixtures/recorded/", import.meta.url);

interface RollupEntry {
  __typename: "CheckRun" | "StatusContext";
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  context?: string;
  state?: string;
  targetUrl?: string;
}

interface RecordedCommit {
  messageHeadline: string;
  messageBody: string;
}

// The folder that holds pr-view.json for each recorded case. failing-checks and unreadable-logs
// use the shared recording unchanged.
const folders = {
  "failing-checks": "shared",
  "unreadable-logs": "shared",
  "passing-checks": "passing-checks",
  "pending-checks": "pending-checks",
  "no-checks": "no-checks",
  "multiple-prs/1458": "multiple-prs/pr-1458",
  "multiple-prs/1459": "multiple-prs/pr-1459",
};

/** A pull request recorded through the REST API: its fields, its commits, and its diff. */
export function recordedPull(folder: "grouped-update" | "actions-update" | "indirect-update") {
  const read = (file: string) => readFileSync(new URL(`${folder}/${file}`, root), "utf8");
  return {
    pull: JSON.parse(read("pull.json")),
    commits: JSON.parse(read("commits.json")),
    diff: read("pr.diff"),
  };
}

/** The files of the project that the recorded cases belong to, as far as they use devalue. */
export const recordedProject = () => {
  const read = (file: string) => readFileSync(new URL(`project/${file}.fixture`, root), "utf8");
  return {
    "package.json": read("package.json"),
    "scripts/generate-standard-site-records.ts": read("generate-standard-site-records.ts"),
  };
};

/** One recorded case, converted from the GitHub CLI's shape to the REST API's. */
export function recordedCase(name: keyof typeof folders) {
  const view = JSON.parse(readFileSync(new URL(`${folders[name]}/pr-view.json`, root), "utf8"));
  const rollup: RollupEntry[] = view.statusCheckRollup;
  const repo = { full_name: "schalkneethling/schalkneethling.com" };
  return {
    pull: {
      number: view.number as number,
      state: (view.state as string).toLowerCase(),
      body: view.body as string,
      user: { login: "dependabot[bot]", type: "Bot" }, // the CLI writes "app/dependabot"
      head: { ref: view.headRefName as string, sha: view.commits.at(-1).oid as string, repo },
      base: { repo },
    },
    commits: (view.commits as RecordedCommit[]).map((commit) => ({
      commit: { message: `${commit.messageHeadline}\n\n${commit.messageBody}` },
      author: { login: "dependabot[bot]", type: "Bot" },
    })),
    diff: readFileSync(
      new URL(`${name.startsWith("multiple") ? folders[name] : "shared"}/pr.diff`, root),
      "utf8",
    ),
    checkRuns: rollup
      .filter((entry) => entry.__typename === "CheckRun")
      .map((entry) => ({
        name: entry.name!,
        status: entry.status!.toLowerCase(),
        conclusion: entry.conclusion ? entry.conclusion.toLowerCase() : null,
        check_suite: null,
        // The CLI gives only this address. For a job of GitHub Actions, html_url is the same.
        html_url: entry.detailsUrl || null,
        details_url: entry.detailsUrl || null,
      })),
    statuses: rollup
      .filter((entry) => entry.__typename === "StatusContext")
      .map((entry) => ({
        context: entry.context!,
        state: entry.state!.toLowerCase(),
        target_url: entry.targetUrl || null,
      })),
  };
}

/**
 * The log of one failed job of #1457, as the REST API sends it. The CLI puts the job's name and
 * step before each line, and writes the escape character of a color as `^[`.
 */
export function recordedLog(jobId: number): string {
  for (const run of ["39234213489", "39234213510"]) {
    const { jobs } = JSON.parse(readFileSync(new URL(`shared/run-${run}.json`, root), "utf8"));
    const job = jobs.find(({ databaseId }: { databaseId: number }) => databaseId === jobId);
    if (job) {
      return readFileSync(new URL(`shared/run-${run}-log-failed.txt`, root), "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`${job.name}\t`))
        .map((line) => line.split("\t").slice(2).join("\t").replaceAll("^[[", "\u001b["))
        .join("\n");
    }
  }
  throw new Error(`no recorded log for job ${jobId}`);
}
