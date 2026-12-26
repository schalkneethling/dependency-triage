import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderComment } from "./comment.ts";
import { type defaultConfig, loadConfig } from "./config.ts";
import { checksDigest, readiness } from "./core/checks.ts";
import { codeSpan } from "./core/text.ts";
import { gatherFacts, gatherLogs } from "./facts.ts";
import {
  findPullRequest,
  isStillRunning,
  openPullRequests,
  readChecks,
  readTrigger,
  type SkipReason,
} from "./gate.ts";
import { type Comment, createGitHub, type GitHub, type PullRequest } from "./github.ts";
import { withRetries } from "./http.ts";
import {
  countModelReviews,
  deleteOlderReports,
  isAlreadyReviewed,
  markOutdated,
  recordModelReviews,
  reportBody,
  writeReport,
} from "./post.ts";
import { investigationLimits } from "./investigate.ts";
import { textProviders, triageProviders } from "./providers/index.ts";
import type { TextProvider } from "./providers/text/types.ts";
import type { TriageProvider } from "./providers/triage/types.ts";
import { type Env, getInput, log, logError, setOutputs, writeSummary } from "./runtime.ts";
import { triage as triageNotes } from "./triage.ts";

/** Runs the Action once and returns its exit code. The outputs are set on every path. */
export async function review({
  env,
  fetch,
  providers = triageProviders,
}: {
  env: Env;
  fetch: typeof globalThis.fetch;
  providers?: typeof triageProviders;
}): Promise<number> {
  const outputs = { readiness: "", reviewed: "false", "skipped-reason": "" };
  let summary = ["## Dependency triage"];
  let exitCode = 0;
  let status = "";

  const skip = (reason: SkipReason) => {
    const text = `Not reviewed: ${skipText[reason]} (\`${reason}\`).`;
    summary.push(text);
    return text;
  };
  const fail = (label: string, message: string) => {
    exitCode = 1;
    logError(`${label}: ${message}`);
    summary.push(`${label}: ${codeSpan(message)}`);
  };
  const flushSummary = () => {
    try {
      writeSummary(env, `${summary.join("\n\n")}\n`);
      summary = [];
      return true;
    } catch (error) {
      fail("The job summary could not be written", messageOf(error));
      return false;
    }
  };
  /** Reads the configuration from the checkout, which is the default branch. */
  const readCheckout = () => {
    const root = resolve(env.GITHUB_WORKSPACE ?? "");
    const { config, errors, warnings } = loadConfig(resolve(root, getInput(env, "config-path")));
    for (const error of errors) {
      fail("Configuration error", error);
    }
    for (const warning of warnings) {
      summary.push(`Configuration warning: ${codeSpan(warning)}`);
    }
    return { config, root };
  };

  /** Finds the adapter that an input names, and fails the run when there is none. */
  const choose = <P extends { id: string }>(input: string, known: P[]): P | undefined => {
    const chosen = known.find(({ id }) => id === getInput(env, input));
    if (!chosen) {
      const ids = known.map(({ id }) => id).join(", ");
      fail("Configuration error", `${input} must be one of these: ${ids}`);
    }
    return chosen;
  };

  const run = async () => {
    const provider = choose("triage-provider", providers);
    const textProvider = choose("text-provider", textProviders);
    if (!provider || !textProvider) {
      return;
    }
    const trigger = readTrigger(
      env.GITHUB_EVENT_NAME ?? "",
      JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")),
      getInput(env, "pull-request"),
    );
    const stop = (reason: SkipReason) => {
      outputs["skipped-reason"] = reason;
      status = skip(reason);
    };
    if (!trigger) {
      return stop("unsupported-event");
    }

    const github = createGitHub({
      apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
      repository: env.GITHUB_REPOSITORY ?? "",
      token: getInput(env, "github-token"),
      fetch,
    });
    if (trigger.kind === "sweep") {
      return sweep(github, { provider, textProvider });
    }

    const found = await findPullRequest(github, trigger);
    if ("skip" in found) {
      return stop(found.skip);
    }
    const { number, head } = found.pull;
    summary.push(`Pull request #${number} at commit \`${head.sha.slice(0, 7)}\`.`);
    if (trigger.kind === "commit" && trigger.isStart) {
      if (await markOutdated(github, number, head.sha)) {
        summary.push("The comment is marked as outdated.");
      }
      return stop("checks-pending");
    }

    const isManual = trigger.kind === "manual";
    const finished = trigger.kind === "commit" ? trigger.finished : undefined;
    const checkout = { ...readCheckout(), provider, textProvider };
    const result = await reviewPull(github, found.pull, { ...checkout, isManual, finished });
    if ("skip" in result) {
      return stop(result.skip);
    }
    outputs.readiness = result.readiness;
    summary.push(result.report);
    if (await finish(github, number, result)) {
      status = `Reviewed pull request #${number} at commit ${head.sha.slice(0, 7)}: ${result.readiness}. The report is in the pull request's comment and in the job summary.`;
    }
  };

  /** Reviews every open pull request of Dependabot. A problem with one does not stop the others. */
  const sweep = async (
    github: GitHub,
    adapters: { provider: TriageProvider; textProvider: TextProvider },
  ) => {
    const pulls = await openPullRequests(github);
    const text = `Open pull requests by Dependabot: ${pulls.length}.`;
    summary.push(text);
    log(text);
    const checkout = { ...readCheckout(), ...adapters };
    for (const { number } of pulls) {
      summary.push(`### Pull request #${number}`);
      try {
        // The list can be minutes old when earlier reviews took long, so the gate reads it again.
        const found = await findPullRequest(github, { kind: "manual", number });
        const result =
          "skip" in found
            ? found
            : await reviewPull(github, found.pull, { ...checkout, isManual: false });
        if ("skip" in result) {
          log(`Pull request #${number}: ${skip(result.skip)}`);
          continue;
        }
        // A job summary has a size limit, so it holds only a report that is nowhere else.
        summary.push(
          result.problem ? result.report : "The report is in the pull request's comment.",
        );
        if (await finish(github, number, result)) {
          log(`Reviewed pull request #${number}: ${result.readiness}.`);
        }
      } catch (error) {
        fail(`Pull request #${number} could not be reviewed`, messageOf(error));
      }
      // Written after each one, because a job that reaches its time limit loses what is not.
      flushSummary();
    }
  };

  /** Reports a comment that could not be written, or deletes the older ones. */
  const finish = async (github: GitHub, number: number, { problem }: { problem: string }) => {
    outputs.reviewed = "true";
    if (problem) {
      fail("The comment could not be written", problem);
      return false;
    }
    await cleanUp(github, github.comments(number));
    return true;
  };
  const cleanUp = async (github: GitHub, comments: Comment[] | Promise<Comment[]>) => {
    try {
      await deleteOlderReports(github, await comments);
    } catch (error) {
      fail("An older comment could not be deleted", messageOf(error));
    }
  };

  /** Reviews one pull request that passed the gate, unless its state says that there is no need. */
  const reviewPull = async (
    github: GitHub,
    pull: PullRequest,
    {
      config,
      root,
      provider,
      textProvider,
      isManual,
      finished,
    }: {
      config: typeof defaultConfig;
      root: string;
      provider: TriageProvider;
      textProvider: TextProvider;
      isManual: boolean;
      finished?: number;
    },
  ): Promise<{ skip: SkipReason } | { readiness: string; report: string; problem: string }> => {
    const { number, head } = pull;
    const { checks, error } = await readChecks(github, head.sha, config.requiredChecks);
    if (checks === null) {
      // An event starts a review only when every check has finished, and nothing shows that here.
      if (!isManual) {
        throw new Error(`the checks could not be read: ${messageOf(error)}`);
      }
      summary.push(`The checks could not be read: ${codeSpan(messageOf(error))}`);
    }
    if (!isManual && checks?.some((check) => check.bucket === "pending")) {
      return { skip: "checks-pending" };
    }
    const key = { headSha: head.sha, checksDigest: checksDigest(checks) };
    const listed = await github.comments(number);
    if (isAlreadyReviewed(listed, key)) {
      await cleanUp(github, listed);
      return { skip: "already-reviewed" };
    }

    if (!isManual && (await isStillRunning(github, head.sha, finished))) {
      return { skip: "checks-pending" };
    }

    // The gate has passed. Code that reads a key or requests a token belongs below this line.
    const [facts, logs] = await Promise.all([
      gatherFacts(github, pull, root),
      gatherLogs(github, checks ?? []),
    ]);
    const triage = await triageNotes({
      facts,
      provider,
      readKey: () => getInput(env, provider.keyInput),
      fetch,
      config,
      modelReviews: countModelReviews(listed),
    });
    triage.limits.push(...investigationLimits(triage, textProvider, env));
    // A key that does not work must not use up the limit.
    const engines = triage.isUsed ? [triage.model] : [];
    const result = readiness(checks);
    const report = renderComment({ checks, readiness: result, facts, logs, triage });

    // A push, a merge, a new check result, or another run can have happened since this run started,
    // so this looks again right before every request that writes the report. The commits and the
    // diff were read by number, so after a push they can also belong to a newer commit.
    let isWriting = false;
    const writeIfCurrent = async (): Promise<SkipReason | null> => {
      isWriting = false;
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
      isWriting = true;
      await writeReport(github, number, comments, (modelReviews) =>
        reportBody(
          {
            ...key,
            readiness: result.value,
            engines,
            tokens: triage.tokens,
            modelReviews: modelReviews + engines.length,
          },
          report,
        ),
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
    if (reason === "already-reviewed") {
      await cleanUp(github, github.comments(number));
    }
    // A report that was written has the count, and when GitHub refused it, it would refuse this too.
    if (triage.isUsed && !isWriting) {
      try {
        await recordModelReviews(github, number, countModelReviews(listed) + 1);
      } catch (error) {
        fail("The use of a model could not be counted", messageOf(error));
      }
    }
    if (reason) {
      return { skip: reason };
    }
    return { readiness: result.value, report, problem };
  };

  try {
    await run();
  } catch (error) {
    fail("The run failed", messageOf(error));
  }
  // The report quotes other people's text, so it is never printed to stdout, where the runner looks
  // for commands.
  if (flushSummary() && status) {
    log(status);
  }
  setOutputs(env, outputs);
  return exitCode;
}

const skipText: Record<SkipReason, string> = {
  "unsupported-event": "this event does not start a review",
  "not-reviewable": "no Dependabot pull request from this repository matches the event",
  "not-open": "the pull request is closed",
  "stale-event": "the pull request has a newer commit than the one that this run is for",
  "checks-pending": "at least one check or workflow run has not finished",
  "head-moved": "a new commit arrived while the review ran, and it starts its own review",
  "checks-changed":
    "a check got another result while the review ran, and that result starts its own review",
  "already-reviewed": "this commit was already reviewed with the same check results",
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
