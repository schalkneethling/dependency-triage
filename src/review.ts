import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComment } from "./comment.ts";
import { loadConfig } from "./config.ts";
import { checksDigest, readiness } from "./core/checks.ts";
import { codeSpan } from "./core/text.ts";
import { gatherFacts, gatherLogs } from "./facts.ts";
import { findPullRequest, readChecks, readTrigger, type SkipReason } from "./gate.ts";
import { type Comment, createGitHub } from "./github.ts";
import { withRetries } from "./http.ts";
import {
  deleteOlderReports,
  isAlreadyReviewed,
  markOutdated,
  reportBody,
  writeReport,
} from "./post.ts";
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
    if (trigger.kind === "commit" && trigger.isStart) {
      if (await markOutdated(github, number, head.sha)) {
        summary.push("The comment is marked as outdated.");
      }
      return skip("checks-pending");
    }

    const root = resolve(env.GITHUB_WORKSPACE ?? "");
    const { config, errors, warnings } = loadConfig(resolve(root, getInput(env, "config-path")));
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
    const cleanUp = async (comments: Comment[] | Promise<Comment[]>) => {
      try {
        await deleteOlderReports(github, await comments);
      } catch (error) {
        fail("An older comment could not be deleted", messageOf(error));
      }
    };
    const key = { headSha: head.sha, checksDigest: checksDigest(checks) };
    const listed = await github.comments(number);
    if (isAlreadyReviewed(listed, key)) {
      await cleanUp(listed);
      return skip("already-reviewed");
    }

    // The gate has passed. Code that reads a key or requests a token belongs below this line.
    const [facts, logs] = await Promise.all([
      gatherFacts(github, pull, root),
      gatherLogs(github, checks ?? []),
    ]);
    const result = readiness(checks);
    const report = renderComment({ checks, readiness: result, facts, logs });

    // A push, a merge, a new check result, or another run can have happened since this run started,
    // so this looks again right before every request that writes the report. The commits and the
    // diff were read by number, so after a push they can also belong to a newer commit.
    const writeIfCurrent = async (): Promise<SkipReason | null> => {
      const [again, comments] = await Promise.all([
        readChecks(github, head.sha, config.requiredChecks),
        github.comments(number),
      ]);
      // Read last, because the others can have waited for a rate limit.
      const latest = await github.pullRequest(number);
      if (latest.head.sha !== head.sha) {
        return "head-moved";
      }
      if (latest.state !== "open") {
        return "not-open";
      }
      if (checks !== null && again.checks === null) {
        throw again.error;
      }
      if (checksDigest(again.checks) !== key.checksDigest) {
        return "checks-changed";
      }
      if (isAlreadyReviewed(comments, key)) {
        return "already-reviewed";
      }
      await writeReport(github, number, comments, (modelReviews) =>
        reportBody({ ...key, readiness: result.value, modelReviews }, report),
      );
      return null;
    };
    let reason: SkipReason | null = null;
    let problem = "";
    try {
      reason = await withRetries(writeIfCurrent);
    } catch (error) {
      problem = messageOf(error);
    }
    if (reason) {
      if (reason === "already-reviewed") {
        await cleanUp(github.comments(number));
      }
      return skip(reason);
    }
    outputs.readiness = result.value;
    outputs.reviewed = "true";
    summary.push(report);
    if (problem) {
      return fail("The comment could not be written", problem);
    }
    await cleanUp(github.comments(number));
    // The report quotes other people's text, so it is never printed to stdout, where the runner
    // looks for commands.
    status = `Reviewed pull request #${number} at commit ${head.sha.slice(0, 7)}: ${result.value}. The report is in the pull request's comment and in the job summary.`;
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
  "head-moved": "a new commit arrived while the review ran, and it starts its own review",
  "checks-changed":
    "a check got another result while the review ran, and that result starts its own review",
  "already-reviewed": "this commit was already reviewed with the same check results",
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
