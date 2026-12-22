// Every request the Action makes goes through this file: one allowlist, one timeout, and one
// retry policy. Each client can reach only the base URL it was created for.

const TIMEOUT_MS = 20_000;
const MAX_RETRIES = 4;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
// A longer Retry-After would outlast the job, so the request fails instead of waiting.
const MAX_RETRY_AFTER_MS = 120_000;

// Carries the status and the path, never the response body, because errors are printed and the
// body is untrusted.
export class HttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;

  constructor(url: URL, response: Response) {
    super(`${url.host} answered ${response.status} for ${url.pathname}`);
    this.name = "HttpError";
    this.status = response.status;
    this.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  }
}

export function createHttpClient({
  allowed,
  fetch,
}: {
  allowed: string;
  fetch: typeof globalThis.fetch;
}) {
  const base = new URL(allowed);
  if (base.protocol !== "https:") {
    throw new Error(`${base.origin} must use https, because requests carry a token`);
  }
  const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;

  async function send(url: URL, headers: Record<string, string>) {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      abort.abort(new Error(`${url.host} gave no answer within ${TIMEOUT_MS / 1000} seconds`));
    }, TIMEOUT_MS);
    try {
      // A redirect could lead outside the allowlist, so it is reported as an error, not followed.
      const response = await fetch(url, { headers, redirect: "manual", signal: abort.signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new HttpError(url, response);
      }
      // Read inside the try, so the timeout also covers a body that stalls.
      return { body: await response.text(), headers: response.headers };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async get(address: string, headers: Record<string, string>) {
      const url = new URL(address);
      if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) {
        throw new Error(`Request refused: ${url.origin} is outside ${base.href}`);
      }
      for (let retries = 0; ; retries++) {
        try {
          return await send(url, headers);
        } catch (error) {
          const wait = retries < MAX_RETRIES ? retryDelay(error, retries) : null;
          if (wait === null) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    },
  };
}

/** The milliseconds to wait before trying again, or null when trying again is pointless. */
function retryDelay(error: unknown, retries: number): number | null {
  if (error instanceof HttpError) {
    // GitHub answers 403 with Retry-After when a secondary rate limit is reached.
    const rateLimited =
      error.status === 429 || (error.status === 403 && error.retryAfterMs !== null);
    if (!rateLimited && error.status < 500) {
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
