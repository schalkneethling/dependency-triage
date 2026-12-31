// Everything here turns text that other people wrote into Markdown that can do nothing: notify
// someone, load or link to a URL, add a backlink to an issue, start a bot, or break the layout.
//
// Escaping does not work for that. GitHub looks for mentions, references, and math after it has
// resolved escapes, so `\@name`, `&#64;name`, and `\$x\$` are still active. Only code is safe, so
// everything that is not a plain word goes into a code span.

/**
 * Shows untrusted text, such as a check name, on one line inside a Markdown code span, where
 * Markdown, HTML, and mentions have no effect.
 */
export function codeSpan(text: string): string {
  const oneLine = visible(text)
    .replaceAll("`", "'")
    .replace(/[\s\u0085]+/g, " ")
    .trim();
  return `\`${inertInRawText(cut(oneLine, 100) || " ")}\``;
}

const MAX_LISTED = 5;

/** Shows the first few of many untrusted names, such as files, and the number of the others. */
export const codeSpans = (names: string[]) => firstFew(names.map(codeSpan));

/** The same for names that are safe Markdown already, such as links. */
export function firstFew(names: string[]): string {
  const more = names.length - MAX_LISTED;
  return names.slice(0, MAX_LISTED).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** Shows untrusted lines, such as a log, in a fenced block that none of them can close. */
export function fence(lines: string[]): string {
  const text = lines
    .map((line) => inertInRawText(visible(line).replace(/[\r\n\u0085\u2028\u2029]/g, " ")))
    // Some bots read a command such as `/lgtm` at the start of a line, without a mention.
    .map((line) => line.replace(/^(\s*\/)(?=[a-z][\w-]*(?:\s|$))/i, "$1\u200c"))
    .join("\n");
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const marks = "`".repeat(longest < 3 ? 3 : longest + 1);
  return `${marks}text\n${text}\n${marks}`;
}

const MAX_PROSE = 1000;
// More than is shown, because the addresses of links and the HTML tags are left out.
const MAX_READ = 4 * MAX_PROSE;

/**
 * Turns untrusted Markdown, such as a release note or a model's sentence, into one line of plain
 * words and code spans. Images, HTML tags, and the addresses of links are removed. Only then is it
 * cut, because half of a link is not a link anymore, and its address would stay.
 */
export function prose(markdown: string, limit = MAX_PROSE): string {
  const isCut = markdown.length > MAX_READ;
  const read = markdown.slice(0, MAX_READ);
  const text = visible(isCut ? withoutOpenEnd(read) : read)
    .replace(/[\s\u0085]+/g, " ")
    .trim();
  const safe = splitCode(text)
    .map((part) => (part.isCode ? codeSpan(part.text) : plainWords(part.text)))
    .join("")
    .replace(/ {2,}/g, " ")
    .trim();
  // A list, a heading, or a rule can only start at the first word.
  const start = /^(?:[-+=]+|\d+[.)])(?= |$)/.exec(safe)?.[0] ?? "";
  const line = start ? codeSpan(start) + safe.slice(start.length) : safe;
  return cutSafe(inertInRawText(line), limit, isCut);
}

// The parentheses of `TARGET`, where each one can also end with the text.
const OPEN_TARGET = /\]\((?:[^()]|\((?:[^()]|\([^()]*(?:\)|$))*(?:\)|$))*$/;

/** Leaves out the address of a link or an image, or the HTML tag, that has no end anymore. */
const withoutOpenEnd = (markdown: string) =>
  markdown.replace(OPEN_TARGET, "]()").replace(/<[a-z/!][^<>]*$/i, "");

/** Cuts the result of `prose`, but never inside a code span, which has no backticks in it. */
function cutSafe(text: string, limit: number, isCut: boolean): string {
  if (!isCut && text.length <= limit) {
    return text;
  }
  let end = 0;
  for (const { 0: part, index } of text.matchAll(/`[^`]*`|[^`]/gu)) {
    if (index + part.length >= limit) {
      break;
    }
    end = index + part.length;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

/** Splits Markdown at its code spans. A run of backticks that nothing closes is text. */
function splitCode(text: string): { text: string; isCode: boolean }[] {
  const parts: { text: string; isCode: boolean }[] = [];
  const runs = [...text.matchAll(/`+/g)];
  let end = 0;
  for (const [index, open] of runs.entries()) {
    const close = runs.slice(index + 1).find(([marks]) => marks === open[0]);
    if (open.index >= end && close) {
      parts.push({ text: text.slice(end, open.index), isCode: false });
      parts.push({ text: text.slice(open.index + open[0].length, close.index), isCode: true });
      end = close.index + close[0].length;
    }
  }
  return [...parts, { text: text.slice(end), isCode: false }];
}

const TARGET = String.raw`(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|\[[^\]]*\])`;
const IMAGE = new RegExp(String.raw`!\[(?:[^[\]]|\[[^[\]]*\])*\]${TARGET}?`, "g");
const LINK = new RegExp(String.raw`\[([^[\]]*)\]${TARGET}`, "g");
// A comment, or a tag. After a letter, only what cannot be a type such as `Promise<string>` counts.
const HTML =
  /<!--[\s\S]*?--!?>|(?<!\w)<[a-z][^<>]*>|<\/[a-z][^<>]*>|<[a-z][\w-]*\s[^<>]*=[^<>]*>|<br\s*\/?>/gi;
const ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  amp: "&",
  nbsp: " ",
};

function plainWords(text: string): string {
  return withoutHtml(
    text
      .replace(IMAGE, "")
      .replace(LINK, "$1")
      .replace(/<(https?:[^<>\s]+)>/gi, "$1"),
  )
    .replace(/&(lt|gt|quot|#39|amp|nbsp);/g, (_entity, name: string) => ENTITIES[name]!)
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/[^ ]+/g, safeWord);
}

/** Repeats, because what is left of `<<b>img src=x>` is a tag again. */
function withoutHtml(text: string): string {
  let result = text;
  let previous;
  do {
    previous = result;
    result = result.replace(HTML, "");
  } while (result !== previous);
  return result;
}

// Letters, digits, and punctuation without a meaning in GitHub's Markdown.
const PLAIN = /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}.,;:!?'"’‘“”()%+=/…–—-]+$/u;
// Plain characters that GitHub still turns into a link or an emoji: `www.`, a commit hash,
// `GH-1` (also in `owner/repoGH-1`), `owner/repo/issues/1`, `CVE-…`, `GHSA-…`, and `:name:`.
const ACTIVE = /www\.|[0-9a-f]{7}|gh-\d|cve-\d|ghsa-|\/.*\/|:[^:]+:/i;

function safeWord(word: string): string {
  const [, before = "", core = "", after = ""] =
    /^(["'“‘(]*)(.*?)([.,;:!?)"'’”]*)$/.exec(word) ?? [];
  // `1)` and `1.` are plain here, and prose() looks at them when they come first.
  return word === "&" || core === "" || (PLAIN.test(core) && !ACTIVE.test(word))
    ? word
    : `${before}${codeSpan(core)}${after}`;
}

/**
 * Links the name of a check to its page. An app chooses that address, so the host is shown when it
 * is not GitHub. Anything that is not a plain web address gives only the name.
 */
export function webLink(name: string, address: string | null | undefined): string {
  const label = codeSpan(name);
  if (!address || !URL.canParse(address)) {
    return label;
  }
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return label;
  }
  const isGitHub = /^(?:www\.)?github\.com\.?$/.test(url.hostname);
  if (
    isGitHub &&
    !/^(?:\/[\w.-]+){2}(?:\/actions)?\/runs\/\d+(?:\/(?:job|attempts)\/\d+)?$/.test(url.pathname)
  ) {
    // A link to an issue adds a backlink there. Dependabot avoids that with the same host.
    url.hostname = "redirect.github.com";
  }
  // `@` is here because a bot can read a command in the address.
  const target = url.href
    .replace(
      /[()[\]<>"'`$*\\@]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    .replaceAll("&", "&amp;");
  if (target.length > 500) {
    return label;
  }
  return `[${label}](${target})${isGitHub ? "" : ` on ${codeSpan(url.host)}`}`;
}

/** Shortens a text without leaving half of a character, such as an emoji, at its end. */
export const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1).replace(/[\ud800-\udbff]$/, "")}…` : text;

/** Leaves out color codes, and characters that are invisible or change the reading direction. */
export const visible = (text: string) =>
  text
    .toWellFormed()
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[\d;]*[A-Za-z]/g, "")
    .replace(/(?![\t-\r\u0085])[\p{Cc}\p{Cf}]/gu, "");

/**
 * Breaks up what a program can still find in the raw text of a comment, where a code span means
 * nothing: a command for a bot, such as `@dependabot merge`, an HTML comment, which is where this
 * Action keeps its own data, and a copy of the readiness line. `@scope/name`, `name@v1`, and `name@<commit>` stay as they are, so
 * they can be copied.
 */
const inertInRawText = (text: string) =>
  text
    .replace(/@(?!v\d|[\da-f]{7})(?=[a-z][a-z\d-]*(?![\w-]|\/[\w*]))/gi, "@\u200c")
    .replaceAll("<!--", "<!\u200c--")
    .replace(/(merge readiness):/gi, "$1\u200c:");
