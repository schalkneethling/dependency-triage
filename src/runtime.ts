import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

// The parts of the Actions runtime this Action needs, written against the documented environment
// variables and workflow commands, so the bundle holds no third-party code.

export type Env = Record<string, string | undefined>;

/** Reads an input of action.yml. GitHub passes `config-path` as `INPUT_CONFIG-PATH`. */
export function getInput(env: Env, name: string): string {
  return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}

/**
 * The page of this attempt of the workflow run, which shows the job summary. The page of the run
 * shows only its last attempt. Empty outside of a run.
 */
export function runUrl(env: Env): string {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = env;
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID && GITHUB_RUN_ATTEMPT
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}`
    : "";
}

/** The page of a pull request in the repository of the run. Empty outside of a run. */
export function pullUrl({ GITHUB_SERVER_URL, GITHUB_REPOSITORY }: Env, number: number): string {
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/pull/${number}`
    : "";
}

/**
 * Prints text that may hold untrusted parts. The runner treats a line as a command when it starts
 * with "::", after any white space, or when it contains "##[" anywhere
 * (https://github.com/actions/runner/blob/main/src/Runner.Common/ActionCommand.cs), so both forms
 * are broken up here. Nothing else in the Action writes to stdout.
 */
export function log(text: string): void {
  const lines = text
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/^(?=[\s\u0085]*::)/, "| ").replaceAll("##[", "## ["));
  console.log(lines.join("\n"));
}

/** Shows an error on the run's page. The text is escaped, so it cannot end the command. */
export function logError(text: string): void {
  command("error", text);
}

/**
 * Tells the runner to show `***` in place of a secret from now on. The runner reads this line and
 * does not show the secret:
 * https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#masking-a-value-in-a-log
 */
export function maskSecret(secret: string): void {
  command("add-mask", secret);
}

function command(name: string, text: string): void {
  const data = text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.log(`::${name}::${data}`);
}

export function setOutputs(env: Env, outputs: Record<string, string>): void {
  for (const [name, value] of Object.entries(outputs)) {
    const delimiter = randomUUID();
    append(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
}

export function writeSummary(env: Env, markdown: string): void {
  append(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

function append(file: string | undefined, text: string): void {
  if (file) {
    appendFileSync(file, text);
  }
}
