import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { runGraphicTest } from "../src/diagnostics/test-graphic.js";
import { matchResultAltText } from "../src/graphics/alt-text.js";
import { MatchGraphicAttachmentService } from "../src/graphics/attachment.service.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import { MAX_ALT_TEXT_LENGTH, MediaUploadError, XMediaUploader } from "../src/twitter/media.js";
import { OAUTH_SCOPES, missingScopes } from "../src/twitter/oauth.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import type { DetectedEvent, Match } from "../src/types/index.js";

const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#900" } }).png().toBuffer();

const match = (over: Partial<Match> = {}): Match => ({
  id: "m1", completedAt: "2026-01-01T00:00:00Z", opponentName: "Rivals FC", clubScore: 3, opponentScore: 1,
  result: "win", competitionType: "league", completed: true, playerStats: [], raw: null, ...over
});
const event = (id = "e1", over: Partial<DetectedEvent> = {}): DetectedEvent => ({
  id, type: "MATCH_WIN", priority: 3, matchId: "m1", data: { clubName: "Fr3sh FC", clubScore: 3, opponentScore: 1 }, ...over
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const quickUploader = (fetcher: typeof fetch) =>
  new XMediaUploader(fetcher, { sleep: async () => undefined, timeoutMs: 50 });

describe("media uploader", () => {
  it("uploads then submits alt text", async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      return String(url).includes("metadata") ? json({ data: { id: "99" } }) : json({ data: { id: "99", expires_after_secs: 600 } });
    }) as unknown as typeof fetch;
    const uploaded = await quickUploader(fetcher).upload("token", png, "alt");
    expect(uploaded.mediaId).toBe("99");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("/2/media/metadata");
  });

  it("polls processing until it succeeds and fails when processing fails", async () => {
    const states = ["in_progress", "succeeded"];
    const ok = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("metadata")) return json({ data: { id: "7" } });
      if (String(url).includes("STATUS")) return json({ data: { id: "7", processing_info: { state: states.shift() } } });
      return json({ data: { id: "7", processing_info: { state: "pending", check_after_secs: 0 } } });
    }) as unknown as typeof fetch;
    expect((await quickUploader(ok).upload("t", png, "alt")).mediaId).toBe("7");

    const failing = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("STATUS")
        ? json({ data: { id: "7", processing_info: { state: "failed" } } })
        : json({ data: { id: "7", processing_info: { state: "pending", check_after_secs: 0 } } })) as unknown as typeof fetch;
    await expect(quickUploader(failing).upload("t", png, "alt")).rejects.toMatchObject({ kind: "processing_failed" });
  });

  it("rejects bad input before any request", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    await expect(quickUploader(fetcher).upload("t", Buffer.from("not a png"), "alt")).rejects.toMatchObject({ kind: "invalid_image" });
    await expect(quickUploader(fetcher).upload("t", Buffer.alloc(0), "alt")).rejects.toMatchObject({ kind: "invalid_image" });
    const oversized = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
    await expect(quickUploader(fetcher).upload("t", oversized, "alt")).rejects.toMatchObject({ kind: "invalid_image" });
    await expect(quickUploader(fetcher).upload("t", png, "x".repeat(MAX_ALT_TEXT_LENGTH + 1))).rejects.toMatchObject({ kind: "invalid_alt_text" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [401, {}, "auth", false],
    [429, { "retry-after": "42" }, "rate_limited", false],
    [503, {}, "temporary", false]
  ])("classifies HTTP %i", async (status, headers, kind, permanent) => {
    const fetcher = vi.fn(async () => json({ title: "x" }, status, headers)) as unknown as typeof fetch;
    const error = await quickUploader(fetcher).upload("t", png, "alt").catch((e: unknown) => e) as MediaUploadError;
    expect(error.kind).toBe(kind);
    expect(error.permanent).toBe(permanent);
    if (status === 429) expect(error.retryAfterSeconds).toBe(42);
  });

  it("classifies missing scope and depleted credits as permanent without leaking bodies", async () => {
    const scope = vi.fn(async () => json({ type: "https://api.x.com/2/problems/missing-scopes", missing_scopes: ["media"], detail: "secret-detail" }, 403)) as unknown as typeof fetch;
    const error = await quickUploader(scope).upload("t", png, "alt").catch((e: unknown) => e) as MediaUploadError;
    expect(error.kind).toBe("missing_scope");
    expect(error.permanent).toBe(true);
    expect(error.message).not.toContain("secret-detail");
    const credits = vi.fn(async () => json({ type: "https://api.x.com/2/problems/credits-depleted" }, 402)) as unknown as typeof fetch;
    await expect(quickUploader(credits).upload("t", png, "alt")).rejects.toMatchObject({ kind: "credits" });
  });

  it("fails on malformed responses and timeouts", async () => {
    const bad = vi.fn(async () => json({ data: {} })) as unknown as typeof fetch;
    await expect(quickUploader(bad).upload("t", png, "alt")).rejects.toMatchObject({ kind: "invalid_response" });
    const hang = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as unknown as typeof fetch;
    await expect(quickUploader(hang).upload("t", png, "alt")).rejects.toMatchObject({ kind: "timeout" });
  });

  it("surfaces alt text failure", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) =>
      String(url).includes("metadata") ? json({ title: "bad" }, 400) : json({ data: { id: "5" } })) as unknown as typeof fetch;
    await expect(quickUploader(fetcher).upload("t", png, "alt")).rejects.toBeInstanceOf(MediaUploadError);
  });
});

describe("alt text", () => {
  it("is deterministic and describes win, draw, loss and competition", () => {
    expect(matchResultAltText(match(), "Fr3sh FC")).toBe(matchResultAltText(match(), "Fr3sh FC"));
    expect(matchResultAltText(match(), "Fr3sh FC")).toMatch(/league result: Fr3sh FC defeated Rivals FC 3-1/);
    expect(matchResultAltText(match({ result: "draw", clubScore: 2, opponentScore: 2, competitionType: "friendly" }), "Fr3sh FC"))
      .toMatch(/friendly result: Fr3sh FC drew with Rivals FC 2-2/);
    expect(matchResultAltText(match({ result: "loss", clubScore: 0, opponentScore: 4, competitionType: "playoff" }), "Fr3sh FC"))
      .toMatch(/playoff result: Fr3sh FC lost to Rivals FC 0-4/);
  });

  it("stays within the X limit for very long opponent names", () => {
    expect(matchResultAltText(match({ opponentName: "A".repeat(3000) }), "Fr3sh FC").length).toBeLessThanOrEqual(MAX_ALT_TEXT_LENGTH);
  });
});

function attachment(over: Partial<{ live: boolean; enabled: boolean; matchResultEnabled: boolean; scopes: string[] | null; matches: Match[]; upload: ReturnType<typeof vi.fn>; render: ReturnType<typeof vi.fn>; clock: () => Date }> = {}) {
  const upload = over.upload ?? vi.fn(async () => ({ mediaId: "media-1", expiresAt: "2099-01-01T00:00:00Z", bytes: 10 }));
  const render = over.render ?? vi.fn(async () => ({ eventType: "MATCH_WIN", image: png }));
  const tokens = {
    getAccessToken: vi.fn(async () => "token"),
    forceRefresh: vi.fn(async () => "fresh"),
    getGrantedScopes: vi.fn(async () => over.scopes === undefined ? ["tweet.write", "media"] : over.scopes)
  };
  const service = new MatchGraphicAttachmentService({
    repository: { getMatches: vi.fn(async () => over.matches ?? [match()]) },
    graphics: { renderMatch: render } as never,
    uploader: { upload } as never,
    tokens: tokens as never,
    config: {
      enabled: over.enabled ?? true, matchResultEnabled: over.matchResultEnabled ?? true,
      clubName: "Fr3sh FC", postFriendlyMatches: true, live: over.live ?? true
    },
    clock: over.clock
  });
  return { service, upload, render, tokens };
}

describe("graphic attachment service", () => {
  it("does nothing when flags are off, dry-run, or the event is unsupported", async () => {
    for (const config of [{ enabled: false }, { matchResultEnabled: false }, { live: false }]) {
      const { service, upload, render } = attachment(config);
      expect((await service.prepare({ queueId: "q", event: event() })).status).toBe("not_applicable");
      expect(upload).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
    }
    const { service, render } = attachment();
    expect((await service.prepare({ queueId: "q", event: event("e", { type: "HAT_TRICK" }) })).status).toBe("not_applicable");
    expect(render).not.toHaveBeenCalled();
  });

  it("renders, uploads once and reuses the media until it nears expiry", async () => {
    const { service, upload } = attachment();
    expect(await service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "ready", mediaId: "media-1", reused: false });
    expect(await service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "ready", reused: true });
    expect(upload).toHaveBeenCalledOnce();
    service.invalidate("q");
    await service.prepare({ queueId: "q", event: event() });
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("re-uploads expired media", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const upload = vi.fn(async () => ({ mediaId: "m", expiresAt: "2026-01-01T00:10:00Z", bytes: 1 }));
    const { service } = attachment({ upload, clock: () => now });
    await service.prepare({ queueId: "q", event: event() });
    now = new Date("2026-01-01T00:20:00Z");
    await service.prepare({ queueId: "q", event: event() });
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("blocks without the media scope and on mismatched or missing match data", async () => {
    const noScope = attachment({ scopes: ["tweet.write"] });
    expect(await noScope.service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "failed", stage: "authorization", permanent: true });
    expect(noScope.upload).not.toHaveBeenCalled();
    const mismatch = attachment({ matches: [match({ clubScore: 9 })] });
    expect(await mismatch.service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "failed", stage: "lookup" });
    const missing = attachment({ matches: [] });
    expect(await missing.service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "failed", stage: "lookup" });
    expect(await missing.service.prepare({ queueId: "q", event: event("e", { matchId: undefined }) })).toMatchObject({ status: "failed", stage: "lookup" });
  });

  it("reports temporary upload failures as retryable", async () => {
    const upload = vi.fn(async () => { throw new MediaUploadError("rate_limited", "slow down", 429, 90); });
    const { service } = attachment({ upload });
    expect(await service.prepare({ queueId: "q", event: event() })).toMatchObject({ status: "failed", stage: "upload", permanent: false, retryAfterSeconds: 90 });
  });
});

describe("publisher media body", () => {
  it("sends media ids with the caption and omits media for text posts", async () => {
    const bodies: unknown[] = [];
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ data: { id: "tweet-1" } }, 201);
    }) as unknown as typeof fetch;
    const tokens = { getAccessToken: vi.fn(async () => "t"), forceRefresh: vi.fn(async () => "t") };
    const publisher = new TwitterPublisher(tokens as never, { clientId: "c", clientSecret: "", dryRun: false, botEnabled: true }, fetcher);
    await publisher.publish("hello", { mediaIds: ["123"] });
    await publisher.publish("plain");
    expect(bodies[0]).toEqual({ text: "hello", media: { media_ids: ["123"] } });
    expect(bodies[1]).toEqual({ text: "plain" });
  });
});

describe("queue worker graphics integration", () => {
  async function setup(opts: { graphics: ReturnType<typeof attachment>["service"] | null; result?: { ok: boolean; tweetId?: string; ambiguous?: boolean; detail?: string }; fallback?: boolean }) {
    const repository = new MemoryRepository();
    await repository.enqueueEvent(event(), "Fr3sh FC beat Rivals FC 3-1.");
    const publish = vi.fn(async () => opts.result ?? { ok: true, tweetId: "t1" });
    const publisher = { canPublish: true, publish } as unknown as TwitterPublisher;
    const worker = new QueueWorker(repository, publisher, {
      maxPerDay: 5, minSeconds: 0, graphicsFallbackToText: opts.fallback ?? true, maxRetries: 3,
      ...(opts.graphics ? { graphics: opts.graphics } : {})
    });
    return { repository, publish, worker };
  }

  it("keeps text-only behaviour without a graphics provider", async () => {
    const { worker, publish } = await setup({ graphics: null });
    expect((await worker.processOne())?.status).toBe("published");
    expect(publish).toHaveBeenCalledWith("Fr3sh FC beat Rivals FC 3-1.", undefined);
  });

  it("attaches the uploaded graphic to the single post", async () => {
    const { service, upload } = attachment();
    const { worker, publish } = await setup({ graphics: service });
    expect((await worker.processOne())?.status).toBe("published");
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith("Fr3sh FC beat Rivals FC 3-1.", { mediaIds: ["media-1"] });
    expect(upload).toHaveBeenCalledOnce();
  });

  it("falls back to text when the graphic fails and fallback is on", async () => {
    const { service } = attachment({ scopes: ["tweet.write"] });
    const { worker, publish, repository } = await setup({ graphics: service, fallback: true });
    expect((await worker.processOne())?.status).toBe("published");
    expect(publish).toHaveBeenCalledWith("Fr3sh FC beat Rivals FC 3-1.", undefined);
    expect((await repository.getDivisionDiagnostics()).graphics).toMatchObject({
      publishedFallback: 1, publishedTextOnly: 1, recentFallbackReasons: ["authorization:missing_scope"]
    });
  });

  it("holds the post without publishing when fallback is off", async () => {
    const { service } = attachment({ scopes: ["tweet.write"] });
    const { worker, publish, repository } = await setup({ graphics: service, fallback: false });
    const held = await worker.processOne();
    expect(held?.status).not.toBe("published");
    expect(publish).not.toHaveBeenCalled();
    expect(repository.published).toHaveLength(0);
  });

  it("never re-posts after an ambiguous outcome", async () => {
    const { service } = attachment();
    const { worker, publish } = await setup({ graphics: service, result: { ok: false, ambiguous: true } });
    expect((await worker.processOne())?.status).toBe("requires_review");
    expect(await worker.processOne()).toBeNull();
    expect(publish).toHaveBeenCalledOnce();
  });
});

describe("OAuth scopes and diagnostics", () => {
  it("requests the media scope and detects missing scopes", () => {
    expect(OAUTH_SCOPES).toContain("media");
    expect(missingScopes("tweet.read tweet.write users.read offline.access")).toEqual(["media"]);
    expect(missingScopes("tweet.read tweet.write users.read offline.access media.write")).toEqual([]);
    expect(missingScopes(OAUTH_SCOPES.join(" "))).toEqual([]);
  });
});

describe("controlled graphic test command", () => {
  const baseEnv = (over: Record<string, string> = {}) => loadEnv({
    NODE_ENV: "test", BOT_ENABLED: "true", DRY_RUN: "false", GRAPHICS_ENABLED: "true", X_CLIENT_ID: "c",
    X_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"), SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "k", ...over
  } as never);

  it("previews by default without any network calls and writes a valid image", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphic-test-"));
    const report = await runGraphicTest(baseEnv(), { confirm: false }, { fetcher, outputDir: dir });
    expect(fetcher).not.toHaveBeenCalled();
    expect(report.imageValid).toBe(true);
    expect(report.caption).toMatch(/not a real match result/);
    expect((await readFile(report.imagePath!)).length).toBeGreaterThan(1000);
  }, 30_000);

  it("refuses to publish in dry-run or when graphics are disabled", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphic-test-"));
    for (const over of [{ DRY_RUN: "true" }, { GRAPHICS_ENABLED: "false" }, { BOT_ENABLED: "false" }] as Array<Record<string, string>>) {
      const report = await runGraphicTest(baseEnv(over), { confirm: true }, { fetcher, outputDir: dir });
      expect(report.ok).toBe(false);
      expect(report.tweetId).toBeUndefined();
    }
    expect(fetcher).not.toHaveBeenCalled();
  }, 60_000);

  it("uploads and posts exactly once with mocked X, and does not retry an uncertain post", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "graphic-test-"));
    const tokens = { getAccessToken: vi.fn(async () => "t"), forceRefresh: vi.fn(async () => "t"), getGrantedScopes: vi.fn(async () => ["media", "tweet.write"]) };
    const run = async (postStatus: number) => {
      const urls: string[] = [];
      const fetcher = vi.fn(async (url: string | URL | Request) => {
        urls.push(String(url));
        if (String(url).includes("/2/tweets")) return json(postStatus === 201 ? { data: { id: "77" } } : { title: "err" }, postStatus);
        if (String(url).includes("metadata")) return json({ data: { id: "5" } });
        return json({ data: { id: "5" } });
      }) as unknown as typeof fetch;
      const report = await runGraphicTest(baseEnv(), { confirm: true }, { tokens: tokens as never, fetcher, outputDir: dir });
      return { report, urls };
    };
    const ok = await run(201);
    expect(ok.report.tweetId).toBe("77");
    expect(ok.urls.filter(url => url.includes("/2/tweets"))).toHaveLength(1);
    const uncertain = await run(503);
    expect(uncertain.report.uncertain).toBe(true);
    expect(uncertain.urls.filter(url => url.includes("/2/tweets"))).toHaveLength(1);
  }, 60_000);
});
