import type { SupabaseClient } from "@supabase/supabase-js";
import type { Env } from "../config/env.js";
import { createSupabaseClient } from "../database/client.js";
import type { ClubsProvider } from "../providers/provider.interface.js";
import { OAuthTokenManager, hasMediaScope, parseScopes } from "../twitter/oauth.js";
import { SupabaseOAuthTokenStore, type OAuthTokenStore } from "../twitter/token-store.js";

export type CheckStatus = "pass" | "fail" | "skipped";

export interface IntegrationCheck {
  status: CheckStatus;
  detail: string;
  id?: string;
  username?: string;
}

export interface MediaAuthorizationReport {
  status: CheckStatus;
  scopeGranted: boolean | "unknown";
  /** What this check could confirm without uploading anything. */
  verified: string[];
  /** Capabilities that only a real media upload can confirm. */
  requiresLiveTest: string[];
  detail: string;
}

export interface ApiCheckReport {
  status: CheckStatus;
  mediaAuthorization: MediaAuthorizationReport;
  checks: {
    supabaseConnectivity: IntegrationCheck;
    requiredDatabaseTables: IntegrationCheck;
    encryptedXOAuthTokenAvailability: IntegrationCheck;
    xOAuthTokenDecryption: IntegrationCheck;
    xAccessToken: IntegrationCheck;
    authenticatedXAccount: IntegrationCheck;
    fcDataProvider: IntegrationCheck;
  };
}

export interface ApiCheckDependencies {
  supabase?: SupabaseClient | null;
  tokenStore?: OAuthTokenStore | null;
  tokenManager?: Pick<OAuthTokenManager, "getAccessTokenInfo"> | null;
  fetcher?: typeof fetch;
}

export const requiredDatabaseTables = [
  "clubs",
  "club_snapshots",
  "division_transitions",
  "division_observations",
  "matches",
  "players",
  "player_match_stats",
  "gaming_sessions",
  "club_records",
  "player_records",
  "detected_events",
  "tweet_queue",
  "published_tweets",
  "bot_settings",
  "bot_state",
  "bot_runs",
  "player_career_stats",
  "worker_locks",
  "x_oauth_tokens",
  "worker_health",
  "api_metric_buckets",
  "operational_incidents",
  "notification_outbox"
] as const;

const skipped = (detail: string): IntegrationCheck => ({ status: "skipped", detail });

export async function runApiChecks(
  env: Env,
  provider: ClubsProvider,
  dependencies: ApiCheckDependencies = {}
): Promise<ApiCheckReport> {
  const fetcher = dependencies.fetcher ?? fetch;
  const checks: ApiCheckReport["checks"] = {
    supabaseConnectivity: skipped("Supabase is not configured."),
    requiredDatabaseTables: skipped("Supabase connectivity was not verified."),
    encryptedXOAuthTokenAvailability: skipped("Supabase connectivity was not verified."),
    xOAuthTokenDecryption: skipped("No encrypted X OAuth token was checked."),
    xAccessToken: skipped("No decrypted X OAuth token was available."),
    authenticatedXAccount: skipped("X access-token validation was not completed."),
    fcDataProvider: skipped("FC data provider check was not completed.")
  };

  const supabaseConfigured = Boolean(env.SUPABASE_URL && env.SUPABASE_SECRET_KEY);
  let supabase = dependencies.supabase;
  if (supabase === undefined && supabaseConfigured) {
    try {
      supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
    } catch {
      supabase = null;
    }
  }

  if (supabaseConfigured && supabase) {
    try {
      const response = await fetcher(`${env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/`, {
        method: "GET",
        headers: { apikey: env.SUPABASE_SECRET_KEY, Accept: "application/openapi+json" },
        signal: AbortSignal.timeout(10_000)
      });
      checks.supabaseConnectivity = response.ok
        ? { status: "pass", detail: "Supabase REST API is reachable and accepted the configured key." }
        : { status: "fail", detail: `Supabase REST API returned HTTP ${response.status}.` };
    } catch {
      checks.supabaseConnectivity = { status: "fail", detail: "Could not reach the Supabase REST API." };
    }
  } else if (env.SUPABASE_URL || env.SUPABASE_SECRET_KEY) {
    checks.supabaseConnectivity = { status: "fail", detail: "SUPABASE_URL and SUPABASE_SECRET_KEY must both be configured." };
  }

  if (checks.supabaseConnectivity.status === "pass" && supabase) {
    const tableResults = await Promise.all(requiredDatabaseTables.map(async table => {
      try {
        const { error } = await supabase!.from(table).select("*", { head: true }).limit(0);
        return { table, ok: !error };
      } catch {
        return { table, ok: false };
      }
    }));
    const missingTables = tableResults.filter(result => !result.ok).map(result => result.table);
    checks.requiredDatabaseTables = missingTables.length === 0
      ? { status: "pass", detail: `All ${requiredDatabaseTables.length} required tables are available.` }
      : { status: "fail", detail: `Required tables are missing or inaccessible: ${missingTables.join(", ")}.` };

    try {
      const { data, error } = await supabase
        .from("x_oauth_tokens")
        .select("id")
        .eq("id", 1)
        .maybeSingle();
      if (error) {
        checks.encryptedXOAuthTokenAvailability = {
          status: "fail",
          detail: "Could not query the encrypted X OAuth token record."
        };
      } else if (!data) {
        checks.encryptedXOAuthTokenAvailability = {
          status: "fail",
          detail: "No encrypted X OAuth token is stored; run npm run bot:auth."
        };
      } else {
        checks.encryptedXOAuthTokenAvailability = {
          status: "pass",
          detail: "An encrypted X OAuth token record is present."
        };
      }
    } catch {
      checks.encryptedXOAuthTokenAvailability = {
        status: "fail",
        detail: "Could not query the encrypted X OAuth token record."
      };
    }
  }

  let decryptedTokenAvailable = false;
  let grantedScope: string | undefined;
  if (checks.encryptedXOAuthTokenAvailability.status === "pass") {
    if (!env.X_TOKEN_ENCRYPTION_KEY) {
      checks.xOAuthTokenDecryption = {
        status: "fail",
        detail: "X_TOKEN_ENCRYPTION_KEY is not configured."
      };
    } else {
      let tokenStore = dependencies.tokenStore;
      if (tokenStore === undefined && supabase) {
        try {
          tokenStore = new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY);
        } catch {
          tokenStore = null;
        }
      }
      if (!tokenStore) {
        checks.xOAuthTokenDecryption = {
          status: "fail",
          detail: "Encrypted token storage could not be initialized."
        };
      } else {
        try {
          const tokens = await tokenStore.load();
          decryptedTokenAvailable = tokens !== null;
          grantedScope = tokens?.scope;
          checks.xOAuthTokenDecryption = tokens
            ? { status: "pass", detail: "Stored X OAuth tokens decrypted successfully." }
            : { status: "fail", detail: "The encrypted X OAuth token record could not be loaded." };
        } catch {
          checks.xOAuthTokenDecryption = {
            status: "fail",
            detail: "Stored X OAuth tokens could not be decrypted with the configured encryption key."
          };
        }
      }
    }
  } else if (checks.supabaseConnectivity.status === "pass") {
    checks.xOAuthTokenDecryption = skipped("No encrypted X OAuth token record is available.");
  }

  if (decryptedTokenAvailable) {
    let tokenManager = dependencies.tokenManager;
    if (tokenManager === undefined) {
      const store = dependencies.tokenStore
        ?? (supabase && env.X_TOKEN_ENCRYPTION_KEY
          ? new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY)
          : null);
      tokenManager = store
        ? new OAuthTokenManager(
          { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
          store
        )
        : null;
    }

    if (!env.X_CLIENT_ID || !tokenManager) {
      checks.xAccessToken = { status: "fail", detail: "X_CLIENT_ID or token refresh configuration is unavailable." };
    } else {
      try {
        const access = await tokenManager.getAccessTokenInfo();
        const response = await fetcher("https://api.x.com/2/users/me?user.fields=id,username", {
          method: "GET",
          headers: { Authorization: `Bearer ${access.accessToken}`, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000)
        });
        if (!response.ok) {
          checks.xAccessToken = { status: "fail", detail: `X account verification returned HTTP ${response.status}.` };
          checks.authenticatedXAccount = { status: "fail", detail: "X did not confirm an authenticated account." };
        } else {
          checks.xAccessToken = {
            status: "pass",
            detail: access.refreshed
              ? "X access token was refreshed, persisted, and accepted."
              : "X access token is valid; no refresh was needed."
          };
          try {
            const payload = await response.json() as { data?: { id?: string; username?: string } };
            const id = payload.data?.id;
            const username = payload.data?.username;
            checks.authenticatedXAccount = id && username
              ? { status: "pass", detail: "Authenticated X account identified.", id, username }
              : { status: "fail", detail: "X returned no account ID or username." };
          } catch {
            checks.authenticatedXAccount = { status: "fail", detail: "X returned an invalid account identity response." };
          }
        }
      } catch {
        checks.xAccessToken = { status: "fail", detail: "X access token validation or refresh failed." };
        checks.authenticatedXAccount = skipped("X access-token validation did not complete.");
      }
    }
  }

  try {
    const result = await provider.check();
    checks.fcDataProvider = {
      status: result.ok ? "pass" : "fail",
      detail: result.ok
        ? `${provider.name} provider is ready. ${result.detail}`
        : `${provider.name} provider check failed. ${result.detail}`
    };
  } catch {
    checks.fcDataProvider = { status: "fail", detail: `${provider.name} provider check failed.` };
  }

  const mediaAuthorization = mediaAuthorizationReport(env, decryptedTokenAvailable, grantedScope);
  const statuses = [...Object.values(checks).map(check => check.status), ...(env.GRAPHICS_ENABLED ? [mediaAuthorization.status] : [])];
  const status: CheckStatus = statuses.includes("fail")
    ? "fail"
    : statuses.includes("skipped")
      ? "skipped"
      : "pass";
  return { status, mediaAuthorization, checks };
}

const LIVE_ONLY_CAPABILITIES = [
  "X accepts image uploads for this app and account (access tier and credits)",
  "Alt text submission via the media metadata endpoint",
  "Attaching an uploaded image to a post"
];

function mediaAuthorizationReport(env: Env, tokenAvailable: boolean, scope: string | undefined): MediaAuthorizationReport {
  const required = env.GRAPHICS_ENABLED;
  const base = { requiresLiveTest: LIVE_ONLY_CAPABILITIES };
  if (!tokenAvailable) {
    return { ...base, status: required ? "fail" : "skipped", scopeGranted: "unknown", verified: [], detail: "No decrypted X OAuth grant was available to inspect." };
  }
  const scopes = parseScopes(scope);
  if (scopes.length === 0) {
    return {
      ...base, status: required ? "fail" : "skipped", scopeGranted: "unknown", verified: [],
      detail: "The stored grant recorded no scopes, so media permission cannot be confirmed. Run npm run bot:auth."
    };
  }
  if (!hasMediaScope(scopes)) {
    return {
      ...base, status: required ? "fail" : "skipped", scopeGranted: false, verified: [],
      detail: `The stored grant lacks the media scope${required ? "" : " (needed only when GRAPHICS_ENABLED=true)"}. Run npm run bot:auth to reauthorize.`
    };
  }
  return {
    ...base, status: "pass", scopeGranted: true,
    verified: ["The stored OAuth grant includes the media scope"],
    detail: "The stored grant includes the media scope. No image was uploaded; run npm run bot:test-graphic to preview, then --confirm for the controlled live test."
  };
}
