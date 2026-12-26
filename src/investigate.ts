import type { TextProvider } from "./providers/text/types.ts";
import type { Env } from "./runtime.ts";
import type { Triage } from "./triage.ts";

/**
 * Says why no text model looks at the release notes that need a closer look, as whole sentences for
 * the "Could not verify" section. Issue #15 adds the investigation itself.
 */
export function investigationLimits(
  { items, total, isAllowed }: Triage,
  { findProblem }: TextProvider,
  env: Env,
): string[] {
  const isSettled = items.length === total && items.every(({ result }) => result === "routine");
  const problem = isAllowed && !isSettled ? findProblem(env) : "";
  return problem
    ? [`No release note was compared with the code of the project, because ${problem}.`]
    : [];
}
