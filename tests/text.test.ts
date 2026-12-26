import { describe, expect, test } from "vite-plus/test";
import { codeSpan, fence, prose, webLink } from "../src/core/text.ts";

const ZWNJ = "\u200c";

describe("codeSpan", () => {
  test.each([
    ["test", "`test`"],
    ["  a\r\n\tb  ", "`a b`"],
    ["a`b``c", "`a'b''c`"],
    ["", "` `"],
    ["x".repeat(100), `\`${"x".repeat(100)}\``],
    ["x".repeat(101), `\`${"x".repeat(99)}…\``],
    ["a\u0000b\u001b[31mc\u202ed\u200be", "`abcde`"],
    ["@scope/name", "`@scope/name`"],
    ["postcss@8.5.31", "`postcss@8.5.31`"],
    ["checkout@v4", "`checkout@v4`"],
    ["checkout@abcdef0123", "`checkout@abcdef0123`"],
    // A bot can read a command in the raw text, where a code span means nothing.
    ["@dependabot rebase", `\`@${ZWNJ}dependabot rebase\``],
    ["x@dependabot rebase", `\`x@${ZWNJ}dependabot rebase\``],
    ["ask @claude, @a-b", `\`ask @${ZWNJ}claude, @${ZWNJ}a-b\``],
    ["@\u200bdependabot", `\`@${ZWNJ}dependabot\``],
    ["@dependabot/ rebase", `\`@${ZWNJ}dependabot/ rebase\``],
    // Half of an emoji would make the comment invalid.
    [`${"x".repeat(98)}😀 and more`, `\`${"x".repeat(98)}…\``],
    ["a\ud83d", "`a\ufffd`"],
    ["Merge readiness: ready", `\`Merge readiness${ZWNJ}: ready\``],
    // The comment keeps its own data in an HTML comment.
    ["<!-- dependency-review:data {} -->", `\`<!${ZWNJ}-- dependency-review:data {} -->\``],
  ])("%j is shown as %s", (text, span) => {
    expect(codeSpan(text)).toBe(span);
  });
});

describe("prose", () => {
  test.each([
    [
      "Fixes a bug (in Safari), and more: 5% faster!",
      "Fixes a bug (in Safari), and more: 5% faster!",
    ],
    [
      "Don't “quote” and/or guess – naïve 日本語 ✅",
      "Don't “quote” and/or guess – naïve 日本語 ✅",
    ],
    ["  several\n\nlines\tof  text ", "several lines of text"],
    ["**Breaking:** the default changed", "Breaking: the default changed"],
    ["fixes & improvements", "fixes & improvements"],
    ["use `Array<string>` and ``a`b``", "use `Array<string>` and `a'b`"],
    ["returns Promise<string>.", "returns `Promise<string>`."],
    ["a &lt;b&gt; tag &amp;#64;octocat", "a `<b>` tag `&#64;octocat`"],
    ["&nbsp;&nbsp;one&nbsp;-&nbsp;two &amp;nbsp;", "one - two `&nbsp`;"],
    ["", ""],
  ])("%j becomes %j", (text, safe) => {
    expect(prose(text)).toBe(safe);
  });

  test.each([
    ["an image", "a ![x](https://attacker.example/?d=SECRET) b", "a b"],
    ["an image with a title", 'a ![x](https://attacker.example/ "t") b', "a b"],
    ["an image by reference", "a ![x][ref] b ![y] c", "a b c"],
    ["an HTML image", 'a <img src="https://attacker.example/?d=1"> b', "a b"],
    ["an image inside a link", "a [![x](https://e.example/i)](https://e.example) b", "a b"],
    ["an image with brackets in its text", "a ![a [b] c](https://e.example/?d=S) b", "a b"],
    ["an image URL with two levels of parentheses", "a ![x](https://e.example/((1))?d=S) b", "a b"],
    ["an image URL with parentheses", "a ![x](https://e.example/(1)/i) b", "a b"],
    ["an HTML comment", "a <!-- b --> c", "a c"],
    ["an HTML tag", "a <sub>b</sub> c <br/> d", "a b c d"],
    ["an HTML tag inside another one", "a <<b>img src=x>b<</b>/i> c", "a b c"],
    ["an HTML comment inside a tag", "a <im<!-- x -->g src=x> b", "a b"],
    ["an HTML comment with an odd end", "a <!-- b\n--!> c", "a c"],
    ["an HTML tag after a word", "a<img src=x onerror=1>b<br>c</b>", "abc"],
    ["a link", "[click](https://attacker.example/login)", "click"],
    ["a link by reference", "[click][1] here", "click here"],
    ["a link in a word", "see([click](https://e.example)).", "see(click)."],
  ])("%s is removed", (_case, text, safe) => {
    expect(prose(text)).toBe(safe);
  });

  test.each([
    ["@someone", "`@\u200csomeone`"],
    ["(@org/team)", "(`@org/team`)"],
    ["#12,", "`#12`,"],
    ["GH-12", "`GH-12`"],
    ["vuejs/coreGH-123", "`vuejs/coreGH-123`"],
    ["octocatGH-8", "`octocatGH-8`"],
    ["CVE-2021-44228", "`CVE-2021-44228`"],
    ["GHSA-jfh8-c2jp-5v3q", "`GHSA-jfh8-c2jp-5v3q`"],
    ["vuejs/core#123", "`vuejs/core#123`"],
    ["vuejs/core/issues/123", "`vuejs/core/issues/123`"],
    ["vuejs/core@7a170d1", "`vuejs/core@7a170d1`"],
    ["7a170d139ca9c2f1", "`7a170d139ca9c2f1`"],
    ["https://github.com/vuejs/core/issues/123.", "`https://github.com/vuejs/core/issues/123`."],
    ["<https://e.example/x>", "`https://e.example/x`"],
    ["HTTP://E.example", "`HTTP://E.example`"],
    ["www.e.example", "`www.e.example`"],
    ["(WWW.e.example)", "(`WWW.e.example`)"],
    ["a@b.example", "`a@\u200cb.example`"],
    ["$x$", "`$x$`"],
    [":shipit:", "`:shipit`:"],
    ["a | b", "a `|` b"],
    ["a_b_c", "`a_b_c`"],
    ["[ ] task", "`[` `]` task"],
    ["\\", "`\\`"],
    ["```", "`'''`"],
    ["~~~ a", "`~~~` a"],
    ["# Title", "`#` Title"],
    ["> [!NOTE]", "`>` `[!NOTE]`"],
    ["- item", "`-` item"],
    ["1. item", "`1.` item"],
    ["1) item", "`1)` item"],
    ["12. item", "`12.` item"],
    ["version 1. Next - this", "version 1. Next - this"],
    ["<http://e.example/x>", "`http://e.example/x`"],
    ["</b> 1. item", "`1.` item"],
    ["---", "`---`"],
    ["===", "`===`"],
    ["+ item", "`+` item"],
    ["\u202e@some\u200bone", "`@\u200csomeone`"],
  ])("%j is shown in a code span: %j", (text, safe) => {
    expect(prose(text)).toBe(safe);
  });

  test("a text that is not read to its end stays within the limit", () => {
    const unread = " ".repeat(5000);
    expect(prose("word" + unread, 5)).toBe("word…");
    expect(prose("words" + unread, 5)).toBe("word…");
    expect(prose("`abc`" + unread, 5)).toBe("…");
  });

  test("a long text is cut", () => {
    expect(prose("word ".repeat(1000)).length).toBeLessThanOrEqual(1000);
    expect(prose("word ".repeat(1000))).toMatch(/word…$/);
  });

  test.each([
    ["a link that crosses the limit", "one [two](https://e.example/1) three", "one two thr…"],
    ["an image that crosses the limit", "one ![x](https://e.example/1) two", "one two"],
    ["a code span that crosses the limit", "one `two three four` five", "one…"],
    ["a code span that ends at the limit", "one `two45` three", "one `two45`…"],
    ["a text as long as the limit", "one two four", "one two four"],
    ["a text without spaces", "日本語日本語日本語日本語日本語", "日本語日本語日本語日本…"],
    ["an emoji at the limit", "one two th😀 four", "one two th…"],
  ])("%s", (_case, text, short) => {
    expect(prose(text, 12)).toBe(short);
  });

  const long = "x".repeat(5000);
  test.each([
    ["spaces", `a${" ".repeat(5000)}b`, "a…"],
    ["a link", `a [b](https://e.example/${long}) c`, "a b…"],
    ["a link with parentheses", `a [b](https://e.example/(1)/${long}) c`, "a b…"],
    ["an image", `a ![b](https://e.example/${long}) c`, "a…"],
    ["an HTML tag", `a <img src="https://e.example/${long}"> c`, "a…"],
    [
      "a closed link before other text",
      `a [b](https://e.example) ${"c ".repeat(5000)}`,
      "a b c c…",
    ],
  ])("text that is too long to read is cut: %s", (_case, text, short) => {
    expect(prose(text, 9)).toBe(short);
  });

  test.each([
    "[b](https://e.example/s)",
    "[b](https://e.example/(s)/(s(s)s)s)",
    '[b](https://e.example/s "the title")',
    "![b](https://e.example/(s(s)s)s)",
    '<img src="https://e.example/s">',
  ])("no part of the address shows, wherever the reading of %j ends", (markup) => {
    for (let read = 1; read < markup.length; read++) {
      const text = `${" ".repeat(4000 - read)}${markup} more`;
      expect(prose(text), markup.slice(0, read)).not.toMatch(/[hts]/);
    }
  });

  test.each(["[", "![", "](", "`", "<", "<a ", "**a", "(", "![](", "<!--", "&lt;", "a@"])(
    "many repeats of %j are handled quickly",
    (part) => {
      const start = performance.now();
      prose(part.repeat(200_000));
      expect(performance.now() - start).toBeLessThan(500);
    },
  );
});

describe("fence", () => {
  test("a block is longer than any fence in it", () => {
    expect(fence(["a", "```", "b ````` c"])).toBe("``````text\na\n```\nb ````` c\n``````");
    expect(fence(["a"])).toBe("```text\na\n```");
  });

  test("a command for a bot that needs no mention, but not a path", () => {
    expect(fence(["/lgtm", "  /merge now", "/home/runner/x", "a /lgtm"])).toBe(
      `\`\`\`text\n/${ZWNJ}lgtm\n  /${ZWNJ}merge now\n/home/runner/x\na /lgtm\n\`\`\``,
    );
  });

  test("a line cannot hold a line break, a command, or an invisible character", () => {
    const lines = ["a\n```\n@dependabot rebase\r\u0085\u2028x", "\tkeeps  spaces", "<!-- x"];
    expect(fence(lines)).toBe(
      "````text\na ``` @\u200cdependabot rebase   x\n\tkeeps  spaces\n<!\u200c-- x\n````",
    );
  });
});

describe("webLink", () => {
  const run = "https://github.com/o/r/actions/runs/1/job/2";
  test.each([
    ["an Actions job", run, `[\`x\`](${run})`],
    [
      "an attempt",
      `${run.replace("job", "attempts")}`,
      `[\`x\`](${run.replace("job", "attempts")})`,
    ],
    ["a check run", "https://github.com/o/r/runs/3", "[`x`](https://github.com/o/r/runs/3)"],
    [
      "another host",
      "https://app.netlify.com/x",
      "[`x`](https://app.netlify.com/x) on `app.netlify.com`",
    ],
    [
      "a server without encryption",
      "http://ci.example/1",
      "[`x`](http://ci.example/1) on `ci.example`",
    ],
    [
      "characters that end a link",
      "https://ci.example/a)b(c[d]<e>\"f' `g` $h$ *i*\\",
      "[`x`](https://ci.example/a%29b%28c%5Bd%5D%3Ce%3E%22f%27%20%60g%60%20%24h%24%20%2Ai%2A/) on `ci.example`",
    ],
    [
      "a host that ends like GitHub",
      "https://evilgithub.com/x",
      "[`x`](https://evilgithub.com/x) on `evilgithub.com`",
    ],
    [
      "a host that starts like GitHub",
      "https://github.com.e.example/x",
      "[`x`](https://github.com.e.example/x) on `github.com.e.example`",
    ],
    [
      "a mention",
      "https://ci.example/?q=@dependabot%20merge",
      "[`x`](https://ci.example/?q=%40dependabot%20merge) on `ci.example`",
    ],
    // GitHub adds a backlink to an issue that a comment links to.
    [
      "an issue",
      "https://github.com/o/r/issues/4",
      "[`x`](https://redirect.github.com/o/r/issues/4)",
    ],
    [
      "an issue on www",
      "https://www.github.com/o/r/pull/4",
      "[`x`](https://redirect.github.com/o/r/pull/4)",
    ],
    [
      "a query",
      "https://ci.example/?a=1&copy;=2",
      "[`x`](https://ci.example/?a=1&amp;copy;=2) on `ci.example`",
    ],
    [
      "a path after a run",
      "https://github.com/o/r/runs/3/x",
      "[`x`](https://redirect.github.com/o/r/runs/3/x)",
    ],
    [
      "an issue that looks like a run",
      "https://github.com/o/r/issues/4?/o/r/runs/3",
      "[`x`](https://redirect.github.com/o/r/issues/4?/o/r/runs/3)",
    ],
  ])("%s", (_case, address, link) => {
    expect(webLink("x", address)).toBe(link);
  });

  test.each([
    null,
    undefined,
    "",
    "/relative",
    "javascript:alert(1)",
    "data:text/html,x",
    "https://user:pass@e.example/",
    "https://user@e.example/",
    `https://e.example/${"x".repeat(500)}`,
  ])("%s gives no link", (address) => {
    expect(webLink("x", address)).toBe("`x`");
  });
});
