import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { defaultPerformanceConfig, resolvePerformanceConfig } from "../src/config/performance.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import type { BotRepository } from "../src/database/repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { applyAnnouncementPolicy, exemptionReason } from "../src/events/announcement-policy.js";
import { EventEngine } from "../src/events/event-engine.js";
import { AiGenerator, SYSTEM_PROMPT, type ChatClient } from "../src/generation/ai.generator.js";
import { buildGenerationContext } from "../src/generation/context.js";
import { buildFactSheet, playerFacts } from "../src/generation/facts.js";
import { TemplateGenerator } from "../src/generation/template.generator.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { validateGeneratedTweet } from "../src/generation/validation.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { EaHttpError } from "../src/providers/ea.provider.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import { determineMode, getPollingInterval, isPeakTime } from "../src/scheduler/adaptive-scheduler.js";
import { summarizeSession } from "../src/services/session-recap.js";
import type { ClubSnapshot, DetectedEvent, Match, PlayerMatchStats } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const env = loadEnv({ TIMEZONE: "America/Chicago" });
const at = (iso: string) => new Date(iso);

function match(id: string, completedAt: string, over: Partial<Match> = {}, players: PlayerMatchStats[] = []): Match {
  return { id, completedAt, opponentName: "Rivals FC", clubScore: 3, opponentScore: 1, result: "win", competitionType: "league", completed: true, playerStats: players, raw: null, ...over };
}
const stat = (playerId: string, username: string, goals: number, assists: number, rating: number, extra: Partial<PlayerMatchStats> = {}): PlayerMatchStats => ({ playerId, username, goals, assists, rating, ...extra });

// The 9-2 DOCKERS UNITED scenario: three 10.0 ratings, one 6-assist game, and four players with qualifying performances.
const dockers = match("dockers", "2027-01-16T01:55:00Z", { opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2 }, [
  stat("p-ace", "Acetoalan", 2, 6, 10),
  stat("p-uwu", "UwU_Unknown", 4, 0, 9.4),
  stat("p-bob", "Bob", 2, 1, 10),
  stat("p-cy", "Cy", 1, 3, 10),
  stat("p-di", "Di", 0, 0, 7)
]);
const engine = new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC" });

describe("performance ranking", () => {
  it("keeps Acetoalan's 2-goal, 6-assist, 10.0 performance in the 9-2 DOCKERS UNITED match", () => {
    const out = applyAnnouncementPolicy(engine.detect(dockers), defaultPerformanceConfig);
    const kept = out.filter(e => !e.suppressedReason).map(e => e.id);
    expect(kept).toEqual(expect.arrayContaining(["match-result:dockers", "player-performance:dockers:p-ace", "player-performance:dockers:p-cy", "player-performance:dockers:p-uwu"]));
    const suppressed = out.filter(e => e.suppressedReason);
    expect(suppressed.map(e => e.id)).toEqual(["player-performance:dockers:p-bob"]);
    expect(out.find(e => e.id.endsWith("p-ace"))).toMatchObject({ type: "EXCEPTIONAL_PLAYMAKING", dependsOnEventId: "match-result:dockers" });
  });

  it("ranks by overall contribution before rating, so playmaking is not automatically below goalscoring", () => {
    const events = engine.detect(dockers).filter(e => e.id.startsWith("player-performance"));
    const ordinary = events.filter(e => !exemptionReason(e, defaultPerformanceConfig));
    // Cy (1 goal + 3 assists, 10.0) edges UwU_Unknown (4 goals, 9.4); both beat Bob (3 contributions).
    const out = applyAnnouncementPolicy([engine.detect(dockers)[0]!, ...ordinary], defaultPerformanceConfig);
    expect(out.filter(e => e.suppressedReason).map(e => e.data.username)).toEqual(["Bob"]);
  });

  it("is deterministic regardless of input order", () => {
    const events = engine.detect(dockers);
    const a = applyAnnouncementPolicy(events, defaultPerformanceConfig).filter(e => e.suppressedReason).map(e => e.id);
    const b = applyAnnouncementPolicy([...events].reverse(), defaultPerformanceConfig).filter(e => e.suppressedReason).map(e => e.id);
    expect(a).toEqual(b);
  });

  it("exempts 6+ assists and 8+ combined contributions from the ordinary cap, using configurable thresholds", () => {
    const performance = (goals: number, assists: number): DetectedEvent => ({ id: "p", type: "EXCEPTIONAL_PLAYMAKING", priority: 3, matchId: "m", data: { goals, assists, rating: 8 } });
    expect(exemptionReason(performance(0, 6), defaultPerformanceConfig)).toBe("extraordinary playmaking");
    expect(exemptionReason(performance(0, 5), defaultPerformanceConfig)).toBeUndefined();
    expect(exemptionReason(performance(4, 4), defaultPerformanceConfig)).toBe("extraordinary attacking contribution");
    expect(exemptionReason(performance(3, 4), defaultPerformanceConfig)).toBeUndefined();
    expect(exemptionReason({ ...performance(0, 0), data: { assists: 6 } }, defaultPerformanceConfig)).toBe("extraordinary playmaking");
    // Missing goals never count as zero for the combined threshold.
    expect(exemptionReason({ ...performance(0, 0), data: { assists: 5 } }, defaultPerformanceConfig)).toBeUndefined();
    const custom = resolvePerformanceConfig({ assists: { extraordinaryPlaymaking: 4 }, attack: { extraordinaryContributions: 6 } });
    expect(exemptionReason(performance(0, 4), custom)).toBe("extraordinary playmaking");
    expect(exemptionReason(performance(3, 3), custom)).toBe("extraordinary attacking contribution");
    expect(() => resolvePerformanceConfig({ assists: { exceptionalPlaymaking: 7 } })).toThrow(/extraordinaryPlaymaking/);
  });

  it("lets a 6-assist performance through even when the ordinary cap is zero", () => {
    const config = resolvePerformanceConfig({ announcements: { maxOrdinaryPerformances: 0 } });
    const out = applyAnnouncementPolicy(engine.detect(dockers), config);
    expect(out.filter(e => !e.suppressedReason && e.id.includes("player-performance")).map(e => e.data.username)).toEqual(["Acetoalan"]);
  });

  it("ranks goalkeepers by saves so a strong keeper game is not ignored", () => {
    const keeper = match("k", "2027-01-16T01:55:00Z", {}, [
      stat("a", "Alpha", 3, 0, 8), stat("b", "Bravo", 3, 0, 8.5), { playerId: "g", username: "Gus", saves: 8, rating: 8.6 }
    ]);
    const out = applyAnnouncementPolicy(engine.detect(keeper), defaultPerformanceConfig);
    expect(out.filter(e => e.suppressedReason).map(e => e.data.username)).toEqual(["Alpha"]);
  });
});

describe("AI generation adjustments", () => {
  const resultEvent = (announced: string[]): DetectedEvent => ({
    id: "match-result:dockers", type: "MATCH_WIN", priority: 2, matchId: "dockers",
    data: { clubName: "Fr3sh FC", opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2, announcedPlayerIds: announced }
  });
  const contextFor = (event: DetectedEvent, extra: { recentTweets?: string[] } = {}) => buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [dockers], ...extra });

  it("omits ordinary passing percentages and includes them only for an exceptional passing achievement", () => {
    const passer = stat("p", "Pat", 3, 0, 8, { passes: 20, passAttempts: 25 });
    expect(playerFacts(passer).passing).toBeUndefined();
    expect(playerFacts(passer).statLines.join(" ")).not.toMatch(/passing/);
    const exceptional = stat("p", "Pat", 0, 0, 8, { passes: 25, passAttempts: 25 });
    expect(playerFacts(exceptional, undefined, { includePassing: true }).passing).toEqual({ attempts: 25, accuracyPercent: 100 });

    const game = match("g", "2027-01-16T01:55:00Z", {}, [passer]);
    const event: DetectedEvent = { id: "player-performance:g:p", type: "HAT_TRICK", priority: 3, matchId: "g", data: { clubName: "Fr3sh FC", clubScore: 3, opponentScore: 1, playerId: "p", username: "Pat", goals: 3, achievements: ["HAT_TRICK"] } };
    const facts = buildFactSheet({ event, clubName: "Fr3sh FC", matches: [game] });
    expect(facts.player?.passing).toBeUndefined();
    const context = buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [game] });
    expect(validateGeneratedTweet("Pat: 3 goals, 80% passing.", event, context)).toMatch(/80/);
  });

  it("keeps players with their own announcement out of the result tweet, but can highlight the others", () => {
    const event = resultEvent(["p-ace", "p-cy", "p-uwu"]);
    const context = contextFor(event);
    expect(context.facts.separatelyAnnounced?.sort()).toEqual(["Acetoalan", "Cy", "UwU_Unknown"]);
    expect(context.facts.topPerformers?.map(p => p.username)).toEqual(["Bob"]);
    expect(validateGeneratedTweet("FULL TIME | Fr3sh FC 9–2 DOCKERS UNITED\n\nAcetoalan ran the show.", event, context)).toMatch(/separate announcement/);
    expect(validateGeneratedTweet("Fr3sh FC 9–2 DOCKERS UNITED. Bob: 2 goals, 1 assist, 10.0 rating.", event, context)).toBeNull();
  });

  it("highlights nobody extra when the result carries no announcement information", () => {
    const context = contextFor({ ...resultEvent([]), data: { clubName: "Fr3sh FC", opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2 } });
    expect(context.facts.separatelyAnnounced).toBeUndefined();
    expect(context.facts.topPerformers?.map(p => p.username).sort()).toEqual(["Acetoalan", "Cy", "UwU_Unknown"]);
  });

  it("distinguishes combined match goals from goals scored by the club", () => {
    const event = resultEvent([]);
    const context = contextFor(event);
    expect(context.facts.match).toMatchObject({ clubGoals: 9, opponentGoals: 2, combinedGoals: 11 });
    expect(validateGeneratedTweet("Fr3sh FC 9–2 DOCKERS UNITED. We scored 11 goals.", event, context)).toMatch(/combined total/);
    expect(validateGeneratedTweet("Eleven goals in this one. Nine of them ours.", event, context)).toBeNull();
  });

  it("rejects jokes copied from the personality examples and then accepts a fresh draft", async () => {
    const event = resultEvent([]);
    const context = contextFor(event);
    expect(validateGeneratedTweet("Fr3sh FC 9–2 DOCKERS UNITED.\n\nOur defensive philosophy remains a mystery.", event, context)).toMatch(/personality examples/);
    const replies = ["FULL TIME | Fr3sh FC 9–2 DOCKERS UNITED\n\nThat's enough football for one match.", "FULL TIME | Fr3sh FC 9–2 DOCKERS UNITED\n\nNine goals. Two goals conceded."];
    let calls = 0;
    const client = { chat: { completions: { async create() { return { choices: [{ message: { content: replies[calls++] ?? "" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }; } } } } as unknown as ChatClient;
    const result = await new AiGenerator("key", "model", true, client).generateDetailed(event, context);
    expect(result.source).toBe("ai");
    expect(result.attempts).toBe(2);
    expect(result.rejections[0]).toMatch(/personality examples/);
    expect(weightedTweetLength(result.text)).toBeLessThanOrEqual(280);
  });

  it("tells the model the 80-200 character target, the combined-goals rule and the sibling-tweet rule", () => {
    expect(SYSTEM_PROMPT).toMatch(/80 to 200 weighted characters/);
    expect(SYSTEM_PROMPT).toMatch(/combinedGoals/);
    expect(SYSTEM_PROMPT).toMatch(/separatelyAnnounced/);
  });

  it("falls back to templates that carry the essential facts within 280 weighted characters", () => {
    const template = new TemplateGenerator();
    const base = { clubName: "Fr3sh FC", opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2 };
    const events: DetectedEvent[] = [];
    for (const type of ["MATCH_WIN", "MATCH_LOSS", "MATCH_DRAW"]) {
      for (let i = 0; i < 12; i++) events.push({ id: `match-result:${type}${i}`, type, priority: 2, matchId: "m", data: { ...base, clubScore: type === "MATCH_WIN" ? 9 : 2, opponentScore: type === "MATCH_WIN" ? 2 : 9 } });
    }
    for (const event of events) {
      const text = template.generate(event);
      expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
      expect(text).toContain("Fr3sh FC");
      expect(text).toContain(`${event.data.clubScore}-${event.data.opponentScore}`);
    }
    const ace: DetectedEvent = { id: "player-performance:dockers:p-ace", type: "EXCEPTIONAL_PLAYMAKING", priority: 3, matchId: "dockers", data: { ...base, playerId: "p-ace", username: "Acetoalan", goals: 2, assists: 6, rating: 10, achievements: ["EXCEPTIONAL_PLAYMAKING", "PERFECT_RATING"] } };
    const text = template.generate(ace);
    expect(text).toContain("Acetoalan");
    expect(text).toContain("2 goals");
    expect(text).toContain("6 assists");
    expect(text).toContain("10.0 rating");
    expect(text).toContain("9-2");
    expect(text).not.toMatch(/passing/);
    expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
  });
});

class FakeEa implements ClubsProvider {
  name = "fake-ea";
  calls = 0;
  matches: Match[] = [];
  failure?: Error;
  gate?: Promise<void>;
  async check() { return { ok: true, detail: "ok" }; }
  async getClub(): Promise<ClubSnapshot> { return { clubId: "c", name: "Fr3sh FC", division: 3, season: 1, gamesPlayed: 10 }; }
  async getRecentMatches() {
    this.calls++;
    if (this.gate) await this.gate;
    if (this.failure) throw this.failure;
    return [...this.matches];
  }
}

describe("adaptive polling schedule", () => {
  const config = { timezone: "America/Chicago", inactiveMinutes: 30, peakMinutes: 15, activeMinutes: 5, peakStart: "19:00", peakEnd: "01:00", activeTimeoutMinutes: 60 };
  const interval = (iso: string, lastNewMatchAt?: string) => getPollingInterval(at(iso), { ...config, lastNewMatchAt });

  it("polls every 30 minutes outside peak hours and every 15 minutes from 7 PM to 1 AM Central", () => {
    expect(interval("2027-01-15T16:00:00Z")).toBe(30); // 10:00 CST
    expect(interval("2027-01-16T00:59:00Z")).toBe(30); // 18:59 CST
    expect(interval("2027-01-16T01:00:00Z")).toBe(15); // 19:00 CST
    expect(interval("2027-01-16T06:59:00Z")).toBe(15); // 00:59 CST
    expect(interval("2027-01-16T07:00:00Z")).toBe(30); // 01:00 CST
  });

  it("keeps peak mode across midnight", () => {
    for (const iso of ["2027-01-16T05:59:00Z", "2027-01-16T06:00:00Z", "2027-01-16T06:01:00Z"]) expect(isPeakTime(at(iso), "America/Chicago")).toBe(true);
  });

  it("polls every 5 minutes for 60 minutes after a new match, then returns to the clock-based mode", () => {
    const last = "2027-01-16T01:12:00Z";
    expect(interval("2027-01-16T02:11:00Z", last)).toBe(5);
    expect(interval("2027-01-16T02:12:00Z", last)).toBe(15);
    const afternoon = "2027-01-15T17:00:00Z";
    expect(interval("2027-01-15T17:59:00Z", afternoon)).toBe(5);
    expect(interval("2027-01-15T18:00:00Z", afternoon)).toBe(30);
  });

  it("follows local time across the spring-forward change (2027-03-14)", () => {
    expect(determineMode(at("2027-03-14T00:59:00Z"), { ...config })).toBe("INACTIVE"); // 18:59 CST
    expect(determineMode(at("2027-03-14T01:00:00Z"), { ...config })).toBe("PEAK"); // 19:00 CST
    expect(determineMode(at("2027-03-14T23:59:00Z"), { ...config })).toBe("INACTIVE"); // 18:59 CDT
    expect(determineMode(at("2027-03-15T00:00:00Z"), { ...config })).toBe("PEAK"); // 19:00 CDT
    expect(determineMode(at("2027-03-15T05:59:00Z"), { ...config })).toBe("PEAK"); // 00:59 CDT
    expect(determineMode(at("2027-03-15T06:00:00Z"), { ...config })).toBe("INACTIVE"); // 01:00 CDT
  });

  it("follows local time across the fall-back change (2027-11-07) and never reopens peak in the repeated hour", () => {
    expect(determineMode(at("2027-11-07T00:00:00Z"), { ...config })).toBe("PEAK"); // 19:00 CDT
    expect(determineMode(at("2027-11-07T05:59:00Z"), { ...config })).toBe("PEAK"); // 00:59 CDT
    for (const iso of ["2027-11-07T06:00:00Z", "2027-11-07T06:30:00Z", "2027-11-07T07:00:00Z", "2027-11-07T07:30:00Z"]) expect(determineMode(at(iso), { ...config })).toBe("INACTIVE");
    expect(determineMode(at("2027-11-08T00:59:00Z"), { ...config })).toBe("INACTIVE"); // 18:59 CST
    expect(determineMode(at("2027-11-08T01:00:00Z"), { ...config })).toBe("PEAK"); // 19:00 CST
  });
});

describe("polling lifecycle with a fake clock", () => {
  let clock: Date;
  let provider: FakeEa;
  let repo: MemoryRepository;
  const newJob = (over = {}, e = env) => new PollMatchesJob(provider, repo, e, { autoBaseline: true, ...over });
  const setClock = (iso: string) => { clock = at(iso); return clock; };

  beforeEach(() => {
    clock = at("2027-01-15T16:00:00Z");
    provider = new FakeEa();
    provider.matches = [match("old", "2027-01-14T12:00:00Z")];
    repo = new MemoryRepository(() => clock);
  });

  it("walks inactive, peak, active, timeout and midnight transitions, restoring state after a restart", async () => {
    let job = newJob();
    await job.run(clock);
    expect(job.getInterval(clock)).toBe(30);
    await job.run(setClock("2027-01-15T16:30:00Z"));
    expect(repo.mode).toBe("INACTIVE");

    await job.run(setClock("2027-01-16T01:00:00Z"));
    expect(repo.mode).toBe("PEAK");
    expect(job.getInterval(clock)).toBe(15);

    provider.matches.push(match("m1", "2027-01-16T01:10:00Z"));
    const outcome = await job.run(setClock("2027-01-16T01:12:00Z"));
    expect(outcome.newMatches).toBe(1);
    expect(repo.mode).toBe("ACTIVE");
    expect(job.getInterval(clock)).toBe(5);
    expect(repo.lastDetectedMatchAt).toBe("2027-01-16T01:12:00.000Z");

    job = newJob(); // simulated restart: nothing in memory, only persisted state
    await job.run(setClock("2027-01-16T02:11:00Z"));
    expect(repo.mode).toBe("ACTIVE");
    expect(job.getInterval(clock)).toBe(5);

    await job.run(setClock("2027-01-16T02:12:00Z"));
    expect(repo.mode).toBe("PEAK");
    expect(job.getInterval(clock)).toBe(15);
    expect(repo.session?.active).toBe(false);

    await job.run(setClock("2027-01-16T06:05:00Z")); // 00:05 CST, past midnight
    expect(repo.mode).toBe("PEAK");
    await job.run(setClock("2027-01-16T07:00:00Z")); // 01:00 CST
    expect(repo.mode).toBe("INACTIVE");
    expect(job.getInterval(clock)).toBe(30);
  });

  it("selects peak and inactive mode correctly across daylight saving time", async () => {
    const job = newJob();
    await job.run(setClock("2027-03-14T12:00:00Z"));
    await job.run(setClock("2027-03-14T23:30:00Z")); // 18:30 CDT
    expect(repo.mode).toBe("INACTIVE");
    await job.run(setClock("2027-03-15T00:30:00Z")); // 19:30 CDT
    expect(repo.mode).toBe("PEAK");
  });

  it("never runs two polls at once", async () => {
    const job = newJob();
    await job.run(clock);
    provider.calls = 0;
    let release!: () => void;
    provider.gate = new Promise<void>(resolve => { release = resolve; });
    const first = job.run(clock);
    const second = await job.run(clock);
    expect(second).toEqual({ retrieved: 0, newMatches: 0, events: 0, queued: 0 });
    release();
    await first;
    expect(provider.calls).toBe(1);
  });

  it("backs off after EA failures, honours the backoff, and recovers", async () => {
    const job = newJob();
    await job.run(clock);
    provider.failure = new Error("EA unavailable");
    await expect(job.run(setClock("2027-01-16T01:05:00Z"))).rejects.toThrow("EA unavailable");
    let state = await repo.getState();
    expect(state?.consecutiveFailures).toBe(1);
    expect(new Date(state!.backoffUntil!).getTime() - clock.getTime()).toBe(2 * 60_000);

    provider.calls = 0;
    const skipped = await job.run(setClock("2027-01-16T01:06:00Z"));
    expect(skipped.backoffUntil).toBeTruthy();
    expect(provider.calls).toBe(0);

    provider.failure = undefined;
    await job.run(setClock("2027-01-16T01:08:00Z"));
    state = await repo.getState();
    expect(state?.consecutiveFailures).toBe(0);
    expect(state?.backoffUntil).toBeUndefined();
  });

  it("backs off longer, and increasingly, on EA rate limits (capped at 30 minutes)", async () => {
    const job = newJob();
    await job.run(clock);
    provider.failure = new EaHttpError(429, "https://ea.example/clubs/matches", "rate limited");
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      const state = await repo.getState();
      if (state?.backoffUntil) setClock(state.backoffUntil); else setClock("2027-01-16T01:05:00Z");
      await expect(job.run(clock)).rejects.toThrow(/429/);
      waits.push(Math.round((new Date((await repo.getState())!.backoffUntil!).getTime() - clock.getTime()) / 60_000));
    }
    expect(waits).toEqual([10, 20, 30, 30]);
  });

  it("makes no OpenAI requests when nothing new happened, and only requests for new events", async () => {
    let requests = 0;
    const chatClient = {
      chat: { completions: { async create() { requests++; return { choices: [{ message: { content: "FULL TIME | Fr3sh FC 3–1 Rivals FC" } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }; } } }
    } as unknown as ChatClient;
    const aiEnv = loadEnv({ TIMEZONE: "America/Chicago", AI_GENERATION_ENABLED: "true", OPENAI_API_KEY: "sk-test" });
    const job = newJob({ chatClient }, aiEnv);
    await job.run(setClock("2027-01-16T01:00:00Z"));
    await job.run(setClock("2027-01-16T01:15:00Z"));
    await job.run(setClock("2027-01-16T01:30:00Z"));
    expect(requests).toBe(0);

    provider.matches.push(match("fresh", "2027-01-16T01:40:00Z"));
    await job.run(setClock("2027-01-16T01:45:00Z"));
    expect(requests).toBeGreaterThan(0);
    const after = requests;
    await job.run(setClock("2027-01-16T01:50:00Z"));
    await job.run(setClock("2027-01-16T01:55:00Z"));
    expect(requests).toBe(after);
  });
});

describe("gaming session simulation", () => {
  let pg: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    pg = await createTestDatabase();
  }, 60_000);

  interface Harness { repo: BotRepository; reopen: () => BotRepository; recapTexts: () => Promise<string[]> }
  let clock = at("2027-01-16T01:00:00Z");
  const factories: Array<[string, () => Promise<Harness>]> = [
    ["memory", async () => {
      const repo = new MemoryRepository(() => clock);
      return { repo, reopen: () => repo, recapTexts: async () => repo.queue.filter(i => i.eventId.startsWith("session-recap:")).map(i => i.text) };
    }],
    ["supabase", async () => {
      await pg.reset();
      const repo = new SupabaseRepository(pg.client, CLUB);
      await repo.ensureClub();
      return {
        repo,
        reopen: () => new SupabaseRepository(pg.client, CLUB),
        recapTexts: async () => (await pg.db.query<{ text: string }>("select text from tweet_queue where event_id like 'session-recap:%'")).rows.map(r => r.text)
      };
    }]
  ];

  const ace = (g: number, a: number, r: number) => stat("p1", "Ace", g, a, r);
  const bo = (g: number, a: number, r: number) => stat("p2", "Bo", g, a, r);
  const m1 = match("m1", "2027-01-16T01:05:00Z", { clubScore: 4, opponentScore: 1 }, [ace(2, 1, 8), bo(2, 0, 7)]);
  const m2 = match("m2", "2027-01-16T01:20:00Z", { clubScore: 0, opponentScore: 2, result: "loss" }, [ace(0, 0, 6), bo(0, 0, 5)]);
  const f1 = match("f1", "2027-01-16T01:30:00Z", { competitionType: "friendly", clubScore: 9, opponentScore: 0 }, [stat("p3", "Cy", 5, 0, 9)]);
  const m3 = match("m3", "2027-01-16T01:40:00Z", { clubScore: 1, opponentScore: 1, result: "draw" }, [ace(0, 2, 8), bo(1, 0, 7)]);
  const m4 = match("m4", "2027-01-16T01:55:00Z", { opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2 }, [ace(2, 6, 10), bo(4, 0, 9.4), stat("p4", "Dee", 3, 0, 8.5)]);

  describe.each(factories)("%s repository", (_name, make) => {
    it("creates, continues, restores and expires one session with exactly one verified recap", async () => {
      clock = at("2027-01-16T01:00:00Z");
      const h = await make();
      const provider = new FakeEa();
      provider.matches = [match("old", "2027-01-14T12:00:00Z")];
      const namedEnv = { ...env, CHARACTER_NAME_OVERRIDES: JSON.stringify({ p1: "Ace", p2: "Bo", p4: "Dee" }) };
      let job = new PollMatchesJob(provider, h.repo, namedEnv, { autoBaseline: true });
      const poll = async (iso: string, ...matches: Match[]) => {
        provider.matches.push(...matches);
        clock = at(iso);
        return job.run(clock);
      };
      const session = async () => (await h.reopen().getState())?.session;

      await poll("2027-01-16T01:00:00Z"); // baseline
      expect((await session())).toBeUndefined();

      await poll("2027-01-16T01:10:00Z", m1);
      const created = await session();
      expect(created).toMatchObject({ active: true, matchIds: ["m1"], wins: 1, goalsFor: 4 });

      await poll("2027-01-16T01:25:00Z", m2);
      expect((await session())?.matchIds).toEqual(["m1", "m2"]);

      // A friendly is not a competitive session match, but it still shows the club is playing.
      await poll("2027-01-16T01:35:00Z", f1);
      expect((await session())?.matchIds).toEqual(["m1", "m2"]);
      expect((await h.reopen().getState())?.mode).toBe("ACTIVE");

      await poll("2027-01-16T01:45:00Z", m3);
      expect((await session())?.matchIds).toEqual(["m1", "m2", "m3"]);

      // Restart in the middle of an active session.
      job = new PollMatchesJob(provider, h.reopen(), namedEnv, { autoBaseline: true });
      await poll("2027-01-16T02:00:00Z", m4);
      const continued = await session();
      expect(continued).toMatchObject({ id: created?.id, active: true, matchIds: ["m1", "m2", "m3", "m4"], wins: 2, draws: 1, losses: 1, goalsFor: 14, goalsAgainst: 6 });
      expect(await h.recapTexts()).toEqual([]);

      await poll("2027-01-16T02:30:00Z");
      await poll("2027-01-16T02:59:00Z");
      expect((await session())?.active).toBe(true);
      expect(await h.recapTexts()).toEqual([]);

      await poll("2027-01-16T03:00:00Z"); // 60 minutes without a newly completed match
      expect((await session())?.active).toBe(false);
      await poll("2027-01-16T03:05:00Z");
      await poll("2027-01-16T03:30:00Z");
      job = new PollMatchesJob(provider, h.reopen(), namedEnv, { autoBaseline: true });
      await poll("2027-01-16T04:00:00Z");

      const recaps = await h.recapTexts();
      expect(recaps).toHaveLength(1);
      const text = recaps[0]!;
      expect(text).toContain("SESSION RECAP");
      expect(text).toContain("4 matches");
      expect(text).toContain("2W 1D 1L");
      expect(text).toContain("14 scored, 6 conceded");
      expect(text).toContain("Top scorer: Bo (7)");
      expect(text).toContain("Most assists: Ace (9)");
      expect(text).toContain("Best average rating: Ace (8)");
      expect(text).not.toContain("Cy");
      expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
    });

    it("starts a new session, and recaps the old one, when a match arrives after an outage past the timeout", async () => {
      clock = at("2027-01-16T01:00:00Z");
      const h = await make();
      const provider = new FakeEa();
      provider.matches = [match("old", "2027-01-14T12:00:00Z")];
      const job = new PollMatchesJob(provider, h.repo, env, { autoBaseline: true });
      const run = async (iso: string, ...matches: Match[]) => {
        provider.matches.push(...matches);
        clock = at(iso);
        await job.run(clock);
      };
      await run("2027-01-16T01:00:00Z");
      await run("2027-01-16T01:10:00Z", match("a", "2027-01-16T01:05:00Z"));
      await run("2027-01-16T01:20:00Z", match("b", "2027-01-16T01:15:00Z"));
      await run("2027-01-16T01:30:00Z", match("c", "2027-01-16T01:25:00Z"));
      // The poll at 02:30 is missed; the next one (04:00) finds a match from 03:58.
      await run("2027-01-16T04:00:00Z", match("d", "2027-01-16T03:58:00Z"));
      const recaps = await h.recapTexts();
      expect(recaps).toHaveLength(1);
      expect(recaps[0]).toContain("3 matches");
      const current = (await h.reopen().getState())?.session;
      expect(current).toMatchObject({ active: true, matchIds: ["d"] });
    });
  });

  it("reports ties and omits leaders when statistics are missing", () => {
    const tied = summarizeSession([match("t", "2027-01-16T01:05:00Z", {}, [stat("p1", "Ace", 2, 1, 8), stat("p2", "Bo", 2, 1, 8)])]);
    expect(tied.topScorers).toEqual({ usernames: ["Ace", "Bo"], value: 2 });
    expect(tied.topAssisters).toEqual({ usernames: ["Ace", "Bo"], value: 1 });
    const missing = summarizeSession([match("t", "2027-01-16T01:05:00Z", {}, [stat("p1", "Ace", 2, 1, 8), { playerId: "p2", username: "Bo" }])]);
    expect(missing.topScorers).toBeUndefined();
    expect(missing.topAssisters).toBeUndefined();
    expect(missing.bestAverageRating).toBeUndefined();
  });

  it("derives the sample recap from verified simulated data only", () => {
    const recap = summarizeSession([m1, m2, m3, m4]);
    expect(recap).toMatchObject({ matches: 4, wins: 2, draws: 1, losses: 1, goalsFor: 14, goalsAgainst: 6 });
    expect(recap.topScorers).toEqual({ usernames: ["Bo"], value: 7 });
    expect(recap.topAssisters).toEqual({ usernames: ["Ace"], value: 9 });
    expect(recap.bestAverageRating).toEqual({ usernames: ["Ace"], value: 8 });
  });
});
