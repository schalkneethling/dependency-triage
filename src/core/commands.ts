// Finds where a project runs a command-line tool.

const PACKAGE_MANAGERS = new Set(["npx", "bunx", "npm", "pnpm", "yarn", "bun"]);

// The words that can stand right before a command, in a workflow, a shell script, or a Dockerfile.
const IS_BEFORE_COMMAND =
  /^(?:--|(?:run|script|command|entrypoint|cmd):?|if|then|else|do|while|exec|sudo|nohup|time|env|xargs|\w+=.*)$/i;

/**
 * Whether a workflow, a shell script, a Dockerfile, or a Makefile runs a tool. The name alone is not
 * enough, because it can be a common word, as in a step with the name "Open the next issue".
 */
export function isRunIn(text: string, names: string[]) {
  const isTool = (word: string) =>
    names.includes(
      word
        .replace(/^@|^.*\//, "") // Such as @wrangler in a Makefile, and node_modules/.bin/wrangler.
        .replace(/@.*/, ""),
    );
  const action = new RegExp(
    `(?:^|[/-])(?:${names.map((name) => RegExp.escape(name)).join("|")})(?![\\w])`,
  );
  return text.split(/\r?\n/).some((line) => {
    const [code] = line.split(/(?:^|\s)#/);
    return code!.split(/[;&|()`!]+/).some((part) => {
      const words = part.split(/[\s"',[\]{}]+/).filter(Boolean);
      const manager = words.findIndex((word) => PACKAGE_MANAGERS.has(word));
      return words.some((word, index) => {
        const before = words[index - 1];
        if (before === "uses:") return action.test(word);
        if (!isTool(word)) return false;
        // A list item with one word, such as "- esbuild", is mostly a name and not a command.
        const isListItem = before === "-" && index === 1 && words.length > 2;
        const isStart = before === undefined || isListItem || IS_BEFORE_COMMAND.test(before);
        const isManaged = manager !== -1 && manager < index;
        return isStart || isManaged || words[index - 2] === "timeout";
      });
    });
  });
}
