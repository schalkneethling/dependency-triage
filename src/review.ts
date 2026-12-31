import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { analyze } from "./analyze.ts";
import { type defaultConfig, loadConfig } from "./config.ts";
import { checksDigest } from "./core/checks.ts";
import { codeSpan } from "./core/text.ts";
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
  deleteNotices,
  deleteOlderReports,
  isAlreadyReviewed,
  markOutdated,
  recordModelReviews,
  reportBody,
  writeNotice,
  writeReport,
} from "./post.ts";
import { textProviders, triageProviders } from "./providers/index.ts";
import type { TextProvider } from "./providers/text/types.ts";
import type { TriageProvider } from "./providers/triage/types.ts";
import { type Env, getInput, log, logError, setOutputs, writeSummary } from "./runtime.ts";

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

    const isManual = trigger.kind === "manual";
    const found = await findPullRequest(github, trigger);
    if ("skip" in found) {
      stop(found.skip);
      // Nothing is written on a pull request that is not from Dependabot.
      if (isManual && found.skip === "not-open") {
        await reply(github, trigger.number, found.skip);
      }
      return;
    }
    const { number, head } = found.pull;
    summary.push(`Pull request #${number} at commit \`${head.sha.slice(0, 7)}\`.`);
    if (trigger.kind === "commit" && trigger.isStart) {
      if (await markOutdated(github, number, head.sha)) {
        summary.push("The comment is marked as outdated.");
      }
      return stop("checks-pending");
    }

    const finished = trigger.kind === "commit" ? trigger.finished : undefined;
    const checkout = { ...readCheckout(), provider, textProvider };
    const result = await reviewPull(github, found.pull, { ...checkout, isManual, finished });
    if ("skip" in result) {
      stop(result.skip);
      if (isManual && !result.isAnswered) {
        await reply(github, number, result.skip);
      }
      return;
    }
    outputs.readiness = result.readiness;
    summary.push(result.full);
    if (await finish(github, number, result)) {
      status = `Reviewed pull request #${number} at commit ${head.sha.slice(0, 7)}: ${result.readiness}. The pull request's comment has the result, and the job summary has the full report.`;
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
    let size = 0;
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
        const isFitting = size + Buffer.byteLength(result.full) <= MAX_SUMMARY;
        if (isFitting) {
          size += Buffer.byteLength(result.full);
        }
        summary.push(
          isFitting
            ? result.full
            : "The full report does not fit into this job summary. To see it, delete the comment with the report on the pull request, and start a review of this pull request alone. The count for `maxModelReviews` then starts again at zero.",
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

  /** Answers a person who asked for a review that did not run. */
  const reply = async (github: GitHub, number: number, reason: SkipReason) => {
    try {
      await writeNotice(github, number, reason);
    } catch (error) {
      fail("The reply could not be written", messageOf(error));
    }
  };

  /** Reports a comment that could not be written, or deletes the older ones. */
  const finish = async (github: GitHub, number: number, { problem }: { problem: string }) => {
    outputs.reviewed = "true";
    if (problem) {
      fail("The comment could not be written", problem);
      return false;
    }
    await cleanUp(github, github.comments(number), { isAnswered: true });
    return true;
  };
  const cleanUp = async (
    github: GitHub,
    comments: Comment[] | Promise<Comment[]>,
    { isAnswered = false } = {},
  ) => {
    try {
      const listed = await comments;
      await deleteOlderReports(github, listed);
      // A new report answers the request that an earlier notice is about.
      if (isAnswered) {
        await deleteNotices(github, listed);
      }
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
  ): Promise<
    | { skip: SkipReason; isAnswered?: boolean }
    | { readiness: string; full: string; problem: string }
  > => {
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
    const { comment, full, readiness, engines, tokens } = await analyze({
      github,
      pull,
      checks,
      modelReviews: countModelReviews(listed),
      config,
      root,
      provider,
      textProvider,
      env,
      fetch,
    });
    const isModelUsed = engines.length > 0;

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
            readiness,
            engines,
            tokens,
            modelReviews: modelReviews + Number(isModelUsed),
          },
          comment,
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
    // The report appeared while this run worked: another run wrote it, or this one did and GitHub
    // answered with an error. Either way it is new, so it answers a request.
    const isAnswered = reason === "already-reviewed";
    if (isAnswered) {
      await cleanUp(github, github.comments(number), { isAnswered });
    }
    // A report that was written has the count, and when GitHub refused it, it would refuse this too.
    if (isModelUsed && !isWriting) {
      try {
        await recordModelReviews(github, number, countModelReviews(listed) + 1);
      } catch (error) {
        fail("The use of a model could not be counted", messageOf(error));
      }
    }
    if (reason) {
      return { skip: reason, isAnswered };
    }
    return { readiness, full, problem };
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

// GitHub drops the whole summary of a step that is larger than 1 MiB. The rest is for the short texts:
// https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#step-isolation-and-limits
const MAX_SUMMARY = 900_000;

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
