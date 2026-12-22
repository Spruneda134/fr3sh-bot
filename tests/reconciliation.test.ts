import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import type { BotRepository, EaPlayerIdentity, SyncState } from "../src/database/repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import { comparableClubDeltas, comparablePlayerDeltas, historyAfterGaps, possibleGap, reconcileClub, synchronizationHealth, updateVerifiedCoverage } from "../src/services/reconciliation.js";
import type { ClubSnapshot, EaMemberStats, Match } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const club = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const baseline = "2026-12-14T10:00:00.000Z";
const clock = (minutes: number) => new Date(Date.parse(baseline) + minutes * 60_000);
const stamp = (minutes: number) => clock(minutes).toISOString();
const snapshot = (extra: Partial<ClubSnapshot> = {}): ClubSnapshot => ({
  clubId: "55725", name: club.name, gamesPlayed: 100, wins: 50, draws: 20, losses: 30, goalsFor: 200, goalsAgainst: 150, ...extra
});
const match = (id: string, minutes: number, extra: Partial<Match> = {}): Match => ({
  id, completedAt: stamp(minutes), opponentName: "Opponent", clubScore: 2, opponentScore: 0,
  result: "win", competitionType: "league", completed: true, raw: null,
  playerStats: [{ playerId: "p1", username: "Gamer", goals: 2, assists: 0, rating: 8 }],
  ...extra
});
const identity = (goals: number, appearances = 10, extra: Partial<EaPlayerIdentity> = {}): EaPlayerIdentity => ({
  playerId: "p1", gamertag: "Gamer", characterName: "Ace", active: true,
  trusted: { goals, assists: 0, appearances }, milestoneBasis: {}, watchTargets: {}, ...extra
});
const empty = (): SyncState => ({ revision: 0, consecutiveFailures: 0, discrepancies: [], gaps: [] });

describe("reconciliation comparisons", () => {
  it("extends independent coverage only across consecutive clean and consistent observations", () => {
    const discrepancies = [
      { scope:"club" as const, subject:"club", metric:"gamesPlayed", eaDelta:99, archivedDelta:95 },
      { scope:"player" as const, subject:"p1", metric:"goals", eaDelta:10, archivedDelta:8 }
    ];
    const policy = {eaSemantics:"unverified" as const,legacySource:"unknown" as const};
    const prior: SyncState = { ...empty(), lastMatchAt:stamp(1), lastClubAt:stamp(1), latestClub:snapshot(),
      verifiedCoverage:{startAt:stamp(0),endAt:stamp(1),timestampPolicy:policy}, discrepancies,
      gaps:[{id:"old",startAt:stamp(-2),endAt:stamp(-1),status:"pending"}],
      candidate:{startAt:stamp(-2),firstSeenAt:stamp(-1),signature:"old",deficit:4} };
    const current: SyncState = { ...prior, lastMatchAt:stamp(3), lastClubAt:stamp(3),
      latestClub:snapshot({gamesPlayed:101,wins:51,goalsFor:202}),
      discrepancies:discrepancies.map(item => ({...item,eaDelta:item.eaDelta+1,archivedDelta:item.archivedDelta+1})) };
    const input = {previous:prior,current,now:stamp(3),matches:[match("proof",2,{completedAtVerified:true})],
      ambiguous:false,policy};
    expect(updateVerifiedCoverage(input)).toEqual({startAt:stamp(0),endAt:stamp(3),timestampPolicy:policy});
    expect(updateVerifiedCoverage({...input,policy:{...policy,eaSemantics:"completion"}}))
      .toEqual({startAt:stamp(1),endAt:stamp(3),timestampPolicy:{...policy,eaSemantics:"completion"}});
    expect(updateVerifiedCoverage({...input,ambiguous:true})).toBeUndefined();
    expect(updateVerifiedCoverage({...input,current:{...current,candidate:{...prior.candidate!,deficit:5}}})).toBeUndefined();
    expect(updateVerifiedCoverage({...input,current:{...current,matchError:"unavailable"}})).toBeUndefined();
    expect(updateVerifiedCoverage({...input,current:{...current,discrepancies:[
      {...discrepancies[0]!,eaDelta:100}, discrepancies[1]!
    ]}})).toBeUndefined();
    expect(updateVerifiedCoverage({...input,current:{...current,gaps:[
      ...current.gaps,{id:"new",startAt:stamp(2),endAt:stamp(3),status:"pending"}
    ]}})).toBeUndefined();
  });

  it("compares club deltas over the observed interval without treating pre-activation totals as missing", () => {
    const matches = [match("a", 1), match("b", 2, { competitionType: "friendly" })];
    const result = comparableClubDeltas(snapshot(), snapshot({ gamesPlayed: 101, wins: 51, goalsFor: 202 }), matches);
    expect(result).toMatchObject({ discrepancies: [], deficit: 0, consistent: true, reset: false });
    const lag = comparableClubDeltas(snapshot(), snapshot(), matches);
    expect(lag.discrepancies).toContainEqual({ scope: "club", subject: "club", metric: "gamesPlayed", eaDelta: 0, archivedDelta: 1 });
    expect(lag.deficit).toBe(-1);
  });

  it("compares only safely resolved players and skips missing local statistics", () => {
    const sample = match("one", 1, { playerStats: [{ playerId: "p1", username: "Gamer", goals: 2 }] });
    const deltas = comparablePlayerDeltas([identity(10)], [identity(14, 11)], [sample]);
    expect(deltas).toEqual([{ scope: "player", subject: "p1", metric: "goals", eaDelta: 4, archivedDelta: 2 }]);
    expect(comparablePlayerDeltas([identity(10)], [identity(14, 11, { gamertag: "Changed" })], [sample])).toEqual([]);
  });

  it("requires a saturated non-overlapping match window and two stable corroborated readings before confirmation", () => {
    const prior = [match("prior", -1, { result: "loss" })];
    const returned = Array.from({ length: 10 }, (_, index) => match(`m${index}`, 10 + index));
    const state = { ...empty(), lastMatchAt: stamp(1), clubAnchor: { at: stamp(1), snapshot: snapshot(), settled: true } };
    expect(possibleGap({ state, activationAt: baseline, now: stamp(30), retrieved: returned.slice(0, 9), previouslyArchived: prior })).toBeUndefined();
    expect(possibleGap({ state, activationAt: baseline, now: stamp(30), retrieved: [...returned, prior[0]!], previouslyArchived: prior })).toBeUndefined();
    const gap = possibleGap({ state, activationAt: baseline, now: stamp(30), retrieved: returned, previouslyArchived: prior })!;
    const current = snapshot({ gamesPlayed: 115, wins: 65, goalsFor: 230 });
    const first = reconcileClub({ state: { ...state, gaps: [gap] }, now: stamp(30), latest: current, matches: returned });
    expect(first.gaps[0]?.status).toBe("pending");
    const premature = reconcileClub({ state: first, now: stamp(44), latest: current, matches: returned });
    expect(premature.gaps[0]?.status).toBe("pending");
    const confirmed = reconcileClub({ state: premature, now: stamp(45), latest: current, matches: returned });
    expect(confirmed.gaps[0]).toMatchObject({ status: "confirmed", missingMatches: 5 });
    expect(synchronizationHealth(confirmed, clock(45), 11).archiveCoverageHealth).toBe("degraded");
  });

  it("does not confirm missing matches if the starting cumulative snapshot had not settled", () => {
    const returned = Array.from({ length: 10 }, (_, index) => match(`m${index}`, 10 + index));
    const state = { ...empty(), lastMatchAt: stamp(1), clubAnchor: { at: stamp(1), snapshot: snapshot() } };
    const gap = possibleGap({ state, activationAt: baseline, now: stamp(30), retrieved: returned, previouslyArchived: [] })!;
    const latest = snapshot({ gamesPlayed: 115, wins: 65, goalsFor: 230 });
    const first = reconcileClub({ state: { ...state, gaps: [gap] }, now: stamp(30), latest, matches: returned });
    const later = reconcileClub({ state: first, now: stamp(46), latest, matches: returned });
    expect(later.gaps[0]?.status).toBe("pending");
    const olderAnchor = { ...state, clubAnchor: { at: baseline, snapshot: snapshot(), settled: true } };
    const unmatched = reconcileClub({ state: { ...olderAnchor, gaps: [gap] }, now: stamp(30), latest, matches: returned });
    expect(reconcileClub({ state: unmatched, now: stamp(46), latest, matches: returned }).gaps[0]?.status).toBe("pending");
  });

  it("resolves a suspected gap only after stable corroboration, and handles resets without inventing matches", () => {
    const gap = { id: "g", startAt: stamp(1), endAt: stamp(10), status: "pending" as const };
    const start = { ...empty(), gaps: [gap], clubAnchor: { at: stamp(1), snapshot: snapshot() } };
    const matches = [match("a", 10)];
    const current = snapshot({ gamesPlayed: 101, wins: 51, goalsFor: 202 });
    const first = reconcileClub({ state: start, now: stamp(30), latest: current, matches });
    const recovered = reconcileClub({ state: first, now: stamp(45), latest: current, matches });
    expect(recovered.gaps).toEqual([]);
    const reset = snapshot({ gamesPlayed: 10, wins: 5, draws: 2, losses: 3, goalsFor: 20, goalsAgainst: 15 });
    const resetFirst = reconcileClub({ state: { ...empty(), clubAnchor: { at: stamp(1), snapshot: snapshot() } }, now: stamp(30), latest: reset, matches: [] });
    expect(resetFirst.gaps).toEqual([]);
    const resetConfirmed = reconcileClub({ state: resetFirst, now: stamp(45), latest: reset, matches: [] });
    expect(resetConfirmed.clubAnchor?.snapshot.gamesPlayed).toBe(10);
    expect(resetConfirmed.gaps).toEqual([]);
  });

  it("does not confirm gaps from missing, delayed, or conflicting club and competition counters", () => {
    const gap = { id: "g", startAt: stamp(1), endAt: stamp(10), status: "pending" as const, evidence: "window" as const };
    const start = { ...empty(), gaps: [gap], clubAnchor: { at: stamp(1), snapshot: snapshot({ leagueMatches: 90, playoffMatches: 10 }) } };
    const matches = [match("a", 10)];
    const consistent = snapshot({ gamesPlayed: 102, wins: 52, goalsFor: 204, leagueMatches: 92, playoffMatches: 10 });
    expect(comparableClubDeltas(start.clubAnchor.snapshot, consistent, matches).consistent).toBe(true);
    for (const latest of [
      { ...consistent, goalsAgainst: undefined },
      { ...consistent, goalsFor: 200 },
      { ...consistent, leagueMatches: 90, playoffMatches: 12 },
      { ...consistent, leagueMatches: 91, playoffMatches: 10 },
      { ...consistent, playoffMatches: undefined }
    ]) {
      expect(comparableClubDeltas(start.clubAnchor.snapshot, latest, matches).consistent).toBe(false);
      const first = reconcileClub({ state: start, now: stamp(30), latest, matches });
      const second = reconcileClub({ state: first, now: stamp(46), latest, matches });
      expect(second.gaps[0]?.status).toBe("pending");
    }
  });

  it("keeps counter-only suspicions pending, then clears them when archived matches catch up", () => {
    const gap = { id: "g", startAt: stamp(1), endAt: stamp(10), status: "pending" as const, evidence: "counter" as const };
    const state = { ...empty(), gaps: [gap], clubAnchor: { at: stamp(1), snapshot: snapshot() } };
    const current = snapshot({ gamesPlayed: 102, wins: 52, goalsFor: 204 });
    const matches = [match("a", 5)];
    const first = reconcileClub({ state, now: stamp(30), latest: current, matches });
    const pending = reconcileClub({ state: first, now: stamp(46), latest: current, matches });
    expect(pending.gaps[0]?.status).toBe("pending");
    const recovered = [...matches, match("b", 6)];
    const firstRecovered = reconcileClub({ state: pending, now: stamp(47), latest: current, matches: recovered });
    const resolved = reconcileClub({ state: firstRecovered, now: stamp(63), latest: current, matches: recovered });
    expect(resolved.gaps).toEqual([]);
  });

  it("covers both competition windows and uses absolute instants at timestamp boundaries", () => {
    const retrieved = [
      ...Array.from({ length: 10 }, (_, index) => match(`league${index}`, 10 + index)),
      ...Array.from({ length: 10 }, (_, index) => match(`playoff${index}`, 20 + index, { competitionType: "playoff" }))
    ];
    const gap = possibleGap({ state: { ...empty(), lastMatchAt: "2026-12-14T05:01:00-05:00" }, activationAt: baseline,
      now: stamp(40), retrieved, previouslyArchived: [] })!;
    expect(gap.endAt).toBe(stamp(20));
    expect(historyAfterGaps([match("boundary", 20), match("after", 21)], "2026-12-14T05:20:00-05:00", [gap]).map(m => m.id)).toEqual(["boundary"]);
    const adjacent = possibleGap({ state: { ...empty(), lastMatchAt: stamp(20),
      gaps: [{ id: "prior", startAt: stamp(1), endAt: stamp(20), status: "pending" }] }, activationAt: baseline,
    now: stamp(40), retrieved: retrieved.filter(m => m.competitionType === "playoff").map(m => ({ ...m, completedAt: stamp(21 + Number(m.id.slice(7))) })),
    previouslyArchived: [] });
    expect(adjacent).toMatchObject({ startAt: stamp(20), endAt: stamp(21) });
  });

  it("reports anomalous and future-dated snapshots conservatively", () => {
    const state = { ...empty(), lastMatchAt: stamp(1), lastClubAt: stamp(1), lastMemberAt: stamp(1), clubWarnings: ["counter decreased"] };
    expect(synchronizationHealth(state, clock(2), 0).cumulativeHealth).toBe("pending verification");
    expect(synchronizationHealth(state, clock(0), 0).cumulativeHealth).toBe("offline");
  });

  it("reports healthy match and club polling separately from stale player synchronization", () => {
    const state = { ...empty(), lastMatchAt: stamp(180), lastClubAt: stamp(180), lastMemberAt: stamp(1),
      consecutiveFailures: 32, memberUnavailable: true, warnings: ["member revision mismatch"] };
    const health = synchronizationHealth(state, clock(180), 27);
    expect(health).toMatchObject({ matchHealth: "healthy", clubHealth: "healthy", playerHealth: "offline",
      archiveCoverageHealth: "pending verification", failureReasons: { player: ["member revision mismatch"] } });
  });

  it("breaks match history at pending and confirmed gaps", () => {
    const matches = [match("before", 1), match("edge", 10), match("after", 15)];
    const gap = { id: "g", startAt: stamp(2), endAt: stamp(10), status: "pending" as const };
    expect(historyAfterGaps(matches, stamp(10), [gap]).map(m => m.id)).toEqual(["edge"]);
    expect(historyAfterGaps(matches, stamp(15), [gap]).map(m => m.id)).toEqual(["after"]);
  });
});

class Provider implements ClubsProvider {
  name = "ea";
  matches: Match[] = [];
  current = snapshot();
  goals = 99;
  unavailable = false;
  async check() { return { ok: true, detail: "" }; }
  async getClub() { return structuredClone(this.current); }
  async getRecentMatches() {
    if (this.unavailable) throw new Error("EA unavailable");
    return structuredClone(this.matches);
  }
  private member(): EaMemberStats {
    return { gamertag: "Gamer", characterName: "Ace", appearances: 10, goals: this.goals, assists: 0 };
  }
  async getMemberStats() { return [this.member()]; }
  async getMemberCareerStats() { return [this.member()]; }
}

const env = loadEnv({ CLUB_ID: "55725", CLUB_PLATFORM: "common-gen5", MILESTONE_WATCH_ENABLED: "false" });

describe("persistent reconciliation", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => { ctx = await createTestDatabase(); });
  beforeEach(async () => { await ctx.reset(); });
  const factories: Array<[string, () => Promise<{ repo: BotRepository; reopen: () => BotRepository }>]> = [
    ["memory", async () => { const repo = new MemoryRepository(); return { repo, reopen: () => repo }; }],
    ["supabase", async () => {
      const repo = new SupabaseRepository(ctx.client, club);
      await repo.ensureClub();
      return { repo, reopen: () => new SupabaseRepository(ctx.client, club) };
    }]
  ];

  for (const [label, create] of factories) {
    it(`${label}: persists independent coverage across healthy polls despite a known older counter gap`, async () => {
      const {repo,reopen}=await create();
      const old=match("old",-1,{completedAtVerified:true});
      await repo.initializeBaseline({matches:[old],snapshot:snapshot(),now:baseline});
      const provider=new Provider();
      provider.matches=[old];
      await new PollMatchesJob(provider,repo,env).run(clock(1));
      const sync=await repo.getSyncState();
      sync.clubAnchor={at:baseline,snapshot:snapshot({gamesPlayed:96,wins:46,goalsFor:192})};
      sync.gaps=[{id:"old-gap",startAt:baseline,endAt:stamp(0.5),status:"pending",evidence:"counter"}];
      sync.discrepancies=[
        {scope:"club",subject:"club",metric:"gamesPlayed",eaDelta:4,archivedDelta:0},
        {scope:"club",subject:"club",metric:"wins",eaDelta:4,archivedDelta:0},
        {scope:"club",subject:"club",metric:"goalsFor",eaDelta:8,archivedDelta:0}
      ];
      sync.candidate={startAt:baseline,firstSeenAt:stamp(0.5),signature:"old",deficit:4};
      await repo.saveSyncState(sync);
      await new PollMatchesJob(provider,reopen(),env).run(clock(2));
      const timestampPolicy={eaSemantics:env.EA_MATCH_TIMESTAMP_SEMANTICS,legacySource:env.LEGACY_MATCH_SOURCE};
      expect((await reopen().getSyncState()).verifiedCoverage).toEqual({startAt:stamp(1),endAt:stamp(2),timestampPolicy});
      await new PollMatchesJob(provider,reopen(),env).run(clock(3));
      expect((await reopen().getSyncState()).verifiedCoverage).toEqual({startAt:stamp(1),endAt:stamp(3),timestampPolicy});
    });

    it(`${label}: recovers a short outage and immediately reconciles across restart`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, { result: "loss", clubScore: 0, opponentScore: 1 });
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(), now: baseline });
      const provider = new Provider();
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, env).run(clock(1));
      expect((await repo.getSyncState()).lastFullAt).toBe(stamp(1));
      provider.unavailable = true;
      await expect(new PollMatchesJob(provider, reopen(), env).run(clock(10))).rejects.toThrow("unavailable");
      expect((await repo.getSyncState()).consecutiveFailures).toBe(1);
      provider.unavailable = false;
      provider.matches = [match("new", 15), old];
      provider.current = snapshot({ gamesPlayed: 101, wins: 51, goalsFor: 202 });
      await new PollMatchesJob(provider, reopen(), env).run(clock(20));
      const sync = await repo.getSyncState();
      expect(sync).toMatchObject({ lastMatchAt: stamp(20), lastClubAt: stamp(20), lastFullAt: stamp(20), consecutiveFailures: 0, gaps: [] });
      expect((await repo.getMatches()).map(m => m.id)).toEqual(["new", "old"]);
    });

    it(`${label}: detects a missing window, retains it after restart, and allows independent EA milestones`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, { result: "loss", clubScore: 0, opponentScore: 1 });
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(), now: baseline });
      const provider = new Provider();
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, env).run(clock(1));
      await new PollMatchesJob(provider, repo, env).run(clock(17));
      provider.unavailable = true;
      await expect(new PollMatchesJob(provider, repo, env).run(clock(20))).rejects.toThrow();
      provider.unavailable = false;
      provider.matches = Array.from({ length: 10 }, (_, index) => match(`new${index}`, 70 + index)).reverse();
      provider.current = snapshot({ gamesPlayed: 115, wins: 65, goalsFor: 230 });
      provider.goals = 101;
      await new PollMatchesJob(provider, reopen(), env).run(clock(90));
      let sync = await reopen().getSyncState();
      expect(sync.gaps).toHaveLength(1);
      expect(sync.gaps[0]?.status).toBe("pending");
      expect(sync.discrepancies.some(item => item.metric === "gamesPlayed" && item.eaDelta === 15 && item.archivedDelta === 10)).toBe(true);
      expect((await repo.getState())?.session?.coverageIncomplete).toBe(true);
      expect(await repo.hasEvent("club-winning-streak:3:new2")).toBe(false);
      expect(await repo.hasEvent(`ea-player-milestone:${club.id}:p1:goals:100`)).toBe(true);
      expect((await repo.getMatches(100)).length).toBe(11);
      await new PollMatchesJob(provider, reopen(), env).run(clock(106));
      sync = await reopen().getSyncState();
      expect(sync.gaps[0]).toMatchObject({ status: "confirmed", missingMatches: 5 });
      expect((await repo.getState())?.lastProcessedMatchAt).toBe(stamp(79));
      expect((await repo.getCareerStats()).find(row => row.playerId === "p1")?.matchesPlayed).toBe(11);
      expect(synchronizationHealth(sync, clock(106), 11).archiveCoverageHealth).toBe("degraded");
      expect(synchronizationHealth(sync, clock(106), 11).confirmedMissingMatches).toBe(5);
    });

    it(`${label}: runs scheduled and startup reconciliations without extra member requests`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(), now: baseline });
      const provider = new Provider();
      provider.matches = [old];
      let memberRequests = 0;
      const original = provider.getMemberStats.bind(provider);
      provider.getMemberStats = async () => { memberRequests++; return original(); };
      const job = new PollMatchesJob(provider, repo, env);
      await job.run(clock(1));
      await job.run(clock(60));
      expect((await repo.getSyncState()).lastFullAt).toBe(stamp(1));
      await job.run(clock(361));
      expect((await repo.getSyncState()).lastFullAt).toBe(stamp(361));
      const calls = memberRequests;
      await new PollMatchesJob(provider, reopen(), env).run(clock(362));
      expect((await repo.getSyncState()).lastFullAt).toBe(stamp(362));
      expect(memberRequests).toBe(calls);
    });

    it(`${label}: protects checkpoints from stale writes and stores unresolved counter gaps`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(), now: baseline });
      const provider = new Provider();
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, env).run(clock(1));
      const stale = await repo.getSyncState();
      provider.matches = [match("new", 5), old];
      provider.current = snapshot({ gamesPlayed: 103, wins: 53, goalsFor: 206 });
      await new PollMatchesJob(provider, reopen(), env).run(clock(10));
      expect(await repo.saveSyncState(stale)).toBe(false);
      const sync = await reopen().getSyncState();
      expect(sync.gaps[0]).toMatchObject({ status: "pending", evidence: "counter" });
      expect(sync.discrepancies).toContainEqual({ scope: "club", subject: "club", metric: "gamesPlayed", eaDelta: 3, archivedDelta: 1 });
      await new PollMatchesJob(provider, reopen(), env).run(clock(30));
      expect((await repo.getSyncState()).gaps[0]?.status).toBe("pending");
      expect((await repo.getMatchesBetween("2026-12-14T05:01:00-05:00", stamp(10))).map(m => m.id)).toEqual(["new"]);
    });

    it(`${label}: establishes an immediate member anchor when upgrading existing polling state`, async () => {
      const { repo } = await create();
      const old = match("old", -1);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(), now: baseline });
      const previous = await repo.getEaMemberState();
      await repo.processEaMemberPoll({ at: stamp(1), expectedRevision: previous.revision, memberStats: [], careerStats: [],
        identities: previous.identities, errors: [], events: [], ttlMinutes: 360 });
      const provider = new Provider();
      provider.matches = [old];
      let requests = 0;
      const original = provider.getMemberStats.bind(provider);
      provider.getMemberStats = async () => { requests++; return original(); };
      await new PollMatchesJob(provider, repo, env).run(clock(2));
      expect(requests).toBe(1);
      expect((await repo.getSyncState()).lastFullAt).toBe(stamp(2));
    });

    it(`${label}: updates affected stored sessions when a suspected gap is discovered or resolved`, async () => {
      const { repo, reopen } = await create();
      await repo.initializeBaseline({ matches: [], now: baseline });
      await repo.saveSession({ id: "session", startAt: stamp(1), endAt: stamp(10), active: false, matchIds: [],
        wins: 0, draws: 0, losses: 0, goalsFor: 0, goalsAgainst: 0, cleanSheets: 0, recapQueued: false });
      const state = await repo.getSyncState();
      state.gaps.push({ id: "g", startAt: stamp(4), endAt: stamp(5), status: "pending", evidence: "window" });
      expect(await repo.saveSyncState(state)).toBe(true);
      expect((await reopen().getState())?.session?.coverageIncomplete).toBe(true);
      const resolved = await reopen().getSyncState();
      resolved.gaps = [];
      expect(await repo.saveSyncState(resolved)).toBe(true);
      expect((await reopen().getState())?.session?.coverageIncomplete).toBe(false);
    });
  }
});
