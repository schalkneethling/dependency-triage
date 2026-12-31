import { createHash } from "node:crypto";
import { compareVersions } from "./semver.ts";

// Release notes come from two places: the HTML that Dependabot puts in the pull request, and the
// Markdown of GitHub's releases. Both become the same Markdown, and then the same items. The text
// belongs to other people. It stays as they wrote it, and text.ts makes it safe before it is shown.
//
// The sentences, the summaries, and the "... (truncated)" line are Dependabot's own, written by
// `message_builder.rb` and `metadata_presenter.rb` in https://github.com/dependabot/dependabot-core.

/** The notes of one version. */
export interface Release {
  package: string;
  version: string;
  items: {
    id: string;
    heading: string;
    text: string;
    /** Set when the note names only packages that the project does not install. */
    otherPackages?: string[];
  }[];
  /** The notes, or a part of them, are on another page. */
  isElsewhere: boolean;
}

/** `titles` are the tag and the name of a release, or the heading that Dependabot made of them. */
interface Source {
  titles: string[];
  body: string;
}

interface Range {
  name: string;
  /** Empty when the old version is not known. */
  from: string;
  to: string;
}

const NUMBER = String.raw`\d+(?:\.\d+){0,2}(?:-[\w.-]+)?(?:\+[\w.-]+)?`;
// After the version, a heading can have a date or a code name.
const ONLY_VERSION = new RegExp(String.raw`^v?(${NUMBER})(?:\s*[(–—-]\s.*|\s*\(.*)?$`, "i");
const ENDS_WITH_VERSION = /^(.*?[^\d.])v?(\d+(?:\.\d+)+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i;

/**
 * Reads titles such as `v1.2.3`, `name@1.2.3`, and `name-v1.2.3`. For another title that ends with
 * a version, `prefix` is the text before it.
 */
function readTitle(title: string, name: string) {
  const text = title
    .slice(0, 200)
    .replace(/[`[\]\p{Cf}]/gu, "")
    .trim();
  const names = [name, name.slice(name.lastIndexOf("/") + 1)];
  const own = names.find((prefix) => text.toLowerCase().startsWith(prefix.toLowerCase()));
  const named = own && ONLY_VERSION.exec(text.slice(own.length).replace(/^[\s@/_-]+/, ""));
  if (named) {
    return { kind: "named", version: named[1]! } as const;
  }
  const plain = ONLY_VERSION.exec(text);
  if (plain) {
    return { kind: "plain", version: plain[1]! } as const;
  }
  const other = ENDS_WITH_VERSION.exec(text);
  return other ? ({ kind: "other", version: other[2]!, prefix: other[1]! } as const) : null;
}

/**
 * Finds the releases of one package in a repository, which can hold several. As in Dependabot,
 * releases that name the package are used when there are any, and then those with only a version.
 * Releases with another name are used only when all have the same one.
 */
function findOwn<T extends Source>(releases: T[], name: string) {
  const read = releases.flatMap((release) => {
    const title = release.titles.map((text) => readTitle(text, name)).find(Boolean);
    return title ? [{ prefix: "", ...release, ...title }] : [];
  });
  const byKind = (kind: string) => read.filter((release) => release.kind === kind);
  const [named, plain, others] = [byKind("named"), byKind("plain"), byKind("other")];
  const isOneName = new Set(others.map(({ prefix }) => prefix)).size === 1;
  const own = [named!, plain!, isOneName ? others! : []].find(({ length }) => length > 0) ?? [];
  return { own, plain: plain! };
}

const isUpgrade = (from: string, to: string) => (compareVersions(from, to) ?? 0) < 0;

/** The version after which notes are new. From `4` to `4.2.2`, every release after 4.0.0 can be. */
const startOf = ({ from, to }: Range) =>
  compareVersions(to, from) === 0 ? [...from.split("."), "0", "0"].slice(0, 3).join(".") : from;

function isInRange(version: string, range: Range): boolean {
  const order = compareVersions(version, range.to);
  return isUpgrade(range.from, range.to)
    ? order !== null && order <= 0 && compareVersions(version, startOf(range))! > 0
    : order === 0;
}

const hasVersion = (releases: { version: string }[], version: string) =>
  releases.some((release) => compareVersions(release.version, version) === 0);

// Text before a version that names no package, as in `release-1.2.3`.
const NO_NAME = /^(?:releases?|version|ver|rel)?[^\p{L}\p{N}]*$/iu;

/**
 * Selects the releases of one package after the old version, up to and including the new one.
 * `isGuess` is true for a release that can belong to another package.
 */
export function selectReleases<T extends Source>(releases: T[], range: Range) {
  const { own, plain } = findOwn(releases, range.name);
  // A repository can start to name the package in its tags. The older tags have only a version.
  const hasOld = (releases: { version: string }[]) =>
    releases.some(({ version }) => (compareVersions(version, range.from) ?? 1) <= 0);
  const older =
    !hasOld(own) && hasOld(plain) ? plain.filter(({ version }) => !hasVersion(own, version)) : [];
  return [...own, ...older]
    .filter(({ version }) => isInRange(version, range))
    .map((release) => ({
      ...release,
      isGuess: older.includes(release) || !NO_NAME.test(release.prefix),
    }));
}

/**
 * Whether a list with the newest releases first goes back far enough. The old version alone does
 * not show that, because a fix for an old line can be newer than the first release of a later one:
 * `5.4.21` came after `6.0.0`. So the first release of the next major line must be there, and that
 * of the next minor line. When there is no next minor line, the first of the old line shows it.
 */
export function reachesStart(releases: Source[], range: Range): boolean {
  const { own } = findOwn(releases, range.name);
  if (!isUpgrade(range.from, range.to)) {
    return hasVersion(own, range.to);
  }
  const start = startOf(range);
  const [[major, minor], [newMajor, newMinor]] = [start, range.to].map((version) =>
    version.replace(/^v/i, "").split(".").map(Number.parseFloat),
  ) as [number[], number[]];
  // Between prereleases, the first release of the next line does not exist yet.
  const hasLine = (first: string) =>
    compareVersions(first, range.to)! > 0 || hasVersion(own, first);
  const isSameMajor = major === newMajor;
  return (
    hasVersion(own, start) &&
    (isSameMajor || hasLine(`${major! + 1}.0.0`)) &&
    (minor === undefined ||
      (isSameMajor && minor === newMinor) ||
      hasLine(`${major}.${minor + 1}.0`) ||
      hasVersion(own, `${major}.${minor}.0`))
  );
}

// The address can hold parentheses, as in `[a](https://example.com/a_(b))`.
const LINK = /\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/;
/** Leaves out images and the addresses of links, which the HTML of a pull request does not keep. */
const withoutTargets = (text: string) =>
  text
    .replace(new RegExp(`!${LINK.source}`, "g"), "")
    .replace(new RegExp(LINK, "g"), (_link, label: string) => label);

/**
 * Splits the notes of a release into items. An ID depends only on the version and the words. Items
 * that differ only in signs, such as `Node 22` and `Node <22`, get a number after it.
 */
export function toRelease(
  name: string,
  { version, body }: { version: string; body: string },
): Release {
  const items: Release["items"] = [];
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const { heading, text } of splitNotes(body)) {
    const key = `${heading}\n${text}`
      .toLowerCase()
      .replace(/[\s`*_]+/g, " ")
      .trim();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const hash = createHash("sha256")
      .update(wordsOf(withoutTargets(text)))
      .digest("hex")
      .slice(0, 8);
    const count = (counts.get(hash) ?? 0) + 1;
    counts.set(hash, count);
    const id = `${name}@${version}#${hash}${count > 1 ? `-${count}` : ""}`;
    items.push({ id, heading, text });
  }
  const pointers = items.filter((item) => namesNoChange(item, name));
  // Next to other notes, a link stays a note, so that nothing is left out without a word.
  return pointers.length === items.length
    ? { package: name, version, items: [], isElsewhere: pointers.some(leadsAway) }
    : { package: name, version, items, isElsewhere: pointers.some(announcesNotes) };
}

type Item = Release["items"][number];

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const IMAGE = new RegExp(`!${LINK.source}`, "g");
const ADDRESS = /https?:\/\/[^\s<>]+/g;
const VERSION = /\bv?\d+(?:\.\d+)+(?:[-+][\w.+-]+)?/gi;
const CHANGELOG = /\bCHANGELOG\.md\b/gi;

/** A relative link such as `[here](./notes.md)` leads to another page too, but an image does not. */
const hasLink = (text: string) => {
  const words = text.replace(IMAGE, "");
  return LINK.test(words) || words.search(ADDRESS) !== -1;
};
/**
 * The words of a text without the addresses of its links, and without versions. Code is a name, so
 * `--diff` is not the word "diff". The text of an image counts, because it can name a change.
 */
const plainWords = (text: string) =>
  wordsOf(
    betweenTags(withoutTargets(text.replace(IMAGE, (_image, label: string) => ` ${label} `)))
      .replace(ADDRESS, " ")
      .replace(VERSION, " ")
      .replace(CHANGELOG, "changelog")
      .replace(/`([^`]*)`/g, (_code, name: string) =>
        /^\s*(?:changelog)?\s*$/.test(name) ? name : ` code ${name} `,
      ),
  );

// "See the changelog for details" needs no other words than these.
const LEADING_WORDS = new Set(
  "a about all alpha an and announcement announcing are at available be beta blog can changelog changed changes check complete detailed details diff downloads find for found full github here in information is learn link more new note notes npm of on or originally our out page please post rc read refer release released releases s see tag the these this to v version view visit was what you".split(
    " ",
  ),
);

/**
 * Whether a note has only such words, the name of the package, and versions. One other word is enough
 * for a no, in the text or in its heading: "Node 18 is no longer supported" can stand above "See the
 * changelog".
 */
function namesNoChange({ heading, text }: Item, name: string): boolean {
  const known = new Set(wordsOf(name).split(" "));
  // The title of a release can have a date, as in "8.59.3 (2026-05-11)".
  return [text, heading.replace(/\d{4}-\d\d-\d\d/g, "")].every((part) =>
    plainWords(part)
      .split(" ")
      .every((word) => word === "" || LEADING_WORDS.has(word) || known.has(word)),
  );
}

/** Whether such a note leads to other notes, and not only to a download. */
function leadsAway({ text }: Item): boolean {
  const words = plainWords(text);
  return (
    /\b(?:announcement|announcing|blog|changelog|details|diff|information|notes?|post|releases)\b/.test(
      words,
    ) ||
    // Dependabot's HTML becomes text without the address, so "See here" has no link.
    (!/\bdownloads\b|^npm$/.test(words) && (hasLink(text) || /\b(?:here|read|see)\b/.test(words)))
  );
}

/** "Release notes:" above the notes is only a label. With a link, or in a sentence, it leads away. */
const announcesNotes = ({ text }: Item) =>
  /\b(?:release notes?|announcement|announcing)\b/.test(plainWords(text)) &&
  (hasLink(text) || plainWords(text).split(" ").length > 2);

// With `s`, `.*` always reaches the end, so a long run of spaces is read only once.
const HEADING = /^ {0,3}(#{1,6})[ \t](.*)$/s;
const FENCE = /^\s*(`{3,}|~{3,})/;
const BULLET = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s(.*)$/s;

/**
 * Splits Markdown into one item for each bullet of the outer list and each paragraph. Nested
 * bullets, further paragraphs, and code blocks stay with the text that they explain.
 */
export function splitNotes(markdown: string): { heading: string; text: string }[] {
  const items: { heading: string; lines: string[]; indent: number | null }[] = [];
  let heading = "";
  let current: (typeof items)[number] | undefined;
  let afterBlank = false;
  let fence = "";
  let comment: number | null = null;
  const start = (line: string, indent: number | null) => {
    current = { heading, lines: [line], indent };
    items.push(current);
  };

  for (const written of markdown.split(/\r?\n/)) {
    let line = written;
    if (!fence) {
      ({ line, comment } = withoutComments(written, comment, typeof current?.indent === "number"));
    }
    const text = line.trim();
    const opened = fence ? undefined : FENCE.exec(line)?.[1];
    if (fence || opened) {
      if (current) {
        current.lines.push(text);
      } else {
        start(text, null);
      }
      fence = opened ?? (isEndOf(fence, text) ? "" : fence);
      afterBlank = true;
      continue;
    }
    if (text === "") {
      afterBlank = true;
      continue;
    }
    const title = HEADING.exec(line)?.[2];
    if (title !== undefined) {
      heading = title
        .trim()
        .replace(/(?:^|\s)#+$/, "")
        .trim();
      current = undefined;
      continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(text)) {
      continue;
    }
    const [, space = "", content] = BULLET.exec(line) ?? [];
    const outer = current?.indent ?? null;
    const indent = line.length - line.trimStart().length;
    if (content !== undefined && (outer === null || space.length <= outer + 1)) {
      start(content, outer ?? space.length);
    } else if (current && (!afterBlank || (outer !== null && indent > outer))) {
      current.lines.push(text);
    } else {
      start(text, null);
    }
    afterBlank = false;
  }
  return items
    .map((item) => ({ heading: item.heading, text: item.lines.join("\n").trim() }))
    .filter(({ text }) => saysSomething(text));
}

const isEndOf = (fence: string, line: string) =>
  line.length >= fence.length && line === fence[0]!.repeat(line.length);

/**
 * Reads the text between HTML tags. This does not make it safe: what is left can look like a tag
 * again, as in code about HTML. Only text.ts makes text safe to show.
 */
const betweenTags = (html: string) => html.split(/<[^<>]*>/).join("");

/** False for HTML tags alone, and for two lines that GitHub and Dependabot write themselves. */
function saysSomething(text: string): boolean {
  const words = betweenTags(text).trim();
  return (
    /[\p{L}\p{N}]/u.test(words) &&
    !/^\**Full Changelog\**:[^\n]*$/i.test(words) &&
    words !== "No release notes provided."
  );
}

/**
 * Leaves out the HTML comments in a line of Markdown. As on GitHub, a comment at the start of a line
 * can go on for many lines, or to the end. In code, and in the middle of a line that does not close
 * it, `<!--` is text. A comment in a list ends with its list item, so `comment` is the indentation
 * of the item while a comment is open.
 */
function withoutComments(
  line: string,
  open: number | null,
  isInList: boolean,
): { line: string; comment: number | null } {
  const text = line.trimStart();
  const isOpen = open !== null && (text === "" || line.length - text.length >= open);
  let position = isOpen ? line.indexOf("-->") + 3 : 0;
  if (isOpen && position === 2) {
    return { line: "", comment: open };
  }
  const tokens = [...line.slice(position).matchAll(/`+|<!--/g)].map(({ 0: text, index }) => ({
    text,
    start: index + position,
  }));
  // From the end to the start, each run of backticks finds the next one of the same length.
  const nextRuns = new Map<string, number>();
  const ends = tokens
    .toReversed()
    .map(({ text, start }) => {
      const next = nextRuns.get(text);
      nextRuns.set(text, start);
      return next === undefined ? -1 : next + text.length;
    })
    .toReversed();

  let result = "";
  for (const [index, { text, start }] of tokens.entries()) {
    if (start < position) {
      continue;
    }
    if (text !== "<!--") {
      const end = Math.max(ends[index]!, start + text.length);
      result += line.slice(position, end);
      position = end;
      continue;
    }
    const before = result + line.slice(position, start);
    const close = line.indexOf("-->", start + 2);
    if (close === -1) {
      return /^\s*(?:(?:[-*+>]|\d{1,9}[.)])\s+)*$/.test(before)
        ? { line: before, comment: isInList || before.trim() ? before.length : 0 }
        : { line: result + line.slice(position), comment: null };
    }
    result = before;
    position = close + 3;
  }
  return { line: result + line.slice(position), comment: null };
}

/** Leaves out the comments of HTML, where code has `&lt;!--`. */
function withoutHtmlComments(text: string): string {
  const [before = "", ...comments] = text.split("<!--");
  const isOpen = comments.findIndex((comment) => !comment.includes("-->"));
  return [
    before,
    ...comments
      .slice(0, isOpen === -1 ? undefined : isOpen)
      .map((comment) => comment.slice(comment.indexOf("-->") + 3)),
  ].join("");
}

/**
 * Reads what the body of a pull request says about one package. `links` are the pages that
 * Dependabot names as its sources. The notes are incomplete when Dependabot shortened them, and
 * when a heading looks like the release of another package, which a repository can also hold.
 *
 * Dependabot quotes only releases between the two versions. So a heading with another version, a
 * date, or a number belongs to the notes of the release above it.
 */
export function notesInBody(body: string, range: Range, isOnly: boolean) {
  const { name } = range;
  const parts = body.replaceAll("\r\n", "\n").split(/^(?=Updates `)/m);
  const named = parts.filter((part) => part.startsWith(`Updates \`${name}\` `));
  const own = isOnly && named.length === 0 ? [body.replaceAll("\r\n", "\n")] : named;
  const links = [
    ...own
      .join("")
      .matchAll(
        /<summary>(?:Release notes|Changelog|Upgrade guide)<\/summary>\n<p><em>Sourced from <a href="([^"]+)">/g,
      ),
  ].map((match) => match[1]!.replaceAll("&amp;", "&"));
  // A package has more than one part when folders of the project have different old versions.
  const quoted = own.map((part) => {
    // Dependabot always links its source. Notes without that link cannot be checked.
    const [, html] =
      /<summary>Release notes<\/summary>\n<p><em>Sourced from <a href="[^"]+">.*\n([\s\S]*?)\n<\/details>/.exec(
        part,
      ) ?? [];
    const [, from, to] = /^Updates `[^`]+` from (\S+) to (\S+)/.exec(part) ?? [];
    return html === undefined
      ? { releases: [], isComplete: false }
      : readQuoted(html, from && to ? { name, from, to } : range);
  });
  return {
    links,
    releases: quoted.flatMap(({ releases }) => releases),
    isComplete: quoted.length > 0 && quoted.every(({ isComplete }) => isComplete),
  };
}

function readQuoted(html: string, range: Range) {
  const releases: { title: string; version: string; lines: string[]; isOther: boolean }[] = [];
  let isComplete = !html.includes("... (truncated)");
  let fence = "";
  for (const line of toMarkdown(html).split("\n")) {
    const [, marks = "", title = ""] = (fence ? null : HEADING.exec(line)) ?? [];
    const read = marks.length === 1 || marks.length === 2 ? readTitle(title, range.name) : null;
    const isKnown = isUpgrade(range.from, range.to);
    const isNumber = read?.kind === "plain" && /^\d+(?!\S)/.test(title);
    const last = releases.at(-1);
    const isOther = read?.kind === "other";
    // Under its title, a release can have a heading with only the same version again.
    const isRepeated =
      compareVersions(read?.version ?? "", last?.version ?? "") === 0 &&
      (read?.kind === "plain" || !last?.isOther);
    const isRelease =
      isOther || (!isRepeated && !isNumber && (!isKnown || isInRange(read?.version ?? "", range)));
    if (read && isRelease) {
      releases.push({ title, version: read.version, lines: [], isOther });
      isComplete &&= !isOther;
      continue;
    }
    const mark = FENCE.exec(line)?.[1] ?? "";
    fence = fence ? (isEndOf(fence, line.trim()) ? "" : fence) : mark;
    last?.lines.push(line);
  }
  return {
    releases: releases
      .filter(({ isOther }) => !isOther)
      .map(({ title, lines }) => ({ titles: [title], body: lines.join("\n") })),
    isComplete,
  };
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", amp: "&" };
const decode = (text: string) =>
  text.replace(/&(lt|gt|quot|#39|amp);/g, (_entity, name: string) => ENTITIES[name]!);

/** Turns the HTML that Dependabot makes of Markdown back into Markdown, without links and images. */
function toMarkdown(html: string): string {
  let result = "";
  let depth = 0;
  // In a list, a paragraph is indented, so it stays with its bullet.
  const block = () => {
    if (!result.endsWith("- ")) {
      result = `${result.trimEnd()}\n\n${"  ".repeat(depth)}`;
    }
  };
  const tokens = withoutHtmlComments(html).matchAll(
    /<pre\b[^<>]*>([\s\S]*?)<\/pre>|<(\/?)([a-z][a-z\d]*)\b[^<>]*>|[^<]+|</g,
  );
  for (const [token, code, slash, tag] of tokens) {
    if (code !== undefined) {
      const text = decode(betweenTags(code)).trimEnd();
      const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
      const marks = "`".repeat(longest + 1);
      block();
      result += `${marks}\n${text}\n${marks}\n\n`;
    } else if (tag === undefined) {
      // Here, a `<!--` is what the author wrote as text, so it must not start a comment.
      const text = decode(token.replace(/\s+/g, " ")).replaceAll("<!--", "<! --");
      result += /\s$/.test(result) ? text.trimStart() : text;
    } else if (/^h[1-6]$/.test(tag)) {
      block();
      result += slash ? "" : `${"#".repeat(Number(tag[1]))} `;
    } else if (tag === "ul" || tag === "ol") {
      // Dependabot shortens HTML and moves code out of lists, so a list can end without a start.
      depth = Math.max(0, depth + (slash ? -1 : 1));
      block();
    } else if (tag === "li") {
      result = slash ? result : `${result.trimEnd()}\n${"  ".repeat(Math.max(0, depth - 1))}- `;
    } else if (tag === "p") {
      block();
    } else if (tag === "code") {
      result += "`";
    } else if (tag === "br") {
      result += `\n${"  ".repeat(depth)}`;
    }
  }
  return result;
}

/**
 * Gives the address of the repository that a package.json names, or that a link leads into, in one
 * form: `https://host/owner/name`. The grammar is that of
 * https://docs.npmjs.com/cli/configuring-npm/package-json#repository. The shortcuts for other
 * hosts than GitHub are not read.
 */
export function repositoryUrl(field: unknown): string | undefined {
  const text = typeof field === "object" && field !== null && "url" in field ? field.url : field;
  if (typeof text !== "string") {
    return undefined;
  }
  const address = text
    .replace(/^(?:github:)?([\w.-]+\/[\w.-]+)$/, "https://github.com/$1")
    .replace(/^(?:ssh:\/\/)?git@([^:/]+):(?!\d)/, "https://$1/")
    .replace(/^(?:git\+)?(?:https?|git|ssh):/, "https:");
  if (!address.startsWith("https://") || !URL.canParse(address)) {
    return undefined;
  }
  const { hostname, pathname } = new URL(address);
  const host = hostname.replace(/^www\./, "");
  const folders = pathname.split("/").filter(Boolean);
  // GitHub has no deeper folders. GitLab has groups in groups.
  const isPage = (folder: string) =>
    host === "github.com" || /^(?:-|tree|blob|releases|tags|src)$/.test(folder);
  const end = folders.findIndex((folder, index) => index > 1 && isPage(folder));
  const path = folders
    .slice(0, end === -1 ? undefined : end)
    .join("/")
    .replace(/\.git$/, "");
  const isPath = /^[\w.-]+(?:\/[\w.-]+)+$/.test(path) && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(path);
  return isPath ? `https://${host}/${path}` : undefined;
}

/**
 * Finds the repository of a package in Dependabot's commit message, as `[name](address)`.
 * Dependabot takes it from the registry, and no release note is part of the message.
 */
export function sourceOf(message: string, name: string): string | undefined {
  return repositoryUrl(addressOf(message, name));
}

function addressOf(message: string, name: string): string | undefined {
  const [, address] = message.split(`[${name}](`, 2);
  return address?.slice(0, address.indexOf(")"));
}

/** The folder of a package in its repository, when Dependabot's commit message links to it. */
export function folderOf(message: string, name: string, source: string): string | undefined {
  const address = addressOf(message, name) ?? "";
  const folder = /\/tree\/HEAD\/([\w@.-]+(?:\/[\w@.-]+)*)\/?$/.exec(address)?.[1];
  const isSafe = folder && !folder.split("/").some((part) => /^\.+$/.test(part));
  return isSafe && repositoryUrl(address)?.toLowerCase() === source.toLowerCase()
    ? folder
    : undefined;
}

const SCOPE_NAMES = String.raw`@?[\w./-]+(?:, ?@?[\w./-]+)*`;
// `**client-ec2:** text`, `client-ec2: text`, and `feat(client-ec2): text`. One with a `!` is breaking.
const SCOPE = new RegExp(
  String.raw`^(?:\*\*(${SCOPE_NAMES})(?::\*\*|\*\*:)|[a-z]+\((${SCOPE_NAMES})\):|(${SCOPE_NAMES}):)(?:\s|$)`,
);

/** What a release note names at its start as the part that changed, without the scope of npm. */
export function scopesOf(text: string): string[] {
  const [, ...found] = SCOPE.exec(text) ?? [];
  const names = found.find(Boolean)?.split(/, ?/) ?? [];
  return names.map((name) => name.replace(/^@[^/]*\//, ""));
}
