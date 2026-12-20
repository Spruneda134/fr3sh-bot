import type { OAuthTokenManager } from "./oauth.js";

export interface PublishResult {
  ok: boolean;
  tweetId?: string;
  paused?: boolean;
  errorCode?: number;
  ambiguous?: boolean;
  /** 401/403 that a retry cannot fix: needs corrective action (re-authorise, app permissions, billing). */
  permanent?: boolean;
  detail?: string;
  retryAfterSeconds?: number;
}

export interface PublishOptions {
  /** Uploaded media identifiers attached to this single post. */
  mediaIds?: string[];
}

export class TwitterPublisher {
  constructor(
    private readonly tokens: OAuthTokenManager | null,
    private readonly config: {
      clientId: string;
      clientSecret: string;
      dryRun: boolean;
      botEnabled: boolean;
    },
    private readonly fetcher: typeof fetch = fetch
  ) {}

  /** True only when a call to publish() will really post to X. */
  get canPublish(): boolean {
    return !this.config.dryRun && this.config.botEnabled;
  }

  updateConfig(updates: Partial<{dryRun:boolean;botEnabled:boolean}>): void {
    if (typeof updates.dryRun==="boolean") this.config.dryRun=updates.dryRun;
    if (typeof updates.botEnabled==="boolean") this.config.botEnabled=updates.botEnabled;
  }

  async check(): Promise<{ ok: boolean; detail: string }> {
    if (this.config.dryRun) return { ok: true, detail: "Dry-run mode: live X publishing is disabled." };
    if (!this.config.botEnabled) return { ok: true, detail: "BOT_ENABLED=false: live X publishing is disabled." };
    if (!this.config.clientId || !this.tokens) {
      return { ok: false, detail: "X OAuth 2.0 credentials, encrypted token storage, and Supabase configuration are required." };
    }
    try {
      await this.tokens.getAccessToken();
      return { ok: true, detail: "X OAuth 2.0 user authorization is available." };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : "X OAuth token validation failed." };
    }
  }

  async publish(text: string, options: PublishOptions = {}): Promise<PublishResult> {
    if (!this.canPublish) return { ok: false, paused: true, detail: "Live publishing is paused." };
    if (!this.tokens) return { ok: false, errorCode: 401, detail: "X OAuth token storage is not configured." };
    let accessToken: string;
    try {
      accessToken = await this.tokens.getAccessToken();
    } catch (error) {
      return { ok: false, errorCode: 401, detail: error instanceof Error ? error.message : "X OAuth token refresh failed." };
    }
    const first = await this.send(text, accessToken, options.mediaIds);
    if (first.errorCode !== 401 || first.ok) return first;
    // X rejected the token before creating anything, so one refresh and one resend cannot duplicate a tweet.
    try {
      accessToken = await this.tokens.forceRefresh();
    } catch (error) {
      return { ok: false, errorCode: 401, permanent: true, detail: `X rejected the access token and it could not be refreshed: ${error instanceof Error ? error.message : "refresh failed"}. Run npm run bot:auth.` };
    }
    const second = await this.send(text, accessToken, options.mediaIds);
    if (second.errorCode === 401) return { ...second, permanent: true, detail: "X rejected the access token even after a refresh. Run npm run bot:auth." };
    return second;
  }

  private async send(text: string, accessToken: string, mediaIds?: string[]): Promise<PublishResult> {
    if (!this.canPublish) return { ok: false, paused: true, detail: "Live publishing is paused." };
    try {
      const response = await this.fetcher("https://api.x.com/2/tweets", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify(mediaIds?.length ? { text, media: { media_ids: mediaIds } } : { text })
      });
      if (response.ok) {
        const result = await response.json() as { data?: { id?: string } };
        if (!result.data?.id) return { ok: false, ambiguous: true, detail: "X accepted the request but returned no tweet ID." };
        return { ok: true, tweetId: result.data.id };
      }
      if (response.status === 429) {
        const resetAt = Number(response.headers.get("x-rate-limit-reset"));
        const retryAfterSeconds = Number(response.headers.get("retry-after"));
        const wait = retryAfterSeconds || (Number.isFinite(resetAt) ? Math.max(1, resetAt - Math.floor(Date.now() / 1000)) : 900);
        return { ok: false, errorCode: 429, retryAfterSeconds: wait, detail: "X rate limit exceeded." };
      }
      if (response.status === 401) {
        return { ok: false, errorCode: 401, detail: "X rejected the access token." };
      }
      if (response.status === 403) {
        return { ok: false, errorCode: 403, permanent: true, detail: "X refused the request (permission, access tier or billing). Corrective action is required; it will not be retried." };
      }
      if (response.status >= 500) {
        return { ok: false, errorCode: response.status, ambiguous: true, detail: `X returned HTTP ${response.status}; publication outcome is uncertain.` };
      }
      return { ok: false, errorCode: response.status, detail: `X rejected the tweet with HTTP ${response.status}.` };
    } catch (error) {
      return { ok: false, ambiguous: true, detail: error instanceof Error ? error.message : "X publish outcome is uncertain." };
    }
  }
}
