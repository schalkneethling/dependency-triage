import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vite-plus/test";
import { review } from "../../src/review.ts";
import { type claudeStub, TOKEN_HOST } from "./claude.ts";
import { snapBody, type SnapRequest } from "./snap.ts";

export const REPO = "schalkneethling/schalkneethling.com";
const API = "https://api.github.com";

const LOG_HOST = "https://productionresultssa0.blob.core.windows.net";

type Answer = {
  status?: number;
  body?: unknown;
  raw?: string;
  link?: string;
  headers?: Record<string, string>;
};

interface StoredComment {
  id: number;
  body: string;
  user?: unknown;
}

/**
 * A fake GitHub API: a path that is not in `routes` answers 404, except the workflow runs of a
 * commit, of which there are none unless a route gives them. Every request is recorded. A route
 * can be a function, which is called for each request. Comments that are written change what the
 * next request lists, unless a route such as "POST /issues/1/comments" gives another answer.
 */
function githubStub(
  routes: Record<string, unknown>,
  subq: (request: SnapRequest) => unknown,
  claude?: ReturnType<typeof claudeStub>,
) {
  const requests: string[] = [];
  const asked: SnapRequest[] = [];
  const writes: { request: string; body: string }[] = [];
  const posted: (StoredComment & { list: string })[] = [];
  const updated = new Map<number, string>();
  const deleted = new Set<number>();
  const known = new Set<number>();
  /** A page of comments, by ascending ID as GitHub sends it. Posted ones are on the last page only, so no list repeats a comment. */
  const current = (listed: StoredComment[], list: string, isLast: boolean) => {
    const added = posted.filter((comment) => isLast && comment.list === list);
    const page = [...listed, ...added.map(({ list: _list, ...comment }) => comment)].filter(
      ({ id }) => !deleted.has(id),
    );
    page.sort((a, b) => a.id - b.id).forEach(({ id }) => known.add(id));
    return page.map((comment) => ({ ...comment, body: updated.get(comment.id) ?? comment.body }));
  };

  function write(method: string, route: string, init: RequestInit) {
    const { body } = init.body ? JSON.parse(init.body as string) : { body: "" };
    writes.push({ request: `${method} ${route}`, body });
    const planned = resolve(routes[`${method} ${route}`]);
    if (planned instanceof Reply) {
      return new Response("", { status: planned.status, headers: planned.headers });
    }
    const id = Number(/^\/issues\/comments\/(\d+)$/.exec(route)?.[1]);
    const exists =
      method === "POST"
        ? /^\/issues\/\d+\/comments$/.test(route)
        : known.has(id) && !deleted.has(id);
    if (!exists) {
      return new Response("", { status: 404 });
    }
    if (method === "POST") {
      const newId = 9000 + posted.length;
      posted.push({
        list: route,
        id: newId,
        body,
        user: { login: "github-actions[bot]", type: "Bot" },
      });
      known.add(newId);
      return Response.json({ id: newId }, { status: 201 });
    }
    if (method === "DELETE") {
      deleted.add(id);
      return new Response(null, { status: 204 });
    }
    updated.set(id, body);
    return Response.json({ id });
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(new Request(input).url);
    if (url.href === "https://api.subq.ai/v1/systemone") {
      const isKnown = new Headers(init?.headers).get("authorization") === "Bearer test-subq-key";
      const question: SnapRequest = JSON.parse(init!.body as string);
      asked.push(question);
      const planned = isKnown ? subq(question) : new Reply({ status: 401 });
      const { status, body, headers } = planned instanceof Reply ? planned : { body: planned };
      return Response.json(body ?? null, { status: status ?? 200, headers });
    }
    const path = url.href.replace(API, "");
    const method = init?.method ?? "GET";
    requests.push(method === "GET" ? path : `${method} ${path}`);
    if (claude && [TOKEN_HOST, "api.anthropic.com"].includes(url.host)) {
      return claude.fetch(input, init);
    }
    if (url.origin === LOG_HOST) {
      const log = routes[url.pathname];
      const isAnonymous = !new Headers(init?.headers).has("authorization");
      return new Response(isAnonymous ? (log as string) : "", { status: isAnonymous ? 200 : 400 });
    }
    if (new Headers(init?.headers).get("authorization") !== "Bearer test-token") {
      return new Response("", { status: 401 });
    }
    const isDiff = new Headers(init?.headers).get("accept") === "application/vnd.github.diff";
    const route = `${path.replace(`/repos/${REPO}`, "")}${isDiff ? " as a diff" : ""}`;
    if (method !== "GET") {
      return write(method, route, init!);
    }
    if (!Object.hasOwn(routes, route) && route.startsWith("/actions/runs?head_sha=")) {
      return Response.json({ workflow_runs: [] });
    }
    if (!Object.hasOwn(routes, route)) {
      return new Response("", { status: 404 });
    }
    if (/^\/actions\/jobs\/\d+\/logs$/.test(route) && typeof routes[route] === "string") {
      return new Response(null, { status: 302, headers: { location: `${LOG_HOST}${route}` } });
    }
    const planned = resolve(routes[route]);
    const answer: Answer = planned instanceof Reply ? planned : { body: planned };
    const { status, raw, link, headers } = answer;
    const isList = /\/issues\/\d+\/comments\?/.test(route) && Array.isArray(answer.body);
    const body = isList
      ? current(
          answer.body as StoredComment[],
          route.replace(/\?.*/, ""),
          !link?.includes('rel="next"'),
        )
      : answer.body;
    return new Response(raw ?? JSON.stringify(body ?? null), {
      status: status ?? 200,
      headers: { ...headers, ...(link && { link }) },
    });
  };
  return { fetch, requests, writes, asked };
}

const resolve = (route: unknown): unknown => (typeof route === "function" ? route() : route);

/** An answer with a status or a Link header; any other route value is sent as JSON with 200. */
export class Reply implements Answer {
  status?: number;
  body?: unknown;
  raw?: string;
  link?: string;
  headers?: Record<string, string>;
  constructor(answer: Answer) {
    Object.assign(this, answer);
  }
}

const manifest = JSON.stringify({ devDependencies: { devalue: "^5.9.0" } });

/** Runs the whole Action in-process against a fake API, and collects everything it writes. */
export async function runAction({
  event,
  payload = {},
  inputs = {},
  env: overrides = {},
  config,
  files = { "package.json": manifest },
  routes,
  subq = (request) => snapBody(request),
  claude,
  providers,
}: {
  event: string;
  payload?: unknown;
  inputs?: Record<string, string>;
  env?: Record<string, string>;
  config?: string;
  /** The checkout. A package.json that declares devalue is there unless it is given. */
  files?: Record<string, string>;
  routes: Record<string, unknown>;
  /** What SubQ answers: a `Reply`, or a body. Every release note is a routine bug fix by default. */
  subq?: (request: SnapRequest) => unknown;
  /** GitHub's token service and Anthropic. Without it, they answer 404 or 401. */
  claude?: ReturnType<typeof claudeStub>;
  providers?: Parameters<typeof review>[0]["providers"];
}) {
  const folder = mkdtempSync(join(tmpdir(), "dependency-triage-test-"));
  const file = (name: string, content: string) => {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
    return join(folder, name);
  };
  for (const [name, content] of Object.entries(files)) {
    file(name, content);
  }
  if (config !== undefined) {
    file(".github/dependency-triage.json", config);
  }

  const variables: Record<string, string> = {
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: file("event.json", JSON.stringify(payload)),
    GITHUB_OUTPUT: file("output", ""),
    GITHUB_STEP_SUMMARY: file("summary", ""),
    GITHUB_WORKSPACE: folder,
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: API,
    "INPUT_GITHUB-TOKEN": "test-token",
    "INPUT_CONFIG-PATH": ".github/dependency-triage.json",
    "INPUT_PULL-REQUEST": "",
    "INPUT_SUBQ-API-KEY": "test-subq-key",
    "INPUT_TRIAGE-PROVIDER": "subq",
    "INPUT_TEXT-PROVIDER": "anthropic",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "test-oidc-token",
    ...Object.fromEntries(
      Object.entries(inputs).map(([name, value]) => [`INPUT_${name.toUpperCase()}`, value]),
    ),
  };
  const { GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile } = variables;
  Object.assign(variables, overrides);
  const variablesRead = new Set<string>();
  const env = new Proxy(variables, {
    get(target, name: string) {
      variablesRead.add(name);
      return target[name];
    },
  });

  const printed: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((text: string) => {
    printed.push(...text.split("\n"));
  });
  const { fetch, requests, writes, asked } = githubStub(routes, subq, claude);
  try {
    const exitCode = await review({ env, fetch, providers });
    return {
      exitCode,
      outputs: Object.fromEntries(
        [...readFileSync(outputFile, "utf8").matchAll(/^(.+)<<(.+)\n(.*)\n\2$/gm)].map((match) => [
          match[1],
          match[3],
        ]),
      ),
      summary: readFileSync(summaryFile, "utf8"),
      printed,
      requests,
      writes,
      /** The requests to SubQ. */
      asked,
      variablesRead,
    };
  } finally {
    spy.mockRestore();
    rmSync(folder, { recursive: true });
  }
}
