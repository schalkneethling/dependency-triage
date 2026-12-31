import { resolve } from "node:path";
import { analyze } from "../src/analyze.ts";
import { loadConfig } from "../src/config.ts";
import { readChecks } from "../src/gate.ts";
import { createGitHub } from "../src/github.ts";
import { textProviders, triageProviders } from "../src/providers/index.ts";
import type { Env } from "../src/runtime.ts";

// Prints the comment for a pull request, and writes nothing to GitHub:
//
//   GITHUB_TOKEN="$(gh auth token)" pnpm preview <owner/repo> <number> <checkout>
//
// The checkout is a clone of that repository on its default branch. SubQ is asked, which costs what
// a review costs. Claude is not, also where its sign-in would work, as in a job of GitHub Actions.

const USAGE = "Usage: pnpm preview <owner/repo> <pull request number> <checkout>";

export async function preview({
  args,
  env,
  fetch,
}: {
  args: string[];
  env: Env;
  fetch: typeof globalThis.fetch;
}): Promise<string> {
  const [repository = "", number = "", checkout = ""] = args;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[1-9]\d*$/.test(number) || !checkout) {
    throw new Error(USAGE);
  }
  if (!env.GITHUB_TOKEN) {
    throw new Error("GITHUB_TOKEN is empty, and the preview needs it to read the pull request");
  }
  const github = createGitHub({
    apiUrl: "https://api.github.com",
    repository,
    token: env.GITHUB_TOKEN,
    fetch,
  });
  const root = resolve(checkout);
  const { config, errors } = loadConfig(resolve(root, ".github/dependency-triage.json"));
  if (errors.length > 0) {
    throw new Error(`Configuration error: ${errors.join("; ")}`);
  }
  const pull = await github.pullRequest(Number(number));
  const { checks } = await readChecks(github, pull.head.sha, config.requiredChecks);
  const { comment, full } = await analyze({
    github,
    pull,
    checks,
    modelReviews: 0,
    config,
    root,
    provider: triageProviders[0]!,
    textProvider: {
      ...textProviders[0]!,
      findProblem: () => "the preview does not ask Claude",
    },
    env: { ...env, "INPUT_SUBQ-API-KEY": env.SUBQ_API_KEY },
    fetch,
  });
  return `${comment}\n\n# Full report, for the job summary\n\n${full}`;
}

if (import.meta.main) {
  try {
    console.log(await preview({ args: process.argv.slice(2), env: process.env, fetch }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
