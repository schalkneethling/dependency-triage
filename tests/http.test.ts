import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { createHttpClient, HttpError, withRetries } from "../src/http.ts";

const API = "https://api.github.com";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-21T12:00:00Z") });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Answers each request with the next response, repeats the last one, and records the times. */
function answers(...responses: (() => Response | Promise<Response>)[]) {
  const times: number[] = [];
  const start = Date.now();
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    times.push(Date.now() - start);
    return responses[Math.min(times.length, responses.length) - 1]();
  });
  return { fetch, times };
}

const status = (code: number, headers?: Record<string, string>) => () =>
  new Response("body", { status: code, headers });

async function settle<T>(promise: Promise<T>) {
  const result = promise.then(
    (value) => ({ value, error: undefined }),
    (error: Error) => ({ value: undefined, error }),
  );
  await vi.runAllTimersAsync();
  return result;
}

describe("retries", () => {
  test.each([429, 500, 502, 503, 504])("%i is retried up to 4 times", async (code) => {
    const { fetch } = answers(status(code));
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(code);
  });

  test("a network error is retried, and the backoff grows", async () => {
    const { fetch, times } = answers(
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.reject(new TypeError("fetch failed")),
      status(200),
    );
    const { value } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(value?.body).toBe("body");
    expect(times).toEqual([0, 500, 1500]); // half of 1 s, then half of 2 s
  });

  test.each([400, 401, 403, 404, 422])("%i is not retried", async (code) => {
    const { fetch } = answers(status(code));
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((error as HttpError).status).toBe(code);
  });

  test.each([
    ["seconds", "7"],
    ["an HTTP date", "Mon, 21 Dec 2026 12:00:07 GMT"],
  ])("Retry-After as %s is honored", async (_form, value) => {
    const { fetch, times } = answers(status(429, { "retry-after": value }), status(200));
    await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(times).toEqual([0, 7000]);
  });

  test("a 403 with Retry-After is GitHub's secondary rate limit, and is retried", async () => {
    const { fetch, times } = answers(status(403, { "retry-after": "7" }), status(200));
    await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(times).toEqual([0, 7000]);
  });

  test("Retry-After on any other client error does not make it worth retrying", async () => {
    const { fetch } = answers(status(404, { "retry-after": "7" }));
    await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("an unreadable Retry-After falls back to the backoff", async () => {
    const { fetch, times } = answers(status(429, { "retry-after": "soon" }), status(200));
    await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(times).toEqual([0, 500]);
  });

  test("a Retry-After longer than two minutes ends the request", async () => {
    const { fetch } = answers(status(429, { "retry-after": "121" }));
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((error as HttpError).status).toBe(429);
  });
});

describe("a request that changes something", () => {
  const write = (method: "POST" | "PATCH" | "DELETE", fetch: typeof globalThis.fetch) =>
    createHttpClient({ allowed: API, fetch }).write(method, `${API}/x`, { a: "b" }, { body: "c" });

  test("sends its method, headers, and JSON body", async () => {
    const { fetch } = answers(status(201));
    await write("POST", fetch);
    expect(fetch.mock.calls[0]![1]).toMatchObject({
      method: "POST",
      headers: { a: "b", "content-type": "application/json" },
      body: '{"body":"c"}',
      redirect: "manual",
    });
  });

  test.each([
    ["POST", 1],
    ["PATCH", 1],
    ["DELETE", 5],
  ] as const)("a %s that answers 502 is sent %i times", async (method, times) => {
    const { fetch } = answers(status(502));
    const { error } = await settle(write(method, fetch));
    expect(fetch).toHaveBeenCalledTimes(times);
    expect((error as HttpError).status).toBe(502);
  });

  test.each([
    ["POST", status(502), 1],
    ["POST", () => Promise.reject(new TypeError("fetch failed")), 1],
    ["POST", status(429), 5],
    ["PATCH", status(502), 5],
    // The inner request already gave up, so trying five times more would only take longer.
    ["DELETE", status(502), 5],
  ] as const)("withRetries around a %s, case %#", async (method, answer, times) => {
    const { fetch } = answers(answer);
    await settle(withRetries(() => write(method, fetch)));
    expect(fetch).toHaveBeenCalledTimes(times);
  });
});

describe("the timeout", () => {
  test("a request that never answers is aborted after 20 seconds and retried", async () => {
    const aborted: number[] = [];
    const start = Date.now();
    const fetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => {
            aborted.push(Date.now() - start);
            reject(init!.signal!.reason);
          });
        }),
    );
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(aborted[0]).toBe(20_000);
    expect(error?.message).toContain("no answer within 20 seconds");
  });

  test("an answered request leaves no timer behind that would keep the process running", async () => {
    const { fetch } = answers(status(200));
    await createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {});
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a body that stalls after the headers is aborted too", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
        },
      });
      return new Response(body);
    });
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(error?.message).toContain("no answer within 20 seconds");
  });
});

describe("the allowlist", () => {
  test.each([
    [API, "https://evil.example/x"],
    [API, "http://api.github.com/x"],
    [API, "https://api.github.com.evil.example/x"],
    [API, "https://api.github.com@evil.example/x"],
    [API, "https://api.github.com:8443/x"],
    ["https://ghe.example/api/v3", "https://ghe.example/login"],
    ["https://ghe.example/api/v3", "https://ghe.example/api/v33/x"],
    ["https://ghe.example/api/v3", "https://ghe.example/api/v3/../../login"],
  ])("a client for %s refuses %s before sending anything", async (allowed, url) => {
    const { fetch } = answers(status(200));
    const { error } = await settle(createHttpClient({ allowed, fetch }).get(url, {}));
    expect(error?.message).toContain("refused");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a GitHub Enterprise Server API path is allowed", async () => {
    const { fetch } = answers(status(200));
    const allowed = "https://ghe.example/api/v3";
    await settle(createHttpClient({ allowed, fetch }).get(`${allowed}/repos/o/r`, {}));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("an API address without encryption is refused, because it would expose the token", () => {
    const { fetch } = answers(status(200));
    expect(() => createHttpClient({ allowed: "http://ghe.example/api/v3", fetch })).toThrow(
      "https",
    );
  });

  const get = (fetch: typeof globalThis.fetch) =>
    settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, { a: "b" }));

  test.each([301, 302, 307, 308])("a %i inside the API is followed", async (code) => {
    const { fetch } = answers(status(code, { location: `${API}/repositories/1` }), status(200));
    expect((await get(fetch)).value).toMatchObject({ body: "body" });
    expect(fetch.mock.calls.map(([url]) => new Request(url).url)).toEqual([
      `${API}/x`,
      `${API}/repositories/1`,
    ]);
    expect(fetch.mock.calls[1]![1]).toMatchObject({ headers: { a: "b" }, redirect: "manual" });
  });

  test("a redirect to any other host is refused, and not tried again", async () => {
    const { fetch } = answers(status(302, { location: "https://evil.example/" }), status(200));
    const { error } = await get(fetch);
    expect(error?.message).toContain("Request refused: https://evil.example is outside");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a second redirect", 302, `${API}/y`, 2],
    ["a redirect without an address", 302, undefined, 1],
    ["a redirect to something that is no address", 302, "https://[", 1],
    ["a 300 with an address", 300, `${API}/y`, 1],
  ])("%s is an error", async (_case, code, location, times) => {
    const { fetch } = answers(status(code, location ? { location } : {}));
    expect(((await get(fetch)).error as HttpError).status).toBe(code);
    expect(fetch).toHaveBeenCalledTimes(times);
  });
});

describe("a download that GitHub sends elsewhere", () => {
  const LOG = "https://productionresultssa0.blob.core.windows.net/x?sig=SECRET";
  const isLogHost = (host: string) => host === "productionresultssa0.blob.core.windows.net";
  const redirect = (location?: string) => status(302, location ? { location } : {});
  const download = (fetch: typeof globalThis.fetch) =>
    settle(
      createHttpClient({ allowed: API, fetch }).download(
        `${API}/x`,
        { authorization: "Bearer token" },
        isLogHost,
      ),
    );

  test("the second request goes to the other host without the token", async () => {
    const { fetch } = answers(redirect(LOG), status(200));
    expect((await download(fetch)).value).toEqual({ body: "body", isCut: false });
    expect(fetch.mock.calls.map(([url]) => new Request(url).url)).toEqual([`${API}/x`, LOG]);
    expect(fetch.mock.calls[0][1]?.headers).toEqual({ authorization: "Bearer token" });
    expect([...new Headers(fetch.mock.calls[1][1]?.headers)]).toEqual([]);
    expect(fetch.mock.calls[1][1]?.redirect).toBe("manual");
  });

  test.each([
    ["another host", "https://evil.example/x"],
    ["the host without encryption", LOG.replace("https", "http")],
    ["another port", LOG.replace(".net/", ".net:8443/")],
    ["credentials in the address", LOG.replace("https://", "https://user@")],
    ["a password in the address", LOG.replace("https://", "https://:pw@")],
    ["the API itself", `${API}/user`],
    ["a relative address", "/x"],
    ["no address", undefined],
  ])("%s is refused, and not tried again", async (_case, location) => {
    const { fetch } = answers(redirect(location), status(200));
    const { error } = await download(fetch);
    expect(error?.message).toContain("refused");
    expect(error?.message).not.toContain("SECRET");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("a second redirect is an error", async () => {
    const { fetch } = answers(redirect(LOG), redirect(LOG));
    expect(((await download(fetch)).error as HttpError).status).toBe(302);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("an answer without a redirect is an error", async () => {
    const { fetch } = answers(status(200));
    expect(((await download(fetch)).error as HttpError).status).toBe(200);
  });

  test("an address outside the API is refused", async () => {
    const { fetch } = answers(status(200));
    const client = createHttpClient({ allowed: API, fetch });
    const { error } = await settle(client.download("https://evil.example/", {}, isLogHost));
    expect(error?.message).toContain("refused");
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a try after a failure asks for a new address, because the old one expires", async () => {
    const { fetch } = answers(redirect(LOG), status(503), redirect(LOG), status(200));
    expect((await download(fetch)).value).toEqual({ body: "body", isCut: false });
    expect(fetch.mock.calls.map(([url]) => new URL(new Request(url).url).host)).toEqual([
      "api.github.com",
      "productionresultssa0.blob.core.windows.net",
      "api.github.com",
      "productionresultssa0.blob.core.windows.net",
    ]);
  });

  test("an expired log is not tried again, and the error does not show the signature", async () => {
    const { fetch } = answers(redirect(LOG), status(404));
    const { error } = await download(fetch);
    expect(error?.message).toBe("productionresultssa0.blob.core.windows.net answered 404 for /x");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("only the end of a very large answer is kept", async () => {
    const line = `${"x".repeat(1023)}\n`;
    const body = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let index = 0; index < 5000; index++) {
              controller.enqueue(new TextEncoder().encode(line));
            }
            controller.enqueue(new TextEncoder().encode("é the end"));
            controller.close();
          },
        }),
      );
    const { fetch } = answers(redirect(LOG), body);
    const { body: value, isCut } = (await download(fetch)).value!;
    expect(isCut).toBe(true);
    expect(value.endsWith("é the end")).toBe(true);
    expect(value.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(value.length).toBeGreaterThan(4 * 1024 * 1024 - 2048);
    expect(value.startsWith("x".repeat(1023))).toBe(true);
  });
});

describe("the options of a client", () => {
  const client = (fetch: typeof globalThis.fetch, more = {}) =>
    createHttpClient({ allowed: API, fetch, ...more });
  const signal = new AbortController().signal;

  test("maxRetries limits the tries, and 0 leaves them to the caller", async () => {
    for (const maxRetries of [0, 1, 3]) {
      const { fetch } = answers(status(500));
      await settle(client(fetch, { maxRetries }).get(`${API}/x`, {}));
      expect(fetch).toHaveBeenCalledTimes(maxRetries + 1);
    }
    const { fetch } = answers(status(500));
    const attempt = () => client(fetch, { maxRetries: 0 }).get(`${API}/x`, {});
    await settle(withRetries(attempt, signal, { maxRetries: 2 }));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("timeoutMs replaces the 20 seconds", async () => {
    const fetch = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        }),
    );
    const start = Date.now();
    const options = { timeoutMs: 120_000, maxRetries: 0 };
    const { error } = await settle(client(fetch as never, options).get(`${API}/x`, {}));
    expect(Date.now() - start).toBe(120_000);
    expect(error!.message).toContain("120 seconds");
  });

  test("a signal ends a get, and the wait before its next try", async () => {
    const abort = new AbortController();
    const { fetch } = answers(status(500, { "retry-after": "100" }));
    setTimeout(() => abort.abort(), 1_000);
    const start = Date.now();
    await settle(client(fetch).get(`${API}/x`, {}, abort.signal));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBe(1_000);
  });

  test("the headers of a question can change for each try", async () => {
    const { fetch } = answers(status(500), status(200));
    let count = 0;
    const headers = async () => ({ authorization: `Bearer ${++count}` });
    await settle(client(fetch).ask(`${API}/x`, headers, {}, () => "", signal));
    const sent = fetch.mock.calls.map(([, init]) =>
      new Headers(init!.headers).get("authorization"),
    );
    expect(sent).toEqual(["Bearer 1", "Bearer 2"]);
  });

  test("x-should-retry: false ends the tries of a question", async () => {
    const { fetch } = answers(status(429, { "x-should-retry": "false", "retry-after": "1" }));
    const { error } = await settle(client(fetch).ask(`${API}/x`, {}, {}, () => "", signal));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ status: 429 });
  });

  test.each([
    [409, { "x-should-retry": "true" }, 5],
    [409, {}, 1],
    [500, { "x-should-retry": "false" }, 1],
    [403, { "x-should-retry": "true" }, 1],
  ])("a question that gets %i with %j is sent %i times", async (code, headers, times) => {
    const { fetch } = answers(status(code, headers));
    await settle(client(fetch).ask(`${API}/x`, {}, {}, () => "", signal));
    expect(fetch).toHaveBeenCalledTimes(times);
  });

  test.each([
    "https://api.openai.com/v1/messages",
    "https://attacker.example/",
    "http://api.anthropic.com/v1/messages",
  ])("a client for Anthropic sends nothing to %s", async (address) => {
    const { fetch } = answers(status(200));
    const anthropic = createHttpClient({ allowed: "https://api.anthropic.com", fetch });
    const { error } = await settle(anthropic.ask(address, {}, {}, () => "", signal));
    expect(error).toBeInstanceOf(Error);
    expect(fetch).not.toHaveBeenCalled();
  });
});
