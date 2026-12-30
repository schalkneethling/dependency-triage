import type { Finding } from "./findings.ts";
import type { TriagedItem } from "./triage.ts";

// What the answers of both models about a release note mean together. A "yes" of either model counts,
// so a text that directs one of them cannot hide a change.

export const isBreaking = (item: TriagedItem, finding?: Finding) =>
  item.breaking === "yes" ||
  finding?.kind === "breaking" ||
  (item.breaking === "uncertain" && finding?.impact !== "not-affected");

export const isSecurity = (item: TriagedItem, finding?: Finding) =>
  item.security === "yes" || finding?.kind === "security";

const IMPORTANT = new Set<Finding["kind"] | undefined>(["deprecation", "data-collection"]);
export const isImportant = (item: TriagedItem, finding?: Finding) =>
  isSecurity(item, finding) || item.kind === "deprecation" || IMPORTANT.has(finding?.kind);

/** Whether the triage left open whether a release note is something that a reviewer must know. */
export const isSensitive = ({ breaking, security }: TriagedItem) =>
  breaking === "uncertain" || security === "uncertain";

/** Whether a release note only offers something, so its impact does not count. */
export const isFeature = (item: TriagedItem, finding?: Finding) =>
  !isBreaking(item, finding) &&
  !isImportant(item, finding) &&
  !isSensitive(item) &&
  (finding?.kind === "feature" || (item.kind === "new_feature" && finding?.impact !== "impacts"));

export const isUncertain = (item: TriagedItem) => item.result === "uncertain" || isSensitive(item);

/** Whether a section other than the one for workarounds shows the release note. */
export const isShown = (item: TriagedItem, finding?: Finding) =>
  isBreaking(item, finding) ||
  isImportant(item, finding) ||
  isFeature(item, finding) ||
  isUncertain(item) ||
  finding?.impact === "impacts";

/** A change that the text model calls routine, for which no search of the code was needed. */
export const isCalledRoutine = (item: TriagedItem, finding?: Finding) =>
  !isSensitive(item) &&
  finding?.kind === "routine" &&
  finding.said === "not-applicable" &&
  finding.impact === "unable-to-determine";

/** Whether somebody must do or decide something before the update is merged. */
export const reaches = (item: TriagedItem, finding: Finding) =>
  (finding.impact === "impacts" && !isFeature(item, finding)) ||
  (finding.kind === "data-collection" && finding.impact !== "not-affected");

/**
 * Whether the text model looked for what a change affects and found nothing. This is less than the
 * impact `not-affected`, which needs a search of every file. A linter or a bundler can never have
 * that, so without this rule, each breaking change in one would ask for a closer look.
 */
export const isClear = ({ impact, said, searched, evidence }: Finding) =>
  impact === "not-affected" ||
  (["does-not-impact", "not-applicable"].includes(said) && searched.length + evidence.length > 0);
