import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import type { BotRepository, EaMemberState } from "../src/database/repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import type { ClubSnapshot, EaMemberStats, Match, PlayerMatchStats } from "../src/types/index.js";
import { eligibleDebut } from "../src/services/player-debut.js";
import { buildGenerationContext } from "../src/generation/context.js";
import { AiGenerator } from "../src/generation/ai.generator.js";
import { applyAnnouncementPolicy } from "../src/events/announcement-policy.js";
import { defaultPerformanceConfig } from "../src/config/performance.js";
import { createTestDatabase } from "./helpers/pglite.js";

const club = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const base = Date.parse("2026-12-14T10:00:00.000Z");
const clock = (minutes: number) => new Date(base + minutes * 60_000);
const stamp = (minutes: number) => clock(minutes).toISOString();
const player = (id: string, username: string, extra: Partial<PlayerMatchStats> = {}): PlayerMatchStats =>
  ({ playerId: id, username, goals: 0, assists: 0, rating: 7, ...extra });
const member = (gamertag: string, characterName: string, appearances: number): EaMemberStats =>
  ({ gamertag, characterName, appearances, goals: 0, assists: 0 });
const match = (id: string, at: number, players: PlayerMatchStats[], extra: Partial<Match> = {}): Match => ({
  id, completedAt: stamp(at), opponentName: "Opponent", clubScore: 3, opponentScore: 0, result: "win",
  competitionType: "league", completed: true, playerStats: players, raw: null, ...extra
});
const snapshot = (gamesPlayed: number): ClubSnapshot => ({ clubId: club.externalClubId, name: club.name, gamesPlayed,
  wins: gamesPlayed, draws: 0, losses: 0, goalsFor: 3 * gamesPlayed, goalsAgainst: 0 });

class Provider implements ClubsProvider {
  name = "ea";
  matches: Match[] = [];
  members: EaMemberStats[] = [];
  club = snapshot(100);
  calls = 0;
  memberUnavailable = false;
  async check() { return { ok: true, detail: "" }; }
  async getClub() { return structuredClone(this.club); }
  async getRecentMatches() { return structuredClone(this.matches); }
  async getMemberStats() {
    this.calls++;
    if (this.memberUnavailable) throw new Error("unavailable");
    return structuredClone(this.members);
  }
  async getMemberCareerStats() { return structuredClone(this.members); }
}

const options = { CLUB_ID: club.externalClubId, CLUB_PLATFORM: club.platform, MILESTONE_WATCH_ENABLED: "false",
  EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES: "15", EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES: "60" };

describe("first-recorded player appearances", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => { ctx = await createTestDatabase(); });
  beforeEach(async () => { await ctx.reset(); });
  const factories: Array<[string, () => Promise<{ repo: BotRepository; reopen: () => BotRepository }>]> = [
    ["memory", async () => { const repo = new MemoryRepository(() => clock(10)); return { repo, reopen: () => repo }; }],
    ["supabase", async () => {
      const repo = new SupabaseRepository(ctx.client, club);
      await repo.ensureClub();
      return { repo, reopen: () => new SupabaseRepository(ctx.client, club) };
    }]
  ];

  for (const [label, create] of factories) {
    it(`${label}: baselines members silently and combines a new player's first recorded appearance with a performance`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, [player("old", "OldTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const provider = new Provider();
      provider.members = [member("OldTag", "Veteran", 50)];
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(1));
      expect(await repo.hasEvent(`player-debut:${club.id}:old`)).toBe(false);
      const fresh = match("fresh", 5, [player("new", "NewTag", { goals: 3, assists: 1, rating: 9.8, passes: 25, passAttempts: 25 })]);
      provider.matches = [fresh, old];
      provider.members.push(member("NewTag", "Ace", 1));
      provider.club = snapshot(101);
      const outcome = await new PollMatchesJob(provider, reopen(), loadEnv(options)).run(clock(10));
      expect(outcome.newMatches).toBe(1);
      expect(provider.calls).toBe(2);
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(true);
      expect(await repo.hasEvent("player-performance:fresh:new")).toBe(false);
      const tweets = await repo.recentTweets(20);
      const announcement = tweets.find(text => text.includes("FIRST RECORDED COMPETITIVE APPEARANCE"));
      expect(announcement).toContain("Ace");
      expect(announcement).toContain("3 goals");
      expect(announcement).toContain("1 assist");
      expect(announcement).toContain("9.8 rating");
      expect(announcement).toContain("100% passing from 25 attempts");
      expect(announcement).not.toContain("NewTag");
      expect(announcement).not.toMatch(/\bDEBUT\b/);
      const before = tweets.length;
      await new PollMatchesJob(provider, reopen(), loadEnv(options)).run(clock(11));
      expect(await repo.recentTweets(20)).toHaveLength(before);
      if (label === "supabase") {
        const rows = await ctx.db.query<{ depends_on_event_id: string }>(
          "select depends_on_event_id from tweet_queue where event_id = $1", [`player-debut:${club.id}:new`]);
        expect(rows.rows[0]?.depends_on_event_id).toBe("match-result:fresh");
      }
    });

    it(`${label}: lets an operator confirm a processed match but refuses duplicates and old announcements`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, [player("old", "OldTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const provider = new Provider();
      provider.members = [member("OldTag", "Veteran", 50)];
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(1));
      const fresh = match("fresh", 5, [player("new", "NewTag", { saves: 4, cleanSheet: true, rating: 8.5 })]);
      provider.matches = [fresh, old];
      provider.members.push(member("NewTag", "Keeper", 2));
      provider.club = snapshot(101);
      await new PollMatchesJob(provider, reopen(), loadEnv(options)).run(clock(10));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(false);
      const env = loadEnv({ ...options, PLAYER_DEBUT_CONFIRMATIONS: JSON.stringify({ new: "fresh" }) });
      await new PollMatchesJob(provider, reopen(), env).run(clock(11));
      const text = (await repo.recentTweets(20)).find(tweet => tweet.includes("DEBUT"));
      expect(text).toContain("Keeper");
      expect(text).toContain("4 saves");
      expect(text).toContain("clean sheet");
      expect(text).toContain("8.5 rating");
      const count = (await repo.recentTweets(20)).length;
      await new PollMatchesJob(provider, reopen(), env).run(clock(12));
      expect(await repo.recentTweets(20)).toHaveLength(count);
    });

    it(`${label}: never creates a second post when a performance was already queued before manual confirmation`, async () => {
      const { repo } = await create();
      const old = match("old", -1, [player("old", "OldTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const provider = new Provider();
      provider.members = [member("OldTag", "Veteran", 50)];
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(1));
      const fresh = match("fresh", 5, [player("new", "NewTag", { goals: 3 })]);
      provider.matches = [fresh, old];
      provider.members.push(member("NewTag", "Ace", 2));
      provider.club = snapshot(101);
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(10));
      expect(await repo.hasEvent("player-performance:fresh:new")).toBe(true);
      await new PollMatchesJob(provider, repo, loadEnv({ ...options, PLAYER_DEBUT_CONFIRMATIONS: '{"new":"fresh"}' })).run(clock(11));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(false);
    });

    it(`${label}: recovers a delayed roster snapshot after restart within the match age limit`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, [player("old", "OldTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const provider = new Provider();
      provider.members = [member("OldTag", "Veteran", 50)];
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(1));
      const fresh = match("fresh", 5, [player("new", "NewTag", { goals: 1 })]);
      provider.matches = [fresh, old];
      provider.members.push(member("NewTag", "Ace", 1));
      provider.club = snapshot(101);
      provider.memberUnavailable = true;
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(10));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(false);
      provider.memberUnavailable = false;
      await new PollMatchesJob(provider, reopen(), loadEnv(options)).run(clock(26));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(true);
      expect((await repo.recentTweets(20)).filter(text => text.includes("FIRST RECORDED"))).toHaveLength(1);
    });

    it(`${label}: suppresses old appearances and honors the disabled switch`, async () => {
      const { repo } = await create();
      const old = match("old", -1, [player("old", "OldTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const provider = new Provider();
      provider.members = [member("OldTag", "Veteran", 50)];
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, loadEnv(options)).run(clock(1));
      const fresh = match("fresh", 5, [player("new", "NewTag")]);
      provider.matches = [fresh, old];
      provider.members.push(member("NewTag", "Ace", 1));
      provider.club = snapshot(101);
      await new PollMatchesJob(provider, repo, loadEnv({ ...options, PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED: "false" })).run(clock(10));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(false);
      await new PollMatchesJob(provider, repo, loadEnv({ ...options, MAX_TWEET_AGE_MINUTES: "10" })).run(clock(26));
      expect(await repo.hasEvent(`player-debut:${club.id}:new`)).toBe(false);
    });

    it(`${label}: derives returning-player, name-collision and earlier-match evidence from persisted history`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", -1, [player("new", "NewTag")]);
      const fresh = match("fresh", 5, [player("new", "NewTag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      await repo.ingestMatches([fresh]);
      const poll = async (at: number, members: EaMemberStats[]) => {
        const state = await repo.getEaMemberState();
        await repo.processEaMemberPoll({ at: stamp(at), expectedRevision: state.revision, memberStats: members,
          careerStats: members, errors: [], identities: [], events: [], ttlMinutes: 60 });
      };
      await poll(1, [member("OldTag", "Ace", 20)]);
      await poll(6, [member("OldTag", "Ace", 20), member("NewTag", "Ace", 1)]);
      let evidence = await reopen().getPlayerDebutEvidence("new", "fresh", "NewTag", "Ace");
      expect(evidence).toMatchObject({ newMember: true, matchVerified: true, previouslyPlayed: true, nameCollision: true, returned: false });
      await poll(7, [member("OldTag", "Ace", 20)]);
      await poll(8, [member("OldTag", "Ace", 20), member("NewTag", "Ace", 1)]);
      evidence = await reopen().getPlayerDebutEvidence("new", "fresh", "NewTag", "Ace");
      expect(evidence).toMatchObject({ present: true, returned: true });
    });

    it(`${label}: never treats an empty roster response as an existing-member baseline`, async () => {
      const { repo } = await create();
      const old = match("old", -1, [player("p", "Tag")]);
      await repo.initializeBaseline({ matches: [old], snapshot: snapshot(100), now: stamp(0) });
      const poll = async (at: number, members: EaMemberStats[]) => {
        const state = await repo.getEaMemberState();
        await repo.processEaMemberPoll({ at: stamp(at), expectedRevision: state.revision, memberStats: members,
          careerStats: members, errors: [], identities: [], events: [], ttlMinutes: 60 });
      };
      await poll(1, []);
      expect(await repo.getPlayerDebutEvidence("p", "old", "Tag", "Ace")).toMatchObject({ newMember: false });
      await poll(2, [member("Tag", "Ace", 1)]);
      expect(await repo.getPlayerDebutEvidence("p", "old", "Tag", "Ace")).toMatchObject({ baselineAt: stamp(2), newMember: false });
      await poll(3, []);
      await poll(4, [member("Tag", "Ace", 1)]);
      expect(await repo.getPlayerDebutEvidence("p", "old", "Tag", "Ace")).toMatchObject({ returned: true });
    });
  }
});

describe("debut evidence safeguards", () => {
  it("withholds baseline members, returns, ambiguous identities, history gaps and unsupported EA counters", () => {
    const p = player("p", "Tag");
    const m = match("m", 5, [p]);
    const members: EaMemberState = { revision: "2", lastPollAt: stamp(6), candidates: [{ playerId: "p", gamertag: "Tag" }],
      identities: [{ playerId: "p", gamertag: "Tag", characterName: "Ace", active: true,
        trusted: { appearances: 1 }, milestoneBasis: {}, watchTargets: {} }] };
    const evidence = { baselineAt: stamp(0), firstSeenAt: stamp(6), latestAt: stamp(6), highestAppearances: 1,
      newMember: true, nameCollision: false, present: true, returned: false, matchVerified: true, performanceQueued: false, previouslyPlayed: false };
    const input = { player: p, match: m, name: "Ace", members, evidence, gaps: [], confirmed: false };
    expect(eligibleDebut(input)).toBe(true);
    for (const change of [{ newMember: false }, { returned: true }, { nameCollision: true }, { previouslyPlayed: true },
      { present: false }, { highestAppearances: 2 }, { latestAt: stamp(4) }]) {
      expect(eligibleDebut({ ...input, evidence: { ...evidence, ...change } })).toBe(false);
    }
    expect(eligibleDebut({ ...input, name: undefined })).toBe(false);
    expect(eligibleDebut({ ...input, player: { ...p, username: "Changed" } })).toBe(false);
    expect(eligibleDebut({ ...input, match: { ...m, competitionType: "friendly" }, evidence: { ...evidence, matchVerified: false } })).toBe(false);
    expect(eligibleDebut({ ...input, gaps: [{ id: "g", startAt: stamp(1), endAt: stamp(3), status: "pending" }] })).toBe(false);
    expect(eligibleDebut({ ...input, members: { ...members, identities: [{ ...members.identities[0]!, trusted: { appearances: 2 } }] } })).toBe(false);
  });

  it("does not produce a verified appearance from tampered player stats or a friendly", async () => {
    const m = match("m", 5, [player("p", "Ace", { goals: 2 })]);
    const event = { id: "e", type: "PLAYER_DEBUT", priority: 3 as const, matchId: "m",
      data: { clubName: "Fr3sh FC", username: "Ace", playerId: "p", clubScore: 3, opponentScore: 0, goals: 5,
        assists: 0, rating: 7, debutKind: "first_recorded", competitionType: "league" } };
    const context = buildGenerationContext({ event, clubName: club.name, matches: [m] });
    expect(context.facts.verified).toBe(false);
    expect((await new AiGenerator("", "model", true).generateDetailed(event, context)).source).toBe("template");
    const changed = { ...event, data: { ...event.data, goals: 2, passing: { accuracyPercent: 100, attempts: 25 } } };
    expect(buildGenerationContext({ event: changed, clubName: club.name, matches: [m] }).facts.verified).toBe(false);
  });

  it("keeps a debut in addition to two ordinary performances and orders it after the result", () => {
    const performance = (id: string) => ({ id, type: "HAT_TRICK", priority: 3 as const, matchId: "m",
      data: { playerId: id, username: id, goals: 3 } });
    const result = { id: "match-result:m", type: "MATCH_WIN", priority: 2 as const, matchId: "m", data: {} };
    const debut = { ...performance("new"), type: "PLAYER_DEBUT" };
    const events = applyAnnouncementPolicy([result, performance("a"), performance("b"), performance("c"), debut], defaultPerformanceConfig);
    expect(events.filter(event => event.suppressedReason)).toHaveLength(1);
    expect(events.find(event => event.id === "new")).toMatchObject({ dependsOnEventId: result.id });
    expect(events[0]?.data.announcedPlayerIds).toContain("new");
  });
});
