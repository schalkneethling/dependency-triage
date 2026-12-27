import { type Env, getInput } from "../runtime.ts";
import { anthropic } from "./text/anthropic.ts";
import type { Role, TextProvider } from "./text/types.ts";
import { subq } from "./triage/subq.ts";
import type { TriageProvider } from "./triage/types.ts";

/** The adapters that the input `triage-provider` can choose. */
export const triageProviders: TriageProvider[] = [subq];

/** The adapters that the input `text-provider` can choose. */
export const textProviders: TextProvider[] = [anthropic];

/** The model for each role. The inputs `text-model` and `text-model-escalated` go first. */
export const chooseModels = ({ models }: TextProvider, env: Env): Record<Role, string> => ({
  standard: getInput(env, "text-model") || models.standard,
  escalated: getInput(env, "text-model-escalated") || models.escalated,
});
