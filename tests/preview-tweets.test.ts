import { describe, expect, it } from "vitest";
import { buildTweetPreview, renderTweetPreview } from "../src/diagnostics/preview-tweets.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { TemplateGenerator, validateTweet } from "../src/generation/template.generator.js";
import type { Match, PlayerMatchStats } from "../src/types/index.js";

function match(i: number, over: Partial<Match> = {}, players: PlayerMatchStats[] = []): Match {
  return {
    id: `m${i}`, completedAt: `2026-12-12T0${i}:00:00.000Z`, opponentName: `Opp${i}`, clubScore: 2, opponentScore: 1,
    result: "win", competitionType: "league", completed: true, playerStats: players, raw: {}, ...over
  };
}

const options = { clubName: "Fr3sh FC" };

describe("weighted tweet length", () => {
  it("counts URLs as 23 and non-Latin characters as 2", () => {
    expect(weightedTweetLength("abc")).toBe(3);
    expect(weightedTweetLength("see https://example.com/a/very/long/path")).toBe(4 + 23);
    expect(weightedTweetLength("🔥")).toBe(2);
    expect(validateTweet("a".repeat(281))).toBe(false);
    expect(validateTweet("🔥".repeat(141))).toBe(false);
  });
});

describe("combined player tweets", () => {
  it("renders one tweet for overlapping achievements, without a goalkeeping mix-up", () => {
    const text = new TemplateGenerator().generate({
      id: "e", type: "HAT_TRICK", priority: 2,
      data: { clubName: "Fr3sh FC", opponentName: "Opp", clubScore: 4, opponentScore: 1, username: "Ace", goals: 3, assists: 1, rating: 10, achievements: ["HAT_TRICK", "PERFECT_RATING"] }
    });
    expect(text).toContain("HAT-TRICK HERO!");
    expect(text).toContain("3 goals, 1 assist and a 10.0 rating");
    const keeper = new TemplateGenerator().generate({
      id: "k", type: "GOALKEEPING", priority: 2,
      data: { clubName: "Fr3sh FC", opponentName: "Opp", clubScore: 1, opponentScore: 0, username: "Gk", saves: 9, achievements: ["GOALKEEPING"] }
    });
    expect(keeper).toContain("9 saves");
    expect(keeper).not.toContain("HAT-TRICK");
  });
});

describe("tweet preview", () => {
  it("replays the five most recent competitive matches chronologically and excludes friendlies", async () => {
    const matches = [
      match(1), match(2), match(3), match(4), match(5), match(6),
      match(7, { competitionType: "friendly" }, [{ playerId: "p", username: "F", goals: 9 }])
    ];
    const report = await buildTweetPreview(matches, options);
    expect(report.matches.map(m => m.match.id)).toEqual(["m2", "m3", "m4", "m5", "m6"]);
    expect(report.skippedFriendlies).toBe(1);
    expect(report.totalTweets).toBe(report.matches.reduce((n, m) => n + m.tweets.length, 0));
    expect(report.matches.every(m => m.tweets.every(t => t.withinLimit))).toBe(true);
  });

  it("combines a player's overlapping achievements into one tweet and counts events", async () => {
    const star: PlayerMatchStats = { playerId: "p", username: "Ace", goals: 4, assists: 1, rating: 10 };
    const report = await buildTweetPreview([match(1, {}, [star])], options);
    const tweets = report.matches[0]!.tweets;
    expect(tweets.map(t => t.eventType)).toEqual(["MATCH_WIN", "HAT_TRICK"]);
    expect(report.totalEvents).toBe(2);
    expect(report.totalTweets).toBe(2);
  });

  it("does not announce a streak that spans the whole replay window", async () => {
    const wins = [1, 2, 3, 4, 5].map(i => match(i));
    const all = await buildTweetPreview(wins, options);
    expect(all.matches.flatMap(m => m.tweets).some(t => t.eventType.endsWith("STREAK"))).toBe(false);

    const broken = await buildTweetPreview([match(1, { result: "loss", clubScore: 0 }), match(2), match(3), match(4)], options);
    expect(broken.matches.at(-1)!.tweets.map(t => t.eventType)).toContain("WINNING_STREAK");
  });

  it("flags forfeit codes as unconfirmed, generates no promotion or record tweets, and renders totals", async () => {
    const report = await buildTweetPreview([match(1, { forfeitedByOpponent: true })], options);
    expect(report.matches[0]!.notes[0]).toContain("unconfirmed");
    const types = report.matches.flatMap(m => m.tweets.map(t => t.eventType));
    expect(types.some(t => /PROMOTION|RELEGATION|RECORD|MILESTONE/.test(t))).toBe(false);
    const text = renderTweetPreview(report);
    expect(text).toContain("Detected events: 1");
    expect(text).toContain("Proposed tweets: 1");
  });
});
