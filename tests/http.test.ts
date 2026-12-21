import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { createHttpClient, HttpError } from "../src/http.ts";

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

  test("a redirect is an error, never followed", async () => {
    const { fetch } = answers(status(302, { location: "https://evil.example/" }));
    const { error } = await settle(createHttpClient({ allowed: API, fetch }).get(`${API}/x`, {}));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.redirect).toBe("manual");
    expect((error as HttpError).status).toBe(302);
  });
});
