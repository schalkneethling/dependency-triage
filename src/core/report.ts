// The form of the report: which sections it has, their order, and what remains when it is too
// long. The text in it is already safe Markdown, made with text.ts.

// GitHub's documentation gives no limit for a comment. The API's own error says "Body is too long
// (maximum is 65536 characters)", as reported in https://github.com/orgs/community/discussions/27190.
// The difference is for the marker, the data that the comment holds besides the report, and the lines
// that say later that it is outdated.
export const MAX_LENGTH = 64_000;
// A character takes at most 3 bytes for each unit of its length, so this stays below the limit of
// 1 MiB for the job summary of a step.
export const MAX_FULL_LENGTH = 300_000;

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

/** A part of the report. One without a block that has items is left out. */
export interface Section {
  /** Without a heading, the text stands alone. */
  heading?: string;
  /** Whether the reader has to open it. */
  isFolded?: boolean;
  blocks: Block[];
}

const ADVICE =
  "_This review is advisory. Other people write release notes and logs, and text injected into them can make a breaking item look routine._";

/** A part that a reader opens. The empty lines make GitHub read what is inside as Markdown. */
const folded = (title: string, content: string) =>
  `<details>\n<summary>${title}</summary>\n\n${content}\n\n</details>`;

/**
 * Puts the parts below each other. The short part is always there in full. Only the sections lose
 * items when the report is too long.
 */
export function renderReport({
  short,
  prompt = "",
  sections,
  origin,
  limit = MAX_LENGTH,
}: {
  short: string;
  /** For another agent, as a code block. */
  prompt?: string;
  sections: Section[];
  /** Says which commit the report is about, and when it was written. A later one replaces it. */
  origin: string;
  limit?: number;
}): string {
  const shown = sections
    .map((section) => ({
      ...section,
      blocks: section.blocks
        .filter(({ items }) => items.length > 0)
        .map((block) => ({ ...block, count: block.items.length })),
    }))
    .filter(({ blocks }) => blocks.length > 0);
  const render = () =>
    [
      short,
      ...(prompt ? [folded("Prompt for another agent", prompt)] : []),
      ...shown.map(({ heading = "", isFolded, blocks }) => {
        const content = blocks.map(renderBlock).join("\n\n");
        return isFolded
          ? folded(heading, content)
          : `${heading ? `#### ${heading}\n\n` : ""}${content}`;
      }),
      "---",
      origin,
      ADVICE,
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
