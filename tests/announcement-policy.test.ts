import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { defaultAchievementConfig } from "../src/config/achievements.js";
import { defaultPerformanceConfig, performanceConfigFromEnv, resolvePerformanceConfig } from "../src/config/performance.js";
import { evaluateSnapshot } from "../src/events/club-achievements.js";
import { EventEngine, passingAccuracy } from "../src/events/event-engine.js";
import { applyAnnouncementPolicy } from "../src/events/announcement-policy.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import type { BotRepository } from "../src/database/repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import { MockProvider } from "../src/providers/mock.provider.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import type { OAuthTokenManager } from "../src/twitter/oauth.js";
import { attributeClubChanges, summarizeSession } from "../src/services/session-recap.js";
import { buildGenerationContext } from "../src/generation/context.js";
import { buildFactSheet } from "../src/generation/facts.js";
import { validateGeneratedTweet } from "../src/generation/validation.js";
import type { ClubSnapshot, DetectedEvent, GamingSession, Match, PlayerMatchStats } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const env = loadEnv({ TIMEZONE: "America/Chicago" });
const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

function match(id: string, completedAt: string, over: Partial<Match> = {}, players: PlayerMatchStats[] = []): Match {
  return { id, completedAt, opponentName: "Rivals FC", clubScore: 3, opponentScore: 1, result: "win", competitionType: "league", completed: true, playerStats: players, raw: null, ...over };
}
const engine = new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC" });
const player = (stats: Partial<PlayerMatchStats>, id = "p1", username = "Ace"): PlayerMatchStats => ({ playerId: id, username, ...stats });

describe("performance thresholds", () => {
  const detect = (stats: Partial<PlayerMatchStats>) => engine.detect(match("m", iso(-5), {}, [player(stats)])).slice(1);

  it("uses the configured goal, assist, goalkeeping and passing thresholds", () => {
    expect(detect({ goals: 2 })).toEqual([]);
    expect(detect({ goals: 3 })[0]?.type).toBe("HAT_TRICK");
    expect(detect({ goals: 5 })[0]?.type).toBe("FIVE_GOAL_PERFORMANCE");
    expect(detect({ goals: 6 })[0]?.type).toBe("EXTRAORDINARY_GOALSCORING");
    expect(detect({ assists: 3 })[0]?.type).toBe("EXCEPTIONAL_PLAYMAKING");
    expect(detect({ saves: 5 })).toEqual([]);
    expect(detect({ saves: 6 })[0]?.type).toBe("GOALKEEPING");
    expect(detect({ saves: 10 })[0]?.type).toBe("EXTRAORDINARY_GOALKEEPING");
    expect(detect({ rating: 10 })[0]?.data.achievements).toEqual(["PERFECT_RATING"]);
  });

  it("requires 95% accuracy on at least 25 attempts and never treats missing passing data as zero", () => {
    expect(detect({ passes: 23, passAttempts: 25 })).toEqual([]);
    expect(detect({ passes: 25, passAttempts: 25 })[0]?.type).toBe("EXCEPTIONAL_PASSING");
    expect(detect({ passes: 24, passAttempts: 24 })).toEqual([]);
    expect(detect({ passAttempts: 40 })).toEqual([]);
    expect(passingAccuracy(player({ passes: 19 }))).toBeUndefined();
  });

  it("needs a 9.5+ rating plus a supporting condition for an exceptional rating", () => {
    expect(detect({ rating: 9.6 })).toEqual([]);
    expect(detect({ rating: 9.6, goals: 1, assists: 1 })[0]?.data.achievements).toContain("EXCEPTIONAL_RATING");
    expect(detect({ rating: 9.4, goals: 1, assists: 1 })).toEqual([]);
    expect(detect({ rating: 9.6, goals: 1 })).toEqual([]);
    expect(detect({ rating: 9.6, tackles: 5 })[0]?.data.achievements).toContain("EXCEPTIONAL_RATING");
  });

  it("rejects inconsistent threshold overrides", () => {
    expect(() => performanceConfigFromEnv({ PERFORMANCE_THRESHOLDS: "{\"goals\":{\"hatTrick\":9}}" })).toThrow();
    expect(resolvePerformanceConfig({ goalkeeping: { saves: 7 } }).goalkeeping.saves).toBe(7);
  });
});

describe("streaks are computed per match", () => {
  const wins = Array.from({ length: 12 }, (_, i) => match(`w${i + 1}`, `2027-01-01T${String(10 + i).padStart(2, "0")}:00:00Z`));
  const history = [match("loss", "2027-01-01T09:00:00Z", { clubScore: 0, opponentScore: 2, result: "loss" }), ...wins];

  it("never lets later matches influence an earlier match's streak", () => {
    const lengths = (id: string) => engine.detectStreaks(history.find(m => m.id === id)!, history).map(e => Number(e.data.wins));
    expect(lengths("w2")).toEqual([]);
    expect(lengths("w3")).toEqual([3]);
    expect(lengths("w4")).toEqual([]);
    expect(lengths("w5")).toEqual([5]);
    expect(lengths("w10")).toEqual([10]);
  });

  it("does not announce a streak that began before the known history", () => {
    expect(engine.detectStreaks(wins[4]!, wins)).toEqual([]);
  });

  it("combines overlapping winning and unbeaten streaks into one event", () => {
    const at = (n: number) => `2027-01-01T${String(n).padStart(2, "0")}:00:00Z`;
    const run = [
      match("l0", at(1), { clubScore: 0, opponentScore: 1, result: "loss" }),
      ...[2, 3, 4, 5, 6].map(n => match(`d${n}`, at(n), { clubScore: 1, opponentScore: 1, result: "draw" })),
      ...[7, 8, 9, 10, 11].map(n => match(`w${n}`, at(n)))
    ];
    const events = engine.detectStreaks(run.at(-1)!, run);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "WINNING_STREAK", priority: 4 });
    expect(events[0]?.data).toMatchObject({ wins: 5, unbeaten: 10 });
  });
});

describe("announcement policy", () => {
  const hatTrick = (id: string, rating: number, extra: Record<string, unknown> = {}): DetectedEvent => ({
    id: `player-performance:m:${id}`, type: "HAT_TRICK", priority: 3, matchId: "m",
    data: { clubName: "Fr3sh FC", playerId: id, username: id, goals: 3, rating, achievements: ["HAT_TRICK"], ...extra }
  });
  const result: DetectedEvent = { id: "match-result:m", type: "MATCH_WIN", priority: 2, matchId: "m", data: { clubName: "Fr3sh FC" } };

  it("keeps the result and only the two strongest ordinary performances, with a stored reason", () => {
    const out = applyAnnouncementPolicy([result, hatTrick("a", 7), hatTrick("b", 9), hatTrick("c", 8), hatTrick("d", 6)], defaultPerformanceConfig);
    const kept = out.filter(e => !e.suppressedReason).map(e => e.id);
    expect(kept).toEqual(["match-result:m", "player-performance:m:b", "player-performance:m:c"]);
    expect(out.filter(e => e.suppressedReason)).toHaveLength(2);
    expect(out.find(e => e.id.endsWith(":a"))?.suppressedReason).toMatch(/ordinary performance limit/);
  });

  it("ranks deterministically regardless of input order", () => {
    const events = [hatTrick("a", 7), hatTrick("b", 7), hatTrick("c", 7)];
    const a = applyAnnouncementPolicy([result, ...events], defaultPerformanceConfig).filter(e => e.suppressedReason).map(e => e.id);
    const b = applyAnnouncementPolicy([result, ...[...events].reverse()], defaultPerformanceConfig).filter(e => e.suppressedReason).map(e => e.id);
    expect(a).toEqual(b);
  });

  it("never suppresses extraordinary goalscoring, extraordinary goalkeeping, club records or major milestones", () => {
    const extraordinary: DetectedEvent = { ...hatTrick("x", 8), type: "EXTRAORDINARY_GOALSCORING" };
    const keeper: DetectedEvent = { ...hatTrick("k", 7), type: "EXTRAORDINARY_GOALKEEPING" };
    const record = hatTrick("r", 5, { claims: [{ kind: "club_player_record", scope: "bot_tracked", metric: "club_most_goals_by_player", value: 3, playerId: "r", username: "r" }] });
    const major = hatTrick("m1", 5, { claims: [{ kind: "player_milestone", scope: "bot_tracked", metric: "goals", value: 50, threshold: 50, playerId: "m1", username: "m1" }] });
    const out = applyAnnouncementPolicy([result, hatTrick("a", 9), hatTrick("b", 9), extraordinary, keeper, record, major], defaultPerformanceConfig);
    expect(out.filter(e => e.suppressedReason)).toEqual([]);
  });

  it("keeps a milestone alive as its own event when its performance is suppressed", () => {
    const minor = hatTrick("c", 5, { claims: [{ kind: "player_milestone", scope: "bot_tracked", metric: "goals", value: 10, threshold: 10, playerId: "c", username: "c" }] });
    const out = applyAnnouncementPolicy([result, hatTrick("a", 9), hatTrick("b", 8), minor], defaultPerformanceConfig);
    expect(out.find(e => e.id === minor.id)?.suppressedReason).toBeTruthy();
    const standalone = out.find(e => e.type === "PLAYER_MILESTONE");
    expect(standalone).toMatchObject({ priority: 4 });
    expect(standalone?.suppressedReason).toBeUndefined();
  });

  it("makes every other announcement of the match depend on the result", () => {
    const out = applyAnnouncementPolicy([result, hatTrick("a", 9)], defaultPerformanceConfig);
    expect(out.find(e => e.id === result.id)?.dependsOnEventId).toBeUndefined();
    expect(out.find(e => e.id.endsWith(":a"))?.dependsOnEventId).toBe(result.id);
  });
});

describe("publication ordering and expiry", () => {
  const options = (over = {}) => ({ workerId: "w1", dayStart: iso(-600), maxPerDay: 10, minSeconds: 0, leaseSeconds: 300, ...over });
  const events = [
    { id: "match-result:m", type: "MATCH_WIN", priority: 2, matchId: "m", data: {}, text: "result" },
    { id: "player-performance:m:a", type: "HAT_TRICK", priority: 1, matchId: "m", data: {}, text: "player", dependsOnEventId: "match-result:m" },
    { id: "player-performance:m:z", type: "HAT_TRICK", priority: 3, matchId: "m", data: {}, text: "hidden", suppressedReason: "ordinary performance limit" }
  ] as never;

  let pg: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    pg = await createTestDatabase();
  }, 60_000);

  const factories: Array<[string, () => Promise<{ repo: BotRepository; reopen: () => BotRepository; expire: (eventId: string) => Promise<void>; queueStatus: (eventId: string) => Promise<string | undefined> }>]> = [
    ["memory", async () => {
      const repo = new MemoryRepository();
      await repo.initializeBaseline({ matches: [] , now: iso(-60) });
      return {
        repo,
        reopen: () => repo,
        expire: async eventId => { const item = repo.queue.find(i => i.eventId === eventId)!; item.expiresAt = iso(-1); },
        queueStatus: async eventId => repo.queue.find(i => i.eventId === eventId)?.status
      };
    }],
    ["supabase", async () => {
      await pg.reset();
      const repo = new SupabaseRepository(pg.client, CLUB);
      await repo.ensureClub();
      await repo.initializeBaseline({ matches: [], now: iso(-60) });
      return {
        repo,
        reopen: () => new SupabaseRepository(pg.client, CLUB),
        expire: async eventId => { await pg.db.query("update tweet_queue set expires_at = now() - interval '1 minute' where event_id = $1", [eventId]); },
        queueStatus: async eventId => (await pg.db.query<{ status: string }>("select status from tweet_queue where event_id = $1", [eventId])).rows[0]?.status
      };
    }]
  ];

  describe.each(factories)("%s repository", (_name, make) => {
    let ctx: Awaited<ReturnType<typeof make>>;
    beforeEach(async () => {
      ctx = await make();
      await ctx.repo.ingestMatches([match("m", iso(-5))]);
      await ctx.repo.completeMatch({ matchId: "m", events });
    });

    it("stores suppressed events with their reason and never queues them", async () => {
      expect(await ctx.queueStatus("player-performance:m:z")).toBeUndefined();
      const status = await ctx.reopen().getStatus() as { events?: number; suppressedEvents?: number };
      expect(status.events).toBe(3);
      expect(status.suppressedEvents).toBe(1);
    });

    it("never publishes an individual tweet before the match result, even with a better priority", async () => {
      expect((await ctx.repo.claimTweet(options())).item?.text).toBe("result");
    });

    it("keeps the order after a restart and releases dependents once the result is no longer publishable", async () => {
      const restarted = ctx.reopen();
      const first = await restarted.claimTweet(options());
      expect(first.item?.text).toBe("result");
      await restarted.markPublishStarted(first.item!.id, "w1");
      await restarted.failTweet(first.item!.id, "w1", { status: "failed", attempts: 3, error: "boom" });
      expect((await ctx.reopen().claimTweet(options({ workerId: "w2" }))).item?.text).toBe("player");
    });

    it("waits while the result is retrying, and is released when the result expires", async () => {
      const first = await ctx.repo.claimTweet(options());
      await ctx.repo.markPublishStarted(first.item!.id, "w1");
      await ctx.repo.failTweet(first.item!.id, "w1", { status: "retrying", attempts: 1, nextAttemptAt: iso(30), error: "rate limited" });
      expect((await ctx.repo.claimTweet(options())).item).toBeUndefined();
      await ctx.expire("match-result:m");
      expect((await ctx.repo.claimTweet(options())).item?.text).toBe("player");
      expect(await ctx.queueStatus("match-result:m")).toBe("expired");
    });
  });
});

describe("session recaps", () => {
  const sessionMatches = [
    match("a", iso(-100), { clubScore: 4, opponentScore: 1 }, [player({ goals: 2, assists: 1, rating: 8 }), player({ goals: 2, assists: 0, rating: 7 }, "p2", "Bo")]),
    match("b", iso(-80), { clubScore: 1, opponentScore: 1, result: "draw" }, [player({ goals: 0, assists: 2, rating: 8 }), player({ goals: 2, assists: 0, rating: 6 }, "p2", "Bo")]),
    match("c", iso(-60), { clubScore: 0, opponentScore: 2, result: "loss" }, [player({ goals: 0, assists: 0, rating: 7 })])
  ];

  it("summarises results, goals, leaders and ties from verified stored data", () => {
    const summary = summarizeSession(sessionMatches);
    expect(summary).toMatchObject({ matches: 3, wins: 1, draws: 1, losses: 1, goalsFor: 5, goalsAgainst: 4 });
    expect(summary.topScorers).toEqual({ usernames: ["Bo"], value: 4 });
    expect(summary.topAssisters).toEqual({ usernames: ["Ace"], value: 3 });
    expect(summary.bestAverageRating?.usernames).toEqual(["Ace"]);
  });

  it("lists ties and omits leaders when statistics are missing", () => {
    const tie = summarizeSession([match("t", iso(-5), {}, [player({ goals: 2 }), player({ goals: 2 }, "p2", "Bo")])]);
    expect(tie.topScorers?.usernames).toEqual(["Ace", "Bo"]);
    const missing = summarizeSession([match("t", iso(-5), {}, [player({ goals: 2 }), player({}, "p2", "Bo")])]);
    expect(missing.topScorers).toBeUndefined();
    expect(missing.bestAverageRating).toBeUndefined();
  });

  it("attributes promotions only from trusted snapshots stored inside the session window", () => {
    const session: GamingSession = { id: "s", startAt: iso(-100), endAt: iso(-60), active: false, matchIds: ["a"], wins: 1, draws: 0, losses: 0, goalsFor: 4, goalsAgainst: 1, cleanSheets: 0, recapQueued: false };
    const inside = [{ at: iso(-70), baseline: false, anomalies: [], promotions: 11 }, { at: iso(-200), baseline: true, anomalies: [], promotions: 10 }];
    expect(attributeClubChanges(session, inside)).toEqual({ promotions: 1 });
    const outside = [{ at: iso(-10), baseline: false, anomalies: [], promotions: 11 }, { at: iso(-200), baseline: true, anomalies: [], promotions: 10 }];
    expect(attributeClubChanges(session, outside)).toEqual({});
    expect(attributeClubChanges(session, [{ at: iso(-70), baseline: false, anomalies: ["promotions"], promotions: 11 }, { at: iso(-200), baseline: true, anomalies: [], promotions: 10 }])).toEqual({});
  });
});

describe("polling integration", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;
  beforeAll(async () => {
    ctx = await createTestDatabase();
  }, 60_000);
  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, CLUB);
    await repo.ensureClub();
  });

  it("keeps the result plus the two strongest performances, records the rest as suppressed, and orders by dependency", async () => {
    await repo.initializeBaseline({ matches: [match("old", iso(-500))], now: iso(-60) });
    const players = [
      player({ goals: 3, rating: 9 }, "p1", "Ace"), player({ goals: 3, rating: 8 }, "p2", "Bo"),
      player({ goals: 3, rating: 7 }, "p3", "Cy"), player({ goals: 3, rating: 6.5 }, "p4", "Di")
    ];
    const fresh = match("new1", iso(-3), { clubScore: 12, opponentScore: 1 }, players);
    const namedEnv = { ...env, CHARACTER_NAME_OVERRIDES: JSON.stringify({ p1: "Ace", p2: "Bo", p3: "Cy", p4: "Di" }) };
    await new PollMatchesJob(new MockProvider([match("old", iso(-500)), fresh]), repo, namedEnv).run();
    const rows = (await ctx.db.query<{ id: string; status: string; suppressed_reason: string | null }>("select id, status, suppressed_reason from detected_events where match_id = 'new1' order by id")).rows;
    const suppressed = rows.filter(r => r.status === "suppressed");
    expect(suppressed.map(r => r.id)).toEqual(["player-performance:new1:p3", "player-performance:new1:p4"]);
    expect(suppressed.every(r => r.suppressed_reason)).toBe(true);
    const queue = (await ctx.db.query<{ event_id: string; depends_on_event_id: string | null }>("select event_id, depends_on_event_id from tweet_queue where event_id like '%new1%'")).rows;
    expect(queue.find(q => q.event_id === "match-result:new1")?.depends_on_event_id).toBeNull();
    expect(queue.filter(q => q.event_id.startsWith("player-performance")).every(q => q.depends_on_event_id === "match-result:new1")).toBe(true);
    expect(queue.some(q => /:(p3|p4)$/.test(q.event_id))).toBe(false);
  });

  it("excludes friendly matches from competitive session statistics", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-60) });
    const league = match("league1", iso(-4));
    const friendly = match("friendly1", iso(-3), { competitionType: "friendly", clubScore: 9, opponentScore: 0 });
    await new PollMatchesJob(new MockProvider([league, friendly]), repo, env).run();
    const state = await repo.getState();
    expect(state?.session?.matchIds).toEqual(["league1"]);
    expect(state?.session).toMatchObject({ wins: 1, goalsFor: 3 });
    expect(state?.mode).toBe("ACTIVE");
  });

  it("processes a batch chronologically so an earlier match never sees a later streak", async () => {
    await repo.initializeBaseline({ matches: [match("old", iso(-900), { clubScore: 0, opponentScore: 1, result: "loss" })], now: iso(-120) });
    const batch = ["a", "b", "c", "d", "e"].map((id, i) => match(id, iso(-60 + i * 10)));
    await new PollMatchesJob(new MockProvider([match("old", iso(-900), { clubScore: 0, opponentScore: 1, result: "loss" }), ...batch]), repo, env).run();
    const streaks = (await ctx.db.query<{ id: string; match_id: string }>("select id, match_id from detected_events where event_type = 'WINNING_STREAK' order by match_id")).rows;
    expect(streaks.map(s => s.id)).toEqual(["club-winning-streak:3:c", "club-winning-streak:5:e"]);
  });
});

describe("publishing reliability", () => {
  const tokens = (refresh: () => Promise<string>) => ({ getAccessToken: async () => "old-token", forceRefresh: vi.fn(refresh) }) as unknown as OAuthTokenManager & { forceRefresh: ReturnType<typeof vi.fn> };
  const response = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const publisher = (manager: OAuthTokenManager, fetcher: typeof fetch) => new TwitterPublisher(manager, { clientId: "id", clientSecret: "secret", dryRun: false, botEnabled: true }, fetcher);

  it("refreshes the token once on a 401 and then publishes", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(201, { data: { id: "123" } }));
    const manager = tokens(async () => "new-token");
    expect(await publisher(manager, fetcher as unknown as typeof fetch).publish("hi")).toMatchObject({ ok: true, tweetId: "123" });
    expect(manager.forceRefresh).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("treats a repeated 401 as permanent after a single refresh", async () => {
    const fetcher = vi.fn(async () => response(401));
    const manager = tokens(async () => "new-token");
    const result = await publisher(manager, fetcher as unknown as typeof fetch).publish("hi");
    expect(result).toMatchObject({ ok: false, errorCode: 401, permanent: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(manager.forceRefresh).toHaveBeenCalledTimes(1);
  });

  it("treats a failed refresh and any 403 as permanent without retrying the request", async () => {
    const fetcher = vi.fn(async () => response(401));
    const failed = await publisher(tokens(async () => { throw new Error("invalid_grant"); }), fetcher as unknown as typeof fetch).publish("hi");
    expect(failed).toMatchObject({ permanent: true, errorCode: 401 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const forbidden = vi.fn(async () => response(403));
    expect(await publisher(tokens(async () => "x"), forbidden as unknown as typeof fetch).publish("hi")).toMatchObject({ permanent: true, errorCode: 403 });
    expect(forbidden).toHaveBeenCalledTimes(1);
  });

  it("keeps 429 retryable and 5xx ambiguous", async () => {
    const limited = vi.fn(async () => new Response("{}", { status: 429, headers: { "retry-after": "120" } }));
    expect(await publisher(tokens(async () => "x"), limited as unknown as typeof fetch).publish("hi")).toMatchObject({ errorCode: 429, retryAfterSeconds: 120 });
    const broken = vi.fn(async () => response(503));
    expect(await publisher(tokens(async () => "x"), broken as unknown as typeof fetch).publish("hi")).toMatchObject({ ambiguous: true });
  });

  it("fails an auth-rejected tweet once, pauses publishing, and resumes later", async () => {
    let now = new Date("2027-01-01T12:00:00Z");
    const repo = new MemoryRepository(() => now);
    await repo.initializeBaseline({ matches: [], now: now.toISOString() });
    await repo.enqueueEvent({ id: "e1", type: "MATCH_WIN", priority: 2, data: {} }, "one");
    await repo.enqueueEvent({ id: "e2", type: "MATCH_WIN", priority: 2, data: {} }, "two");
    const publish = vi.fn(async () => ({ ok: false, errorCode: 403, permanent: true, detail: "forbidden" }));
    const worker = new QueueWorker(repo, { canPublish: true, publish } as unknown as TwitterPublisher, { maxPerDay: 25, minSeconds: 0 }, () => now);
    const first = await worker.processOne();
    expect(first).toMatchObject({ status: "failed" });
    expect(first?.lastError).toMatch(/^auth_required/);
    expect(await worker.processOne()).toBeNull();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(repo.queue.find(i => i.eventId === "e2")?.status).toBe("pending");
    now = new Date(now.getTime() + 31 * 60_000);
    await worker.processOne();
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

describe("milestones and records wording", () => {
  it("adds the 2,000 goals milestone and only announces thresholds that were crossed", () => {
    const base: ClubSnapshot = { clubId: "55725", name: "Fr3sh FC", promotions: 10, relegations: 4, gamesPlayed: 600, wins: 250, goalsFor: 1990, division: 5, highestDivision: 3 };
    const history = [{ id: "1", at: iso(-10), baseline: true, anomalies: [], snapshot: base }];
    const { events } = evaluateSnapshot({ history, latest: { ...base, goalsFor: 2005 }, config: defaultAchievementConfig, clubName: "Fr3sh FC" });
    const goals = events.find(e => e.type === "CLUB_MILESTONE");
    expect((goals?.data.claims as Array<{ threshold: number }>).map(c => c.threshold)).toEqual([2000]);
    expect(evaluateSnapshot({ history: [{ ...history[0]!, snapshot: { ...base, goalsFor: 2100 } }], latest: { ...base, goalsFor: 2105 }, config: defaultAchievementConfig, clubName: "Fr3sh FC" }).events).toEqual([]);
  });

  const m = match("c", iso(-5), { clubScore: 9, opponentScore: 2 }, [player({ goals: 4, assists: 0 })]);
  const claimEvent = (kind: string, metric: string): DetectedEvent => ({
    id: `player-performance:c:p1:${kind}`, type: "HAT_TRICK", priority: 3, matchId: "c",
    data: { clubName: "Fr3sh FC", playerId: "p1", username: "Ace", goals: 4, achievements: ["HAT_TRICK"], claims: [{ kind, scope: "bot_tracked", metric, value: 4, playerId: "p1", username: "Ace" }] }
  });
  const validate = (text: string, event: DetectedEvent) => validateGeneratedTweet(text, event, buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [m] }));

  it("never lets a personal best be described as a record, while club-wide records stay tracked", () => {
    const personal = claimEvent("personal_best", "most_goals_in_match");
    expect(buildFactSheet({ event: personal, clubName: "Fr3sh FC", matches: [m] }).verified).toBe(true);
    expect(validate("Ace: four goals, a new personal best.", personal)).toBeNull();
    expect(validate("Ace: four goals, a new club record.", personal)).toMatch(/record/i);
    const clubWide = claimEvent("club_player_record", "club_most_goals_by_player");
    expect(buildFactSheet({ event: clubWide, clubName: "Fr3sh FC", matches: [m] }).verified).toBe(true);
    expect(validate("New tracked club record: Ace, four goals in a match.", clubWide)).toBeNull();
  });

  it("rejects a personal best whose value does not match the stored player statistic", () => {
    const forged = claimEvent("personal_best", "most_goals_in_match");
    (forged.data.claims as Array<{ value: number }>)[0]!.value = 6;
    expect(buildFactSheet({ event: forged, clubName: "Fr3sh FC", matches: [m] }).verified).toBe(false);
  });
});
