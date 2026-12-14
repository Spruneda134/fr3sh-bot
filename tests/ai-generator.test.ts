import { describe, expect, it } from "vitest";
import { AiGenerator, type ChatClient } from "../src/generation/ai.generator.js";
import { buildGenerationContext, chooseStyle, type GenerationContext } from "../src/generation/context.js";
import { validateGeneratedTweet } from "../src/generation/validation.js";
import { buildTweetPreview, renderTweetPreview } from "../src/diagnostics/preview-tweets.js";
import type { DetectedEvent, Match, PlayerMatchStats } from "../src/types/index.js";

const ace: PlayerMatchStats = { playerId: "p-12345", username: "Ace", goals: 4, assists: 0, rating: 10 };
const bob: PlayerMatchStats = { playerId: "p-67890", username: "Bob", goals: 2, assists: 6, rating: 10 };

function match(i: number, over: Partial<Match> = {}): Match {
  return {
    id: `m${i}`, completedAt: `2026-12-12T0${i}:00:00.000Z`, opponentName: `Opp${i}`, clubScore: 2, opponentScore: 1,
    result: "win", competitionType: "league", completed: true, playerStats: [], raw: {}, ...over
  };
}

const m1 = match(1);
const m2 = match(2, { result: "loss", clubScore: 0, opponentScore: 3 });
const m3 = match(3, { opponentName: "DOCKERS UNITED", clubScore: 9, opponentScore: 2, playerStats: [ace, bob] });
const m4 = match(4, { opponentName: "ACEchill", result: "loss", clubScore: 1, opponentScore: 2 });
const matches = [m1, m2, m3, m4];

const resultEvent = (m: Match): DetectedEvent => ({
  id: `match-result:${m.id}`, type: m.result === "win" ? "MATCH_WIN" : "MATCH_LOSS", priority: 3, matchId: m.id,
  data: { clubName: "Fr3sh FC", opponentName: m.opponentName, clubScore: m.clubScore, opponentScore: m.opponentScore }
});

const playerEvent = (m: Match, p: PlayerMatchStats, type: string, achievements: string[]): DetectedEvent => ({
  id: `player:${m.id}:${p.playerId}`, type, priority: 2, matchId: m.id,
  data: { clubName: "Fr3sh FC", opponentName: m.opponentName, clubScore: m.clubScore, opponentScore: m.opponentScore, playerId: p.playerId, username: p.username, goals: p.goals, assists: p.assists, rating: p.rating, achievements }
});

const ctx = (event: DetectedEvent, extra: Partial<Parameters<typeof buildGenerationContext>[0]> = {}): GenerationContext =>
  buildGenerationContext({ event, clubName: "Fr3sh FC", matches, ...extra });

const check = (text: string, event: DetectedEvent, extra = {}) => validateGeneratedTweet(text, event, ctx(event, extra));

function scripted(replies: Array<string | Error>): ChatClient & { calls: number } {
  const client = {
    calls: 0,
    chat: {
      completions: {
        async create() {
          const reply = replies[Math.min(client.calls, replies.length - 1)]!;
          client.calls++;
          if (reply instanceof Error) throw reply;
          return { choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
        }
      }
    }
  };
  return client as unknown as ChatClient & { calls: number };
}

const win9 = resultEvent(m3);
const aceEvent = playerEvent(m3, ace, "HAT_TRICK", ["HAT_TRICK", "PERFECT_RATING"]);
const bobEvent = playerEvent(m3, bob, "EXCEPTIONAL_PLAYMAKING", ["EXCEPTIONAL_PLAYMAKING", "PERFECT_RATING"]);
const loss = resultEvent(m4);

describe("fact grounding", () => {
  it("accepts correctly grounded tweets in several formats", () => {
    expect(check("FULL TIME | Fr3sh FC 9–2 DOCKERS UNITED\n\nNine goals. Two 10.0 ratings.\n\nThe opposition had a long night.", win9)).toBeNull();
    expect(check("Bob decided to run the whole attack himself.\n\n⚽ 2 goals\n🅰️ 6 assists\n⭐ 10.0 rating\n\nEight goal contributions in one match.", bobEvent)).toBeNull();
    expect(check("Four goals from Ace.", aceEvent)).toBeNull();
  });

  it("rejects an incorrect score", () => {
    expect(check("FULL TIME | Fr3sh FC 7–2 DOCKERS UNITED", win9)).toMatch(/scoreline 7–2/);
  });

  it("rejects a score that belongs to a different match", () => {
    expect(check("Fr3sh FC 2–1 DOCKERS UNITED. Tidy.", win9)).toMatch(/scoreline 2–1/);
    expect(check("Fr3sh FC 1–2 ACEchill. Nine against DOCKERS UNITED last time out.", loss)).toBeNull();
  });

  it("rejects statistics attributed to the wrong player", () => {
    expect(check("Ace with 2 goals and 6 assists.", aceEvent)).toMatch(/number 6 is not a verified fact for ace/);
    expect(check("Ace: 6 assists in a 9–2 win. Bob chipped in.", win9)).toMatch(/number 6/);
    expect(check("Bob has 4 goals.", bobEvent)).toMatch(/number 4/);
  });

  it("does not mistake another verified number or background total for a match statistic", () => {
    const context = ctx(bobEvent);
    context.facts.historicalContext = { eaPlayer: { assists: 2, scope: "unverified" } };
    expect(validateGeneratedTweet("Bob with 2 assists.", bobEvent, context)).toMatch(/assists count/);
    expect(validateGeneratedTweet("Bob with 2 goals and 6 assists.", bobEvent, context)).toBeNull();
  });

  it("rejects unverified numbers, including spelled-out ones", () => {
    expect(check("Fr3sh FC 9–2 DOCKERS UNITED. Fourteen shots.", win9)).toMatch(/spelled-out number "fourteen"|number/);
    expect(check("Fr3sh FC 9–2 DOCKERS UNITED. That's 12 goals.", win9)).toMatch(/number 12/);
  });

  it("does not treat digits inside opponent names as statistics", () => {
    const m = match(5, { opponentName: "GDL 27", clubScore: 5, opponentScore: 4 });
    const event = resultEvent(m);
    expect(validateGeneratedTweet("Fr3sh FC 5–4 GDL 27.", event, buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [...matches, m] }))).toBeNull();
  });

  it("rejects weekdays, dates and relative time", () => {
    for (const text of ["Fr3sh FC 9–2 DOCKERS UNITED on Sunday.", "9–2 in December, lovely.", "Nine goals today.", "Fr3sh FC 9–2 DOCKERS UNITED last night."]) {
      expect(check(text, win9)).toMatch(/time\/date/);
    }
  });

  it("rejects fabricated match circumstances", () => {
    for (const text of ["Fr3sh FC 9–2 DOCKERS UNITED. What a comeback.", "A late winner, somehow. 9–2.", "High-stakes night for Fr3sh FC. Nine goals.", "Promotion looks close after nine goals."]) {
      expect(check(text, win9)).toMatch(/circumstances/);
    }
  });

  it("rejects incorrect or unsupported historical claims", () => {
    expect(check("Fr3sh FC 9–2 DOCKERS UNITED. Third win in a row.", win9)).toMatch(/streak/);
    expect(check("Fr3sh FC 1–2 ACEchill. Scored nine earlier. Lost twice since.", loss)).toMatch(/spelled-out number "twice"/);
    expect(check("Four goals from Ace. Again.", aceEvent)).toMatch(/repeat performance/);
    expect(check("Fr3sh FC 2–1 Opp1. Last time out was better.", resultEvent(m1))).toMatch(/earlier matches/);
  });

  it("rejects redundant hat-trick wording and unverified hat-tricks", () => {
    expect(check("Four goals including a hat-trick for Ace.", aceEvent)).toMatch(/redundant/);
    expect(check("Ace with a hat-trick.\n\n⚽ 4 goals", aceEvent)).toMatch(/redundant/);
    expect(check("Bob with a hat-trick.", bobEvent)).toMatch(/hat-trick/);
  });

  it("rejects the generic phrases the account must avoid", () => {
    for (const text of ["Ace: incredible performance.", "Ace. Impressive stuff.", "Ace. Keep up the great work.", "Ace showed up when it mattered most."]) {
      expect(check(text, aceEvent)).toMatch(/banned|generic/);
    }
  });

  it("rejects references to automation in public copy", () => {
    for (const phrase of ["the bot", "our AI", "the automated system", "tracking software"]) {
      expect(check(`Four goals from Ace, says ${phrase}.`, aceEvent)).toMatch(/automation/);
    }
  });

  it("limits emojis to stat lists and the player must be named", () => {
    expect(check("Ace 🔥 Fr3sh FC 🔥", aceEvent)).toMatch(/emoji/);
    expect(check("Four goals from somebody.", aceEvent)).toMatch(/does not mention/);
  });

  it("only allows historical context available at the event", () => {
    const early = ctx(resultEvent(m2));
    expect(early.facts.recentResults.map(r => r.opponent)).toEqual(["Opp1"]);
    expect(early.facts.callback).toBeUndefined();
    expect(JSON.stringify(early.facts)).not.toContain("DOCKERS");
  });

  it("offers a verified callback only when a big win is in earlier history", () => {
    const facts = ctx(loss).facts;
    expect(facts.callback).toEqual({ bigWin: { scoreline: "9–2", opponent: "DOCKERS UNITED", matchesAgo: 1 }, since: { matches: 1, wins: 0, draws: 0, losses: 1 } });
  });

  it("precomputes derived values and keeps internal IDs and dates out of the facts", () => {
    const facts = ctx(bobEvent).facts;
    expect(facts.player).toMatchObject({ goalContributions: 8, statLines: ["⚽ 2 goals", "🅰️ 6 assists", "⭐ 10.0 rating"] });
    expect(facts.match).toMatchObject({ goalDifference: 7, combinedGoals: 11, clubGoals: 9, perfectRatings: 2 });
    const json = JSON.stringify(facts);
    for (const forbidden of ["p-12345", "p-67890", "m3", "2026-12-12", "match-result"]) expect(json).not.toContain(forbidden);
  });

  it("does not claim goal contributions or totals when a stat is missing", () => {
    const partial = match(6, { playerStats: [{ playerId: "p9", username: "Cy", goals: 3 }] });
    const event = playerEvent(partial, partial.playerStats[0]!, "HAT_TRICK", ["HAT_TRICK"]);
    const facts = buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [partial] }).facts;
    expect(facts.player?.goalContributions).toBeUndefined();
    expect(facts.player?.last5?.assists).toBeUndefined();
  });

  it("marks facts unverified when the match or score cannot be tied to the event", () => {
    const missing = { ...win9, matchId: "nope" };
    expect(ctx(missing).facts.verified).toBe(false);
    const wrongScore = { ...win9, data: { ...win9.data, clubScore: 8 } };
    expect(ctx(wrongScore).facts.verified).toBe(false);
    expect(check("Nine goals.", missing)).toMatch(/facts unavailable/);
  });

  it("only confirms streaks that a breaking match proves", () => {
    const wins = [match(1), match(2), match(3)];
    const streak: DetectedEvent = { id: "s", type: "WINNING_STREAK", priority: 2, matchId: "m3", data: { clubName: "Fr3sh FC", wins: 3 } };
    expect(buildGenerationContext({ event: streak, clubName: "Fr3sh FC", matches: wins }).facts.verified).toBe(false);
    const proven = [match(0, { result: "loss", completedAt: "2026-12-11T00:00:00.000Z" }), ...wins];
    const facts = buildGenerationContext({ event: streak, clubName: "Fr3sh FC", matches: proven }).facts;
    expect(facts.verified).toBe(true);
    expect(facts.streak).toEqual({ type: "winning", length: 3 });
  });
});

describe("AiGenerator", () => {
  it("uses explicit reasoning parameters without temperature when configured", async () => {
    let request: Parameters<ChatClient["chat"]["completions"]["create"]>[0] | undefined;
    const client: ChatClient = { chat: { completions: { async create(args) {
      request = args;
      return { choices: [{ message: { content: "Four goals from Ace." } }] };
    } } } };
    const generator = new AiGenerator("key", "gpt-5.5", true, client, 3, { reasoningEffort: "low", maxCompletionTokens: 1000 });
    await generator.generateDetailed(aceEvent, ctx(aceEvent));
    expect(request).toMatchObject({ model: "gpt-5.5", reasoning_effort: "low", max_completion_tokens: 1000 });
    expect(request).not.toHaveProperty("temperature");
  });

  it("labels league and playoff match fallbacks and rejects AI text without the competition", async () => {
    const playoff = match(5, { competitionType: "playoff", playerStats: [ace] });
    const event = { ...resultEvent(playoff), data: { ...resultEvent(playoff).data, competitionType: "playoff" } };
    const context = buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [playoff] });
    expect(validateGeneratedTweet("Fr3sh FC 2–1 Opp5.", event, context)).toMatch(/playoff/);
    const result = await new AiGenerator("", "m", false).generateDetailed(event, context);
    expect(result.text).toMatch(/playoff/i);
    expect(result.text).not.toMatch(/three points/i);
    const leagueEvent = { ...win9, data: { ...win9.data, competitionType: "league" } };
    const league = await new AiGenerator("", "m", false).generateDetailed(leagueEvent, ctx(leagueEvent));
    expect(league.text).toMatch(/\bleague\b/i);
  });

  it("rejects playoff streak claims when the verified run may include league matches", async () => {
    const playoff = match(5, { competitionType: "playoff" });
    const event = { ...resultEvent(playoff), data: { ...resultEvent(playoff).data, competitionType: "playoff" } };
    const earlier = [match(1, { result: "loss" }), match(2), match(3)];
    const context = buildGenerationContext({ event, clubName: "Fr3sh FC", matches: [...earlier, playoff] });
    expect(context.facts.streak?.length).toBe(3);
    for (const draft of ["Another playoff win, making it three in a row.", "Playoff win. 3 straight wins.", "Playoff win. 3 straight.", "Our third playoff win.", "A second win in the playoffs.", "Three playoff wins."]) {
      expect(validateGeneratedTweet(draft, event, context)).toMatch(/playoff-specific streak or repeat/);
    }
    expect(validateGeneratedTweet("Playoff win: Fr3sh FC 2–1 Opp5.", event, context)).toBeNull();
    const client = scripted(["Another playoff win, making it three in a row."]);
    const result = await new AiGenerator("", "m", true, client, 1).generateDetailed(event, context);
    expect(result.source).toBe("template");
    expect(result.text).toMatch(/playoff/i);
    expect(result.text).not.toMatch(/in a row/i);
  });

  it("accepts a valid tweet and reports token usage", async () => {
    const client = scripted(["Fr3sh FC 9–2 DOCKERS UNITED.\n\nNine goals. Two 10.0 ratings."]);
    const generator = new AiGenerator("k", "m", true, client);
    const result = await generator.generateDetailed(win9, ctx(win9));
    expect(result).toMatchObject({ source: "ai", attempts: 1, promptTokens: 100, completionTokens: 20 });
    expect(generator.usage).toEqual({ requests: 1, promptTokens: 100, completionTokens: 20 });
  });

  it("sends only facts, never raw event data or IDs", async () => {
    let sent = "";
    const client = { chat: { completions: { async create(args: { messages: Array<{ content: string }> }) { sent = args.messages[1]!.content; return { choices: [{ message: { content: "Four goals from Ace." } }] }; } } } } as unknown as ChatClient;
    await new AiGenerator("k", "m", true, client).generateDetailed(aceEvent, ctx(aceEvent));
    expect(sent).not.toContain("p-12345");
    expect(sent).not.toContain("match-result");
    expect(sent).toContain("statLines");
  });

  it("retries on a wrong score and falls back to a template after repeated failures", async () => {
    const retry = await new AiGenerator("k", "m", true, scripted(["Fr3sh FC 7–2 DOCKERS UNITED.", "Fr3sh FC 9–2 DOCKERS UNITED. Nine."])).generateDetailed(win9, ctx(win9));
    expect(retry).toMatchObject({ source: "ai", attempts: 2 });
    const failed = await new AiGenerator("k", "m", true, scripted(["Fr3sh FC 7–2 DOCKERS UNITED."])).generateDetailed(win9, ctx(win9));
    expect(failed.source).toBe("template");
    expect(failed.rejections).toHaveLength(3);
  });

  it("falls back on API errors and when facts are unverified, without calling OpenAI for the latter", async () => {
    expect((await new AiGenerator("k", "m", true, scripted([new Error("boom")])).generateDetailed(win9, ctx(win9))).source).toBe("template");
    const client = scripted(["unused"]);
    const missing = { ...win9, matchId: "nope" };
    const result = await new AiGenerator("k", "m", true, client).generateDetailed(missing, ctx(missing));
    expect(result.source).toBe("template");
    expect(client.calls).toBe(0);
  });

  it("rejects near-duplicates of recent tweets and uses templates when disabled", async () => {
    const recent = "Four goals from Ace.";
    const result = await new AiGenerator("k", "m", true, scripted([recent, "Ace again?"])).generateDetailed(aceEvent, ctx(aceEvent, { recentTweets: [recent] }));
    expect(result.rejections[0]).toMatch(/similar/);
    const client = scripted(["unused"]);
    const off = new AiGenerator("k", "m", false, client);
    expect(off.isActive).toBe(false);
    expect((await off.generateDetailed(win9, ctx(win9))).source).toBe("template");
    expect(client.calls).toBe(0);
  });
});

describe("generation context and style", () => {
  it("lists prior form newest first", () => {
    const c = ctx(resultEvent(m2));
    expect(c.recentMatches.map(m => m.opponent)).toEqual(["Opp1"]);
    expect(c.form).toBe("L W");
  });

  it("varies style formats", () => {
    const styles = new Set(Array.from({ length: 30 }, (_, i) => chooseStyle({ ...win9, id: `x${i}` }, m3).format));
    expect(styles.size).toBeGreaterThan(1);
  });
});

describe("AI preview", () => {
  it("reports source, validation, requests and token usage", async () => {
    const client = scripted(["FULL TIME | Fr3sh FC 2–1 Opp1"]);
    const generator = new AiGenerator("k", "m", true, client);
    const report = await buildTweetPreview([m1], { clubName: "Fr3sh FC", aiGenerator: generator });
    expect(report.matches[0]!.tweets[0]!.source).toBe("ai");
    expect(report.ai).toMatchObject({ requests: 1, promptTokens: 100, completionTokens: 20, aiTweets: 1, templateFallbacks: 0 });
    const text = renderTweetPreview(report);
    expect(text).toContain("validation PASSED first try");
    expect(text).toContain("OpenAI requests: 1");
    expect(text).toContain("Token usage: 100 prompt + 20 completion = 120");
  });
});
