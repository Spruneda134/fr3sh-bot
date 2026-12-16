import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { runApiChecks, requiredDatabaseTables } from "../src/diagnostics/api-check.js";
import { MockProvider } from "../src/providers/mock.provider.js";
import type { OAuthTokenStore, OAuthTokens } from "../src/twitter/token-store.js";

class TestTokenStore implements OAuthTokenStore {
  constructor(private readonly tokens: OAuthTokens) {}
  async load() { return this.tokens; }
  async save() {}
}

describe("API integration checks", () => {
  it("reports unconfigured services as skipped and still checks the configured provider", async () => {
    const report = await runApiChecks(loadEnv({}), new MockProvider());

    expect(report.status).toBe("skipped");
    expect(report.checks.supabaseConnectivity.status).toBe("skipped");
    expect(report.checks.encryptedXOAuthTokenAvailability.status).toBe("skipped");
    expect(report.checks.fcDataProvider.status).toBe("pass");
  });

  it("checks connectivity, tables, token decryption, X identity, and avoids writes", async () => {
    const databaseMethods: string[] = [];
    const databaseFetch: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const method = init?.method ?? request?.method ?? "GET";
      databaseMethods.push(method);
      const url = new URL(request?.url ?? String(input));
      if (method === "HEAD") return new Response(null, { status: 200 });
      if (url.pathname.endsWith("/x_oauth_tokens")) {
        return new Response(JSON.stringify({ id: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(null, { status: 200 });
    };
    const supabase = createClient("https://project.supabase.co", "sb_secret_test", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: databaseFetch }
    });
    const tokens: OAuthTokens = {
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      scope: "tweet.read tweet.write users.read offline.access",
      tokenType: "bearer"
    };
    const externalFetch = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname === "/rest/v1/") return new Response(null, { status: 200 });
      if (url.pathname === "/2/users/me") {
        return new Response(JSON.stringify({ data: { id: "x-user-id", username: "fr3shfc" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(null, { status: 404 });
    });
    const env = loadEnv({
      SUPABASE_URL: "https://project.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_test",
      X_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
      X_CLIENT_ID: "x-client"
    });
    const report = await runApiChecks(env, new MockProvider(), {
      supabase,
      tokenStore: new TestTokenStore(tokens),
      tokenManager: { getAccessTokenInfo: async () => ({ accessToken: tokens.accessToken, refreshed: true }) },
      fetcher: externalFetch
    });

    expect(report.status).toBe("pass");
    expect(report.checks.supabaseConnectivity.status).toBe("pass");
    expect(report.checks.requiredDatabaseTables.detail).toContain(`${requiredDatabaseTables.length} required tables`);
    expect(report.checks.encryptedXOAuthTokenAvailability.status).toBe("pass");
    expect(report.checks.xOAuthTokenDecryption.status).toBe("pass");
    expect(report.checks.xAccessToken.detail).toContain("refreshed");
    expect(report.checks.authenticatedXAccount).toMatchObject({
      status: "pass",
      id: "x-user-id",
      username: "fr3shfc"
    });
    expect(databaseMethods.every(method => method === "HEAD" || method === "GET")).toBe(true);
    expect(externalFetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("reports media authorization separately and only fails on it when graphics are enabled", async () => {
    const run = async (scope: string, graphics: string) => {
      const tokens: OAuthTokens = {
        accessToken: "a", refreshToken: "r", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), scope, tokenType: "bearer"
      };
      const env = loadEnv({
        X_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), X_CLIENT_ID: "c", GRAPHICS_ENABLED: graphics,
        SUPABASE_URL: "https://project.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_test"
      });
      const supabase = createClient("https://project.supabase.co", "sb_secret_test", {
        auth: { persistSession: false, autoRefreshToken: false },
        global: {
          fetch: async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? (input instanceof Request ? input.method : "GET");
            return method !== "HEAD" && url.pathname.endsWith("/x_oauth_tokens")
              ? new Response(JSON.stringify({ id: 1 }), { status: 200, headers: { "Content-Type": "application/json" } })
              : new Response(null, { status: 200 });
          }
        }
      });
      return runApiChecks(env, new MockProvider(), {
        supabase, tokenStore: new TestTokenStore(tokens),
        tokenManager: { getAccessTokenInfo: async () => ({ accessToken: "a", refreshed: false }) },
        fetcher: async () => new Response(JSON.stringify({ data: { id: "1", username: "u" } }), { status: 200 })
      });
    };
    const lacking = await run("tweet.read tweet.write users.read offline.access", "true");
    expect(lacking.mediaAuthorization).toMatchObject({ status: "fail", scopeGranted: false });
    expect(lacking.status).toBe("fail");
    expect((await run("tweet.read tweet.write users.read offline.access", "false")).mediaAuthorization.status).toBe("skipped");
    const granted = await run("tweet.read tweet.write users.read offline.access media", "true");
    expect(granted.mediaAuthorization).toMatchObject({ status: "pass", scopeGranted: true });
    expect(granted.mediaAuthorization.requiresLiveTest.length).toBeGreaterThan(0);
  });
});