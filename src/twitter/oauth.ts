import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthTokenStore, OAuthTokens } from "./token-store.js";

const TOKEN_URL = "https://api.x.com/2/oauth2/token";
const AUTHORIZE_URL = "https://twitter.com/i/oauth2/authorize";
export const OAUTH_SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access", "media"] as const;
export const MEDIA_SCOPE = "media";
// X documents media.write as a deprecated alias that existing tokens keep working with.
const MEDIA_SCOPE_ALIAS = "media.write";
const SCOPES = OAUTH_SCOPES;

export function parseScopes(scope: string | undefined): string[] {
  return (scope ?? "").split(/[\s,]+/u).filter(Boolean);
}

export function hasMediaScope(scopes: readonly string[]): boolean {
  return scopes.includes(MEDIA_SCOPE) || scopes.includes(MEDIA_SCOPE_ALIAS);
}

/** Scopes required by the current authorization flow that a stored grant does not include. */
export function missingScopes(scope: string | undefined): string[] {
  const granted = parseScopes(scope);
  return OAUTH_SCOPES.filter(required => required === MEDIA_SCOPE ? !hasMediaScope(granted) : !granted.includes(required));
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createAuthorizationUrl(config: OAuthConfig, state: string, challenge: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", SCOPES.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export function secureStateMatches(expected: string, actual: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

async function tokenRequest(
  config: OAuthConfig,
  parameters: URLSearchParams,
  fetcher: typeof fetch
): Promise<OAuthTokens> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json"
  };
  if (config.clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
  } else {
    parameters.set("client_id", config.clientId);
  }
  const response = await fetcher(TOKEN_URL, { method: "POST", headers, body: parameters });
  if (!response.ok) {
    let details: { error?: string } = {};
    try {
      details = await response.json() as { error?: string };
    } catch {
      details = {};
    }
    throw new Error(`X OAuth token request failed (HTTP ${response.status}${details.error ? `: ${details.error}` : ""}).`);
  }
  const data = await response.json() as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  };
  if (!data.access_token || !data.expires_in) throw new Error("X OAuth response is missing an access token or expiry.");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? "",
    expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString(),
    scope: data.scope ?? "",
    tokenType: data.token_type ?? "bearer"
  };
}

export async function exchangeAuthorizationCode(
  config: OAuthConfig,
  code: string,
  verifier: string,
  fetcher: typeof fetch = fetch
): Promise<OAuthTokens> {
  const parameters = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.redirectUri,
    code_verifier: verifier
  });
  return tokenRequest(config, parameters, fetcher);
}

export class OAuthTokenManager {
  private refreshInProgress?: Promise<OAuthTokens>;

  constructor(
    private readonly config: OAuthConfig,
    private readonly store: OAuthTokenStore,
    private readonly fetcher: typeof fetch = fetch
  ) {}

  async getAccessToken(): Promise<string> {
    const result = await this.getAccessTokenInfo();
    return result.accessToken;
  }

  async getAccessTokenInfo(): Promise<{ accessToken: string; refreshed: boolean }> {
    const current = await this.store.load();
    if (!current) throw new Error("No X OAuth tokens are stored. Run npm run bot:auth first.");
    if (new Date(current.expiresAt).getTime() > Date.now() + 60_000) {
      return { accessToken: current.accessToken, refreshed: false };
    }
    const refreshed = await this.refresh(current);
    return { accessToken: refreshed.accessToken, refreshed: true };
  }

  /** Scopes recorded with the stored grant; null when no token is stored. Empty when the grant recorded none. */
  async getGrantedScopes(): Promise<string[] | null> {
    const current = await this.store.load();
    return current ? parseScopes(current.scope) : null;
  }

  /** Refreshes the access token now (e.g. after X rejected it), independent of the stored expiry. */
  async forceRefresh(): Promise<string> {
    const current = await this.store.load();
    if (!current) throw new Error("No X OAuth tokens are stored. Run npm run bot:auth first.");
    return (await this.refresh(current)).accessToken;
  }

  private async refresh(current: OAuthTokens): Promise<OAuthTokens> {
    if (!this.refreshInProgress) {
      this.refreshInProgress = this.refreshNow(current).finally(() => {
        this.refreshInProgress = undefined;
      });
    }
    return this.refreshInProgress;
  }

  private async refreshNow(current: OAuthTokens): Promise<OAuthTokens> {
    if (!current.refreshToken) throw new Error("X OAuth refresh token is unavailable. Run npm run bot:auth again.");
    const parameters = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: current.refreshToken
    });
    const response = await tokenRequest(this.config, parameters, this.fetcher);
    // A refresh response that omits the scope must not erase the scopes recorded at authorization.
    const updated = { ...response, refreshToken: response.refreshToken || current.refreshToken, scope: response.scope || current.scope };
    await this.store.save(updated);
    return updated;
  }
}
