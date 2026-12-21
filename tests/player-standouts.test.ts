import { describe, expect, it } from "vitest";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import {
  aggregatePlayerStandouts,
  aggregateOverallPlayerPerformance,
  formatPlayerStandouts,
  type PlayerStandoutLeader
} from "../src/services/player-standouts.js";
import type { Match, PlayerMatchStats } from "../src/types/index.js";

function player(playerId: string, username: string, overrides: Partial<PlayerMatchStats> = {}): PlayerMatchStats {
  return {
    playerId, username, goals: 0, assists: 0, rating: 8, saves: 0, tackles: 0,
    cleanSheet: false, playerOfTheMatch: false, secondsPlayed: 5400, ...overrides
  };
}

function match(id: string, playerStats: PlayerMatchStats[]): Match {
  return {
    id, completedAt: "2026-12-10T18:00:00.000Z", opponentName: "Rivals", clubScore: 2, opponentScore: 1,
    result: "win", competitionType: "league", completed: true, playerStats, raw: {}
  };
}

function leader(leaders: PlayerStandoutLeader[], category: PlayerStandoutLeader["category"]) {
  return leaders.find(entry => entry.category === category);
}

describe("player standout aggregation", () => {
  const names = new Map([["p1", "Ace"], ["p2", "Bo"]]);
  const matches = [
    match("m1", [
      player("p1", "PrivateTag", { goals: 2, assists: 1, rating: 8, saves: 3, tackles: 4, cleanSheet: true, playerOfTheMatch: true }),
      player("p2", "AnotherTag", { goals: 1, assists: 2, rating: 9, saves: 2, tackles: 4 })
    ]),
    match("m2", [
      player("p1", "PrivateTag", { goals: 2, assists: 1, rating: 8, saves: 4, tackles: 1 }),
      player("p2", "AnotherTag", { goals: 3, assists: 1, rating: 7, tackles: 2, cleanSheet: true, playerOfTheMatch: true }),
      player("bench", "BenchTag", { goals: 99, secondsPlayed: 0 })
    ])
  ];

  it("uses stable player IDs, deduplicates matches, excludes zero-time rows and handles tied leaders", () => {
    const leaders = aggregatePlayerStandouts([...matches, matches[1]!], names, 2);
    expect(leader(leaders, "goals")).toMatchObject({ playerIds: ["p1", "p2"], names: ["Ace", "Bo"], value: 4 });
    expect(leader(leaders, "assists")).toMatchObject({ playerIds: ["p2"], value: 3 });
    expect(leader(leaders, "rating")).toMatchObject({ playerIds: ["p1", "p2"], value: 8 });
    expect(leader(leaders, "saves")).toMatchObject({ playerIds: ["p1"], value: 7 });
    expect(leader(leaders, "tackles")).toMatchObject({ playerIds: ["p2"], value: 6 });
    expect(leader(leaders, "cleanSheets")).toMatchObject({ playerIds: ["p1", "p2"], value: 1 });
    expect(leader(leaders, "playerOfTheMatch")).toMatchObject({ playerIds: ["p1", "p2"], value: 1 });
    expect(leaders.flatMap(entry => entry.names)).not.toContain("PrivateTag");
  });

  it("withholds incomplete categories and never promotes a named runner-up over an unresolved leader", () => {
    const incomplete = aggregatePlayerStandouts([
      match("m1", [player("p1", "PrivateTag", { goals: 2 }), player("p2", "AnotherTag", { goals: undefined })])
    ], names, 1);
    expect(leader(incomplete, "goals")).toBeUndefined();
    expect(leader(incomplete, "rating")).toBeDefined();

    const unresolvedLeader = aggregatePlayerStandouts([
      match("m1", [player("p1", "PrivateTag", { goals: 2 }), player("p2", "AnotherTag", { goals: 5 })])
    ], new Map([["p1", "Ace"]]), 1);
    expect(leader(unresolvedLeader, "goals")).toBeUndefined();
  });

  it("counts reported zero assists but suppresses the category when an assist is missing", () => {
    const known = [
      match("a", [player("p1", "PrivateTag", { assists: 2 }), player("p2", "AnotherTag", { assists: 0 })]),
      match("b", [player("p1", "PrivateTag", { assists: 0 }), player("p2", "AnotherTag", { assists: 1 })])
    ];
    expect(leader(aggregatePlayerStandouts(known, names, 2), "assists"))
      .toMatchObject({ names: ["Ace"], value: 2 });
    const missing = [known[0]!, match("b", [
      player("p1", "PrivateTag", { assists: undefined }), player("p2", "AnotherTag", { assists: 1 })
    ])];
    expect(leader(aggregatePlayerStandouts(missing, names, 2), "assists")).toBeUndefined();
  });

  it("requires the configured number of rated appearances and stays within weighted tweet length", () => {
    const notEnoughRatings = aggregatePlayerStandouts(matches, names, 3);
    expect(leader(notEnoughRatings, "rating")).toBeUndefined();
    const text = formatPlayerStandouts(aggregatePlayerStandouts(matches, names, 2), "SESSION", "December 10, 2026");
    expect(text.startsWith("SESSION STANDOUTS")).toBe(true);
    expect(text).toContain("\n⭐ Avg. rating: Ace & Bo (8.0)");
    expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
    expect(text).not.toContain("PrivateTag");
    expect(text).not.toContain("AnotherTag");
  });

  it("keeps one decimal for perfect ratings and drops lower-priority lines at the limit", () => {
    const leaders: PlayerStandoutLeader[] = [
      { category: "rating", playerIds: ["p1"], names: ["Ace"], value: 10 },
      { category: "saves", playerIds: ["p2"], names: ["X".repeat(250)], value: 4 },
      { category: "tackles", playerIds: ["p1"], names: ["Ace"], value: 1 }
    ];
    const text = formatPlayerStandouts(leaders, "WEEKLY", "December 14–20, 2026");
    expect(text).toContain("⭐ Avg. rating: Ace (10.0)");
    expect(text).not.toContain("Tackles");
    expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
  });

  it("aggregates passing and interceptions without averaging match percentages", () => {
    const passing = [
      match("m1", [
        player("p1", "PrivateTag", { passes: 80, passAttempts: 100, interceptions: 3, position: "midfielder" }),
        player("p2", "AnotherTag", { passes: 45, passAttempts: 50, interceptions: 5, position: "defender" })
      ]),
      match("m2", [
        player("p1", "PrivateTag", { passes: 20, passAttempts: 40, interceptions: 2, position: "midfielder" }),
        player("p2", "AnotherTag", { passes: 55, passAttempts: 60, interceptions: 1, position: "defender" })
      ])
    ];
    const leaders = aggregatePlayerStandouts(passing, names, 2, { minimumPassAttempts: 50 });
    expect(leader(leaders, "passes")).toMatchObject({ names: ["Ace", "Bo"], value: 100 });
    expect(leader(leaders, "passingAccuracy")).toMatchObject({ names: ["Bo"], value: 90.9 });
    expect(leader(leaders, "interceptions")).toBeUndefined();

    expect(aggregateOverallPlayerPerformance(passing, names, 2)).toEqual([]);
  });

  describe("position-aware overall performance", () => {
    const names = new Map([["p1", "Ace"], ["p2", "Bo"], ["p3", "Cy"], ["p4", "Dee"]]);
    const base = { rating: 8, passes: 40, passAttempts: 50, playerOfTheMatch: false };
    const forward = player("p1", "private", { ...base, matchPosition: "forward", goals: 1, assists: 1, shots: 2, tackles: 2 });
    const middle = player("p2", "private", { ...base, matchPosition: "midfielder", goals: 1, assists: 1, tackles: 4 });
    const defender = player("p3", "private", { ...base, matchPosition: "defender", tackles: 5, cleanSheet: true });
    const keeper = player("p4", "private", { ...base, matchPosition: "goalkeeper", saves: 8, cleanSheet: true });

    it("normalizes each position so well-rounded non-forwards remain competitive", () => {
      const ranking = aggregateOverallPlayerPerformance([match("one", [forward, middle, defender, keeper])], names, 1);
      expect(ranking).toHaveLength(4);
      expect(Math.max(...ranking.map(p => p.score)) - Math.min(...ranking.map(p => p.score))).toBeLessThan(12);
      expect(ranking.every(p => p.modelVersion === "fr3sh-player-v2")).toBe(true);
      expect(ranking.find(p => p.playerId === "p3")!.score).toBeGreaterThan(ranking.find(p => p.playerId === "p1")!.score);
    });

    it("scores each match in its actual role and exposes all played positions", () => {
      const asDefender = { ...defender, playerId: "p1" };
      const first = aggregateOverallPlayerPerformance([match("one", [forward])], names, 1)[0]!;
      const second = aggregateOverallPlayerPerformance([match("two", [asDefender])], names, 1)[0]!;
      const mixed = aggregateOverallPlayerPerformance([match("one", [forward]), match("two", [asDefender])], names, 1)[0]!;
      expect(mixed.components.position).toBe("defender, forward");
      expect(mixed.components.positionContribution).toBeCloseTo((first.components.positionContribution + second.components.positionContribution) / 2, 0);
    });

    it("withholds the award for missing required data or match positions without using profile positions", () => {
      expect(aggregateOverallPlayerPerformance([match("one", [forward, { ...middle, tackles: undefined }])], names, 1)).toEqual([]);
      expect(aggregateOverallPlayerPerformance([match("one", [{ ...forward, matchPosition: undefined, position: "forward" }])], names, 1)).toEqual([]);
      expect(aggregateOverallPlayerPerformance([match("one", [{ ...forward, rating: undefined }])], names, 1)).toEqual([]);
      expect(aggregateOverallPlayerPerformance([match("one", [forward])], names, 2)).toEqual([]);
    });

    it("does not award full accuracy credit to a one-attempt sample", () => {
      const tiny = { ...middle, passes: 1, passAttempts: 1 };
      const larger = { ...middle, passes: 8, passAttempts: 10 };
      const tinyScore = aggregateOverallPlayerPerformance([match("one", [tiny])], names, 1)[0]!;
      const largerScore = aggregateOverallPlayerPerformance([match("one", [larger])], names, 1)[0]!;
      expect(tinyScore.components.positionContribution).toBeLessThan(largerScore.components.positionContribution);
    });

    it("keeps the overall winner and category lines within one weighted post", () => {
      const matches = [match("one", [forward, middle, defender, keeper])];
      const ranking = aggregateOverallPlayerPerformance(matches, names, 1);
      const leaders = aggregatePlayerStandouts(matches, names, 1);
      const text = formatPlayerStandouts(leaders, "SESSION", "December 20, 2026", ranking);
      expect(text).toContain(`Man of the Session: ${ranking[0]!.name}`);
      expect(weightedTweetLength(text)).toBeLessThanOrEqual(280);
      expect(formatPlayerStandouts(leaders, "WEEKLY", "December 14–20, 2026", ranking)).toContain("Man of the Week");
    });
  });

  it("withholds incomplete or inconsistent passing and interception categories", () => {
    const invalid = aggregatePlayerStandouts([
      match("a", [
        player("p1", "PrivateTag", { passes: 9, passAttempts: 10, interceptions: 1 }),
        player("p2", "AnotherTag", { passes: undefined, passAttempts: 20, interceptions: undefined })
      ])
    ], names, 1, { minimumPassAttempts: 1 });
    expect(leader(invalid, "passes")).toBeUndefined();
    expect(leader(invalid, "passingAccuracy")).toBeUndefined();
    expect(leader(invalid, "interceptions")).toBeUndefined();

    const impossible = aggregatePlayerStandouts([
      match("b", [player("p1", "PrivateTag", { passes: 11, passAttempts: 10, interceptions: 0 })])
    ], names, 1, { minimumPassAttempts: 1 });
    expect(leader(impossible, "passingAccuracy")).toBeUndefined();
  });

  it("formats aggregated pass accuracy as a percentage", () => {
    const text = formatPlayerStandouts([
      { category: "passingAccuracy", playerIds: ["p1"], names: ["Ace"], value: 82.5 }
    ], "SESSION", "December 20, 2026");
    expect(text).toContain("Ace (82.5%)");
  });
});
