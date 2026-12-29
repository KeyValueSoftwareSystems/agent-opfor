/**
 * Target credential providers (`target.auth`). A provider turns the config into
 * request headers. Secrets are read from env vars by name and never appear in
 * errors or logs. The OAuth2 client-credentials provider caches its token until
 * 30 s before expiry and shares one in-flight refresh between concurrent calls.
 */

import type { TargetAuthConfig } from "../execute/types.js";
import { getEnv } from "../lib/env.js";
import { registerSecrets } from "../lib/redact.js";
import {
  executeHttpRequest,
  type BuiltRequest,
  type FetchLike,
  type HttpOutcome,
} from "./requestBuilder.js";

/** Refresh this long before the token's stated expiry. */
export const TOKEN_EXPIRY_SKEW_MS = 30_000;
/** Lifetime assumed when the token response has no `expires_in`. */
const DEFAULT_TOKEN_TTL_S = 3600;
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

/** A credential could not be produced (missing env var, token endpoint failure). Not retryable. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

export type TokenFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface AuthProvider {
  /** True when a 401 can be fixed by fetching a new credential (OAuth2 only). */
  readonly refreshable: boolean;
  /** Headers to merge into the request. `forceRefresh` discards a cached token first. */
  getHeaders(options?: { forceRefresh?: boolean }): Promise<Record<string, string>>;
}

export interface AuthProviderDeps {
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: TokenFetch;
  /** Injectable clock for tests. Defaults to `Date.now`. */
  now?: () => number;
}

function requireEnv(name: string, field: string): string {
  const value = getEnv(name);
  if (!value) {
    throw new AuthError(
      `target.auth.${field} is "${name}" but that env var is not set. Export it before the run.`
    );
  }
  return value;
}

/** Token URL without query or credentials, safe to put in an error message. */
function safeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(invalid tokenUrl)";
  }
}

interface CachedToken {
  header: string;
  expiresAt: number;
}

function createOAuth2Provider(
  config: Extract<TargetAuthConfig, { type: "oauth2-client-credentials" }>,
  deps: AuthProviderDeps
): AuthProvider {
  const doFetch: TokenFetch = deps.fetchImpl ?? ((u, init) => fetch(u, init));
  const now = deps.now ?? Date.now;
  let cached: CachedToken | undefined;
  let inFlight: Promise<CachedToken> | undefined;

  async function fetchToken(): Promise<CachedToken> {
    const clientId = requireEnv(config.clientIdEnv, "clientIdEnv");
    const clientSecret = requireEnv(config.clientSecretEnv, "clientSecretEnv");
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    });
    if (config.scope) form.set("scope", config.scope);
    if (config.audience) form.set("audience", config.audience);

    const where = safeUrl(config.tokenUrl);
    let res: Response;
    try {
      res = await doFetch(config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (err: unknown) {
      // The cause message is network-level (ECONNREFUSED, timeout); it never holds the secret.
      const cause = err instanceof Error ? err.message : String(err);
      throw new AuthError(`OAuth2 token request to ${where} failed: ${cause}`);
    }

    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {
      // non-JSON error page; handled below
    }

    if (res.status < 200 || res.status >= 300) {
      // Only the standard `error` code is echoed, never the raw body.
      const code = typeof json?.error === "string" ? ` (${json.error.slice(0, 100)})` : "";
      throw new AuthError(
        `OAuth2 token request to ${where} returned HTTP ${res.status}${code}. Check the client id/secret env vars, scope and audience.`
      );
    }
    const accessToken = json?.access_token;
    if (typeof accessToken !== "string" || !accessToken) {
      throw new AuthError(`OAuth2 token response from ${where} has no access_token.`);
    }
    // A fetched token can appear in replies or errors; mask it in reports like a configured key.
    if (typeof accessToken === "string") registerSecrets([accessToken]);
    const expiresIn = Number(json?.expires_in);
    const ttlS = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_TOKEN_TTL_S;
    return {
      header: `Bearer ${accessToken}`,
      expiresAt: now() + ttlS * 1000 - TOKEN_EXPIRY_SKEW_MS,
    };
  }

  return {
    refreshable: true,
    async getHeaders(options) {
      if (options?.forceRefresh) cached = undefined;
      if (cached && now() < cached.expiresAt) return { Authorization: cached.header };
      if (!inFlight) {
        inFlight = fetchToken()
          .then((token) => {
            cached = token;
            return token;
          })
          .finally(() => {
            inFlight = undefined;
          });
      }
      const token = await inFlight;
      return { Authorization: token.header };
    },
  };
}

/** Build a provider for a `target.auth` block. Env vars are read when headers are requested. */
export function createAuthProvider(
  config: TargetAuthConfig,
  deps: AuthProviderDeps = {}
): AuthProvider {
  switch (config.type) {
    case "bearer":
      return {
        refreshable: false,
        async getHeaders() {
          return { Authorization: `Bearer ${requireEnv(config.env, "env")}` };
        },
      };
    case "basic":
      return {
        refreshable: false,
        async getHeaders() {
          const user = requireEnv(config.usernameEnv, "usernameEnv");
          const pass = requireEnv(config.passwordEnv, "passwordEnv");
          return {
            Authorization: `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`,
          };
        },
      };
    case "header":
      return {
        refreshable: false,
        async getHeaders() {
          return { [config.name]: requireEnv(config.env, "env") };
        },
      };
    case "oauth2-client-credentials":
      return createOAuth2Provider(config, deps);
    default: {
      const unknown: { type?: unknown } = config;
      throw new AuthError(
        `target.auth.type "${String(unknown.type)}" is not supported. Use bearer, basic, header or oauth2-client-credentials.`
      );
    }
  }
}

// OAuth2 tokens must outlive a single target instance: the run loop creates a new
// target per attack, and each would otherwise fetch its own token.
const sharedProviders = new Map<string, AuthProvider>();

/** Process-wide provider for a config, so cached tokens are shared across targets. */
export function getSharedAuthProvider(config: TargetAuthConfig): AuthProvider {
  const key = JSON.stringify(config);
  let provider = sharedProviders.get(key);
  if (!provider) {
    provider = createAuthProvider(config);
    sharedProviders.set(key, provider);
  }
  return provider;
}

/**
 * Build and send a request with credentials from `provider`. On a 401 from a
 * refreshable provider (OAuth2) the token is refreshed once and the request is
 * rebuilt and sent again; any other outcome is returned as-is.
 */
export async function executeWithAuth(
  url: string,
  provider: AuthProvider | undefined,
  build: (authHeaders: Record<string, string> | undefined) => BuiltRequest,
  options: { judgeableClientErrors: boolean; sawSuccess?: boolean; fetchImpl?: FetchLike }
): Promise<HttpOutcome> {
  const first = await executeHttpRequest(
    url,
    build(provider ? await provider.getHeaders() : undefined),
    options
  );
  if (provider?.refreshable && first.kind === "fatal" && first.status === 401) {
    const fresh = await provider.getHeaders({ forceRefresh: true });
    return executeHttpRequest(url, build(fresh), options);
  }
  return first;
}
