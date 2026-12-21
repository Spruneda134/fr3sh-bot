import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { SupabaseRepository, type RpcClient } from "../src/database/supabase.repository.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { BaselineRequiredError, RepositoryError, type BotRepository } from "../src/database/repository.js";
import {
  createIsolatedRepository,
  createProductionRepository,
  createRepositoryForCommand,
  ISOLATED_COMMANDS,
  ProductionStorageError
} from "../src/database/factory.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { applyBaseline, planBaseline } from "../src/jobs/init-baseline.js";
import { QueueWorker, startOfDayInTimezone } from "../src/queue/queue.worker.js";
import { MockProvider } from "../src/providers/mock.provider.js";
import { mapPlayerStats } from "../src/providers/ea.provider.js";
import { aggregatePlayerStandouts } from "../src/services/player-standouts.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import type { DetectedEvent, Match, PlayerMatchStats } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const env = loadEnv({ TIMEZONE: "America/Chicago" });

function match(id: string, completedAt: string, over: Partial<Match> = {}, players: PlayerMatchStats[] = []): Match {
  return {
    id, completedAt, opponentName: "Rivals FC", clubScore: 3, opponentScore: 1, result: "win",
    competitionType: "league", completed: true, playerStats: players, raw: null, ...over
  };
}

const event = (id: string, matchId?: string): DetectedEvent => ({ id, type: "MATCH_WIN", priority: 3, matchId, data: { clubName: "Fr3sh FC" } });

let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
let repo: SupabaseRepository;
const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

beforeAll(async () => {
  ctx = await createTestDatabase();
}, 60_000);

beforeEach(async () => {
  await ctx.reset();
  repo = new SupabaseRepository(ctx.client, CLUB);
  await repo.ensureClub();
});

const count = async (table: string) => Number((await ctx.db.query<{ c: number }>(`select count(*)::int c from ${table}`)).rows[0]?.c);

describe("historical baseline", () => {
  it("stores recent matches as baseline without creating events, queue items, or tweets", async () => {
    const old = [match("m1", iso(-300)), match("m2", iso(-200))];
    const result = await repo.initializeBaseline({ matches: old, snapshot: { clubId: "55725", name: "Fr3sh FC", gamesPlayed: 400, wins: 250 } });
    expect(result).toMatchObject({ already: false, matchesStored: 2 });
    expect(await count("detected_events")).toBe(0);
    expect(await count("tweet_queue")).toBe(0);
    expect(await repo.listPendingMatches()).toEqual([]);
    expect((await repo.getState())?.baselineEstablishedAt).toBeTruthy();
    const snapshot = await ctx.db.query<{ baseline: boolean; source: string }>("select baseline, source from club_snapshots");
    expect(snapshot.rows).toEqual([{ baseline: true, source: "ea" }]);
    // EA-reported career totals are never invented.
    expect((await repo.getCareerStats()).filter(row => row.source === "ea_reported")).toEqual([]);
  });

  it("is idempotent and refuses to overwrite an existing baseline", async () => {
    await repo.initializeBaseline({ matches: [match("m1", iso(-100))] });
    const again = await repo.initializeBaseline({ matches: [match("m9", iso(-10))] });
    expect(again.already).toBe(true);
    expect(await count("matches")).toBe(1);
  });

  it("requires a baseline before ingestion", async () => {
    await expect(repo.ingestMatches([match("m1", iso(-1))])).rejects.toBeInstanceOf(BaselineRequiredError);
  });

  it("builds a plan without writing and refuses unverified clubs", async () => {
    const provider = new MockProvider([match("m1", iso(-5))]);
    const plan = await planBaseline(provider);
    expect(plan.matches).toHaveLength(1);
    expect(await count("matches")).toBe(0);
    await expect(planBaseline(provider, { verifyClub: async () => ({ verified: false, reason: "wrong club" }) })).rejects.toThrow(/wrong club/);
    await applyBaseline(repo, plan);
    expect(await count("matches")).toBe(1);
  });
});

describe("match ingestion and duplicate prevention", () => {
  beforeEach(async () => {
    await repo.initializeBaseline({ matches: [match("old", iso(-500))], now: iso(-60) });
  });

  it("only marks matches completed after activation as pending, and ignores duplicates", async () => {
    const fresh = match("new1", iso(-10));
    expect(await repo.ingestMatches([match("old", iso(-500)), fresh])).toEqual(["new1"]);
    expect(await repo.ingestMatches([fresh])).toEqual([]);
    expect((await repo.listPendingMatches()).map(m => m.id)).toEqual(["new1"]);
    expect(await count("matches")).toBe(2);
  });

  it("pages a bounded half-open match interval and preserves completion-time evidence", async () => {
    await repo.ingestMatches([
      match("at-start", "2001-12-20T06:00:00.000Z", { completedAtVerified: true }),
      match("inside", "2001-12-23T06:00:00.000Z", { completedAtVerified: true }),
      match("at-end", "2001-12-27T06:00:00.000Z", { completedAtVerified: true })
    ]);
    const first = await repo.getMatchesInInterval("2001-12-20T06:00:00Z", "2001-12-27T06:00:00Z", 0, 1);
    const second = await repo.getMatchesInInterval("2001-12-20T06:00:00Z", "2001-12-27T06:00:00Z", 1, 1);
    expect(first).toMatchObject({ hasMore: true, matches: [{ id: "at-start", completedAtVerified: true }] });
    expect(second).toMatchObject({ hasMore: false, matches: [{ id: "inside", completedAtVerified: true }] });
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z")).toBe(true);
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2099-01-01T00:00:00Z")).toBe(false);
    await expect(repo.getMatchesInInterval("2001-12-20T06:00:00Z", "2001-12-27T06:00:00Z", -1, 1))
      .rejects.toBeInstanceOf(RepositoryError);
  });

  it("persists EA provenance and applies legacy opt-in without trusting imported, malformed, or incomplete rows", async () => {
    const policy = { eaSemantics: "completion" as const, legacySource: "ea" as const };
    await repo.ingestMatches([
      match("sunday", "2026-12-21T05:59:59Z", { matchSource: "ea", raw: { timestamp: 1797832799 } }),
      match("monday", "2026-12-21T06:00:00Z", { matchSource: "ea" }),
      match("import", "2026-12-22T06:00:00Z", { matchSource: "json" }),
      match("friendly", "2026-12-22T06:00:00Z", { matchSource: "json", competitionType: "friendly" })
    ]);
    const raw = await ctx.db.query<{ raw: unknown }>("select raw from matches where id = 'sunday'");
    expect(raw.rows[0]?.raw).toMatchObject({ matchSource: "ea", completedAtVerified: false, eaTimestamp: 1797832799 });
    const page = await repo.getMatchesInInterval("2026-12-14T06:00:00Z", "2026-12-21T06:00:00Z", 0, 100);
    expect(page.matches.map(m => m.id)).toContain("sunday");
    expect(page.matches.map(m => m.id)).not.toContain("monday");
    expect(page.matches.find(m => m.id === "sunday")).toMatchObject({ matchSource: "ea", completedAtVerified: false });
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z")).toBe(true);
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z", policy)).toBe(true);
    await ctx.db.query("update matches set raw = raw || '{\"completedAtVerified\":true}'::jsonb where id = 'import'");
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z", policy)).toBe(false);
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z",
      { eaSemantics: "completion", legacySource: "unknown" })).toBe(true);
    await ctx.db.query("update matches set raw = '{\"matchSource\":null}'::jsonb where id = 'sunday'");
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2000-01-01T00:00:00Z", policy)).toBe(true);
    const malformed = await repo.getMatchesInInterval("2026-12-14T06:00:00Z", "2026-12-21T06:00:00Z", 0, 100);
    expect(malformed.matches.find(m => m.id === "sunday")?.matchSource).toBe("unknown");
    await ctx.db.query("update matches set raw = '{\"matchSource\":\"ea\"}'::jsonb, completed = false where id = 'sunday'");
    expect(await repo.hasUnverifiedCompetitiveMatchesObservedSince("2099-01-01T00:00:00Z", policy)).toBe(true);
  });

  it("keeps missing statistics NULL and never coerces them to zero", async () => {
    await repo.ingestMatches([match("new1", iso(-10), {}, [{ playerId: "p1", username: "Ace", rating: 8.5 }])]);
    const row = (await ctx.db.query<Record<string, unknown>>("select goals, assists, shots, red_cards, seconds_played from player_match_stats")).rows[0];
    expect(row).toEqual({ goals: null, assists: null, shots: null, red_cards: null, seconds_played: null });
    const [stored] = await repo.listPendingMatches();
    expect(stored?.playerStats[0]).toEqual({ playerId: "p1", username: "Ace", rating: 8.5 });
    const career = (await repo.getCareerStats()).find(r => r.playerId === "p1");
    expect(career).toMatchObject({ matchesPlayed: 1, goalsKnownMatches: 0, ratingKnownMatches: 1 });
    expect(career?.goals).toBeUndefined();
  });

  it("persists distinct match-level positions without inferring legacy or missing positions", async () => {
    const first = mapPlayerStats({ p1: { playername: "Ace", pos: "forward" } });
    const second = mapPlayerStats({ p1: { playername: "Ace", pos: "defender" } });
    const unknown = mapPlayerStats({ p1: { playername: "Ace" } });
    await repo.ingestMatches([
      match("position-first", iso(-30), {}, first),
      match("position-second", iso(-20), {}, second),
      match("position-unknown", iso(-10), {}, unknown)
    ]);
    const reopened = new SupabaseRepository(ctx.client, CLUB);
    const rows = await reopened.getMatches();
    expect(rows.find(row => row.id === "position-first")?.playerStats[0]?.matchPosition).toBe("forward");
    expect(rows.find(row => row.id === "position-second")?.playerStats[0]?.matchPosition).toBe("defender");
    expect(rows.find(row => row.id === "position-unknown")?.playerStats[0]?.matchPosition).toBeUndefined();
    const interval = await reopened.getMatchesInInterval(iso(-40), iso(0), 0, 100);
    expect(interval.matches.find(row => row.id === "position-first")?.playerStats[0]?.matchPosition).toBe("forward");
    const between = await reopened.getMatchesBetween(iso(-40), iso(0));
    expect(between.find(row => row.id === "position-second")?.playerStats[0]?.matchPosition).toBe("defender");
    await ctx.db.query("update matches set raw = raw - 'playerPositions' where id = $1", ["position-first"]);
    expect((await reopened.getMatches()).find(row => row.id === "position-first")?.playerStats[0]?.matchPosition).toBeUndefined();
  });

  it("round-trips EA assists for session and weekly aggregation, distinguishing zero from missing", async () => {
    const eaPlayers = (first: string | undefined, second: string) => mapPlayerStats({
      p1: { playername: "PrivateOne", assists: first },
      p2: { playername: "PrivateTwo", assists: second }
    });
    await repo.ingestMatches([
      match("assist-a", "2025-12-16T18:00:00Z", { matchSource: "ea" }, eaPlayers("2", "0")),
      match("assist-b", "2025-12-17T18:00:00Z", { matchSource: "ea" }, eaPlayers("0", "1"))
    ]);
    const names = new Map([["p1", "Ace"], ["p2", "Bo"]]);
    const session = await repo.getMatchesBetween("2025-12-16T00:00:00Z", "2025-12-18T00:00:00Z");
    const weekly = (await repo.getMatchesInInterval("2025-12-15T00:00:00Z", "2025-12-22T00:00:00Z", 0, 100)).matches;
    for (const [archived, minimum] of [[session, 2], [weekly, 5]] as const) {
      expect(archived.find(m => m.id === "assist-a")?.playerStats.find(p => p.playerId === "p2")?.assists).toBe(0);
      expect(aggregatePlayerStandouts(archived, names, minimum).find(item => item.category === "assists"))
        .toMatchObject({ names: ["Ace"], value: 2 });
    }
    await repo.ingestMatches([
      match("assist-c", "2025-12-18T18:00:00Z", { matchSource: "ea" }, eaPlayers(undefined, "0"))
    ]);
    const archived = (await repo.getMatchesInInterval("2025-12-15T00:00:00Z", "2025-12-22T00:00:00Z", 0, 100)).matches;
    expect(archived.find(m => m.id === "assist-c")?.playerStats.find(p => p.playerId === "p1")?.assists).toBeUndefined();
    expect(aggregatePlayerStandouts(archived, names, 2).find(item => item.category === "assists")).toBeUndefined();
  });

  describe("atomic recap pairs and weekly reporting state", () => {
    it("repairs a missing dependent event without duplicating the primary event", async () => {
      await repo.initializeBaseline({ matches: [], now: "2026-12-01T00:00:00.000Z" });
      const session = {
        id: "session-pair", startAt: "2026-12-10T00:00:00Z", endAt: "2026-12-10T03:00:00Z",
        active: false, matchIds: ["m1"], wins: 1, draws: 0, losses: 0, goalsFor: 3, goalsAgainst: 1,
        cleanSheets: 0, recapQueued: false
      };
      await repo.saveSession(session);
      const recap = { id: "session-recap:session-pair", type: "SESSION_RECAP", priority: 5 as const, data: {} };
      const standout = {
        id: "session-standouts:session-pair", type: "SESSION_STANDOUTS", priority: 5 as const,
        dependsOnEventId: recap.id, data: {}
      };
      await repo.enqueueEvent(recap, "Team recap", { sessionId: session.id });
      expect(await repo.enqueueEventPair([
        { event: recap, text: "Team recap" }, { event: standout, text: "Standouts" }
      ], { sessionId: session.id })).toBe(1);
      expect(await count("detected_events")).toBe(2);
      expect(await count("tweet_queue")).toBe(2);
      const dependency = await ctx.db.query<{ depends_on_event_id: string }>(
        "select depends_on_event_id from tweet_queue where event_id = $1", [standout.id]
      );
      expect(dependency.rows).toEqual([{ depends_on_event_id: recap.id }]);
      expect((await repo.getState())?.session?.recapQueued).toBe(true);
    });

    it("persists weekly report state and finalizes it atomically with the event pair", async () => {
      await repo.initializeBaseline({ matches: [], now: "2026-12-01T00:00:00.000Z" });
      const report = {
        weekKey: "2026-12-07",
        intervalStartAt: "2026-12-07T06:00:00.000Z",
        intervalEndAt: "2026-12-14T06:00:00.000Z",
        scheduledAt: "2026-12-14T18:00:00.000Z",
        status: "withheld" as const,
        reason: "awaiting current reconciliation",
        matchCount: 0,
        matchIds: [],
        lastCheckedAt: "2026-12-14T18:00:00.000Z"
      };
      await repo.saveWeeklyReport(report);
      expect(await repo.getWeeklyReport(report.weekKey)).toMatchObject({ status: "withheld", reason: report.reason });
      const recap = { id: "weekly-recap:2026-12-07", type: "WEEKLY_RECAP", priority: 5 as const, data: {} };
      const standout = {
        id: "weekly-standouts:2026-12-07", type: "WEEKLY_STANDOUTS", priority: 5 as const,
        dependsOnEventId: recap.id, data: {}
      };
      expect(await repo.enqueueEventPair([
        { event: recap, text: "Weekly recap" }, { event: standout, text: "Weekly standouts" }
      ], { weeklyReport: { ...report, status: "queued", reason: undefined, lastCheckedAt: "2026-12-14T18:01:00.000Z" } })).toBe(2);
      await repo.saveWeeklyReport({ ...report, status: "withheld", reason: "must not overwrite queued state" });
      const queued = await repo.getWeeklyReport(report.weekKey);
      expect(queued?.status).toBe("queued");
      expect(queued).not.toHaveProperty("reason");
      expect(await count("weekly_recap_runs")).toBe(1);
    });
  });

  it("preserves real zero values and tracks career totals only once per match", async () => {
    const m = match("new1", iso(-10), {}, [{ playerId: "p1", username: "Ace", goals: 0, assists: 2 }]);
    await repo.ingestMatches([m]);
    await repo.ingestMatches([m]);
    const career = (await repo.getCareerStats()).find(r => r.playerId === "p1");
    expect(career).toMatchObject({ source: "bot_tracked", matchesPlayed: 1, goals: 0, assists: 2 });
  });

  it("generates events exactly once even when completion is retried", async () => {
    await repo.ingestMatches([match("new1", iso(-10))]);
    const input = { matchId: "new1", events: [{ ...event("MATCH_WIN:new1", "new1"), text: "Win!" }] };
    expect(await repo.completeMatch(input)).toMatchObject({ already: false, events: 1, queued: 1 });
    expect(await repo.completeMatch(input)).toMatchObject({ already: true, events: 0, queued: 0 });
    expect(await count("detected_events")).toBe(1);
    expect(await count("tweet_queue")).toBe(1);
    expect(await repo.listPendingMatches()).toEqual([]);
  });

  it("rolls back every write when completion fails midway", async () => {
    await repo.ingestMatches([match("new1", iso(-10))]);
    const bad = { matchId: "new1", events: [{ ...event("ok-event", "new1"), text: "fine" }, { ...event("bad-event", "new1"), priority: 9 as never, text: "bad" }] };
    await expect(repo.completeMatch(bad)).rejects.toBeInstanceOf(RepositoryError);
    expect(await count("detected_events")).toBe(0);
    expect(await count("tweet_queue")).toBe(0);
    // The match was not skipped: it is still pending and can be completed on the next attempt.
    expect((await repo.listPendingMatches()).map(m => m.id)).toEqual(["new1"]);
  });

  it("does not skip a pending match after a crash before completion (restart recovery)", async () => {
    await repo.ingestMatches([match("new1", iso(-10))]);
    const restarted = new SupabaseRepository(ctx.client, CLUB);
    expect((await restarted.listPendingMatches()).map(m => m.id)).toEqual(["new1"]);
    await restarted.completeMatch({ matchId: "new1", events: [{ ...event("e1", "new1"), text: "once" }] });
    expect(await count("tweet_queue")).toBe(1);
  });

  it("allows identical tweet text for different events", async () => {
    await repo.ingestMatches([match("a", iso(-10)), match("b", iso(-9))]);
    await repo.completeMatch({ matchId: "a", events: [{ ...event("ea", "a"), text: "Same text" }] });
    await repo.completeMatch({ matchId: "b", events: [{ ...event("eb", "b"), text: "Same text" }] });
    expect(await count("tweet_queue")).toBe(2);
  });
});

describe("persistent state, sessions, and polling", () => {
  it("persists polling mode, backoff, failure counters, and active session across restarts", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    const session = { id: "session-1", startAt: iso(-30), endAt: iso(-5), active: true, matchIds: ["a"], wins: 1, draws: 0, losses: 0, goalsFor: 3, goalsAgainst: 1, cleanSheets: 0, recapQueued: false };
    await repo.saveSession(session);
    await repo.saveState({ mode: "ACTIVE", lastDetectedMatchAt: iso(-5), backoffUntil: iso(2), consecutiveFailures: 2 });
    const state = await new SupabaseRepository(ctx.client, CLUB).getState();
    expect(state).toMatchObject({ mode: "ACTIVE", consecutiveFailures: 2, session: { id: "session-1", active: true, matchIds: ["a"] } });
    expect(state?.backoffUntil).toBeTruthy();
    await repo.saveState({ backoffUntil: null });
    expect((await repo.getState())?.backoffUntil).toBeUndefined();
  });

  it("job persists mode and session, and resumes correctly after a restart", async () => {
    await repo.initializeBaseline({ matches: [match("old", iso(-500))], now: iso(-60) });
    const fresh = match("new1", iso(-3));
    const provider = new MockProvider([match("old", iso(-500)), fresh]);
    const first = await new PollMatchesJob(provider, repo, env).run();
    expect(first).toMatchObject({ newMatches: 1, events: expect.any(Number) });
    const state = await repo.getState();
    expect(state).toMatchObject({ mode: "ACTIVE", lastProcessedMatchId: "new1" });
    expect(state?.session?.matchIds).toEqual(["new1"]);

    const queued = await count("tweet_queue");
    const restartedJob = new PollMatchesJob(provider, new SupabaseRepository(ctx.client, CLUB), env);
    const second = await restartedJob.run();
    expect(second).toMatchObject({ newMatches: 0, events: 0, queued: 0 });
    expect(await count("tweet_queue")).toBe(queued);
    expect(restartedJob.currentMode).toBe("ACTIVE");
    expect(restartedJob.getInterval()).toBe(env.ACTIVE_POLL_INTERVAL_MINUTES);
  });

  it("refuses to run in production without a baseline", async () => {
    await expect(new PollMatchesJob(new MockProvider([]), repo, env).run()).rejects.toBeInstanceOf(BaselineRequiredError);
  });

  it("persists backoff after a provider failure and honours it after restart", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-60) });
    const failing = { ...new MockProvider(), name: "failing", getRecentMatches: async () => { throw new Error("EA down"); } } as unknown as MockProvider;
    await expect(new PollMatchesJob(failing, repo, env).run()).rejects.toThrow("EA down");
    const state = await repo.getState();
    expect(state?.consecutiveFailures).toBe(1);
    expect(state?.backoffUntil).toBeTruthy();
    const healthy = vi.fn(async () => []);
    const provider = { ...new MockProvider(), name: "healthy", getRecentMatches: healthy } as unknown as MockProvider;
    const outcome = await new PollMatchesJob(provider, new SupabaseRepository(ctx.client, CLUB), env).run();
    expect(outcome.backoffUntil).toBeTruthy();
    expect(healthy).not.toHaveBeenCalled();
  });

  it("queues a session recap exactly once", async () => {
    await repo.initializeBaseline({ matches: [match("a", iso(-195)), match("b", iso(-180)), match("c", iso(-150))], now: iso(-300) });
    const session = { id: "s-old", startAt: iso(-200), endAt: iso(-150), active: true, matchIds: ["a", "b", "c"], wins: 3, draws: 0, losses: 0, goalsFor: 9, goalsAgainst: 1, cleanSheets: 0, recapQueued: false };
    await repo.saveSession(session);
    const job = new PollMatchesJob(new MockProvider([]), repo, env);
    expect((await job.run()).queued).toBe(1);
    expect((await job.run()).queued).toBe(0);
    expect(await count("tweet_queue")).toBe(1);
  });

  it("does not publish an incomplete session recap when archived matches are missing", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-300) });
    await repo.saveSession({ id: "s-incomplete", startAt: iso(-200), endAt: iso(-150), active: true,
      matchIds: ["a", "b", "c"], wins: 3, draws: 0, losses: 0, goalsFor: 9, goalsAgainst: 1, cleanSheets: 0, recapQueued: false });
    expect((await new PollMatchesJob(new MockProvider([]), repo, env).run()).queued).toBe(0);
    expect(await count("tweet_queue")).toBe(0);
  });
});

describe("tweet queue", () => {
  const claimOptions = (over = {}) => ({ workerId: "w1", dayStart: iso(-600), maxPerDay: 10, minSeconds: 0, leaseSeconds: 300, ...over });

  async function queueTweets(...texts: string[]) {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    for (const [i, text] of texts.entries()) await repo.enqueueEvent(event(`ev-${i}`), text);
  }

  it("claims atomically: concurrent workers never receive the same item", async () => {
    await queueTweets("one", "two");
    const [a, b] = await Promise.all([repo.claimTweet(claimOptions({ workerId: "w1" })), repo.claimTweet(claimOptions({ workerId: "w2" }))]);
    const claimed = [a, b].filter(r => r.item);
    expect(claimed).toHaveLength(1);
    expect([a, b].find(r => !r.item)?.blocked).toBe("publishing_in_progress");
    expect(await count("tweet_queue where status = 'processing'")).toBe(1);
  });

  it("orders by priority and publishes only after recording intent", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    await repo.enqueueEvent({ ...event("low"), priority: 4 }, "low priority");
    await repo.enqueueEvent({ ...event("high"), priority: 1 }, "high priority");
    const { item } = await repo.claimTweet(claimOptions());
    expect(item?.text).toBe("high priority");
    expect(await repo.markPublishStarted(item!.id, "w1")).toBe(true);
    expect(await repo.markPublishStarted(item!.id, "w1")).toBe(false);
    expect(await repo.completeTweet(item!.id, "other-worker", "t1")).toBe(false);
    expect(await repo.completeTweet(item!.id, "w1", "t1")).toBe(true);
    expect(await count("published_tweets")).toBe(1);
  });

  it("returns an expired unstarted claim to the queue", async () => {
    await queueTweets("one");
    const { item } = await repo.claimTweet(claimOptions());
    await ctx.db.exec("update tweet_queue set lease_expires_at = now() - interval '1 minute'");
    const recovered = await repo.claimTweet(claimOptions({ workerId: "w2" }));
    expect(recovered.recovered).toBe(1);
    expect(recovered.item?.id).toBe(item?.id);
  });

  it("never republishes a tweet whose publication started before a crash", async () => {
    await queueTweets("one");
    const { item } = await repo.claimTweet(claimOptions());
    await repo.markPublishStarted(item!.id, "w1");
    await ctx.db.exec("update tweet_queue set lease_expires_at = now() - interval '1 minute'");
    const next = await repo.claimTweet(claimOptions({ workerId: "w2" }));
    expect(next.item).toBeUndefined();
    expect(next.recovered).toBe(1);
    const row = (await ctx.db.query<{ status: string; last_error: string }>("select status, last_error from tweet_queue")).rows[0];
    expect(row?.status).toBe("requires_review");
    expect(await count("published_tweets")).toBe(0);
  });

  it("enforces the daily limit and minimum spacing from persisted history", async () => {
    await queueTweets("one", "two");
    const { item } = await repo.claimTweet(claimOptions());
    await repo.markPublishStarted(item!.id, "w1");
    await repo.completeTweet(item!.id, "w1", "t1");
    const restarted = new SupabaseRepository(ctx.client, CLUB);
    expect((await restarted.claimTweet(claimOptions({ maxPerDay: 1 }))).blocked).toBe("daily_limit");
    expect((await restarted.claimTweet(claimOptions({ minSeconds: 3600 }))).blocked).toBe("min_spacing");
    expect((await restarted.claimTweet(claimOptions())).item?.text).toBe("two");
  });

  for (const kind of ["memory", "supabase"] as const) {
    it(`${kind}: prioritizes results and reserves capacity without exceeding the daily limit`, async () => {
      const store: BotRepository = kind === "memory" ? new MemoryRepository() : repo;
      await store.initializeBaseline({ matches: [], now: iso(-120) });
      await store.enqueueEvent({ ...event("optional"), priority: 1 }, "optional");
      await store.enqueueEvent({ ...event("match-result:one"), priority: 2 }, "result");
      const opts = claimOptions({ maxPerDay: 3, resultReserve: 1 });
      const first = await store.claimTweet(opts);
      expect(first.item?.eventId).toBe("match-result:one");
      await store.markPublishStarted(first.item!.id, "w1");
      await store.completeTweet(first.item!.id, "w1", "result-one");
      const second = await store.claimTweet(opts);
      expect(second.item?.eventId).toBe("optional");
      await store.markPublishStarted(second.item!.id, "w1");
      await store.completeTweet(second.item!.id, "w1", "optional-one");
      await store.enqueueEvent(event("optional-two"), "optional two");
      expect((await store.claimTweet(opts)).blocked).toBe("result_reserve");
      await store.enqueueEvent(event("match-result:two"), "second result");
      const last = await store.claimTweet(opts);
      expect(last.item?.eventId).toBe("match-result:two");
      await store.markPublishStarted(last.item!.id, "w1");
      await store.completeTweet(last.item!.id, "w1", "result-two");
      expect((await store.claimTweet(opts)).blocked).toBe("daily_limit");
      const status = await store.getStatus({ dayStart: opts.dayStart, maxPerDay: 3, resultReserve: 1,
        now: new Date().toISOString(), maxAgeMinutes: 360 });
      expect(status.publicationCapacity).toMatchObject({ publishedToday: 3, remaining: 0, resultReserve: 1 });
    });
  }

  it("skips tweets that expired before publication", async () => {
    await queueTweets("stale");
    await ctx.db.exec("update tweet_queue set expires_at = now() - interval '1 minute'");
    expect((await repo.claimTweet(claimOptions())).item).toBeUndefined();
    expect((await ctx.db.query<{ status: string }>("select status from tweet_queue")).rows[0]?.status).toBe("expired");
  });

  it("records failures with retry counters and next attempt", async () => {
    await queueTweets("one");
    const { item } = await repo.claimTweet(claimOptions());
    await repo.markPublishStarted(item!.id, "w1");
    await repo.failTweet(item!.id, "w1", { status: "retrying", attempts: 1, nextAttemptAt: iso(30), error: "rate limited" });
    const row = (await ctx.db.query<{ status: string; attempts: number; publish_started_at: string | null }>("select status, attempts, publish_started_at from tweet_queue")).rows[0];
    expect(row).toMatchObject({ status: "retrying", attempts: 1, publish_started_at: null });
    expect((await repo.claimTweet(claimOptions())).item).toBeUndefined();
  });

  it("allows only one worker to hold the lock", async () => {
    expect(await repo.acquireLock("worker", "a", 60)).toBe(true);
    expect(await repo.acquireLock("worker", "b", 60)).toBe(false);
    expect(await repo.acquireLock("worker", "a", 60)).toBe(true);
    await ctx.db.exec("update worker_locks set expires_at = now() - interval '1 second'");
    expect(await repo.acquireLock("worker", "b", 60)).toBe(true);
    await repo.releaseLock("worker", "a");
    expect(await repo.acquireLock("worker", "a", 60)).toBe(false);
  });

  it("returns persisted recent tweets and records only the highest records", async () => {
    await queueTweets("first", "second");
    expect(await repo.recentTweets(5)).toHaveLength(2);
    expect(await repo.upsertRecord({ scope: "club", key: "goals", value: 5 })).toBe(true);
    expect(await repo.upsertRecord({ scope: "club", key: "goals", value: 3 })).toBe(false);
    expect(await repo.upsertRecord({ scope: "club", key: "goals", value: 7 })).toBe(true);
  });
});

describe("queue worker crash safety", () => {
  const publisher = (result: { ok: boolean; tweetId?: string; ambiguous?: boolean }) => {
    const publish = vi.fn(async () => result);
    return { canPublish: true, publish } as unknown as TwitterPublisher & { publish: typeof publish };
  };

  it("does nothing in dry-run or disabled mode so queued tweets are preserved", async () => {
    const memory = new MemoryRepository();
    await memory.enqueueEvent(event("e1"), "hello");
    const dry = new TwitterPublisher(null, { clientId: "", clientSecret: "", dryRun: true, botEnabled: true });
    expect(dry.canPublish).toBe(false);
    expect(await new QueueWorker(memory, dry, { maxPerDay: 5, minSeconds: 0 }).processOne()).toBeNull();
    expect(memory.queue[0]?.status).toBe("pending");
  });

  it("marks the tweet requires_review when recording the publication fails, instead of republishing", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    await repo.enqueueEvent(event("e1"), "hello");
    const flaky: BotRepository = Object.create(repo, { completeTweet: { value: async () => { throw new RepositoryError("db down", "bot_complete_tweet"); } } });
    const pub = publisher({ ok: true, tweetId: "999" });
    await expect(new QueueWorker(flaky, pub, { maxPerDay: 5, minSeconds: 0, workerId: "w1" }).processOne()).rejects.toThrow(/published but could not be recorded/);
    await ctx.db.exec("update tweet_queue set lease_expires_at = now() - interval '1 minute'");
    const again = publisher({ ok: true, tweetId: "1000" });
    expect(await new QueueWorker(repo, again, { maxPerDay: 5, minSeconds: 0, workerId: "w2" }).processOne()).toBeNull();
    expect(again.publish).not.toHaveBeenCalled();
    expect((await ctx.db.query<{ status: string }>("select status from tweet_queue")).rows[0]?.status).toBe("requires_review");
  }, 15_000);

  it("persists published tweets and ambiguous outcomes", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    await repo.enqueueEvent(event("e1"), "hello");
    const ok = await new QueueWorker(repo, publisher({ ok: true, tweetId: "42" }), { maxPerDay: 5, minSeconds: 0 }).processOne();
    expect(ok?.status).toBe("published");
    expect(await count("published_tweets")).toBe(1);
    await repo.enqueueEvent(event("e2"), "second");
    const ambiguous = await new QueueWorker(repo, publisher({ ok: false, ambiguous: true }), { maxPerDay: 5, minSeconds: 0 }).processOne();
    expect(ambiguous?.status).toBe("requires_review");
  });

  it("holds unsafe or stale queued player copy and local milestone claims before publication", async () => {
    const p = { playerId: "p1", username: "PrivateTag" };
    await repo.initializeBaseline({ matches: [match("old", iso(-60), {}, [p])], now: iso(-30) });
    const state = await repo.getEaMemberState();
    await repo.processEaMemberPoll({
      at: iso(-1), expectedRevision: state.revision, errors: [], memberStats: [], careerStats: [],
      identities: [{ playerId: "p1", gamertag: "PrivateTag", characterName: "Ace", active: true,
        trusted: {}, milestoneBasis: {}, watchTargets: {} }], events: [], ttlMinutes: 60
    });
    const pub = publisher({ ok: true, tweetId: "42" });
    const worker = new QueueWorker(repo, pub, { maxPerDay: 5, minSeconds: 0 });
    await repo.enqueueEvent(event("gamertag"), "PrivateTag scored.");
    expect((await worker.processOne())?.status).toBe("requires_review");
    const stale = { ...event("stale"), type: "HAT_TRICK", data: { playerId: "p1", username: "Previous Name" } };
    await repo.enqueueEvent(stale, "Previous Name scored three.");
    expect((await worker.processOne())?.status).toBe("requires_review");
    const merged = { ...event("merged"), data: { claims: [{ kind: "player_milestone", scope: "bot_tracked" }] } };
    await repo.enqueueEvent(merged, "A milestone.");
    expect((await worker.processOne())?.status).toBe("requires_review");
    expect(pub.publish).not.toHaveBeenCalled();
    const current = { ...event("current"), type: "HAT_TRICK", data: { playerId: "p1", username: "Ace" } };
    await repo.enqueueEvent(current, "Ace scored three.");
    expect((await worker.processOne())?.status).toBe("published");
    expect(pub.publish).toHaveBeenCalledOnce();
  });

  it("fails closed when publication-time identity data cannot be retrieved", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    await repo.enqueueEvent(event("unavailable"), "A result.");
    const broken: BotRepository = Object.create(repo, { getEaMemberState: { value: async () => { throw new Error("database unavailable"); } } });
    const pub = publisher({ ok: true, tweetId: "42" });
    await expect(new QueueWorker(broken, pub, { maxPerDay: 5, minSeconds: 0 }).processOne()).rejects.toThrow("database unavailable");
    expect(pub.publish).not.toHaveBeenCalled();
    const row = await ctx.db.query<{ publish_started_at: string | null }>("select publish_started_at from tweet_queue");
    expect(row.rows[0]?.publish_started_at).toBeNull();
  });

  it("rejects older public-copy versions even if they were requeued", async () => {
    await repo.initializeBaseline({ matches: [], now: iso(-120) });
    await repo.enqueueEvent(event("old-copy"), "A result.");
    await ctx.db.exec("update tweet_queue set public_copy_version = 1");
    const pub = publisher({ ok: true, tweetId: "42" });
    expect((await new QueueWorker(repo, pub, { maxPerDay: 5, minSeconds: 0 }).processOne())?.status).toBe("requires_review");
    expect(pub.publish).not.toHaveBeenCalled();
  });

  it("computes the start of the local day in the configured timezone", () => {
    const start = startOfDayInTimezone(new Date("2027-01-15T03:30:00Z"), "America/Chicago");
    expect(start.toISOString()).toBe("2027-01-14T06:00:00.000Z");
    expect(startOfDayInTimezone(new Date("2026-03-08T10:00:00Z"), "America/Chicago").toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(startOfDayInTimezone(new Date("2026-11-01T10:00:00Z"), "America/Chicago").toISOString()).toBe("2026-11-01T05:00:00.000Z");
  });
});

describe("database failures", () => {
  const failing: RpcClient = { rpc: async () => ({ data: null, error: { message: "connection refused" } }) };
  const throwing: RpcClient = { rpc: async () => { throw new Error("network down"); } };

  it("surfaces errors instead of falling back to memory", async () => {
    for (const client of [failing, throwing]) {
      const broken = new SupabaseRepository(client, CLUB);
      await expect(broken.getState()).rejects.toBeInstanceOf(RepositoryError);
      await expect(broken.ping()).rejects.toBeInstanceOf(RepositoryError);
      await expect(broken.claimTweet({ workerId: "w", dayStart: iso(-1), maxPerDay: 1, minSeconds: 0, leaseSeconds: 1 })).rejects.toBeInstanceOf(RepositoryError);
    }
  });

  it("propagates database outages from the polling job", async () => {
    await expect(new PollMatchesJob(new MockProvider([]), new SupabaseRepository(failing, CLUB), env).run()).rejects.toBeInstanceOf(RepositoryError);
  });

  it("does not leak credentials in error messages", async () => {
    const error = await new SupabaseRepository(failing, CLUB).ping().catch((e: Error) => e);
    expect((error as Error).message).not.toMatch(/sb_secret|service_role|apikey/i);
  });
});

describe("repository selection and isolation", () => {
  it("never falls back to memory when Supabase is not configured", () => {
    expect(() => createProductionRepository(loadEnv({ CLUB_ID: "1", CLUB_PLATFORM: "common-gen5" }))).toThrow(ProductionStorageError);
    expect(() => createRepositoryForCommand("status", loadEnv({}))).toThrow(ProductionStorageError);
    expect(() => createRepositoryForCommand("init-baseline", loadEnv({}))).toThrow(ProductionStorageError);
  });

  it("requires the club identity for production storage", () => {
    expect(() => createProductionRepository(loadEnv({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_x" }))).toThrow(/CLUB_ID/);
  });

  it("uses Supabase-backed storage in production when configured", () => {
    const repository = createProductionRepository(loadEnv({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_x", CLUB_ID: "55725", CLUB_PLATFORM: "common-gen5" }));
    expect(repository.kind).toBe("supabase");
  });

  it("gives preview, simulation, and inspection commands isolated memory storage", () => {
    for (const command of ISOLATED_COMMANDS) {
      const repository = createRepositoryForCommand(command, loadEnv({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "sb_secret_x" }));
      expect(repository.kind).toBe("memory");
    }
    expect(createIsolatedRepository()).not.toBe(createIsolatedRepository());
  });
});

describe("memory repository parity", () => {
  it("mirrors baseline, pending, duplicate, and lease-recovery semantics", async () => {
    let now = new Date("2027-01-01T12:00:00Z");
    const memory = new MemoryRepository(() => now);
    await expect(memory.ingestMatches([])).rejects.toBeInstanceOf(BaselineRequiredError);
    await memory.initializeBaseline({ matches: [match("old", "2027-01-01T00:00:00Z")] });
    expect(await memory.listPendingMatches()).toEqual([]);
    expect(await memory.ingestMatches([match("new", "2027-01-01T12:05:00Z")])).toEqual(["new"]);
    const input = { matchId: "new", events: [{ ...event("e1", "new"), text: "hi" }] };
    expect(await memory.completeMatch(input)).toMatchObject({ events: 1, queued: 1 });
    expect(await memory.completeMatch(input)).toMatchObject({ already: true });

    const options = { workerId: "w1", dayStart: "2027-01-01T00:00:00Z", maxPerDay: 5, minSeconds: 0, leaseSeconds: 60 };
    const { item } = await memory.claimTweet(options);
    await memory.markPublishStarted(item!.id, "w1");
    now = new Date(now.getTime() + 20 * 60_000);
    expect((await memory.claimTweet({ ...options, workerId: "w2" })).item).toBeUndefined();
    expect(memory.queue[0]?.status).toBe("requires_review");
  });
});
