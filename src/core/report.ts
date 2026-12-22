// The form of the report: which sections it has, their order, and what remains when it is too
// long. The text in it is already safe Markdown, made with text.ts.

// GitHub's documentation gives no limit for a comment. The API's own error says "Body is too long
// (maximum is 65536 characters)", as reported in https://github.com/orgs/community/discussions/27190.
// The difference is for the marker and the data that the comment holds besides the report.
export const MAX_LENGTH = 65_000;

/** A part of a section that can lose its last items when the report is too long. */
export interface Block {
  /** Text before the first item, such as the header of a table. It always stays. */
  lead?: string;
  items: string[];
  /** What to show in the place of each item that is lost, instead of only their number. */
  short?: string[];
  /** A line break unless it is given. */
  separator?: string;
}

const headings = {
  /** The updates in the brief form. They follow the verdict without a heading. */
  brief: "",
  checks: "Checks",
  updates: "Updates",
  lockfile: "Lockfile changes the pull request does not name",
  breaking: "Breaking changes",
  important: "Important or interesting changes",
  features: "New features worth considering",
  workarounds: "Workarounds that can be cleaned up",
  notes: "Could not verify",
};

export type SectionName = keyof typeof headings;
export type Sections = Partial<Record<SectionName, Block[]>>;

const FOOTER =
  "---\n\n_This review is advisory. Other people write release notes and logs, and text injected into them can make a breaking item look routine._";

/** Puts the parts in their fixed order. The readiness line is always there, and always last. */
export function renderReport({
  verdict,
  sections,
  readiness,
  limit = MAX_LENGTH,
}: {
  verdict: string;
  sections: Sections;
  readiness: string;
  limit?: number;
}): string {
  const shown = (Object.keys(headings) as SectionName[])
    .map((name) => ({
      heading: headings[name] ? [`### ${headings[name]}`] : [],
      blocks: (sections[name] ?? [])
        .filter(({ items }) => items.length > 0)
        .map((block) => ({ ...block, count: block.items.length })),
    }))
    .filter(({ blocks }) => blocks.length > 0);
  const render = () =>
    [
      verdict,
      ...shown.flatMap(({ heading, blocks }) => [...heading, ...blocks.map(renderBlock)]),
      FOOTER,
      readiness,
    ].join("\n\n");

  const blocks = shown.flatMap((section) => section.blocks);
  let report = render();
  while (report.length > limit && blocks.some(({ count }) => count > 0)) {
    shorten(blocks, report.length - limit);
    report = render();
  }
  return report;
}

type Shown = Block & { count: number };

/** Takes the last item of the longest block, again and again, until enough characters are gone. */
function shorten(blocks: Shown[], excess: number) {
  const sizes = new Map(
    blocks.map((block) => [
      block,
      block.items.slice(0, block.count).reduce((sum, item) => sum + item.length, 0),
    ]),
  );
  while (excess > 0 && blocks.some(({ count }) => count > 0)) {
    const longest = blocks
      .filter(({ count }) => count > 0)
      .reduce((a, b) => (sizes.get(b)! > sizes.get(a)! ? b : a));
    longest.count--;
    const { length } = longest.items[longest.count]!;
    sizes.set(longest, sizes.get(longest)! - length);
    excess -= length - (longest.short?.[longest.count]?.length ?? 0);
  }
}

function renderBlock({ lead = "", items, short, separator = "\n", count }: Shown): string {
  const isInline = !separator.includes("\n");
  const left = short ? 0 : items.length - count;
  const shown = [...items.slice(0, count), ...(short?.slice(count) ?? [])].join(separator);
  const more = left > 0 ? `${count > 0 ? "and " : ""}${left} more` : "";
  return [`${lead}${lead && !isInline ? "\n" : ""}${shown}`, ...(more ? [more] : [])].join(
    count > 0 ? (isInline ? ", " : "\n\n") : "",
  );
}
