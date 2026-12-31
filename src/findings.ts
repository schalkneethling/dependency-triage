import { fields, fits, type Fitting } from "./core/schema.ts";
import { codeSpan } from "./core/text.ts";
import type { Tools } from "./tools.ts";

// What a text model says about each release note, and the checks on it. The model can be wrong, and
// a release note can try to direct it, so a finding counts only as far as the tools support it.

/** Spike #3 recorded that both models accept this schema, before it had `change`, `needsWork`, `improvesCode`, and `data-collection`. */
export const findingsSchema = fields({
  findings: {
    type: "array",
    items: fields({
      itemId: { type: "string" },
      change: { type: "string" },
      kind: {
        type: "string",
        enum: [
          "breaking",
          "security",
          "deprecation",
          "data-collection",
          "feature",
          "fix",
          "routine",
        ],
      },
      impact: {
        type: "string",
        enum: ["impacts", "does-not-impact", "unable-to-determine", "not-applicable"],
      },
      evidence: {
        type: "array",
        items: fields({ path: { type: "string" }, line: { type: "integer" } }),
      },
      searched: { type: "array", items: { type: "string" } },
      explanation: { type: "string" },
      // After the explanation, because a model writes the fields in this order.
      needsWork: { type: "string", enum: ["yes", "no", "unknown"] },
      improvesCode: { type: "boolean" },
      workaround: {
        anyOf: [
          fields({
            path: { type: "string" },
            line: { type: "integer" },
            confidence: { type: "string", enum: ["high", "medium", "low"] },
          }),
          { type: "null" },
        ],
      },
    }),
  },
});

type Said = Fitting<typeof findingsSchema>["findings"][number];

export interface Finding extends Omit<Said, "impact"> {
  /** The models use `does-not-impact` and `not-applicable` for the same thing. */
  impact: "impacts" | "unable-to-determine" | "not-affected";
  /** What the model said, before the checks here. */
  said: Said["impact"];
}

/**
 * Checks the last answer of a model. Without findings, `problem` says why, as the end of a sentence
 * that starts with "because". `notes` are whole sentences for the "Could not verify" section. The
 * counts have their own function, because a package can have several answers.
 */
export function readFindings(
  answer: string,
  {
    name,
    label,
    itemIds,
    tools,
    isComplete,
  }: {
    /** The name of the provider. */
    name: string;
    /** The names of the packages, as the report shows them. */
    label: string;
    /** The release notes that the model got. */
    itemIds: string[];
    tools: Pick<Tools, "hasShown" | "hasSearched" | "findUnreadable">;
    /** Whether the list names every file that has to do with the package. */
    isComplete: boolean;
  },
): ({ findings: Finding[]; notes: string[] } & Counts) | { findings: null; problem: string } {
  const parsed = parse(answer);
  if (!fits(findingsSchema, parsed)) {
    return {
      findings: null,
      problem: `the findings of ${name} do not have the form that was asked for`,
    };
  }
  const unreadable = tools.findUnreadable();
  const isShown = ({ path, line }: { path: string; line: number }) => tools.hasShown(path, line);

  const check = (said: Said): Finding => {
    const evidence = said.evidence.filter(isShown);
    const searched = said.searched.filter(tools.hasSearched);
    const impact = judge(said.impact, {
      hasEvidence: evidence.length > 0,
      hasSearched: searched.length > 0,
      isComplete: isComplete && unreadable.length === 0,
    });
    return {
      ...said,
      evidence,
      impact,
      said: said.impact,
      searched,
      workaround: said.workaround && isShown(said.workaround) ? said.workaround : null,
    };
  };

  const known = parsed.findings.filter(({ itemId }) => itemIds.includes(itemId));
  const groups = Map.groupBy(known.map(check), ({ itemId }) => itemId);
  return {
    // When a model says two things about one release note, the more serious one counts.
    findings: [...groups.values()].map(
      (group) => group.toSorted((a, b) => seriousness(b) - seriousness(a))[0]!,
    ),
    notes: unreadable.map((file) => `${label}: ${codeSpan(file)} could not be read by ${name}.`),
    unknown: parsed.findings.length - known.length,
    missing: new Set(itemIds).size - groups.size,
  };
}

interface Counts {
  /** The findings about a release note that was not sent. */
  unknown: number;
  /** The release notes without a finding. */
  missing: number;
}

/** Writes the sentences about the counts of all answers about one package. */
export function countNotes(label: string, name: string, { unknown, missing }: Counts) {
  return [
    unknown > 0
      ? `${label}: ${unknown === 1 ? "one finding" : `${unknown} findings`} of ${name} ${unknown === 1 ? "was" : "were"} dropped, because no release note with that ID was sent.`
      : "",
    missing > 0
      ? `${label}: ${name} said nothing about ${missing === 1 ? "one release note" : `${missing} release notes`} that it was asked about.`
      : "",
  ].filter(Boolean);
}

const ranks = { "not-affected": 0, "unable-to-determine": 1, impacts: 2 };
/** Work that somebody has to do counts more than any impact. A doubt about it only breaks a tie. */
const seriousness = ({ impact, needsWork }: Finding) =>
  (needsWork === "yes" ? 10 : 0) + 2 * ranks[impact] + (needsWork === "unknown" ? 1 : 0);

function judge(
  impact: Said["impact"],
  {
    hasEvidence,
    hasSearched,
    isComplete,
  }: { hasEvidence: boolean; hasSearched: boolean; isComplete: boolean },
): Finding["impact"] {
  switch (impact) {
    case "impacts":
      return hasEvidence ? "impacts" : "unable-to-determine";
    case "does-not-impact":
    case "not-applicable":
      // Only a search of every file shows this. A line that the model read shows only that line.
      return isComplete && hasSearched ? "not-affected" : "unable-to-determine";
    case "unable-to-determine":
      return impact;
  }
}

export function parse(answer: string): unknown {
  try {
    return JSON.parse(answer);
  } catch {
    return undefined;
  }
}
