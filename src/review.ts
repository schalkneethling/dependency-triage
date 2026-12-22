import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComment } from "./comment.ts";
import { loadConfig } from "./config.ts";
import { readiness } from "./core/checks.ts";
import { codeSpan } from "./core/text.ts";
import { gatherFacts, gatherLogs } from "./facts.ts";
import {
  findPullRequest,
  isAlreadyReviewed,
  readChecks,
  readTrigger,
  type SkipReason,
} from "./gate.ts";
import { createGitHub } from "./github.ts";
import { type Env, getInput, log, logError, setOutputs, writeSummary } from "./runtime.ts";

/** Runs the Action once and returns its exit code. The outputs are set on every path. */
export async function review({
  env,
  fetch,
}: {
  env: Env;
  fetch: typeof globalThis.fetch;
}): Promise<number> {
  const outputs = { readiness: "", reviewed: "false", "skipped-reason": "" };
  const summary = ["## Dependency triage"];
  let exitCode = 0;
  let status = "";

  const skip = (reason: SkipReason) => {
    outputs["skipped-reason"] = reason;
    const text = `Not reviewed: ${skipText[reason]} (\`${reason}\`).`;
    summary.push(text);
    status = text;
  };
  const fail = (label: string, message: string) => {
    exitCode = 1;
    logError(`${label}: ${message}`);
    summary.push(`${label}: ${codeSpan(message)}`);
  };

  const run = async () => {
    const trigger = readTrigger(
      env.GITHUB_EVENT_NAME ?? "",
      JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")),
      getInput(env, "pull-request"),
    );
    if (!trigger) {
      return skip("unsupported-event");
    }

    const github = createGitHub({
      apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
      repository: env.GITHUB_REPOSITORY ?? "",
      token: getInput(env, "github-token"),
      fetch,
    });
    const found = await findPullRequest(github, trigger);
    if ("skip" in found) {
      return skip(found.skip);
    }
    const { pull } = found;
    const { number, head } = pull;
    summary.push(`Pull request #${number} at commit \`${head.sha.slice(0, 7)}\`.`);

    const { config, errors, warnings } = loadConfig(
      resolve(env.GITHUB_WORKSPACE ?? "", getInput(env, "config-path")),
    );
    for (const error of errors) {
      fail("Configuration error", error);
    }
    for (const warning of warnings) {
      summary.push(`Configuration warning: ${codeSpan(warning)}`);
    }

    const { checks, error } = await readChecks(github, head.sha, config.requiredChecks);
    if (checks === null) {
      // An event starts a review only when every check has finished, and nothing shows that here.
      if (trigger.kind !== "manual") {
        throw new Error(`the checks could not be read: ${messageOf(error)}`);
      }
      summary.push(`The checks could not be read: ${codeSpan(messageOf(error))}`);
    }
    if (trigger.kind !== "manual" && checks?.some((check) => check.bucket === "pending")) {
      return skip("checks-pending");
    }
    if (isAlreadyReviewed(await github.comments(number), head.sha, checks)) {
      return skip("already-reviewed");
    }

    // The gate has passed. Code that reads a key or requests a token belongs below this line.
    const [facts, logs] = await Promise.all([
      gatherFacts(github, pull),
      gatherLogs(github, checks ?? []),
    ]);
    // The commits and the diff are read by number, so they can belong to a newer commit than the
    // checks. That commit starts its own review.
    if ((await github.pullRequest(number)).head.sha !== head.sha) {
      return skip("stale-event");
    }
    const result = readiness(checks);
    outputs.readiness = result.value;
    outputs.reviewed = "true";
    summary.push(renderComment({ checks, readiness: result, facts, logs }));
    // The report quotes other people's text, so it goes to the job summary and not to stdout, where
    // the runner looks for commands.
    status = `Reviewed pull request #${number} at commit ${head.sha.slice(0, 7)}: ${result.value}. The report is in the job summary.`;
  };

  try {
    await run();
  } catch (error) {
    fail("The run failed", messageOf(error));
  }
  try {
    writeSummary(env, summary.join("\n\n"));
    if (status) {
      log(status);
    }
  } catch (error) {
    fail("The job summary could not be written", messageOf(error));
  }
  setOutputs(env, outputs);
  return exitCode;
}

const skipText: Record<SkipReason, string> = {
  "unsupported-event": "this event does not start a review",
  "not-reviewable": "no Dependabot pull request from this repository matches the event",
  "not-open": "the pull request is closed",
  "stale-event": "the pull request has a newer commit than the one that this run is for",
  "checks-pending": "at least one check has not finished",
  "already-reviewed": "this commit was already reviewed with the same check results",
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
