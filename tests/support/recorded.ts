import { readFileSync } from "node:fs";

const root = new URL("../fixtures/recorded/", import.meta.url);

interface RollupEntry {
  __typename: "CheckRun" | "StatusContext";
  name?: string;
  status?: string;
  conclusion?: string;
  context?: string;
  state?: string;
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

/** One recorded case, converted from the GitHub CLI's shape to the REST API's. */
export function recordedCase(name: keyof typeof folders) {
  const view = JSON.parse(readFileSync(new URL(`${folders[name]}/pr-view.json`, root), "utf8"));
  const rollup: RollupEntry[] = view.statusCheckRollup;
  const repo = { full_name: "schalkneethling/schalkneethling.com" };
  return {
    pull: {
      number: view.number as number,
      state: (view.state as string).toLowerCase(),
      user: { login: "dependabot[bot]", type: "Bot" }, // the CLI writes "app/dependabot"
      head: { sha: view.commits.at(-1).oid as string, repo },
      base: { repo },
    },
    checkRuns: rollup
      .filter((entry) => entry.__typename === "CheckRun")
      .map((entry) => ({
        name: entry.name!,
        status: entry.status!.toLowerCase(),
        conclusion: entry.conclusion ? entry.conclusion.toLowerCase() : null,
        check_suite: null,
      })),
    statuses: rollup
      .filter((entry) => entry.__typename === "StatusContext")
      .map((entry) => ({ context: entry.context!, state: entry.state!.toLowerCase() })),
  };
}
