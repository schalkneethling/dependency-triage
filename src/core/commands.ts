// Finds where a project runs a command-line tool.

const PACKAGE_MANAGERS = new Set(["npx", "bunx", "npm", "pnpm", "yarn", "bun"]);

const IS_INSTALL = /^(?:add|install|i|remove|uninstall|rm|update|up)$/;

// The words that can stand before a command, in a workflow, a shell script, or a Dockerfile.
const IS_BEFORE_COMMAND =
  /^(?:--|(?:run|script|command|entrypoint|cmd):?|if|then|else|do|while|exec|sudo|nohup|time|timeout|env|xargs|shell|sh|bash|zsh|\w+=.*)$/i;

// The most options and values between such a word and the command. It keeps a hostile line fast.
const MAX_OPTIONS = 8;

/** Whether a command starts at an index, as after `run:`, `sudo -E`, and `timeout -s KILL 60`. */
function isAfterStart(words: string[], index: number) {
  for (let at = index - 1; at >= Math.max(0, index - 1 - MAX_OPTIONS); at -= 1) {
    const word = words[at]!;
    if (IS_BEFORE_COMMAND.test(word)) return true;
    const isOption = /^-./.test(word);
    const isValue = /^-[^=]+$/.test(words[at - 1] ?? "") || /^[\d.]+[smhd]?$/.test(word);
    if (!isOption && !isValue) return false;
  }
  return false;
}

/**
 * Whether a workflow, a shell script, a Dockerfile, or a Makefile runs a tool. The name alone is not
 * enough, because it can be a common word, as in a step with the name "Open the next issue". `names`
 * are the names of its commands and of its package, because `npx` takes both.
 */
export function isRunIn(text: string, names: string[]) {
  const isTool = (word: string) => {
    const name = word.replace(/(?<=.)@.*/, "");
    // Such as node_modules/.bin/wrangler, but not @other/wrangler.
    return names.includes(name.startsWith("@") ? name : name.replace(/^.*\//, ""));
  };
  const action = new RegExp(
    `(?:^|[/-])(?:${names.map((name) => RegExp.escape(name)).join("|")})(?![\\w])`,
  );
  return text.split(/\r?\n/).some((line) => {
    const [code] = line.split(/(?:^|\s)#/);
    // A line of a Makefile can start with marks, as in "@-wrangler types". Two dashes are an option. A
    // dash with a space after it is a list item in YAML, which does not allow a tab before it.
    const marks = /^\s+(?:-?[@+][@+-]*\s*|-(?=[\w./]))|^\t\s*-\s+/;
    const command = code!.replace(marks, "");
    return command.split(/[;&|()`!]+/).some((part) => {
      const words = part.split(/[\s"',[\]{}]+/).filter(Boolean);
      const manager = words.findIndex((word) => PACKAGE_MANAGERS.has(word));
      const install = words.findIndex((word, at) => at > manager && IS_INSTALL.test(word));
      return words.some((word, index) => {
        const before = words[index - 1];
        if (before === "uses:") return action.test(word);
        if (!isTool(word)) return false;
        // A list item with one word, such as "- esbuild", is mostly a name and not a command.
        const isListItem = before === "-" && index === 1 && words.length > 2;
        const isManaged = manager !== -1 && manager < index && !(install !== -1 && install < index);
        return index === 0 || isListItem || isManaged || isAfterStart(words, index);
      });
    });
  });
}
