// Every request the Action makes goes through this file: one allowlist, and one policy for timeouts
// and retries. Each client can reach only the base URL it was created for.

const TIMEOUT_MS = 20_000;
const MAX_RETRIES = 4;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
// A longer Retry-After would outlast the job, so the request fails instead of waiting.
const MAX_RETRY_AFTER_MS = 120_000;
// A log can be larger than the memory of the runner. What failed is near its end.
const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024;

// The message has the status and the path, never the response body, because errors are printed and
// the body is untrusted.
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly location: string | null;
  /** Anthropic says with this header whether another try can help. */
  readonly shouldRetry: string | null;
  /** What `ask` read from the body. It is untrusted. */
  readonly type: string;

  constructor(url: URL, response: Response, type = "") {
    super(`${url.host} answered ${response.status} for ${url.pathname}`);
    this.name = "HttpError";
    this.status = response.status;
    this.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    this.location = response.headers.get("location");
    this.shouldRetry = response.headers.get("x-should-retry");
    this.type = type;
  }
}

/** A request that this file does not send. Trying again would give the same result. */
class RefusedError extends Error {
  constructor(reason: string) {
    super(`Request refused: ${reason}`);
  }
}

export function createHttpClient({
  allowed,
  fetch,
  timeoutMs = TIMEOUT_MS,
  maxRetries = MAX_RETRIES,
}: {
  allowed: string;
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
  /** With 0, the caller can put several requests into one `withRetries`. */
  maxRetries?: number;
}) {
  const base = new URL(allowed);
  if (base.protocol !== "https:") {
    throw new Error(`${base.origin} must use https, because requests carry a token`);
  }
  const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;

  function check(address: string): URL {
    const url = new URL(address);
    if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) {
      throw new RefusedError(`${url.origin} is outside ${base.href}`);
    }
    return url;
  }

  /** Sends one request. `read` gets every answer with an expected status. */
  async function send<T>(
    url: URL,
    request: { headers: Record<string, string>; method?: string; body?: string },
    expected: number | "ok" | "any",
    read: (response: Response) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort(new Error(`${url.host} gave no answer within ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    try {
      // A redirect could lead outside the allowlist, so it is an error here. `get` and `download`
      // look at where it leads.
      const response = await fetch(url, {
        ...request,
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      });
      const isExpected =
        expected === "any" || (expected === "ok" ? response.ok : response.status === expected);
      if (!isExpected) {
        await response.body?.cancel();
        throw new HttpError(url, response);
      }
      // Read inside the try, so the timeout also covers a body that stalls.
      return await read(response);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /**
     * Reads an address, and follows one redirect that stays inside the allowlist. GitHub answers
     * with one for a repository that was renamed, and asks clients to follow it:
     * https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#follow-redirects
     */
    async get(address: string, headers: Record<string, string>, signal?: AbortSignal) {
      const url = check(address);
      const read = (from: URL) =>
        send(
          from,
          { headers },
          "ok",
          async (response) => ({ body: await response.text(), headers: response.headers }),
          signal,
        );
      const attempt = async () => {
        try {
          return await read(url);
        } catch (error) {
          const location =
            error instanceof HttpError && [301, 302, 307, 308].includes(error.status)
              ? error.location
              : null;
          if (location === null || !URL.canParse(location, url.href)) {
            throw error;
          }
          return read(check(new URL(location, url).href));
        }
      };
      return withRetries(attempt, signal, { maxRetries });
    },

    /**
     * Sends a change. Only a DELETE is sent again here. What another request should say can change
     * during the wait, so whoever sends it decides again, inside its own `withRetries`. A POST that
     * failed may still have been applied, so that is allowed only when a rate limit refused it.
     */
    async write(
      method: "POST" | "PATCH" | "DELETE",
      address: string,
      headers: Record<string, string>,
      body?: unknown,
    ): Promise<void> {
      const url = check(address);
      const request = {
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      };
      const attempt = () => send(url, request, "ok", (response) => response.body?.cancel());
      if (method === "DELETE") {
        await withRetries(attempt, undefined, { maxRetries });
        return;
      }
      try {
        await attempt();
      } catch (error) {
        throw method === "POST" && !isRateLimit(error) ? markFinal(error) : error;
      }
    },

    /**
     * Sends a question to an API that takes it as a POST. It changes nothing there, so it is sent
     * again as in `get`. `readType` finds the kind of an error in the body of the answer. `signal`
     * ends the request, and the wait before the next one. `headers` can be a function, which is
     * called for each request, because a token can expire during the wait.
     */
    async ask(
      address: string,
      headers: Record<string, string> | (() => Promise<Record<string, string>>),
      question: unknown,
      readType: (body: string) => string,
      signal: AbortSignal,
      onRetry?: () => boolean | Promise<boolean>,
    ): Promise<string> {
      const url = check(address);
      const body = JSON.stringify(question);
      const read = async (response: Response) => {
        if (response.ok) {
          return response.text();
        }
        // The status says enough when the body cannot be read.
        const body = await response.text().catch(() => "");
        const error = new HttpError(url, response, readType(body));
        // Only GitHub uses 403 for a rate limit. Here it says that the key does not work.
        throw error.status === 403 ? markFinal(error) : error;
      };
      const attempt = async () => {
        const own = typeof headers === "function" ? await headers() : headers;
        const request = {
          method: "POST",
          headers: { ...own, "content-type": "application/json" },
          body,
        };
        return send(url, request, "any", read, signal);
      };
      return withRetries(attempt, signal, { maxRetries, onRetry });
    },

    /**
     * Reads a file that the API keeps on another host, to which it answers with a redirect. The
     * host must pass `isAllowed`, for this one request, and it gets no headers, because the token
     * is only for the API. A large file is cut at its start.
     */
    async download(
      address: string,
      headers: Record<string, string>,
      isAllowed: (host: string) => boolean,
    ) {
      const url = check(address);
      // Each try asks for a new address, because GitHub's are valid for one minute.
      const attempt = async () => {
        const location = await send(url, { headers }, 302, async (response) => {
          await response.body?.cancel();
          return response.headers.get("location") ?? "";
        });
        const target = URL.canParse(location) ? new URL(location) : null;
        const isPlain =
          target?.protocol === "https:" && !target.port && !target.username && !target.password;
        if (!target || !isPlain || !isAllowed(target.hostname)) {
          throw new RefusedError(`the redirect leads to ${target?.origin ?? "no address"}`);
        }
        return send(target, { headers: {} }, "ok", readEnd);
      };
      return withRetries(attempt, undefined, { maxRetries });
    },
  };
}

// The errors after which nothing is sent again, also not by a `withRetries` around another one.
const finalErrors = new WeakSet<Error>();

export function markFinal(error: unknown) {
  if (error instanceof Error) {
    finalErrors.add(error);
  }
  return error;
}

/** `onRetry` is called right before each new try, and prevents it by returning false. */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  {
    maxRetries = MAX_RETRIES,
    onRetry,
  }: { maxRetries?: number; onRetry?: () => boolean | Promise<boolean> } = {},
): Promise<T> {
  if (maxRetries === 0) {
    return attempt(); // The error is not final, because the caller decides about it.
  }
  for (let retries = 0; ; retries++) {
    try {
      return await attempt();
    } catch (error) {
      const wait = retries < maxRetries ? retryDelay(error, retries) : null;
      if (wait === null || !(await sleep(wait, signal)) || (await onRetry?.()) === false) {
        throw markFinal(error);
      }
    }
  }
}

/** Returns false when the signal ended the wait. */
function sleep(milliseconds: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve(!signal?.aborted);
    };
    const timer = setTimeout(end, signal?.aborted ? 0 : milliseconds);
    signal?.addEventListener("abort", end);
  });
}

/** Reads the last part of a body as text, from the start of a line, and says whether it was cut. */
async function readEnd(response: Response): Promise<{ body: string; isCut: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let total = 0;
  for await (const chunk of response.body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    total += chunk.length;
    while (size - chunks[0]!.length >= MAX_DOWNLOAD_BYTES) {
      size -= chunks.shift()!.length;
    }
  }
  const text = Buffer.concat(chunks).subarray(-MAX_DOWNLOAD_BYTES).toString("utf8");
  const isCut = total > MAX_DOWNLOAD_BYTES;
  return { body: isCut ? text.slice(text.indexOf("\n") + 1) : text, isCut };
}

/** GitHub answers 403 with Retry-After when a secondary rate limit is reached. */
const isRateLimit = (error: unknown) =>
  error instanceof HttpError &&
  (error.status === 429 || (error.status === 403 && error.retryAfterMs !== null));

/** The milliseconds to wait before trying again, or null when trying again is pointless. */
function retryDelay(error: unknown, retries: number): number | null {
  if (error instanceof RefusedError || (error instanceof Error && finalErrors.has(error))) {
    return null;
  }
  if (error instanceof HttpError) {
    // The header goes before the status: https://platform.claude.com/docs/en/api/errors
    if (error.shouldRetry === "false") {
      return null;
    }
    if (error.shouldRetry !== "true" && !isRateLimit(error) && error.status < 500) {
      return null;
    }
    if (error.retryAfterMs !== null) {
      return error.retryAfterMs <= MAX_RETRY_AFTER_MS ? error.retryAfterMs : null;
    }
  }
  return Math.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retries);
}

/** Retry-After is a number of seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const milliseconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(milliseconds) ? null : Math.max(0, milliseconds);
}
