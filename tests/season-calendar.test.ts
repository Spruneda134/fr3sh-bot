import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { calculateSeasonTotals, parseSeasonCalendar } from "../src/services/season-calendar.js";
import type { Match } from "../src/types/index.js";

const season = { id: "verified-1", start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" };
const now = new Date("2026-01-20T00:00:00Z");
function match(id: string, completedAt: string, overrides: Partial<Match> = {}): Match {
  return {
    id, completedAt, opponentName: "Opponent", clubScore: 2, opponentScore: 1, result: "win",
    competitionType: "league", completed: true, raw: null,
    playerStats: [{ playerId: "p1", username: "Player", goals: 2, assists: 1, rating: 8 }],
    ...overrides
  };
}

describe("verified season calendar", () => {
  it("rejects malformed, overlapping or duplicate seasons", () => {
    expect(() => parseSeasonCalendar("bad")).toThrow(/valid JSON/);
    expect(() => loadEnv({ SEASON_CALENDAR: JSON.stringify([{ ...season, end: season.start }]) })).toThrow();
    expect(() => parseSeasonCalendar(JSON.stringify([season, { ...season, id: "other" }]))).toThrow(/overlap/);
    expect(() => parseSeasonCalendar(JSON.stringify([season, { ...season, start: season.end, end: "2026-03-01T00:00:00Z" }]))).toThrow(/unique/);
  });

  it("counts only eligible matches within verified boundaries and does not invent missing player statistics", () => {
    const matches = [
      match("future", "2026-01-21T00:00:00Z"),
      match("friendly", "2026-01-15T00:00:00Z", { competitionType: "friendly" }),
      match("playoff", "2026-01-10T00:00:00Z", { competitionType: "playoff", playerStats: [{ playerId: "p1", username: "Player", goals: 1 }] }),
      match("start", "2026-01-01T00:00:00Z"),
      match("before", "2025-12-31T23:59:59Z")
    ];
    const result = calculateSeasonTotals(season, matches, { now, queryLimit: 10 });
    expect(result).toMatchObject({ complete: false, matches: 2, wins: 2, goalsFor: 4, goalsAgainst: 2 });
    expect(result.players).toEqual([{ playerId: "p1", appearances: 2, goals: 3 }]);
  });

  it("requires explicit gap-free coverage and an untruncated match query before reporting complete totals", () => {
    const matches = [match("a", "2026-01-10T00:00:00Z"), match("b", "2026-01-05T00:00:00Z")];
    const verified = { ...season, coverageVerifiedThrough: "2026-01-20T00:00:00Z" };
    expect(calculateSeasonTotals(verified, matches, { now, queryLimit: 2, reconciled: true }).complete).toBe(true);
    expect(calculateSeasonTotals(verified, matches, { now, queryLimit: 2 }).complete).toBe(false);
    expect(calculateSeasonTotals(verified, matches, { now, queryLimit: 1, reconciled: true }).complete).toBe(false);
    expect(calculateSeasonTotals({ ...verified, coverageVerifiedThrough: "2026-01-19T00:00:00Z" }, matches, { now, queryLimit: 2, reconciled: true }).complete).toBe(false);
    expect(calculateSeasonTotals(verified, matches, { now, queryLimit: 2, reconciled: true,
      gaps: [{ id: "gap", startAt: "2026-01-05T00:00:00Z", endAt: "2026-01-06T00:00:00Z", status: "confirmed" }] }).complete).toBe(false);
  });
});
