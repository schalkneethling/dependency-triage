/**
 * Shows untrusted text, such as a check name, on one line inside a Markdown code span, where
 * Markdown, HTML, and mentions have no effect.
 */
export function codeSpan(text: string): string {
  const oneLine = text
    .replaceAll("`", "'")
    .replace(/[\s\u0085]+/g, " ")
    .trim();
  return `\`${oneLine.length > 100 ? `${oneLine.slice(0, 99)}…` : oneLine || " "}\``;
}
