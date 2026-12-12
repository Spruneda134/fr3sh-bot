import { describe, expect, it } from "vitest";
import { EventEngine } from "../src/events/event-engine.js";
import { resolvePerformanceConfig } from "../src/config/performance.js";
import type { Match, PlayerMatchStats } from "../src/types/index.js";

describe("event engine", () => {
  it("detects a win and a hat trick", () => {
    const match: Match = {
      id: "win-1",
      completedAt: "2026-12-12T02:00:00Z",
      opponentName: "Rival XI",
      clubScore: 4,
      opponentScore: 2,
      result: "win",
      competitionType: "league",
      completed: true,
      playerStats: [{ playerId: "p1", username: "Ace", goals: 3, assists: 1, rating: 10 }],
      raw: {}
    };
    const events = new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC" }).detect(match);
    expect(events.map(event => event.type)).toEqual(["MATCH_WIN", "HAT_TRICK"]);
    expect(events[1]!.data.achievements).toEqual(["HAT_TRICK", "PERFECT_RATING"]);
  });

  const player = (stats: Partial<PlayerMatchStats>): Match => ({
    id: "m", completedAt: "2026-12-12T02:00:00Z", opponentName: "X", clubScore: 1, opponentScore: 0, result: "win",
    competitionType: "league", completed: true, raw: {}, playerStats: [{ playerId: "p", username: "P", ...stats }]
  });
  const engine = new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC" });

  it("evaluates combined goals and assists only when both are known", () => {
    const events = engine.detect(player({ goals: 2, assists: 3 }));
    expect(events.map(e => e.type)).toHaveLength(2);
    expect(events[1]!.data.achievements).toEqual(["EXCEPTIONAL_PLAYMAKING"]);
    const lowered = new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC", performance: resolvePerformanceConfig({ attack: { combinedContributions: 4 } }) });
    expect(lowered.detect(player({ goals: 2, assists: 2 })).map(e => e.type)).toContain("EXCEPTIONAL_ATTACK");
    expect(lowered.detect(player({ goals: 2 })).map(e => e.type)).toEqual(["MATCH_WIN"]);
    expect(engine.detect(player({ goals: 2 })).map(e => e.type)).toEqual(["MATCH_WIN"]);
    expect(engine.detect(player({ assists: 4 })).map(e => e.type)).toEqual(["MATCH_WIN", "EXCEPTIONAL_PLAYMAKING"]);
    expect(engine.detect(player({})).map(e => e.type)).toEqual(["MATCH_WIN"]);
  });

  it("never treats unknown interceptions, secondsPlayed or forfeits as achievements", () => {
    const events = engine.detect({ ...player({ interceptions: 99, secondsPlayed: 99999, redCards: 5 }), forfeitedByOpponent: true });
    expect(events.map(e => e.type)).toEqual(["MATCH_WIN"]);
  });

  it("does not post friendly matches by default", () => {
    const match: Match = {
      id: "friendly-1", completedAt: "2026-12-12T02:00:00Z", opponentName: "Friendly XI",
      clubScore: 2, opponentScore: 1, result: "win", competitionType: "friendly", completed: true,
      playerStats: [], raw: {}
    };
    expect(new EventEngine({ postFriendlyMatches: false, clubName: "Fr3sh FC" }).detect(match)).toEqual([]);
  });
});
