import { subq } from "./triage/subq.ts";
import type { TriageProvider } from "./triage/types.ts";

/** The adapters that the input `triage-provider` can choose. */
export const triageProviders: TriageProvider[] = [subq];
