import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import type { BotRepository, PendingDivisionTransition, ProcessSnapshotInput } from "../src/database/repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import type { TwitterPublisher } from "../src/twitter/publisher.js";
import { divisionGraphicTransition } from "../src/graphics/division-eligibility.js";
import { planDivisionTransitions } from "../src/services/division-transitions.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import type { ClubSnapshot, Match } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const env = loadEnv({ GRAPHICS_ENABLED: "true", PROMOTION_GRAPHICS_ENABLED: "true", RELEGATION_GRAPHICS_ENABLED: "true",
  BOT_ENABLED: "true", DRY_RUN: "false", MILESTONE_WATCH_ENABLED: "false", PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED: "false" });
const base: ClubSnapshot = { clubId: "55725", name: "Fr3sh FC", division: 4, divisionSource: "currentSeasonLeaderboard/search",
  promotions: 26, relegations: 19, gamesPlayed: 100, wins: 50, draws: 20, losses: 30, goalsFor: 200, goalsAgainst: 150 };
const start = Date.now();
const time = (minutes: number) => new Date(start + minutes * 60_000).toISOString();

class Provider implements ClubsProvider {
  name = "ea";
  snapshot = { ...base };
  division: number | undefined = 4;
  matches: Match[] = [];
  fail = false;
  failDivision = false;
  async check() { return { ok: true, detail: "ok" }; }
  async getClub() { return { ...this.snapshot, division: undefined, divisionSource: undefined }; }
  async getCurrentDivision() { if (this.failDivision) throw new Error("division unavailable"); return this.division; }
  async getRecentMatches() { if (this.fail) throw new Error("EA unavailable"); return this.matches; }
}

async function setup(repo: BotRepository) {
  await repo.initializeBaseline({ matches: [], snapshot: base, now: time(0) });
  const provider = new Provider();
  const run = (minute: number) => new PollMatchesJob(provider, repo, env).run(new Date(time(minute)));
  return { provider, run };
}

function pendingEvent(transition: PendingDivisionTransition) {
  return transition.event;
}

describe("division transition correlation", () => {
  it("waits for the destination and verifies it after a worker restart", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    expect(pending).toMatchObject({ eventId: "club-promotion:27", previousDivision: 4, detectedAt: time(5), deadlineAt: time(35), state: "pending" });
    expect(repo.queue).toHaveLength(0);
    provider.division = 3;
    await run(10);
    const [verified] = await repo.getDivisionTransitions();
    expect(verified?.state).toBe("verified");
    const event = repo.events.get("club-promotion:27");
    expect(event && divisionGraphicTransition(event)).toMatchObject({ previous: { name: "Division 3" }, next: { name: "Division 2" } });
    expect(repo.queue[0]?.text).toContain("Moved from Division 3 to Division 2");
    expect(repo.queue).toHaveLength(1);
    await run(15);
    expect(repo.queue).toHaveLength(1);
  });

  it("correlates an earlier division observation without announcing the change by itself", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.division = 3;
    await run(5);
    expect(repo.queue).toHaveLength(0);
    provider.snapshot.promotions = 27;
    await run(10);
    const event = repo.events.get("club-promotion:27");
    expect(event && divisionGraphicTransition(event)).toMatchObject({ previous: { rawValue: 4 }, next: { rawValue: 3 } });
  });

  it("does not correlate an old or contradictory earlier division change", async () => {
    for (const oscillates of [false, true]) {
      const repo = new MemoryRepository();
      const { provider, run } = await setup(repo);
      provider.division = 3;
      await run(5);
      if (oscillates) {
        provider.division = 4;
        await run(10);
        provider.division = 3;
        await run(15);
      }
      provider.snapshot.promotions = 27;
      await run(oscillates ? 20 : 40);
      expect(await repo.getDivisionTransitions()).toEqual([]);
      expect(divisionGraphicTransition(repo.events.get("club-promotion:27")!)).toBeUndefined();
    }
  });

  it("verifies a delayed relegation in the opposite direction", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.relegations = 20;
    await run(5);
    provider.division = 5;
    await run(10);
    expect(divisionGraphicTransition(repo.events.get("club-relegation:20")!)).toMatchObject({
      direction: "relegation", previous: { rawValue: 4 }, next: { rawValue: 5 }
    });
  });

  it("expires with text only even if the match provider is unavailable", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    await run(15);
    expect((await repo.getDivisionTransitions())[0]?.deadlineAt).toBe(time(35));
    provider.fail = true;
    await expect(run(36)).rejects.toThrow("EA unavailable");
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("expired");
    expect(repo.queue).toHaveLength(1);
    expect(divisionGraphicTransition(repo.events.get("club-promotion:27")!)).toBeUndefined();
    expect(await repo.expireDivisionTransitions(time(50))).toEqual([]);
  });

  it("does not attribute a late division update to a newer counter after expiry", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.snapshot.promotions = 28;
    provider.division = 3;
    await run(36);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("expired");
    expect(divisionGraphicTransition(repo.events.get("club-promotion:27")!)).toBeUndefined();
    expect(divisionGraphicTransition(repo.events.get("club-promotion:28")!)).toBeUndefined();
  });

  it("recovers after a temporary division lookup failure without changing the deadline", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.failDivision = true;
    await run(10);
    expect((await repo.getDivisionTransitions())[0]).toMatchObject({ state: "pending", deadlineAt: time(35) });
    provider.failDivision = false;
    provider.division = 3;
    await run(15);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("verified");
  });

  it("persists unsupported observations without treating them as current divisions", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.division = 7;
    await run(5);
    const [snapshot] = await repo.getSnapshots(1);
    expect(snapshot?.snapshot.division).toBeUndefined();
    expect(snapshot?.snapshot.divisionObservation).toMatchObject({ rawDivision: 7, valid: false, observedAt: time(5) });
    expect((await repo.getDivisionDiagnostics()).lastValid?.snapshot.division).toBe(4);
  });

  it("does not correlate a counter change across an unsupported raw observation", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.division = 7;
    await run(10);
    expect((await repo.getDivisionTransitions())[0]).toMatchObject({ state: "ambiguous", reason: "unsupported_division" });
    expect(divisionGraphicTransition(repo.events.get("club-promotion:27")!)).toBeUndefined();
  });

  it("keeps independent match announcements available while the transition is pending", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.matches = [{ id: "fresh", completedAt: time(7), opponentName: "Rivals", clubScore: 2, opponentScore: 1,
      result: "win", competitionType: "league", completed: true, playerStats: [], raw: {} }];
    provider.snapshot.gamesPlayed = 101;
    provider.snapshot.wins = 51;
    provider.snapshot.goalsFor = 202;
    provider.snapshot.goalsAgainst = 151;
    await run(10);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
    expect(repo.queue.some(item => item.eventId === "match-result:fresh")).toBe(true);
    expect(repo.queue.some(item => item.eventId === "club-promotion:27")).toBe(false);
    const publish = vi.fn(async () => ({ ok: true, tweetId: "match-tweet" }));
    const publisher = { canPublish: true, publish } as unknown as TwitterPublisher;
    const worker = new QueueWorker(repo, publisher, { maxPerDay: 20, minSeconds: 0 });
    expect((await worker.processOne())?.eventId).toBe("match-result:fresh");
    expect(publish).toHaveBeenCalledOnce();
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
  });

  it("withholds the graphic if another movement occurs while pending", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.snapshot.relegations = 20;
    provider.division = 3;
    await run(10);
    expect((await repo.getDivisionTransitions())[0]).toMatchObject({ state: "ambiguous", reason: "additional_movement" });
    expect(repo.queue).toHaveLength(2);
    expect([...repo.events.values()].every(event => !divisionGraphicTransition(event))).toBe(true);
  });

  it("announces a multi-promotion change without inventing a transition", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 29;
    provider.division = 2;
    await run(5);
    expect(await repo.getDivisionTransitions()).toEqual([]);
    expect(repo.queue).toHaveLength(1);
    expect(divisionGraphicTransition(repo.events.get("club-promotion:29")!)).toBeUndefined();
  });

  it("does not delay announcements when division graphics are disabled", async () => {
    const repo = new MemoryRepository();
    const { provider } = await setup(repo);
    provider.snapshot.promotions = 27;
    const disabled = loadEnv({ GRAPHICS_ENABLED: "false", MILESTONE_WATCH_ENABLED: "false", PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED: "false" });
    await new PollMatchesJob(provider, repo, disabled).run(new Date(time(5)));
    expect(await repo.getDivisionTransitions()).toEqual([]);
    expect(repo.queue).toHaveLength(1);
  });

  it("releases an existing pending announcement when graphics are disabled, even with EA down", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    provider.fail = true;
    const disabled = loadEnv({ GRAPHICS_ENABLED: "false" });
    await expect(new PollMatchesJob(provider, repo, disabled).run(new Date(time(10)))).rejects.toThrow("EA unavailable");
    expect((await repo.getDivisionTransitions())[0]).toMatchObject({ state: "ambiguous", reason: "graphics_disabled" });
    expect(repo.queue).toHaveLength(1);
  });

  it("withholds a pending transition on a season boundary, gap, or non-adjacent move", async () => {
    const repo = new MemoryRepository();
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    const history = await repo.getSnapshots(50);
    const latest = { ...base, promotions: 27, division: 3 };
    const common = { events: [], latest, history, pending: [pending!], now: time(10), windowMinutes: 30,
      enabled: { promotion: true, relegation: true }, requireEaSource: true, outage: false, gaps: [], calendar: "", anomalies: [] };
    const season = JSON.stringify([{ id: "season", start: time(8), end: time(60) }]);
    expect(planDivisionTransitions({ ...common, calendar: season }).resolutions[0]?.reason).toBe("season_boundary");
    const changedCalendar = JSON.stringify([{ id: "future", start: time(60), end: time(120) }]);
    expect(planDivisionTransitions({ ...common, calendar: changedCalendar }).resolutions[0]?.reason).toBe("season_calendar_changed");
    const gap = { id: "gap", startAt: time(6), endAt: time(9), status: "confirmed" as const };
    expect(planDivisionTransitions({ ...common, gaps: [gap] }).resolutions[0]?.reason).toBe("coverage_gap");
    expect(planDivisionTransitions({ ...common, latest: { ...latest, division: 1 } }).resolutions[0]?.reason).toBe("contradictory_division");
    expect(planDivisionTransitions({ ...common, latest: { ...latest, promotions: 26 } }).resolutions[0]?.reason).toBe("additional_movement");
  });
});

describe("isolated database transition persistence", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;
  beforeAll(async () => { ctx = await createTestDatabase(); }, 60_000);
  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, CLUB);
    await repo.ensureClub();
  });

  it("persists the deadline and resolves once across repository restarts", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const restarted = new SupabaseRepository(ctx.client, CLUB);
    const [pending] = await restarted.getDivisionTransitions();
    expect(pending).toMatchObject({ state: "pending", deadlineAt: time(35) });
    await new PollMatchesJob(provider, restarted, env).run(new Date(time(7)));
    expect((await restarted.getDivisionTransitions())[0]?.deadlineAt).toBe(time(35));
    provider.division = 3;
    await new PollMatchesJob(provider, restarted, env).run(new Date(time(10)));
    expect((await restarted.getDivisionTransitions())[0]?.state).toBe("verified");
    expect((await ctx.db.query<{ n: number }>("select count(*)::int n from tweet_queue")).rows[0]?.n).toBe(1);
    expect(await restarted.expireDivisionTransitions(time(40))).toEqual([]);
  });

  it("records fresh valid and unsupported observations without duplicate snapshots", async () => {
    const { provider, run } = await setup(repo);
    await run(5);
    const snapshots = await repo.getSnapshots(50);
    await run(10);
    expect(await repo.getDivisionObservations(time(4), time(11))).toEqual([
      expect.objectContaining({ source: "currentSeasonLeaderboard/search", rawDivision: 4, valid: true, observedAt: time(10) }),
      expect.objectContaining({ source: "currentSeasonLeaderboard/search", rawDivision: 4, valid: true, observedAt: time(5) })
    ]);
    expect(await repo.getSnapshots(50)).toHaveLength(snapshots.length);
    expect((await repo.getDivisionDiagnostics()).lastValid).toMatchObject({ at: time(10), snapshot: { division: 4 } });
    provider.division = 7;
    await run(15);
    const diagnostics = await repo.getDivisionDiagnostics();
    expect(diagnostics.current).toMatchObject({ at: time(15), snapshot: { divisionObservation: { rawDivision: 7, valid: false } } });
    expect(diagnostics.lastValid).toMatchObject({ at: time(10), snapshot: { division: 4 } });
  });

  it("expires atomically once after restart and preserves the original freshness deadline", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const restarted = new SupabaseRepository(ctx.client, CLUB);
    expect(await restarted.expireDivisionTransitions(time(35))).toEqual([
      { eventId: "club-promotion:27", state: "expired", reason: "verification_timeout" }
    ]);
    expect(await restarted.expireDivisionTransitions(time(36))).toEqual([]);
    expect((await restarted.getDivisionTransitions())[0]?.state).toBe("expired");
    const rows = await ctx.db.query<{ expires_at: Date }>("select expires_at from tweet_queue");
    expect(new Date(rows.rows[0]!.expires_at).toISOString()).toBe(time(365));
  });

  it("can release a pending transition when its graphic flag is disabled", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    expect(await repo.expireDivisionTransitions(time(10), ["promotion"])).toEqual([
      { eventId: "club-promotion:27", state: "ambiguous", reason: "graphics_disabled" }
    ]);
  });

  it("does not verify after the actual deadline even if processing began earlier", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    await ctx.db.query("update division_transitions set deadline_at = now() - interval '1 minute' where event_id = $1", [pending!.eventId]);
    const [last] = await repo.getSnapshots(1);
    const result = await repo.processSnapshot({ snapshot: provider.snapshot, events: [], expectedPreviousId: last!.id,
      divisionResolutions: [{ eventId: pending!.eventId, state: "verified", at: new Date(start - 120_000).toISOString(), event: pending!.event }] });
    expect(result.stale).toBe(true);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
    expect(await repo.expireDivisionTransitions(new Date().toISOString())).toEqual([
      { eventId: pending!.eventId, state: "expired", reason: "verification_timeout" }
    ]);
  });

  it("rolls back finalization and the snapshot on a database error, then recovers", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    const [last] = await repo.getSnapshots(1);
    const bad = { ...pendingEvent(pending!), priority: 99 as 1 };
    await expect(repo.processSnapshot({ snapshot: provider.snapshot, events: [], expectedPreviousId: last!.id,
      divisionResolutions: [{ eventId: pending!.eventId, state: "ambiguous", at: time(10), event: bad }] })).rejects.toThrow();
    expect((await repo.getSnapshots(1))[0]?.id).toBe(last!.id);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
    provider.division = 3;
    await run(10);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("verified");
    expect((await ctx.db.query<{ n: number }>("select count(*)::int n from detected_events")).rows[0]?.n).toBe(1);
  });

  it("rolls back a snapshot if pending-state persistence fails", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    const [last] = await repo.getSnapshots(1);
    await expect(repo.processSnapshot({ snapshot: provider.snapshot, events: [], expectedPreviousId: last!.id,
      divisionPending: [pending!] })).rejects.toThrow();
    expect((await repo.getSnapshots(1))[0]?.id).toBe(last!.id);
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
  });

  it("recovers safely when the database response is lost after the pending commit", async () => {
    const { provider } = await setup(repo);
    provider.snapshot.promotions = 27;
    const flaky: BotRepository = Object.create(repo, { processSnapshot: { value: async (input: ProcessSnapshotInput) => {
      await repo.processSnapshot(input);
      throw new Error("database response lost");
    } } });
    const first = await new PollMatchesJob(provider, flaky, env).run(new Date(time(5)));
    expect(first.snapshotError).toContain("database response lost");
    expect((await repo.getDivisionTransitions())[0]?.state).toBe("pending");
    provider.division = 3;
    await new PollMatchesJob(provider, repo, env).run(new Date(time(10)));
    expect((await repo.getDivisionTransitions())[0]).toMatchObject({ state: "ambiguous", reason: "coverage_gap" });
    expect((await ctx.db.query<{ n: number }>("select count(*)::int n from tweet_queue")).rows[0]?.n).toBe(1);
  });

  it("serializes deadline finalization against concurrent observation processing", async () => {
    const { provider, run } = await setup(repo);
    provider.snapshot.promotions = 27;
    await run(5);
    const [pending] = await repo.getDivisionTransitions();
    const [last] = await repo.getSnapshots(1);
    await Promise.all([
      repo.expireDivisionTransitions(time(35)),
      repo.processSnapshot({ snapshot: provider.snapshot, events: [], expectedPreviousId: last!.id,
        divisionResolutions: [{ eventId: pending!.eventId, state: "ambiguous", at: time(10), reason: "test", event: pending!.event }] })
    ]);
    expect((await ctx.db.query<{ n: number }>("select count(*)::int n from detected_events")).rows[0]?.n).toBe(1);
    expect((await ctx.db.query<{ n: number }>("select count(*)::int n from tweet_queue")).rows[0]?.n).toBe(1);
  });

  it("records actual graphic fallback publication outcomes without inventing older counts", async () => {
    await repo.enqueueEvent({ id: "example", type: "MATCH_WIN", priority: 3, data: {} }, "A result.");
    const publisher = { canPublish: true, publish: vi.fn(async () => ({ ok: true, tweetId: "123" })) } as unknown as TwitterPublisher;
    const graphics = { prepare: async () => ({ status: "failed" as const, stage: "upload" as const, reason: "unavailable", permanent: false }),
      release: () => {}, invalidate: () => {} };
    const worker = new QueueWorker(repo, publisher, { maxPerDay: 20, minSeconds: 0, graphics, graphicsFallbackToText: true });
    expect((await worker.processOne())?.status).toBe("published");
    const diagnostics = await repo.getDivisionDiagnostics();
    expect(diagnostics.graphics).toMatchObject({ publishedFallback: 1, publishedTextOnly: 1, unrecordedPublished: 0,
      recentFallbackReasons: ["upload:unavailable"] });
  });
});
