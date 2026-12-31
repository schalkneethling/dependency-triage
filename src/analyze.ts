import { renderReview } from "./comment.ts";
import type { defaultConfig } from "./config.ts";
import { type Check, readiness } from "./core/checks.ts";
import { gatherFacts, gatherLogs } from "./facts.ts";
import type { GitHub, PullRequest } from "./github.ts";
import { investigate } from "./investigate.ts";
import type { TextProvider } from "./providers/text/types.ts";
import type { TriageProvider } from "./providers/triage/types.ts";
import { type Env, getInput, pullUrl, runUrl } from "./runtime.ts";
import { triage as triageNotes } from "./triage.ts";

/** Writes the report on one pull request. It reads from GitHub, asks the models, and posts nothing. */
export async function analyze({
  github,
  pull,
  checks,
  modelReviews,
  config,
  root,
  provider,
  textProvider,
  env,
  fetch,
}: {
  github: GitHub;
  pull: PullRequest;
  checks: Check[] | null;
  /** How many earlier reviews of the pull request used a model. */
  modelReviews: number;
  config: typeof defaultConfig;
  root: string;
  provider: TriageProvider;
  textProvider: TextProvider;
  env: Env;
  fetch: typeof globalThis.fetch;
}) {
  const [facts, logs] = await Promise.all([
    gatherFacts(github, pull, root),
    gatherLogs(github, checks ?? []),
  ]);
  const readKey = () => getInput(env, provider.keyInput);
  const triage = await triageNotes({ facts, provider, readKey, fetch, config, modelReviews });
  const investigation = await investigate({
    facts,
    triage,
    logs,
    root,
    provider: textProvider,
    env,
    fetch,
    config,
    checks: checks ?? [],
    // Without them, the review does not say what a check runs.
    readRuns: () => github.workflowRuns(pull.head.sha).catch(() => []),
  });
  const result = readiness(checks);
  return {
    readiness: result.value,
    ...renderReview({
      commit: pull.head.sha,
      now: new Date(),
      checks,
      readiness: result,
      facts,
      logs,
      triage,
      investigation,
      runUrl: runUrl(env),
      pullUrl: pullUrl(env, pull.number),
    }),
    /** The models that answered. A key that does not work must not use up the limit. */
    engines: [...(triage.isUsed ? [triage.model] : []), ...investigation.models],
    tokens: { ...(triage.isUsed && { [triage.model]: triage.tokens }), ...investigation.tokens },
  };
}
