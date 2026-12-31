import { readFileSync } from "node:fs";

// A fake of GitHub's token service and of Anthropic, with the answers that spike #3 recorded.

const folder = new URL("../fixtures/recorded/anthropic/", import.meta.url);

/** One recorded request and its answer, such as `anthropic-probe/exchange/01`. */
export const recorded = (name: string) =>
  JSON.parse(readFileSync(new URL(`${name}.json`, folder), "utf8"));

/** The files of the project that the recorded loops looked at. */
export const recordedFiles = Object.fromEntries(
  [
    "package.json",
    "src/session-store.js",
    "src/revive-dates.js",
    "src/cache.js",
    "src/workarounds/strip-proto.js",
  ].map((path) => [path, readFileSync(new URL(`project/${path}.fixture`, folder), "utf8")]),
);

export const TOKEN_HOST = "run-actions-2-azure-eastus.actions.githubusercontent.com";
export const ids = {
  "INPUT_ANTHROPIC-FEDERATION-RULE-ID": "test-rule",
  "INPUT_ANTHROPIC-ORGANIZATION-ID": "test-organization",
  "INPUT_ANTHROPIC-SERVICE-ACCOUNT-ID": "test-account",
  "INPUT_ANTHROPIC-WORKSPACE-ID": "test-workspace",
};
export const job = {
  ACTIONS_ID_TOKEN_REQUEST_URL: `https://${TOKEN_HOST}/123//idtoken/456?api-version=2.0`,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test-request-token",
};

// oxlint-disable-next-line typescript/no-explicit-any
type Answer = (body?: any) => Response | Promise<Response>;

/**
 * Answers each request to a service with its next answer, and repeats the last one. Each token has
 * a number, so a test can see which one a request used.
 */
export function claudeStub({
  messages = [],
  exchange = [],
  jwt = [],
  expiresIn = 598,
}: {
  messages?: Answer[];
  exchange?: Answer[];
  jwt?: Answer[];
  expiresIn?: number;
} = {}) {
  const requests: { url: string; headers: Headers; body: any; at: number }[] = [];
  const sent = (part: string) => requests.filter(({ url }) => url.includes(part));
  const next = (answers: Answer[], count: number) => answers[Math.min(count, answers.length) - 1];

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const { href, host, pathname } = new URL(new Request(input).url);
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    requests.push({ url: href, headers: new Headers(init?.headers), body, at: Date.now() });
    if (host === TOKEN_HOST) {
      const count = sent(TOKEN_HOST).length;
      return next(jwt, count)?.() ?? Response.json({ value: `test-jwt-${count}` });
    }
    if (href === "https://api.anthropic.com/v1/oauth/token") {
      const count = sent("/oauth/token").length;
      const { body: answer } = recorded("anthropic-probe/exchange/01").response;
      return (
        next(exchange, count)?.() ??
        Response.json({
          ...answer,
          access_token: `sk-ant-oat01-test-${count}`,
          expires_in: expiresIn,
        })
      );
    }
    if (href === "https://api.anthropic.com/v1/messages") {
      return next(messages, sent("/v1/messages").length)!(body);
    }
    throw new Error(`the stub does not know ${host}${pathname}`);
  };
  return {
    fetch,
    requests,
    jwts: () => sent(TOKEN_HOST),
    exchanges: () => sent("/oauth/token"),
    turns: () => sent("/v1/messages"),
  };
}

/** An answer of the Messages API. */
export const message = (more: object = {}) =>
  Response.json({
    type: "message",
    content: [{ type: "text", text: "Hello" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
    ...more,
  });

export const failure = (
  status: number,
  headers: Record<string, string> = {},
  type = "some_error",
) => Response.json({ type: "error", error: { type, message: "text" } }, { status, headers });

/** What a question to Claude holds in its data block. */
// oxlint-disable-next-line typescript/no-explicit-any
export const dataIn = (question: string): any =>
  JSON.parse(/^<data>\n([\s\S]*)\n<\/data>$/.exec(question)![1]!);

/**
 * An answer with one finding for each release note of the question. Written by hand, in the form
 * that spike #3 recorded.
 */
export const findingsFor = (question: string, more: object = {}) =>
  JSON.stringify({
    findings: dataIn(question).releaseNotes.map(({ id }: { id: string }) => ({
      itemId: id,
      change: "The package has a new option.",
      kind: "feature",
      impact: "not-applicable",
      evidence: [],
      searched: [],
      explanation: "It adds an option.",
      needsWork: "no",
      improvesCode: false,
      workaround: null,
      ...more,
    })),
  });
