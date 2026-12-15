import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import type { BotRepository, EaMemberState } from "../src/database/repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import { evaluateMembers, publicCopyProblem, publicMatches, publicPlayerNames } from "../src/services/ea-members.js";
import { buildGenerationContext } from "../src/generation/context.js";
import { clubMilestoneWatches } from "../src/events/milestone-watch.js";
import { defaultAchievementConfig } from "../src/config/achievements.js";
import { AiGenerator, type ChatClient } from "../src/generation/ai.generator.js";
import type { ClubSnapshot, EaMemberStats, Match } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const club = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const member = (goals: number, characterName = "Ace"): EaMemberStats => ({
  gamertag: "GamerOne", characterName, appearances: 70, goals, assists: 20,
  averageRating: 7.5, playerOfTheMatch: 3, proPosition: 25, favoritePosition: "forward", passesMade: 100
});
const initialState: EaMemberState = { revision: null, candidates: [{ playerId: "123", gamertag: "GamerOne" }], identities: [] };
const evaluate = (state: EaMemberState, members: EaMemberStats[] | undefined, career: EaMemberStats[] | undefined) => evaluateMembers({
  state, memberStats: members, careerStats: career, overrides: {}, clubId: club.id, clubName: club.name,
  intervals: { goals: 100, assists: 100, appearances: 100 }, watchDistance: 10, watchEnabled: true, announcementsEnabled: true
});

describe("EA identity and milestone evaluation", () => {
  it("initializes silently, watches once, crosses thresholds and preserves IDs across character-name changes", () => {
    const first = evaluate(initialState, [member(95)], [member(95)]);
    expect(first.events).toEqual([]);
    let state: EaMemberState = { ...initialState, identities: first.identities, revision: "1" };
    const watch = evaluate(state, [member(96, "New Ace")], [member(96)]);
    expect(watch.events.map(e => e.id)).toEqual([`ea-player-watch:${club.id}:123:goals:100`]);
    expect(watch.events[0]?.data.username).toBe("New Ace");
    state = { ...state, identities: watch.identities };
    expect(evaluate(state, [member(97)], [member(97)]).events).toEqual([]);
    const crossed = evaluate(state, [member(102)], [member(102)]);
    expect(crossed.events.map(e => e.id)).toEqual([`ea-player-milestone:${club.id}:123:goals:100`]);
    expect(crossed.events[0]?.matchId).toBeUndefined();
    expect(crossed.identities[0]?.playerId).toBe("123");
  });

  it("retains trusted values when endpoints disagree, counters decrease, or an endpoint fails", () => {
    const baseline = evaluate(initialState, [member(99)], [member(99)]);
    const state = { ...initialState, identities: baseline.identities, revision: "1" };
    const cases: Array<[EaMemberStats[] | undefined, EaMemberStats[] | undefined]> = [
      [[member(102)], [member(101)]], [[member(90)], [member(90)]], [[member(102)], undefined]
    ];
    for (const [stats, career] of cases) {
      const result = evaluate(state, stats, career);
      expect(result.identities[0]?.trusted.goals).toBe(99);
      expect(result.events).toEqual([]);
    }
  });

  it("withholds duplicate or changed gamertag mappings rather than merging players", () => {
    const ambiguous = { ...initialState, candidates: [...initialState.candidates, { playerId: "456", gamertag: "GamerOne" }] };
    expect(evaluate(ambiguous, [member(99)], [member(99)]).identities).toEqual([]);
    const first = evaluate(initialState, [member(99)], [member(99)]);
    const changed = { ...initialState, identities: first.identities, candidates: [{ playerId: "123", gamertag: "NewTag" }] };
    const evaluated = evaluate(changed, [{ ...member(100), gamertag: "NewTag" }], [{ ...member(100), gamertag: "NewTag" }]);
    expect(evaluated.events).toEqual([]);
    expect(publicPlayerNames({ ...changed, identities: evaluated.identities }, {})).toEqual(new Map());
    expect(evaluated.identities[0]?.gamertag).toBe("GamerOne");
  });

  it("announces every crossed 100 across all three metrics, without match attribution", () => {
    const start = { ...member(99), appearances: 99, assists: 99 };
    const first = evaluate(initialState, [start], [start]);
    const end = { ...member(205), appearances: 205, assists: 205 };
    const result = evaluate({ ...initialState, identities: first.identities, revision: "1" }, [end], [end]);
    expect(result.events).toHaveLength(6);
    expect(result.events.every(event => event.matchId === undefined)).toBe(true);
    for (const metric of ["appearances", "goals", "assists"]) {
      expect(result.events.map(event => event.id)).toEqual(expect.arrayContaining([
        `ea-player-milestone:${club.id}:123:${metric}:100`,
        `ea-player-milestone:${club.id}:123:${metric}:200`
      ]));
    }
  });

  it("withholds missing or duplicate character names and supports an explicit player-ID override", () => {
    const first = evaluate(initialState, [member(10, "")], [member(10)]);
    const state = { ...initialState, identities: first.identities };
    expect(publicPlayerNames(state, {}).size).toBe(0);
    expect(publicPlayerNames(state, { "123": "Ace" }).get("123")).toBe("Ace");
    const safe = publicMatches([match("m", "2026-12-14T11:00:00Z")], publicPlayerNames(state, {}));
    expect(safe[0]?.playerStats).toEqual([]);
    expect(publicCopyProblem("GamerOne scored.", state, new Map())).toMatch(/gamertag/);
    expect(publicCopyProblem("An automated account reports this.", state, new Map())).toMatch(/automation/);
  });

  it("withholds character names that collide with another player's gamertag", () => {
    const state = {
      ...initialState,
      candidates: [...initialState.candidates, { playerId: "456", gamertag: "Ace" }],
      identities: evaluate(initialState, [member(10)], [member(10)]).identities
    };
    expect(publicPlayerNames(state, {}).has("123")).toBe(false);
    expect(publicCopyProblem("Ace scored.", state, new Map([["123", "Ace"]]))).toMatch(/gamertag/);
  });

  it("advances the silent baseline while announcements are disabled, even with no name", () => {
    const start = evaluate(initialState, [member(99, "")], [member(99)]);
    const state = { ...initialState, identities: start.identities, revision: "1" };
    const disabled = evaluateMembers({
      state, memberStats: [member(101, "")], careerStats: [member(101)], overrides: {}, clubId: club.id, clubName: club.name,
      intervals: { goals: 100, assists: 100, appearances: 100 }, watchDistance: 10, watchEnabled: true, announcementsEnabled: false
    });
    expect(disabled.identities[0]?.milestoneBasis.goals).toBe(101);
    expect(evaluate({ ...state, identities: disabled.identities }, [member(101)], [member(101)]).events).toEqual([]);
  });

  it("honors configured milestone intervals", () => {
    const first = evaluate(initialState, [member(49)], [member(49)]);
    const result = evaluateMembers({
      state: { ...initialState, identities: first.identities, revision: "1" }, memberStats: [member(51)], careerStats: [member(51)],
      overrides: {}, clubId: club.id, clubName: club.name, intervals: { goals: 50, assists: 100, appearances: 100 },
      watchDistance: 10, watchEnabled: false, announcementsEnabled: true
    });
    expect(result.events.map(event => event.id)).toEqual([`ea-player-milestone:${club.id}:123:goals:50`]);
  });

  it("uses a deterministic statement for cumulative milestones instead of asking AI to infer a match", async () => {
    const first = evaluate(initialState, [member(99)], [member(99)]);
    const event = evaluate({ ...initialState, identities: first.identities, revision: "1" }, [member(100)], [member(100)]).events[0]!;
    let requests = 0;
    const client: ChatClient = { chat: { completions: { create: async () => {
      requests++;
      return { choices: [{ message: { content: "Ace reached 100 goals in the match." } }] };
    } } } };
    const context = buildGenerationContext({ event, clubName: club.name, matches: [] });
    const result = await new AiGenerator("", "model", true, client).generateDetailed(event, context);
    expect(result.source).toBe("template");
    expect(result.text).toContain("Ace has reached 100 goals");
    expect(result.text).not.toContain("match");
    expect(requests).toBe(0);
  });

  it("provides relevant trusted background without leaking internal identities", () => {
    const first = evaluate(initialState, [member(95)], [member(95)]);
    const state = { ...initialState, identities: first.identities };
    const names = publicPlayerNames(state, {});
    const original = match("m", "2026-12-14T11:00:00Z");
    const safe = publicMatches([original], names)[0]!;
    const event = { id: "p", type: "HAT_TRICK", priority: 3 as const, matchId: "m",
      data: { playerId: "123", username: "Ace", goals: 3, achievements: ["HAT_TRICK"] } };
    const context = buildGenerationContext({
      event, clubName: "Fr3sh FC", matches: [safe],
      historical: { members: state, names, snapshots: [], intervals: { goals: 100, assists: 100, appearances: 100 }, watchDistance: 10 }
    });
    expect(context.facts.historicalContext).toMatchObject({
      eaPlayer: { goals: 95, scope: "unverified" },
      upcoming: { metric: "goals", current: 95, threshold: 100 },
      playerForm: { matches: 1, goals: 3 }
    });
    expect(JSON.stringify(context.facts)).not.toContain("GamerOne");
  });

  it("offers a club watch inside the configured distance, but not on the first snapshot or after an anomaly", () => {
    const latest: ClubSnapshot = { clubId: "55725", name: "Fr3sh FC", gamesPlayed: 95 };
    const prior = { id: "1", at: "2026-12-14T11:00:00Z", baseline: true, snapshot: latest, anomalies: [] };
    const options = { latest, config: defaultAchievementConfig, clubId: club.id, clubName: club.name, distance: 10 };
    expect(clubMilestoneWatches({ ...options, history: [], anomalies: [] })).toEqual([]);
    expect(clubMilestoneWatches({ ...options, history: [prior], anomalies: [] })[0]?.id).toBe(`club-watch:${club.id}:matches:100`);
    expect(clubMilestoneWatches({ ...options, history: [prior], anomalies: ["gamesPlayed"] })).toEqual([]);
    const config = { ...defaultAchievementConfig, clubMilestones: { ...defaultAchievementConfig.clubMilestones, matches: [250, 100] } };
    expect(clubMilestoneWatches({ ...options, config, distance: 200, history: [prior], anomalies: [] })[0]?.id).toBe(`club-watch:${club.id}:matches:100`);
  });
});

const time = new Date("2026-12-14T12:00:00Z");
function match(id: string, at: string): Match {
  return {
    id, completedAt: at, opponentName: "Opponent", clubScore: 4, opponentScore: 1, result: "win",
    competitionType: "league", completed: true, raw: null,
    playerStats: [{ playerId: "123", username: "GamerOne", goals: 3, assists: 0, rating: 9 }]
  };
}
class MemberProvider implements ClubsProvider {
  name = "ea";
  goals = 95;
  proName = "Ace";
  matches: Match[] = [];
  check = async () => ({ ok: true, detail: "" });
  getClub = async (): Promise<ClubSnapshot> => ({ clubId: "55725", name: "Fr3sh FC", gamesPlayed: 10, wins: 5 });
  getRecentMatches = async () => this.matches;
  getMemberStats = async () => [member(this.goals, this.proName)];
  getMemberCareerStats = async () => [member(this.goals)];
}
const env = loadEnv({ CLUB_ID: "55725", CLUB_PLATFORM: "common-gen5", EA_MEMBER_POLL_INTERVAL_MINUTES: "30" });

describe("member polling and persistence", () => {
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
  for (const [name, create] of factories) {
    it(`${name}: initializes silently, persists snapshots, and publishes character-name milestones only once`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, env).run(time);
      expect((await repo.getEaMemberState()).identities[0]).toMatchObject({ playerId: "123", characterName: "Ace", trusted: { goals: 95 } });
      provider.goals = 96;
      provider.proName = "New Ace";
      const second = await new PollMatchesJob(provider, reopen(), env).run(new Date("2026-12-14T12:31:00Z"));
      expect(second.queued).toBe(1);
      expect((await repo.recentTweets()).join(" ")).toContain("New Ace");
      provider.goals = 101;
      provider.matches = [old, match("new", "2026-12-14T12:59:00Z")];
      await new PollMatchesJob(provider, reopen(), env).run(new Date("2026-12-14T13:02:00Z"));
      const texts = (await repo.recentTweets(20)).join("\n");
      expect(texts).toContain("100 goals");
      expect(texts).toContain("New Ace");
      expect(texts).not.toContain("GamerOne");
      const repeated = await new PollMatchesJob(provider, reopen(), env).run(new Date("2026-12-14T13:33:00Z"));
      expect(repeated.queued).toBe(0);
    });

    it(`${name}: leaves existing trusted values untouched when a member endpoint fails`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      await new PollMatchesJob(provider, repo, env).run(time);
      provider.goals = 101;
      provider.getMemberCareerStats = async () => { throw new Error("unavailable"); };
      const result = await new PollMatchesJob(provider, repo, env).run(new Date("2026-12-14T12:31:00Z"));
      expect(result.memberWarnings).toContain("members/career/stats: request or response validation failed: unavailable");
      expect((await repo.getEaMemberState()).identities[0]?.trusted.goals).toBe(95);
      expect((await repo.recentTweets()).join(" ")).not.toContain("100 goals");
    });

    it(`${name}: respects the member polling interval after failures`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      let requests = 0;
      provider.getMemberCareerStats = async () => { requests++; throw new Error("unavailable"); };
      await new PollMatchesJob(provider, repo, env).run(time);
      await new PollMatchesJob(provider, repo, env).run(new Date("2026-12-14T12:15:00Z"));
      await new PollMatchesJob(provider, repo, env).run(new Date("2026-12-14T12:30:00Z"));
      expect(requests).toBe(2);
    });

    it(`${name}: applies the active and inactive member intervals across restarts`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old, match("new", "2026-12-14T11:59:00Z")];
      let requests = 0;
      provider.getMemberStats = async () => { requests++; return [member(95)]; };
      const adaptiveEnv = loadEnv({ CLUB_ID: "55725", CLUB_PLATFORM: "common-gen5" });
      await new PollMatchesJob(provider, repo, adaptiveEnv).run(time);
      await new PollMatchesJob(provider, reopen(), adaptiveEnv).run(new Date("2026-12-14T12:14:00Z"));
      expect(requests).toBe(1);
      await new PollMatchesJob(provider, reopen(), adaptiveEnv).run(new Date("2026-12-14T12:15:00Z"));
      expect(requests).toBe(2);
      await new PollMatchesJob(provider, reopen(), adaptiveEnv).run(new Date("2026-12-14T13:01:00Z"));
      expect(requests).toBe(2);
      await new PollMatchesJob(provider, reopen(), adaptiveEnv).run(new Date("2026-12-14T13:15:00Z"));
      expect(requests).toBe(3);
    });

    it(`${name}: archives recovered matches but suppresses announcements older than the configured age`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T01:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T02:00:00Z" });
      const recovered = match("recovered", "2026-12-14T03:00:00Z");
      const provider = new MemberProvider();
      provider.matches = [recovered, old];
      const noWatch = { ...env, MILESTONE_WATCH_ENABLED: false };
      await new PollMatchesJob(provider, repo, noWatch).run(time);
      expect((await repo.getMatches()).map(m => m.id)).toContain("recovered");
      expect((await repo.getCareerStats()).find(p => p.playerId === "123")?.matchesPlayed).toBe(2);
      expect((await repo.recentTweets()).join(" ")).not.toContain("Opponent");
      expect((await repo.getStatus()).suppressedEvents).toBeGreaterThan(0);
      const eventCount = (await repo.getStatus()).events;
      await new PollMatchesJob(provider, repo, noWatch).run(new Date("2026-12-14T12:31:00Z"));
      expect((await repo.getStatus()).events).toBe(eventCount);
      expect((await repo.getCareerStats()).find(p => p.playerId === "123")?.matchesPlayed).toBe(2);
    });

    it(`${name}: repairs only recent missing results and reports old or intentionally suppressed ones`, async () => {
      const { repo } = await create();
      const old = match("baseline", "2026-12-14T01:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T02:00:00Z" });
      const recent = match("missing", "2026-12-14T11:00:00Z");
      const aged = match("aged", "2026-12-14T03:00:00Z");
      const suppressed = match("suppressed", "2026-12-14T11:01:00Z");
      await repo.ingestMatches([recent, aged, suppressed]);
      await repo.completeMatch({ matchId: recent.id, events: [] });
      await repo.completeMatch({ matchId: aged.id, events: [] });
      await repo.completeMatch({ matchId: suppressed.id, events: [
        { id: "match-result:suppressed", type: "MATCH_WIN", priority: 2, matchId: suppressed.id,
          data: {}, suppressedReason: "deployment suppression" }
      ] });
      const provider = new MemberProvider();
      provider.matches = [old, recent, aged, suppressed];
      await new PollMatchesJob(provider, repo, env).run(time);
      await new PollMatchesJob(provider, repo, env).run(new Date("2026-12-14T12:01:00Z"));
      expect(await repo.hasEvent("match-result:missing")).toBe(true);
      expect(await repo.hasEvent("match-result:aged")).toBe(false);
      const status = await repo.getStatus({ dayStart: "2026-12-14T00:00:00Z", maxPerDay: 50, resultReserve: 15,
        now: time.toISOString(), maxAgeMinutes: 360 });
      expect(status.reporting).toMatchObject({ eligible: 3, published: 0, unpublished: expect.arrayContaining([
        expect.objectContaining({ matchId: "aged", reason: "match announcement is too old" }),
        expect.objectContaining({ matchId: "suppressed", reason: "deployment suppression" })
      ]) });
    });

    it(`${name}: retains the exact six-hour deadline for a result recovered in its final minute`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T10:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T10:30:00Z" });
      const recent = match("last-minute", "2026-12-14T11:00:30Z");
      await repo.ingestMatches([recent]);
      await repo.completeMatch({ matchId: recent.id, events: [] });
      const provider = new MemberProvider();
      provider.matches = [old, recent];
      await new PollMatchesJob(provider, repo, env).run(new Date("2026-12-14T17:00:00Z"));
      if (repo instanceof MemoryRepository) {
        expect(repo.queue.find(item => item.eventId === "match-result:last-minute")?.expiresAt).toBe("2026-12-14T17:00:30.000Z");
      } else {
        const row = await ctx.db.query<{ expiry: string }>("select bot_iso(expires_at) as expiry from tweet_queue where event_id = $1", ["match-result:last-minute"]);
        expect(row.rows[0]?.expiry).toBe("2026-12-14T17:00:30.000Z");
      }
    });

    it(`${name}: queues an unchanged near-threshold club watch only once`, async () => {
      const { repo, reopen } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      const snapshot: ClubSnapshot = { clubId: "55725", name: "Fr3sh FC", gamesPlayed: 95, wins: 5 };
      await repo.initializeBaseline({ matches: [old], snapshot, now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      provider.getClub = async () => snapshot;
      const first = await new PollMatchesJob(provider, repo, env).run(time);
      expect(first.snapshotError).toBeUndefined();
      expect(first.queued).toBe(1);
      expect(await repo.hasEvent(`club-watch:${club.id}:matches:100`)).toBe(true);
      const repeated = await new PollMatchesJob(provider, reopen(), env).run(new Date("2026-12-14T12:31:00Z"));
      expect(repeated.snapshotError).toBeUndefined();
      expect(repeated.queued).toBe(1); // The independent player watch may now be queued.
      expect((await repo.recentTweets(20)).filter(text => text.includes("95 matches played, with 100 in sight"))).toHaveLength(1);
      expect(await repo.getSnapshots(10)).toHaveLength(2);
    });

    it(`${name}: rejects a stale member snapshot without modifying trusted values`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const original = await repo.getEaMemberState();
      const identities = evaluate(original, [member(95)], [member(95)]).identities;
      const input = { at: time.toISOString(), expectedRevision: original.revision, memberStats: [member(95)], careerStats: [member(95)],
        identities, events: [], errors: [], ttlMinutes: 360 };
      expect((await repo.processEaMemberPoll(input)).saved).toBe(true);
      const stale = await repo.processEaMemberPoll({ ...input, at: "2026-12-14T12:31:00Z" });
      expect(stale).toMatchObject({ saved: false, stale: true, events: 0, queued: 0 });
      expect((await repo.getEaMemberState()).identities[0]?.trusted.goals).toBe(95);
    });

    it(`${name}: retries a competing member commit without resetting trusted statistics`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      const commit = repo.processEaMemberPoll.bind(repo);
      let attempts = 0;
      repo.processEaMemberPoll = async input => {
        attempts++;
        if (attempts === 1) {
          expect((await commit({ ...input, at: new Date(Date.parse(input.at) - 1000).toISOString() })).saved).toBe(true);
          return { saved: false, stale: true, events: 0, queued: 0 };
        }
        return commit(input);
      };
      const result = await new PollMatchesJob(provider, repo, env).run(time);
      expect(attempts).toBe(2);
      expect(result.memberWarnings).toBeUndefined();
      expect((await repo.getEaMemberState()).identities[0]?.trusted.goals).toBe(95);
      expect((await repo.getSyncState()).consecutiveFailures).toBe(0);
    });

    it(`${name}: does not overwrite a newer member observation when retrying a stale revision`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old];
      const commit = repo.processEaMemberPoll.bind(repo);
      let attempts = 0;
      repo.processEaMemberPoll = async input => {
        attempts++;
        const newer = evaluate(await repo.getEaMemberState(), [member(120, "New Ace")], [member(120)]).identities;
        await commit({ ...input, at: new Date(Date.parse(input.at) + 1000).toISOString(), identities: newer, events: [] });
        return { saved: false, stale: true, events: 0, queued: 0 };
      };
      const result = await new PollMatchesJob(provider, repo, env).run(time);
      expect(attempts).toBe(1);
      expect(result.memberWarnings?.join(" ")).toContain("superseded");
      expect((await repo.getEaMemberState()).identities[0]).toMatchObject({ characterName: "New Ace", trusted: { goals: 120 } });
    });

    it(`${name}: continues processing matches when member persistence fails`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.matches = [old, match("new", "2026-12-14T11:59:00Z")];
      repo.processEaMemberPoll = async () => { throw new Error("member database failure"); };
      const result = await new PollMatchesJob(provider, repo, env).run(time);
      expect(result.memberWarnings?.join(" ")).toContain("member database failure");
      expect(await repo.hasEvent("match-result:new")).toBe(true);
      expect((await repo.getSyncState()).lastMatchAt).toBe(time.toISOString());
    });

    it(`${name}: suppresses player announcements when no character name is available`, async () => {
      const { repo } = await create();
      const old = match("old", "2026-12-14T11:00:00Z");
      await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
      const provider = new MemberProvider();
      provider.proName = "";
      provider.matches = [old, match("new", "2026-12-14T11:59:00Z")];
      await new PollMatchesJob(provider, repo, env).run(time);
      const texts = (await repo.recentTweets()).join("\n");
      expect(texts).toContain("LEAGUE");
      expect(texts).not.toContain("GamerOne");
      expect(texts).not.toContain("HAT-TRICK");
    });
  }

  it("repairs a deployed lexicographic revision reader at the 9-to-10 boundary without changing data", async () => {
    const repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    for (let n = 0; n < 10; n++) {
      const state = await repo.getEaMemberState();
      const identities = evaluate(state, [member(95 + n)], [member(95 + n)]).identities;
      expect((await repo.processEaMemberPoll({ at: time.toISOString(), expectedRevision: state.revision,
        memberStats: [member(95 + n)], careerStats: [member(95 + n)], errors: [], identities, events: [], ttlMinutes: 360 })).saved).toBe(true);
    }
    const before = await repo.getEaMemberState();
    expect(before.revision).toBe("10");
    await ctx.db.exec(`create or replace function bot_get_ea_member_state(p jsonb) returns jsonb language sql stable as $$
      select jsonb_build_object('revision', (select max(id::text) from ea_member_polls where club_id = p->>'club_id'),
        'candidates', '[]'::jsonb, 'identities', '[]'::jsonb) $$`);
    expect((await repo.getEaMemberState()).revision).toBe("9");
    await ctx.db.exec(readFileSync(join(process.cwd(), "supabase", "migrations", "20261214040000_reliability_v111.sql"), "utf8"));
    expect(await repo.getEaMemberState()).toEqual(before);
    const saved = await repo.processEaMemberPoll({ at: time.toISOString(), expectedRevision: before.revision,
      memberStats: [member(105)], careerStats: [member(105)], errors: [],
      identities: evaluate(before, [member(105)], [member(105)]).identities, events: [], ttlMinutes: 360 });
    expect(saved.saved).toBe(true);
    expect((await repo.getEaMemberState()).identities[0]?.trusted.goals).toBe(105);
  });

  it("holds only pre-V1.1 queue items for review and leaves new queue items unchanged on migration rerun", async () => {
    const repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    await repo.enqueueEvent({ id: "legacy", type: "MATCH_WIN", priority: 2, data: {} }, "old post");
    await repo.enqueueEvent({ id: "new", type: "MATCH_WIN", priority: 2, data: {} }, "new post");
    await ctx.db.query("update tweet_queue set public_copy_version = 1 where event_id = $1", ["legacy"]);
    await ctx.db.exec(readFileSync(join(process.cwd(), "supabase", "migrations", "20261214000000_ea_members_v11.sql"), "utf8"));
    const result = await ctx.db.query<{ event_id: string; status: string }>("select event_id, status from tweet_queue order by event_id");
    expect(result.rows).toEqual([{ event_id: "legacy", status: "requires_review" }, { event_id: "new", status: "pending" }]);
  });

  it("rolls back the snapshot when an identity is not part of the club", async () => {
    const repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    const identity = evaluate(initialState, [member(95)], [member(95)]).identities[0]!;
    await expect(repo.processEaMemberPoll({
      at: time.toISOString(), expectedRevision: null, memberStats: [member(95)], careerStats: [member(95)],
      errors: [], identities: [{ ...identity, playerId: "unknown" }], events: [], ttlMinutes: 360
    })).rejects.toThrow();
    expect((await repo.getEaMemberState()).revision).toBeNull();
    expect((await ctx.db.query<{ count: number }>("select count(*)::int as count from ea_member_polls")).rows[0]?.count).toBe(0);
  });

  it("persists extra member fields in the timestamped snapshot without adding them to trusted totals", async () => {
    const repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    const provider = new MemberProvider();
    provider.matches = [old];
    provider.getMemberStats = async () => [{ ...member(95), raw: { prevGoals: "12" } }];
    await new PollMatchesJob(provider, repo, env).run(time);
    const stored = await ctx.db.query<{ previous_goals: string }>(
      "select member_stats->0->'raw'->>'prevGoals' as previous_goals from ea_member_polls"
    );
    expect(stored.rows[0]?.previous_goals).toBe("12");
    expect((await repo.getEaMemberState()).identities[0]?.trusted).not.toHaveProperty("prevGoals");
  });

  it("rejects a stale active binding if its match gamertag changes before commit", async () => {
    const repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    const initial = await repo.getEaMemberState();
    const identities = evaluate(initial, [member(95)], [member(95)]).identities;
    const poll = { at: time.toISOString(), expectedRevision: initial.revision, memberStats: [member(95)], careerStats: [member(95)],
      errors: [], identities, events: [], ttlMinutes: 360 };
    await repo.processEaMemberPoll(poll);
    const state = await repo.getEaMemberState();
    await ctx.db.query("update players set username = $1 where id = $2", ["ChangedTag", "123"]);
    await expect(repo.processEaMemberPoll({ ...poll, expectedRevision: state.revision })).rejects.toThrow();
    const changed = await repo.getEaMemberState();
    expect(changed.revision).toBe(state.revision);
    const evaluation = evaluate(changed, [member(96)], [member(96)]);
    expect(evaluation.identities[0]?.active).toBe(false);
    expect(evaluation.events).toEqual([]);
    expect(evaluation.warnings.join(" ")).toMatch(/changed or ambiguous/);
  });

  it("omits internal gamertags and unsafe previous tweets from AI requests", async () => {
    const repo = new MemoryRepository();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    await repo.enqueueEvent({ id: "legacy", type: "MATCH_WIN", priority: 2, data: {} }, "GamerOne scored.");
    const provider = new MemberProvider();
    provider.matches = [old, match("new", "2026-12-14T11:59:00Z")];
    const requests: string[] = [];
    const client: ChatClient = { chat: { completions: { create: async args => {
      requests.push(JSON.stringify(args.messages));
      const payload = JSON.parse(args.messages[1]!.content) as { facts: { player?: unknown } };
      return { choices: [{ message: { content: payload.facts.player ? "LEAGUE | Ace with a hat-trick." : "LEAGUE | Fr3sh FC 4–1 Opponent." } }] };
    } } } };
    const result = await new PollMatchesJob(provider, repo, { ...env, AI_GENERATION_ENABLED: true }, { chatClient: client }).run(time);
    expect(result.publicWarnings).toBeUndefined();
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(request => !request.includes("GamerOne"))).toBe(true);
  });

  it("expires a recovered result relative to match completion, not recovery", async () => {
    const repo = new MemoryRepository(() => time);
    const old = match("old", "2026-12-14T05:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T06:00:00Z" });
    const provider = new MemberProvider();
    provider.matches = [old, match("recovered", "2026-12-14T07:00:00Z")];
    await new PollMatchesJob(provider, repo, env).run(time);
    expect(repo.queue.find(item => item.eventId === "match-result:recovered")?.expiresAt).toBe("2026-12-14T13:00:00.000Z");
  });

  it("refreshes club statistics on successful polls even when achievements are disabled", async () => {
    const repo = new MemoryRepository();
    const old = match("old", "2026-12-14T11:00:00Z");
    await repo.initializeBaseline({ matches: [old], now: "2026-12-14T11:30:00Z" });
    const provider = new MemberProvider();
    provider.matches = [old];
    let requests = 0;
    provider.getClub = async () => { requests++; return { clubId: "55725", name: club.name, gamesPlayed: 10, wins: 5 }; };
    const disabled = { ...env, ACHIEVEMENTS_ENABLED: false };
    await new PollMatchesJob(provider, repo, disabled).run(time);
    await new PollMatchesJob(provider, repo, disabled).run(new Date("2026-12-14T12:05:00Z"));
    expect(requests).toBe(2);
  });
});
