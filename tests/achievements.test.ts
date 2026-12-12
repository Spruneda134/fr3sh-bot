import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { achievementConfigFromEnv, defaultAchievementConfig, resolveAchievementConfig } from "../src/config/achievements.js";
import { crossedThreshold, evaluateSnapshot } from "../src/events/club-achievements.js";
import { applyMatchToTotals, totalsBeforePending } from "../src/events/player-milestones.js";
import { evaluateRecords, seedRecords, type RecordBook } from "../src/events/records.js";
import { mergeMatchAchievements } from "../src/events/match-achievements.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import type { BotRepository, CareerStatsRow, StoredSnapshot } from "../src/database/repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { buildGenerationContext } from "../src/generation/context.js";
import { buildFactSheet } from "../src/generation/facts.js";
import { validateGeneratedTweet } from "../src/generation/validation.js";
import { TemplateGenerator } from "../src/generation/template.generator.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import type { ClubSnapshot, DetectedEvent, Match, PlayerMatchStats } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const env = loadEnv({ TIMEZONE: "America/Chicago" });
const config = defaultAchievementConfig;
const options = { postFriendlyMatches: false };
const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

function match(id: string, completedAt: string, over: Partial<Match> = {}, players: PlayerMatchStats[] = []): Match {
  return { id, completedAt, opponentName: "Rivals FC", clubScore: 3, opponentScore: 1, result: "win", competitionType: "league", completed: true, playerStats: players, raw: null, ...over };
}

const club = (over: Partial<ClubSnapshot> = {}): ClubSnapshot => ({ clubId: "55725", name: "Fr3sh FC", promotions: 10, relegations: 4, gamesPlayed: 600, wins: 250, goalsFor: 900, division: 5, highestDivision: 3, ...over });
const stored = (id: number, snapshot: ClubSnapshot, anomalies: string[] = []): StoredSnapshot => ({ id: String(id), at: iso(-id), baseline: id === 1, anomalies, snapshot });
const evaluate = (history: StoredSnapshot[], latest: ClubSnapshot) => evaluateSnapshot({ history, latest, config, clubName: "Fr3sh FC" });

describe("promotions and relegations", () => {
  it("announces nothing for the first (baseline) snapshot", () => {
    const result = evaluate([], club());
    expect(result).toMatchObject({ baseline: true, events: [] });
  });

  it("detects a promotion from the counter and enriches it with the division only when it corroborates", () => {
    const [promotion] = evaluate([stored(1, club())], club({ promotions: 11, division: 4 })).events;
    expect(promotion).toMatchObject({ id: "club-promotion:11", type: "CLUB_PROMOTION", priority: 1 });
    expect(promotion?.matchId).toBeUndefined();
    expect((promotion?.data.claims as Array<Record<string, unknown>>)[0]).toMatchObject({ kind: "promotion", value: 11, delta: 1, division: 4 });
    const contradicting = evaluate([stored(1, club())], club({ promotions: 11, division: 6 })).events[0];
    expect((contradicting?.data.claims as Array<Record<string, unknown>>)[0]?.division).toBeUndefined();
  });

  it("does not infer a promotion or relegation from a division change alone", () => {
    expect(evaluate([stored(1, club())], club({ division: 3 })).events).toEqual([]);
    expect(evaluate([stored(1, club())], club({ division: 8 })).events).toEqual([]);
  });

  it("handles several promotions and a relegation between polls without attributing them to a match", () => {
    const { events } = evaluate([stored(1, club())], club({ promotions: 12, relegations: 5, division: 4 }));
    const promotion = events.find(e => e.type === "CLUB_PROMOTION");
    const relegation = events.find(e => e.type === "CLUB_RELEGATION");
    expect((promotion?.data.claims as Array<Record<string, unknown>>)[0]).toMatchObject({ delta: 2, value: 12 });
    expect((promotion?.data.claims as Array<Record<string, unknown>>)[0]?.division).toBeUndefined();
    expect(relegation?.id).toBe("club-relegation:5");
    expect(events.every(e => e.matchId === undefined)).toBe(true);
  });

  it("flags decreasing counters instead of announcing them, and accepts a confirmed reset silently", () => {
    const history = [stored(1, club())];
    const dropped = club({ promotions: 0, relegations: 0, gamesPlayed: 5, wins: 3, goalsFor: 10 });
    const first = evaluate(history, dropped);
    expect(first.events).toEqual([]);
    expect(first.anomalies).toEqual(expect.arrayContaining(["promotions", "gamesPlayed"]));

    const second = evaluate([stored(2, dropped, first.anomalies), ...history], dropped);
    expect(second.anomalies).toEqual([]);
    expect(second.events).toEqual([]);

    // The reset value is now the basis, so a later increase is detected against it.
    const third = evaluate([stored(3, dropped), stored(2, dropped, first.anomalies), ...history], club({ ...dropped, promotions: 1 }));
    expect(third.events.map(e => e.type)).toEqual(["CLUB_PROMOTION"]);
  });

  it("ignores missing and invalid counters", () => {
    const withoutPromotions = { ...club(), promotions: undefined } as unknown as ClubSnapshot;
    expect(evaluate([stored(1, club())], withoutPromotions).events).toEqual([]);
    const invalid = evaluate([stored(1, club())], club({ promotions: Number.NaN, wins: -3 }));
    expect(invalid.events).toEqual([]);
    expect(invalid.anomalies).toEqual(expect.arrayContaining(["promotions", "wins"]));
  });

  it("does not treat an inconsistent snapshot (more wins than matches) as a basis for milestones", () => {
    const result = evaluate([stored(1, club({ gamesPlayed: 490, wins: 498 }))], club({ gamesPlayed: 495, wins: 501 }));
    expect(result.events.filter(e => e.type === "CLUB_MILESTONE")).toEqual([]);
    expect(result.anomalies).toEqual(expect.arrayContaining(["wins", "gamesPlayed"]));
  });

  it("announces a new highest division only when the best division improves", () => {
    expect(evaluate([stored(1, club())], club({ highestDivision: 2 })).events[0]).toMatchObject({ type: "CLUB_BEST_DIVISION", id: "club-best-division:2" });
    expect(evaluate([stored(1, club())], club({ highestDivision: 6 })).events).toEqual([]);
  });
});

describe("club milestones", () => {
  it("detects threshold crossings, not exact equality", () => {
    expect(crossedThreshold(499, 501, [100, 500])).toBe(500);
    expect(crossedThreshold(500, 501, [100, 500])).toBeUndefined();
    const { events } = evaluate([stored(1, club({ wins: 499 }))], club({ wins: 501, gamesPlayed: 602 }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "CLUB_MILESTONE", id: "club-milestone:wins-500" });
    expect((events[0]?.data.claims as Array<Record<string, unknown>>)[0]).toMatchObject({ scope: "ea_reported", threshold: 500 });
  });

  it("combines several milestones crossed in one poll into a single event and does not repeat them", () => {
    const history = [stored(1, club({ gamesPlayed: 499, wins: 499, goalsFor: 990 }))];
    const { events } = evaluate(history, club({ gamesPlayed: 502, wins: 501, goalsFor: 1003 }));
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe("club-milestone:matches-500+wins-500+goals-1000");
    expect(evaluate([stored(2, club({ gamesPlayed: 502, wins: 501, goalsFor: 1003 })), ...history], club({ gamesPlayed: 503, wins: 502, goalsFor: 1004 })).events).toEqual([]);
  });

  it("merges a promotions milestone into the promotion event", () => {
    const { events } = evaluate([stored(1, club({ promotions: 4 }))], club({ promotions: 5 }));
    expect(events.map(e => e.type)).toEqual(["CLUB_PROMOTION"]);
    expect((events[0]?.data.claims as Array<Record<string, unknown>>).map(c => c.kind)).toEqual(["promotion", "club_milestone"]);
  });

  it("supports configurable thresholds and rejects invalid configuration", () => {
    const custom = resolveAchievementConfig({ clubMilestones: { wins: [260, 250, 250] }, recordMinimums: { playerGoals: 5 } });
    expect(custom.clubMilestones.wins).toEqual([250, 260]);
    expect(custom.recordMinimums.playerGoals).toBe(5);
    expect(evaluateSnapshot({ history: [stored(1, club())], latest: club({ wins: 261, gamesPlayed: 611 }), config: custom, clubName: "Fr3sh FC" }).events[0]?.id).toBe("club-milestone:wins-260");
    expect(() => resolveAchievementConfig({ clubMilestones: { wins: [-1] } })).toThrow();
    expect(() => resolveAchievementConfig({ unknown: true })).toThrow();
    expect(() => achievementConfigFromEnv({ ACHIEVEMENT_THRESHOLDS: "not json" })).toThrow(/valid JSON/);
    expect(achievementConfigFromEnv({ ACHIEVEMENTS_ENABLED: false }).enabled).toBe(false);
    expect(() => loadEnv({ ACHIEVEMENT_THRESHOLDS: "{\"nope\":1}" })).toThrow();
  });
});

describe("player milestones (bot-tracked)", () => {
  const career = (over: Partial<CareerStatsRow>): CareerStatsRow => ({
    playerId: "p1", source: "bot_tracked", matchesPlayed: 0, goalsKnownMatches: 0, assistsKnownMatches: 0, ratingKnownMatches: 0, ...over
  });

  it("subtracts pending matches from the stored totals before replaying them", () => {
    const pending = match("m1", iso(-5), {}, [{ playerId: "p1", username: "Ace", goals: 2, assists: 1 }]);
    const book = totalsBeforePending([career({ matchesPlayed: 50, goals: 11, assists: 4 })], [pending]);
    expect(book.get("p1")).toMatchObject({ appearances: 49, goals: 9, assists: 3 });
    const claims = applyMatchToTotals(book, pending, config, true).get("p1") ?? [];
    expect(claims.map(c => `${c.metric}-${c.threshold}`).sort()).toEqual(["appearances-50", "goals-10"]);
    expect(claims.every(c => c.scope === "bot_tracked")).toBe(true);
  });

  it("never lets an unreported statistic cross a milestone", () => {
    const book = totalsBeforePending([career({ matchesPlayed: 20, goals: 9 })], []);
    const claims = applyMatchToTotals(book, match("m1", iso(-5), {}, [{ playerId: "p1", username: "Ace", rating: 8 }]), config, true);
    expect(claims.size).toBe(0);
    expect(book.get("p1")?.goals).toBe(9);
  });

  it("counts clean sheets for goalkeepers only", () => {
    const book = totalsBeforePending([career({ playerId: "gk", matchesPlayed: 10, cleanSheets: 4 })], []);
    const m = match("m1", iso(-5), { opponentScore: 0 }, [
      { playerId: "gk", username: "Keeper", position: "goalkeeper", cleanSheet: true },
      { playerId: "st", username: "Striker", position: "forward", cleanSheet: true }
    ]);
    const claims = applyMatchToTotals(book, m, config, true);
    expect(claims.get("gk")?.map(c => c.metric)).toEqual(["cleanSheets"]);
    expect(claims.has("st")).toBe(false);
  });

  it("updates totals without announcing when announcements are off", () => {
    const book = totalsBeforePending([career({ matchesPlayed: 24, goals: 3 })], []);
    expect(applyMatchToTotals(book, match("m1", iso(-5), {}, [{ playerId: "p1", username: "Ace", goals: 1 }]), config, false).size).toBe(0);
    expect(book.get("p1")?.appearances).toBe(25);
  });
});

describe("tracked records", () => {
  const history = [
    match("a", "2026-01-01T10:00:00Z", { clubScore: 4, opponentScore: 1 }, [{ playerId: "p1", username: "Ace", goals: 2, assists: 1 }]),
    match("b", "2026-01-02T10:00:00Z", { clubScore: 2, opponentScore: 2, result: "draw" })
  ];

  it("seeds records silently from baseline history", () => {
    const book = seedRecords(history, options);
    expect(book.get("club::biggest_victory")).toEqual({ value: 3, matchId: "a" });
    expect(book.get("player:p1:most_goals_in_match")).toEqual({ value: 2, matchId: "a" });
    expect(book.get("club::heaviest_defeat")).toBeUndefined();
  });

  it("announces only a strictly larger value that meets the minimum", () => {
    const book: RecordBook = seedRecords(history, options);
    const bigWin = match("c", "2026-01-03T10:00:00Z", { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 6 }]);
    const evaluation = evaluateRecords({ book, match: bigWin, history: [...history, bigWin], config, options });
    const keys = evaluation.breaks.map(b => b.key);
    expect(keys).toEqual(expect.arrayContaining(["biggest_victory", "most_goals_scored", "highest_scoring_match", "most_goals_in_match", "most_assists_in_match", "most_contributions_in_match"]));
    expect(book.get("club::biggest_victory")).toEqual({ value: 7, matchId: "c" });

    const tie = match("d", "2026-01-04T10:00:00Z", { clubScore: 9, opponentScore: 2 });
    expect(evaluateRecords({ book, match: tie, history: [...history, bigWin, tie], config, options }).breaks).toEqual([]);
  });

  it("establishes an absent record without announcing it, and skips ineligible matches", () => {
    const book: RecordBook = new Map();
    const first = match("c", "2026-01-03T10:00:00Z", { clubScore: 9, opponentScore: 0 });
    const evaluation = evaluateRecords({ book, match: first, history: [first], config, options });
    expect(evaluation.breaks).toEqual([]);
    expect(evaluation.updates.length).toBeGreaterThan(0);

    const friendly = match("f", "2026-01-04T10:00:00Z", { clubScore: 20, opponentScore: 0, competitionType: "friendly" });
    expect(evaluateRecords({ book, match: friendly, history: [first, friendly], config, options }).updates).toEqual([]);
    const forfeit = match("x", "2026-01-05T10:00:00Z", { clubScore: 3, opponentScore: 0, forfeitedByOpponent: true });
    expect(evaluateRecords({ book, match: forfeit, history: [first, forfeit], config, options }).updates).toEqual([]);
  });

  it("does not create candidates from missing statistics", () => {
    const book: RecordBook = new Map();
    const m = match("c", "2026-01-03T10:00:00Z", {}, [{ playerId: "p1", username: "Ace", goals: 3 }]);
    const keys = evaluateRecords({ book, match: m, history: [m], config, options }).updates.map(u => u.key);
    expect(keys).toContain("most_goals_in_match");
    expect(keys).not.toContain("most_assists_in_match");
    expect(keys).not.toContain("most_contributions_in_match");
  });

  it("only counts a streak whose start is confirmed by an earlier break", () => {
    const wins = ["a", "b", "c", "d", "e"].map((id, i) => match(id, `2026-02-0${i + 1}T10:00:00Z`));
    expect([...seedRecords(wins, options).keys()]).not.toContain("club::longest_winning_streak");
    const withLoss = [match("l", "2026-01-30T10:00:00Z", { clubScore: 0, opponentScore: 1, result: "loss" }), ...wins];
    expect(seedRecords(withLoss, options).get("club::longest_winning_streak")?.value).toBe(5);
  });

  it("merges claims into the player's event and drops redundant streak announcements", () => {
    const base = [match("a", "2026-01-01T10:00:00Z", {}, [{ playerId: "p1", username: "Ace", goals: 1, assists: 0 }])];
    const book = seedRecords(base, options);
    const m = match("c", "2026-01-03T10:00:00Z", { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 0 }]);
    const evaluation = evaluateRecords({ book, match: m, history: [...base, m], config, options });
    const events: DetectedEvent[] = [
      { id: "match-result:c", type: "MATCH_WIN", priority: 3, matchId: "c", data: { clubName: "Fr3sh FC", clubScore: 9, opponentScore: 2 } },
      { id: "player-performance:c:p1", type: "HAT_TRICK", priority: 2, matchId: "c", data: { clubName: "Fr3sh FC", playerId: "p1", username: "Ace", achievements: ["EXTRAORDINARY_GOALSCORING"] } }
    ];
    const merged = mergeMatchAchievements({ events, match: m, clubName: "Fr3sh FC", recordBreaks: evaluation.breaks, milestones: new Map() });
    expect(merged.map(e => e.id)).toEqual(["match-result:c", "player-performance:c:p1"]);
    expect((merged[1]?.data.claims as Array<{ metric: string }>).map(c => c.metric)).toContain("club_most_goals_by_player");
    expect((merged[1]?.data.claims as Array<{ metric: string }>).map(c => c.metric)).not.toContain("most_goals_in_match");
    expect((merged[0]?.data.claims as Array<{ metric: string }>).map(c => c.metric)).toContain("biggest_victory");
  });
});

describe("AI factual validation for achievements", () => {
  const promoEvent: DetectedEvent = evaluate([stored(1, club())], club({ promotions: 11, division: 4 })).events[0]!;
  const contextFor = (event: DetectedEvent, matches: Match[] = []) => buildGenerationContext({ event, clubName: "Fr3sh FC", matches });
  const validate = (text: string, event: DetectedEvent, matches: Match[] = []) => validateGeneratedTweet(text, event, contextFor(event, matches));

  it("builds a verified, match-less fact sheet for club events", () => {
    const facts = buildFactSheet({ event: promoEvent, clubName: "Fr3sh FC", matches: [] });
    expect(facts.verified).toBe(true);
    expect(facts.achievement?.kinds).toEqual(["promotion"]);
    expect(facts.achievement?.numbers).toEqual(expect.arrayContaining([11, 10, 1, 4]));
  });

  it("accepts a supported promotion tweet and rejects fabricated numbers", () => {
    expect(validate("Promoted. EA now lists 11 promotions for Fr3sh FC.", promoEvent)).toBeNull();
    expect(validate("Promoted. EA now lists 12 promotions.", promoEvent)).toMatch(/12/);
  });

  it("rejects promotion, relegation, milestone and record claims that no claim supports", () => {
    const win: DetectedEvent = { id: "match-result:c", type: "MATCH_WIN", priority: 3, matchId: "c", data: { clubName: "Fr3sh FC", clubScore: 3, opponentScore: 1 } };
    const matches = [match("c", iso(-5), { id: "c" } as Partial<Match>)];
    expect(validate("Fr3sh FC 3–1 Rivals FC. Promotion secured.", win, matches)).toMatch(/without evidence/);
    expect(validate("Fr3sh FC 3–1 Rivals FC. Relegation avoided.", win, matches)).toMatch(/without evidence/);
    expect(validate("Fr3sh FC 3–1 Rivals FC. A club record.", win, matches)).toMatch(/without evidence/);
    expect(validate("Fr3sh FC 3–1 Rivals FC. Milestone win.", win, matches)).toMatch(/without evidence/);
  });

  it("requires tracked wording for records and bans all-time or career claims", () => {
    const m = match("c", iso(-5), { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 0 }]);
    const book: RecordBook = seedRecords([match("a", iso(-100))], options);
    const evaluation = evaluateRecords({ book, match: m, history: [match("a", iso(-100)), m], config, options });
    const [recordEvent] = mergeMatchAchievements({ events: [], match: m, clubName: "Fr3sh FC", recordBreaks: evaluation.breaks.filter(b => b.scope === "club"), milestones: new Map() });
    const matches = [m];
    expect(recordEvent?.type).toBe("RECORD_BROKEN");
    expect(validate("New record. Biggest victory by 7 goals.", recordEvent!, matches)).toMatch(/tracked/);
    expect(validate("New tracked record. Biggest victory by 7 goals.", recordEvent!, matches)).toBeNull();
    expect(validate("New tracked record: the biggest victory in club history, by 7 goals.", recordEvent!, matches)).toMatch(/all-time or career/);
    expect(validate("New tracked record. Biggest victory by 8 goals.", recordEvent!, matches)).toMatch(/8/);
    expect(validate("New tracked all-time record: 7 goals.", recordEvent!, matches)).toMatch(/all-time/);
  });

  it("requires a milestone tweet to state its threshold and label player milestones as tracked", () => {
    const milestone = evaluate([stored(1, club({ wins: 499 }))], club({ wins: 501, gamesPlayed: 602 })).events[0]!;
    expect(validate("500 wins. Fr3sh FC keep stacking them.", milestone)).toBeNull();
    expect(validate("Another milestone for Fr3sh FC.", milestone)).toMatch(/milestone number/);
    expect(validate("501 wins for Fr3sh FC.", milestone)).toMatch(/501|milestone number/);
  });

  it("verifies claims against the stored match and player", () => {
    const m = match("c", iso(-5), { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 0 }]);
    const claim = { kind: "record", scope: "bot_tracked", metric: "most_goals_in_match", value: 6, playerId: "p1", username: "Ace" };
    const forged: DetectedEvent = { id: "x", type: "RECORD_BROKEN", priority: 2, matchId: "c", data: { clubName: "Fr3sh FC", claims: [claim] } };
    expect(buildFactSheet({ event: forged, clubName: "Fr3sh FC", matches: [m] })).toMatchObject({ verified: false, unverifiedReason: expect.stringContaining("player record") });
    const wrongPlayer: DetectedEvent = { ...forged, data: { clubName: "Fr3sh FC", claims: [{ ...claim, value: 4, playerId: "p2" }] } };
    expect(buildFactSheet({ event: wrongPlayer, clubName: "Fr3sh FC", matches: [m] }).verified).toBe(false);
    const wrongScope: DetectedEvent = { ...forged, data: { clubName: "Fr3sh FC", claims: [{ ...claim, value: 4, scope: "ea_reported" }] } };
    expect(buildFactSheet({ event: wrongScope, clubName: "Fr3sh FC", matches: [m] }).unverifiedReason).toMatch(/malformed/);
  });

  it("produces template announcements within the tweet limit that label tracked data", () => {
    const templates = new TemplateGenerator();
    const text = templates.generate(promoEvent);
    expect(text).toContain("PROMOTION");
    expect(text).toContain("11 promotions");
    expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
    const player = evaluate([stored(1, club())], club()).events;
    expect(player).toEqual([]);
    const milestone = mergeMatchAchievements({
      events: [], match: match("c", iso(-5), {}, [{ playerId: "p1", username: "Ace", goals: 1 }]), clubName: "Fr3sh FC", recordBreaks: [],
      milestones: new Map([["p1", [{ kind: "player_milestone" as const, scope: "bot_tracked" as const, metric: "goals", value: 10, threshold: 10, playerId: "p1", username: "Ace" }]]])
    })[0]!;
    expect(milestone.type).toBe("PLAYER_MILESTONE");
    expect(templates.generate(milestone)).toMatch(/tracked by the bot \(not an all-time total\)/);
  });
});

class ClubProvider implements ClubsProvider {
  name = "club-test";
  constructor(public matches: Match[], public snapshot: ClubSnapshot) {}
  async check() { return { ok: true, detail: "ok" }; }
  async getClub() { return structuredClone(this.snapshot); }
  async getRecentMatches() { return [...this.matches]; }
}

function suite(name: string, make: () => Promise<{ repo: BotRepository; restart: () => BotRepository }>) {
  describe(`${name}: snapshot, record and restart integration`, () => {
    let repo: BotRepository;
    let restart: () => BotRepository;
    const old = match("old", iso(-500), { clubScore: 4, opponentScore: 1 }, [{ playerId: "p1", username: "Ace", goals: 2, assists: 1 }]);

    beforeEach(async () => {
      ({ repo, restart } = await make());
      await repo.initializeBaseline({ matches: [old], snapshot: club(), now: iso(-60) });
    });

    it("never announces anything already in the baseline and creates no events on an unchanged poll", async () => {
      const provider = new ClubProvider([old], club());
      const outcome = await new PollMatchesJob(provider, repo, env).run();
      expect(outcome).toMatchObject({ events: 0, queued: 0 });
      expect((await repo.getStatus()).events).toBe(0);
    });

    it("stores a promotion exactly once across polls and restarts, with the snapshot as the new basis", async () => {
      const provider = new ClubProvider([old], club({ promotions: 11, division: 4 }));
      const first = await new PollMatchesJob(provider, repo, env).run();
      expect(first).toMatchObject({ events: 1, queued: 1 });
      const again = await new PollMatchesJob(provider, restart(), env).run();
      expect(again).toMatchObject({ events: 0, queued: 0 });
      expect((await repo.getStatus()).events).toBe(1);
      expect((await repo.getSnapshots(5)).map(s => s.snapshot.promotions)).toEqual([11, 10]);
    });

    it("announces a milestone crossed during downtime once", async () => {
      const provider = new ClubProvider([old], club({ wins: 499, gamesPlayed: 849 }));
      await new PollMatchesJob(provider, repo, env).run();
      provider.snapshot = club({ wins: 502, gamesPlayed: 852 });
      expect(await new PollMatchesJob(provider, restart(), env).run()).toMatchObject({ events: 1 });
      expect(await new PollMatchesJob(provider, restart(), env).run()).toMatchObject({ events: 0 });
    });

    it("does not store an anomalous decrease as an announcement and keeps it flagged", async () => {
      const provider = new ClubProvider([old], club({ promotions: 0 }));
      expect(await new PollMatchesJob(provider, repo, env).run()).toMatchObject({ events: 0 });
      expect((await repo.getSnapshots(1))[0]?.anomalies).toContain("promotions");
      await new PollMatchesJob(provider, restart(), env).run();
      expect((await repo.getSnapshots(1))[0]?.anomalies).toEqual([]);
    });

    it("seeds records silently, then announces a later record once and survives restarts", async () => {
      const fresh = match("new1", iso(-3), { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 0 }]);
      const provider = new ClubProvider([old, fresh], club());
      const outcome = await new PollMatchesJob(provider, repo, env).run();
      expect(outcome.events).toBeGreaterThanOrEqual(1);
      const rows = await repo.getRecords();
      expect(rows.find(r => r.scope === "club" && r.key === "biggest_victory")).toMatchObject({ value: 7, matchId: "new1" });
      expect(rows.find(r => r.playerId === "p1" && r.key === "most_goals_in_match")).toMatchObject({ value: 4 });

      const events = (repo as MemoryRepository).events ?? undefined;
      if (events) {
        const result = events.get("match-result:new1");
        expect(JSON.stringify(result?.data.claims)).toContain("biggest_victory");
      }
      expect(await new PollMatchesJob(provider, restart(), env).run()).toMatchObject({ newMatches: 0, events: 0 });

      const equal = match("new2", iso(-1), { clubScore: 9, opponentScore: 2 });
      provider.matches.push(equal);
      const next = await new PollMatchesJob(provider, restart(), env).run();
      const records = await repo.getRecords();
      expect(records.find(r => r.key === "biggest_victory")?.matchId).toBe("new1");
      expect(next.newMatches).toBe(1);
    });

    it("keeps tracked player totals out of EA-reported statistics", async () => {
      await new PollMatchesJob(new ClubProvider([old], club()), repo, env).run();
      expect((await repo.getCareerStats()).every(row => row.source === "bot_tracked")).toBe(true);
    });
  });
}

suite("memory", async () => {
  const repo = new MemoryRepository();
  return { repo, restart: () => repo };
});

describe("supabase transactional behaviour", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;

  beforeAll(async () => {
    ctx = await createTestDatabase();
  }, 60_000);

  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, CLUB);
    await repo.ensureClub();
    await repo.initializeBaseline({ matches: [match("old", iso(-500))], snapshot: club(), now: iso(-60) });
  });

  const count = async (table: string) => Number((await ctx.db.query<{ c: number }>(`select count(*)::int c from ${table}`)).rows[0]?.c);
  const promo = (text = "Promotion confirmed. EA lists 11 promotions."): DetectedEvent & { text: string } =>
    ({ id: "club-promotion:11", type: "CLUB_PROMOTION", priority: 1, data: { clubName: "Fr3sh FC" }, text });

  it("writes the snapshot, event and queue item atomically and idempotently", async () => {
    const [latest] = await repo.getSnapshots(1);
    const first = await repo.processSnapshot({ snapshot: club({ promotions: 11 }), events: [promo()], expectedPreviousId: latest!.id });
    expect(first).toMatchObject({ saved: true, stale: false, events: 1, queued: 1 });
    const [newest] = await repo.getSnapshots(1);
    const replay = await repo.processSnapshot({ snapshot: club({ promotions: 11 }), events: [promo()], expectedPreviousId: newest!.id });
    expect(replay).toMatchObject({ saved: true, events: 0, queued: 0 });
    expect(await count("detected_events")).toBe(1);
    expect(await count("tweet_queue")).toBe(1);
    expect(await count("club_snapshots")).toBe(3);
  });

  it("returns stale without writing when another writer saved a newer snapshot", async () => {
    const stale = await repo.processSnapshot({ snapshot: club({ promotions: 11 }), events: [promo()], expectedPreviousId: "999999" });
    expect(stale).toMatchObject({ saved: false, stale: true });
    expect(await count("club_snapshots")).toBe(1);
    expect(await count("detected_events")).toBe(0);
  });

  it("rolls back the snapshot when event creation fails, so the next poll re-derives the event", async () => {
    const [latest] = await repo.getSnapshots(1);
    const bad = { ...promo(), priority: "high" as unknown as 1 };
    await expect(repo.processSnapshot({ snapshot: club({ promotions: 11 }), events: [bad], expectedPreviousId: latest!.id })).rejects.toThrow();
    expect(await count("club_snapshots")).toBe(1);
    expect(await count("detected_events")).toBe(0);
    expect(await repo.processSnapshot({ snapshot: club({ promotions: 11 }), events: [promo()], expectedPreviousId: latest!.id })).toMatchObject({ saved: true, events: 1 });
  });

  it("stores records with the match atomically and only ever raises them", async () => {
    await repo.ingestMatches([match("new1", iso(-3), { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4 }])]);
    await repo.completeMatch({
      matchId: "new1",
      events: [],
      records: [
        { scope: "club", key: "biggest_victory", value: 7 },
        { scope: "player", playerId: "p1", key: "most_goals_in_match", value: 4 }
      ]
    });
    expect(await repo.upsertRecord({ scope: "club", key: "biggest_victory", value: 5, matchId: "new1" })).toBe(false);
    const rows = await repo.getRecords();
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: "club", key: "biggest_victory", value: 7, matchId: "new1" }),
      expect.objectContaining({ scope: "player", playerId: "p1", key: "most_goals_in_match", value: 4 })
    ]));
  });

  it("does not store records for a match whose completion failed", async () => {
    await repo.ingestMatches([match("new1", iso(-3))]);
    const bad = { ...promo(), priority: "x" as unknown as 1, text: "t" };
    await expect(repo.completeMatch({ matchId: "new1", events: [bad], records: [{ scope: "club", key: "biggest_victory", value: 2 }] })).rejects.toThrow();
    expect(await repo.getRecords()).toEqual([]);
    expect((await repo.listPendingMatches()).map(m => m.id)).toEqual(["new1"]);
  });

  it("tracks goalkeeper clean sheets only and leaves them unset for other players", async () => {
    await repo.ingestMatches([match("new1", iso(-3), { opponentScore: 0 }, [
      { playerId: "gk", username: "Keeper", position: "goalkeeper", cleanSheet: true },
      { playerId: "st", username: "Striker", position: "forward", cleanSheet: true }
    ])]);
    const career = await repo.getCareerStats();
    expect(career.find(r => r.playerId === "gk")).toMatchObject({ cleanSheets: 1, cleanSheetsKnownMatches: 1 });
    expect(career.find(r => r.playerId === "st")?.cleanSheets).toBeUndefined();
  });

  const supabaseFactory = () => ({ repo, restart: () => new SupabaseRepository(ctx.client, CLUB) });
  it("runs the poll job end to end against the real schema without duplicates after restart", async () => {
    const provider = new ClubProvider([match("old", iso(-500))], club({ promotions: 11, division: 4 }));
    const first = await new PollMatchesJob(provider, supabaseFactory().repo, env).run();
    expect(first).toMatchObject({ events: 1, queued: 1 });
    const second = await new PollMatchesJob(provider, supabaseFactory().restart(), env).run();
    expect(second).toMatchObject({ events: 0, queued: 0 });
    expect(await count("detected_events")).toBe(1);
    expect(await count("tweet_queue")).toBe(1);
  });

  it("detects a record in a new match end to end and does not re-announce it after restart", async () => {
    const fresh = match("new1", iso(-3), { clubScore: 9, opponentScore: 2 }, [{ playerId: "p1", username: "Ace", goals: 4, assists: 0 }]);
    const provider = new ClubProvider([match("old", iso(-500)), fresh], club());
    const first = await new PollMatchesJob(provider, repo, env).run();
    expect(first.newMatches).toBe(1);
    const events = (await ctx.db.query<{ id: string; data: { claims?: unknown[] } }>("select id, data from detected_events")).rows;
    expect(events.length).toBeGreaterThan(0);
    const before = await count("detected_events");
    await new PollMatchesJob(provider, new SupabaseRepository(ctx.client, CLUB), env).run();
    expect(await count("detected_events")).toBe(before);
  });
});
