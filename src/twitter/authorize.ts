import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { createAuthorizationUrl, createPkcePair, exchangeAuthorizationCode, missingScopes, parseScopes, secureStateMatches, type OAuthConfig } from "./oauth.js";
import type { OAuthTokenStore } from "./token-store.js";

export async function authorizeX(config: OAuthConfig, store: OAuthTokenStore, timeoutMs = 5 * 60_000): Promise<void> {
  const redirect = new URL(config.redirectUri);
  if (!["127.0.0.1", "localhost"].includes(redirect.hostname)) {
    throw new Error("X_REDIRECT_URI must use localhost or 127.0.0.1 for the one-time local authorization command.");
  }
  if (!config.clientId) throw new Error("X_CLIENT_ID is required to authorize the X account.");

  const state = randomBytes(32).toString("base64url");
  const { verifier, challenge } = createPkcePair();
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(redirect.port || 80), redirect.hostname, resolve);
  });

  try {
    const callback = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("X authorization timed out. Run npm run bot:auth again.")), timeoutMs);
      server.on("request", (request, response) => {
        const requestUrl = new URL(request.url ?? "/", config.redirectUri);
        if (requestUrl.pathname !== redirect.pathname) {
          response.writeHead(404).end("Not found");
          return;
        }
        const returnedState = requestUrl.searchParams.get("state") ?? "";
        if (!secureStateMatches(state, returnedState)) {
          response.writeHead(400).end("OAuth state validation failed. You may close this window.");
          clearTimeout(timeout);
          reject(new Error("X authorization state did not match."));
          return;
        }
        const providerError = requestUrl.searchParams.get("error");
        if (providerError) {
          response.writeHead(400).end("X authorization was denied. You may close this window.");
          clearTimeout(timeout);
          reject(new Error(`X authorization was denied: ${providerError}`));
          return;
        }
        const code = requestUrl.searchParams.get("code");
        if (!code) {
          response.writeHead(400).end("Authorization code missing. You may close this window.");
          clearTimeout(timeout);
          reject(new Error("X callback did not include an authorization code."));
          return;
        }
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
          .end("Fr3sh FC authorization completed. You may close this window.");
        clearTimeout(timeout);
        resolve(code);
      });
    });
    console.log("Open this URL to authorize the Fr3sh FC X account:\n");
    console.log(createAuthorizationUrl(config, state, challenge));
    const code = await callback;
    const tokens = await exchangeAuthorizationCode(config, code, verifier);
    if (!tokens.refreshToken) throw new Error("X did not return a refresh token. Verify that offline.access was granted.");
    await store.save(tokens);
    console.log("X OAuth tokens were securely stored in Supabase.");
    const missing = missingScopes(tokens.scope);
    if (missing.length > 0) {
      console.warn(`Warning: X did not report these scopes as granted: ${missing.join(", ")}. Enable them in the X developer portal app settings and run npm run bot:auth again.`);
    } else {
      console.log(`Granted scopes: ${parseScopes(tokens.scope).join(" ")}`);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
