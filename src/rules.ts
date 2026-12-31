import type { Finding } from "./findings.ts";
import { prose } from "./core/text.ts";
import type { TriagedItem } from "./triage.ts";

// What the answers of both models about a release note mean together. A "yes" of either model puts it
// into its section, so a text that directs one of them cannot hide a change.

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

/**
 * Whether a release note is only about packages that the project does not install. One that can be
 * breaking or a security fix is never left out, because the package can contain code of the others.
 */
export const isAboutOthers = (item: TriagedItem) =>
  item.otherPackages !== undefined &&
  item.breaking === "no" &&
  item.security === "no" &&
  !item.isCut &&
  !item.workaround;

/** Whether a release note has to be compared with the code of the project. */
export const isCandidate = (item: TriagedItem) => item.result !== "routine" && !isAboutOthers(item);

/** Whether the triage says that a change only offers or fixes something that the project does not use. */
export const isMinor = (item: TriagedItem) =>
  item.result === "candidate" &&
  item.breaking === "no" &&
  item.security === "no" &&
  item.touchesUsage !== "yes" &&
  item.kind !== "deprecation" &&
  !item.isCut;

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

const isAboutData = ({ kind, impact }: Finding) =>
  kind === "data-collection" && impact !== "not-affected";

/** Whether somebody must do or decide something before the update is merged. */
export const reaches = (item: TriagedItem, finding: Finding) =>
  (finding.impact === "impacts" && finding.needsWork === "yes" && !isFeature(item, finding)) ||
  (isAboutData(finding) && finding.needsWork !== "no");

/** Whether a feature would improve code of the project that the text model read. */
export const isUseful = ({ improvesCode, evidence }: Finding) =>
  improvesCode && evidence.length > 0;

/** Whether a change can need work in the project, but no line of code or no clear answer shows it. */
export const canReach = (item: TriagedItem, finding: Finding) =>
  // Only the text model read the code, so a feature for the triage alone can still need work.
  !(finding.kind === "feature" && isFeature(item, finding)) &&
  !reaches(item, finding) &&
  (finding.needsWork === "yes" || (finding.needsWork === "unknown" && finding.said === "impacts"));

/** Whether the project uses something that is deprecated, and that still works. */
export const isDeprecatedUse = (item: TriagedItem, finding: Finding) =>
  !isBreaking(item, finding) &&
  !isSecurity(item, finding) &&
  (item.kind === "deprecation" || finding.kind === "deprecation") &&
  finding.impact === "impacts" &&
  finding.needsWork === "no";

/** How much of a release note the short report shows. */
export const MAX_QUOTE = 250;

/** Changesets start a note with a pull request, a commit, and the name of a person. */
export const withoutCredits = (text: string) =>
  text.replace(/^(?:\[[^\]]*\]\([^)]*\)[\s:]*){1,3}(?:Thanks [^!]{1,200}! )?(?:- )?/, "");

function fitsInQuote(text: string): boolean {
  const quote = withoutCredits(text);
  return prose(quote, MAX_QUOTE) === prose(quote);
}

/** Whether the text model looked at the project, or only gave its opinion of the release note. */
export const hasLooked = ({ searched, evidence }: Finding) => searched.length + evidence.length > 0;

/** Whether the package sends data, but not because of this update. It is still good to know. */
export const isKnownToSend = (finding: Finding) =>
  isAboutData(finding) && finding.needsWork === "no";

/**
 * Whether the text model settled that nothing has to be done. This is less than the impact
 * `not-affected`, which needs a search of every file. A linter or a bundler can never have that, so
 * without this rule, each breaking change in one would ask for a closer look.
 *
 * The model must have looked at something in the project. The one exception is a change that the
 * triage calls breaking and the model calls routine: the short report still quotes it from the
 * release note, so the model cannot hide it. A note that is too long for that needs a look.
 */
export const isSettled = ({ breaking, text }: TriagedItem, finding: Finding) =>
  finding.needsWork !== "yes" &&
  (finding.impact === "not-affected" ||
    (finding.needsWork === "no" &&
      finding.said !== "unable-to-determine" &&
      (hasLooked(finding) ||
        (breaking === "yes" && finding.kind === "routine" && fitsInQuote(text)))));
