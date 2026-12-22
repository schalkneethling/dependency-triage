import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { review } from "../../src/review.ts";

export const REPO = "schalkneethling/schalkneethling.com";
const API = "https://api.github.com";

const LOG_HOST = "https://productionresultssa0.blob.core.windows.net";

type Answer = { status?: number; body?: unknown; raw?: string; link?: string };

/** A fake GitHub API: a path that is not in `routes` answers 404. Every request is recorded. */
function githubStub(routes: Record<string, unknown>) {
  const requests: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(new Request(input).url);
    const path = url.href.replace(API, "");
    requests.push(path);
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
    if (!Object.hasOwn(routes, route)) {
      return new Response("", { status: 404 });
    }
    if (/^\/actions\/jobs\/\d+\/logs$/.test(route) && typeof routes[route] === "string") {
      return new Response(null, { status: 302, headers: { location: `${LOG_HOST}${route}` } });
    }
    const value = routes[route];
    const { status, body, raw, link }: Answer = value instanceof Reply ? value : { body: value };
    return new Response(raw ?? JSON.stringify(body ?? null), {
      status: status ?? 200,
      headers: link ? { link } : {},
    });
  };
  return { fetch, requests };
}

/** An answer with a status or a Link header; any other route value is sent as JSON with 200. */
export class Reply implements Answer {
  status?: number;
  body?: unknown;
  raw?: string;
  link?: string;
  constructor(answer: Answer) {
    Object.assign(this, answer);
  }
}

/** Runs the whole Action in-process against a fake API, and collects everything it writes. */
export async function runAction({
  event,
  payload = {},
  inputs = {},
  env: overrides = {},
  config,
  routes,
}: {
  event: string;
  payload?: unknown;
  inputs?: Record<string, string>;
  env?: Record<string, string>;
  config?: string;
  routes: Record<string, unknown>;
}) {
  const folder = mkdtempSync(join(tmpdir(), "dependency-triage-test-"));
  const file = (name: string, content: string) => {
    writeFileSync(join(folder, name), content);
    return join(folder, name);
  };
  mkdirSync(join(folder, ".github"));
  if (config !== undefined) {
    file(".github/dependency-triage.json", config);
  }

  const variables: Record<string, string> = {
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: file("event.json", JSON.stringify(payload)),
    GITHUB_OUTPUT: file("output", ""),
    GITHUB_STEP_SUMMARY: file("summary", ""),
    GITHUB_WORKSPACE: folder,
    GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: API,
    "INPUT_GITHUB-TOKEN": "test-token",
    "INPUT_CONFIG-PATH": ".github/dependency-triage.json",
    "INPUT_PULL-REQUEST": "",
    "INPUT_SUBQ-API-KEY": "test-subq-key",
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
  const { fetch, requests } = githubStub(routes);
  try {
    const exitCode = await review({ env, fetch });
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
      variablesRead,
    };
  } finally {
    spy.mockRestore();
    rmSync(folder, { recursive: true });
  }
}
