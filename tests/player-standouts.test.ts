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

    const ranking = aggregateOverallPlayerPerformance(passing, names, 2);
    expect(ranking).toHaveLength(2);
    expect(ranking[0]?.components.overall).toBeGreaterThan(0);
    expect(ranking[0]?.modelVersion).toBe("fr3sh-player-v1");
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
