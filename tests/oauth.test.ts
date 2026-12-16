import { describe, expect, it, vi } from "vitest";
import { createAuthorizationUrl, createPkcePair, exchangeAuthorizationCode, OAuthTokenManager } from "../src/twitter/oauth.js";
import type { OAuthTokenStore, OAuthTokens } from "../src/twitter/token-store.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";

class MemoryTokenStore implements OAuthTokenStore {
  constructor(public tokens: OAuthTokens | null) {}
  async load() { return this.tokens; }
  async save(tokens: OAuthTokens) { this.tokens = tokens; }
}

const config = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "http://127.0.0.1:8080/callback"
};

describe("X OAuth 2.0 PKCE", () => {
  it("creates an authorization URL with PKCE and required scopes", () => {
    const { challenge } = createPkcePair();
    const url = new URL(createAuthorizationUrl(config, "csrf-state", challenge));
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain("offline.access");
    expect(url.searchParams.get("scope")?.split(" ")).toContain("media");
    expect(url.searchParams.get("redirect_uri")).toBe(config.redirectUri);
  });

  it("exchanges the authorization code with the PKCE verifier and redirect URI", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      access_token: "access",
      refresh_token: "refresh",
      expires_in: 3600,
      scope: "tweet.write offline.access",
      token_type: "bearer"
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    await expect(exchangeAuthorizationCode(config, "auth-code", "pkce-verifier", fetcher))
      .resolves.toMatchObject({ accessToken: "access", refreshToken: "refresh" });
    const request = fetcher.mock.calls[0]?.[1];
    expect(request?.body?.toString()).toContain("code_verifier=pkce-verifier");
    expect(request?.body?.toString()).toContain("redirect_uri=http%3A%2F%2F127.0.0.1%3A8080%2Fcallback");
  });

  it("refreshes expiring tokens and persists rotated refresh tokens", async () => {
    const store = new MemoryTokenStore({
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      scope: "tweet.write offline.access",
      tokenType: "bearer"
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 3600,
      token_type: "bearer"
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const manager = new OAuthTokenManager(config, store, fetcher);

    await expect(manager.getAccessToken()).resolves.toBe("new-access");
    expect(store.tokens?.refreshToken).toBe("new-refresh");
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.x.com/2/oauth2/token",
      expect.objectContaining({ method: "POST" })
    );
    const request = fetcher.mock.calls[0]?.[1];
    expect(request?.headers).toHaveProperty("Authorization", `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
  });

  it("publishes with an OAuth 2.0 bearer token", async () => {
    const store = new MemoryTokenStore({
      accessToken: "current-access",
      refreshToken: "current-refresh",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scope: "tweet.write",
      tokenType: "bearer"
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: { id: "tweet-123" } }), {
      status: 201,
      headers: { "Content-Type": "application/json" }
    }));
    const manager = new OAuthTokenManager(config, store);
    const publisher = new TwitterPublisher(manager, {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      dryRun: false,
      botEnabled: true
    }, fetcher);

    await expect(publisher.publish("Full time!")).resolves.toEqual({ ok: true, tweetId: "tweet-123" });
    expect(fetcher).toHaveBeenCalledWith("https://api.x.com/2/tweets", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer current-access" })
    }));
  });
});
