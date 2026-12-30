import { createHttpClient, HttpError, markFinal, withRetries } from "../../http.ts";
import { type Env, getInput, maskSecret } from "../../runtime.ts";
import { isIn, isToken, parse, toProviderError } from "../answers.ts";
import { ProviderError } from "../types.ts";

// Workload Identity Federation: GitHub signs a token that says which workflow runs, and Anthropic
// exchanges it for an access token that works for some minutes. So no Anthropic key exists.
// https://platform.claude.com/docs/en/manage-claude/wif-providers/github-actions
//
// Both tokens stay in the memory of this process. They are never written to a file or an error.

export const API = "https://api.anthropic.com";
export const MAX_RETRIES = 3;
/** A token that is about to expire is replaced, so that it does not expire on the way. */
const REFRESH_MS = 60_000;
const HISTORY = "https://platform.claude.com/keys/workload-identity?tab=history";
const SETUP =
  "https://github.com/schalkneethling/dependency-triage#step-2-let-one-workflow-use-your-anthropic-organization";

// The fields of the exchange, and the inputs that hold them. Anthropic needs the first two always:
// https://platform.claude.com/docs/en/manage-claude/wif-reference#token-exchange-request
const REQUIRED = {
  federation_rule_id: "anthropic-federation-rule-id",
  organization_id: "anthropic-organization-id",
};
const INPUTS = {
  ...REQUIRED,
  service_account_id: "anthropic-service-account-id",
  workspace_id: "anthropic-workspace-id",
};

const readIds = (env: Env) =>
  Object.fromEntries(
    Object.entries(INPUTS).flatMap(([field, input]) => {
      const id = getInput(env, input);
      return id ? [[field, id]] : [];
    }),
  );

export function findProblem(env: Env): string {
  const ids = readIds(env);
  if (Object.keys(ids).length === 0) {
    return `Anthropic federation is not configured. The [setup guide](${SETUP}) explains how to do that`;
  }
  const missing = Object.entries(REQUIRED).find(([field]) => !ids[field]);
  if (missing) {
    return `the input \`${missing[1]}\` is empty, and Anthropic federation needs it`;
  }
  // GitHub sets both for a job that has the permission.
  return URL.canParse(env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "") &&
    isToken(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    ? ""
    : "the job does not have the permission `id-token: write`, which Anthropic federation needs";
}

/** Gives a function that returns the header for a request to Anthropic, with a token that works. */
export function createFederation({ env, fetch }: { env: Env; fetch: typeof globalThis.fetch }) {
  let accessToken = "";
  let expiresAt = 0;

  async function requestJwt(signal: AbortSignal): Promise<string> {
    const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL!);
    url.searchParams.set("audience", API);
    const github = createHttpClient({ allowed: url.origin, fetch, maxRetries: 0 });
    const headers = { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` };
    const { body } = await github.get(url.href, headers, signal);
    const jwt: unknown = parse(body)?.value;
    if (!isToken(jwt)) {
      throw markFinal(refused("GitHub sent no identity token"));
    }
    maskSecret(jwt);
    return jwt;
  }

  async function authenticate(signal: AbortSignal): Promise<void> {
    const anthropic = createHttpClient({ allowed: API, fetch, maxRetries: 0 });
    let hasJwt = false;
    // Anthropic accepts each of GitHub's tokens once, so each try needs a new one.
    const attempt = async () => {
      hasJwt = false;
      const assertion = await requestJwt(signal);
      hasJwt = true;
      const grant = {
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
        ...readIds(env),
      };
      return anthropic.ask(`${API}/v1/oauth/token`, {}, grant, () => "", signal);
    };
    let body: string;
    try {
      body = await withRetries(attempt, signal, { maxRetries: MAX_RETRIES });
    } catch (error) {
      throw explain(error, hasJwt);
    }
    const { access_token: token, expires_in: seconds } = parse(body) ?? {};
    if (!isToken(token) || !isIn(seconds, Number.MAX_SAFE_INTEGER)) {
      throw refused("the answer of Anthropic to the token exchange was not valid");
    }
    maskSecret(token);
    accessToken = token;
    expiresAt = Date.now() + seconds * 1000;
  }

  // Conversations run at the same time, and one new token is enough for all of them.
  let signIn: Promise<void> | undefined;
  return async (signal: AbortSignal) => {
    if (Date.now() >= expiresAt - REFRESH_MS) {
      signIn ??= authenticate(signal).finally(() => (signIn = undefined));
      try {
        await signIn;
      } catch (error) {
        throw markFinal(error); // It had its own tries.
      }
    }
    return { authorization: `Bearer ${accessToken}` };
  };
}

const refused = (reason: string) => new ProviderError("auth", reason, { reason, isFree: true });

function explain(error: unknown, hasJwt: boolean): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  const status = error instanceof HttpError ? error.status : 0;
  if (!hasJwt) {
    return status >= 400 && status < 500 && status !== 429
      ? refused(`GitHub refused to sign an identity token (${status})`)
      : withReason(error, "GitHub did not sign an identity token");
  }
  if (status === 401) {
    return refused(
      `the Anthropic federation rule refused this run. The [authentication history](${HISTORY}) shows why`,
    );
  }
  if (status >= 400 && status < 500 && status !== 429) {
    return refused(
      `Anthropic did not accept the token exchange (${status}). Check the four \`anthropic-\` inputs`,
    );
  }
  return withReason(error, "Anthropic did not answer the token exchange");
}

function withReason(error: unknown, text: string): ProviderError {
  const { kind, message } = toProviderError(error, {});
  return new ProviderError(kind, message, {
    reason: error instanceof HttpError ? `${text} (${error.status})` : text,
    isFree: true,
  });
}
