import { afterEach, describe, expect, it, vi } from "vitest";
import { EaProvider, mapPlayerStats } from "../src/providers/ea.provider.js";
import { collectInspectReport, renderInspectReport } from "../src/diagnostics/inspect-club.js";

const options = { baseUrl: "https://proclubs.ea.com/api/fc", clubId: "55725", platform: "common-gen5" };

function matchPayload(id: string, goals: string, against: string) {
  return {
    matchId: id,
    timestamp: 1767297600,
    clubs: {
      "55725": { goals, goalsAgainst: against, result: "1" },
      "2001": { goals: against, goalsAgainst: goals, details: { name: "Opponent A" } }
    },
    players: {}
  };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("EaProvider club identity and stats", () => {
  it("verifies club identity via clubs/info", async () => {
    const fetchMock = vi.fn(async (...args: [URL]) => { void args; return json({ "55725": { name: "Fr3sh FC", clubId: 55725, regionId: 1000000, teamId: 100 } }); });
    vi.stubGlobal("fetch", fetchMock);
    const result = await new EaProvider(options).verifyClub("fr3sh fc");
    expect(result).toMatchObject({ verified: true, identity: { name: "Fr3sh FC", clubId: "55725", platform: "common-gen5" } });
    expect(fetchMock.mock.calls[0]![0].toString()).toContain("clubs/info?platform=common-gen5&clubIds=55725");
  });

  it("rejects a name mismatch and an empty clubs/info response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ "55725": { name: "Other FC", clubId: 55725 } })));
    expect((await new EaProvider(options).verifyClub("Fr3sh FC")).verified).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => json({})));
    const empty = await new EaProvider(options).verifyClub("Fr3sh FC");
    expect(empty.verified).toBe(false);
    expect(empty.reason).toContain("no club");
  });

  it("normalizes overallStats from a one-item list of numeric strings", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([{ clubId: "55725", gamesPlayed: "25", wins: "20", losses: "3", ties: "2", goals: "60", goalsAgainst: "25", wstreak: "3", skillRating: "", bestDivision: null }])));
    const club = await new EaProvider(options).getClub();
    expect(club).toMatchObject({ gamesPlayed: 25, wins: 20, draws: 2, losses: 3, goalsFor: 60, goalsAgainst: 25, winStreak: 3 });
    expect(club.skillRating).toBeUndefined();
    expect(club.highestDivision).toBeUndefined();
    expect(club.cleanSheets).toBeUndefined();
  });

  it("reads currentDivision only for the exact club ID", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([{ clubId: "1", currentDivision: "5" }, { clubId: "55725", currentDivision: "2" }])));
    expect(await new EaProvider(options).getCurrentDivision("Fr3sh FC")).toBe(2);
  });
});

describe("mapPlayerStats", () => {
  it("maps numeric strings and derives accuracy and interceptions", () => {
    const [player] = mapPlayerStats({
      "9001": {
        playername: "Player1", pos: "midfielder", rating: "7.40", goals: "2", assists: "1", shots: "4",
        passattempts: "20", passesmade: "15", tackleattempts: "5", tacklesmade: "3", saves: "0", goalsconceded: "1",
        cleansheetsany: "0", mom: "1", redcards: "0", secondsPlayed: "5400",
        match_event_aggregate_0: "0:2,6:3,215:21", match_event_aggregate_1: "6:2", match_event_aggregate_2: "", match_event_aggregate_3: ""
      }
    });
    expect(player).toEqual({
      playerId: "9001", username: "Player1", position: "midfielder", rating: 7.4, goals: 2, assists: 1, shots: 4,
      passAttempts: 20, passes: 15, passCompletionPercentage: 75, tackleAttempts: 5, tackles: 3, interceptions: 5,
      saves: 0, goalsConceded: 1, cleanSheet: false, playerOfTheMatch: true, redCards: 0, secondsPlayed: 5400
    });
  });

  it("leaves missing, empty and non-numeric values undefined instead of zero", () => {
    const [player] = mapPlayerStats({ "9002": { playername: "Player2", goals: "", assists: "n/a", passattempts: "0", passesmade: "0", nested: { goals: "9" } } });
    expect(player).toEqual({ playerId: "9002", username: "Player2", passAttempts: 0, passes: 0 });
    expect(player).not.toHaveProperty("goals");
    expect(player).not.toHaveProperty("interceptions");
    expect(player).not.toHaveProperty("passCompletionPercentage");
  });

  it("ignores malformed player containers and entries", () => {
    expect(mapPlayerStats(null)).toEqual([]);
    expect(mapPlayerStats([])).toEqual([]);
    expect(mapPlayerStats({ "1": "bad", "2": null })).toEqual([]);
  });

  it("only maps our club's players from a match response", async () => {
    const payload = [{
      ...matchPayload("1", "3", "1"),
      players: { "55725": { "9001": { playername: "Ours", goals: "3" } }, "2001": { "7": { playername: "Theirs", goals: "1" } } }
    }];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => json(url.searchParams.get("matchType") === "leagueMatch" ? payload : [])));
    const [match] = await new EaProvider(options).getRecentMatches();
    expect(match!.playerStats.map((p) => p.username)).toEqual(["Ours"]);
  });
});

describe("inspect report", () => {
  it("orders matches newest first, limits to five, and renders missing stats as a dash", async () => {
    const matches = Array.from({ length: 7 }, (_, i) => ({
      id: String(i), completedAt: `2026-12-0${i + 1}T10:00:00.000Z`, opponentName: `Opp${i}`, clubScore: 1, opponentScore: 0,
      result: "win" as const, competitionType: "league" as const, completed: true, raw: {},
      playerStats: i === 6 ? [{ playerId: "9", username: "Ours" }] : []
    }));
    const report = await collectInspectReport({
      verifyClub: async () => ({ verified: true, identity: { clubId: "55725", name: "Fr3sh FC", platform: "common-gen5" } }),
      getCurrentDivision: async () => undefined,
      getClub: async () => ({ clubId: "55725", name: "Fr3sh FC", wins: 20 }),
      getRecentMatches: async () => matches
    }, { clubId: "55725", platform: "common-gen5", clubName: "Fr3sh FC" });
    expect(report.matches!.map((m) => m.id)).toEqual(["6", "5", "4", "3", "2"]);
    const text = renderInspectReport(report);
    expect(text).toContain("VERIFIED");
    expect(text).toContain("Ours (9)");
    expect(text).not.toMatch(/Ours \(9\)\s+—\s+—\s+0/);
  });
});

describe("EaProvider request construction", () => {
  it("uses clubIds for clubs/* endpoints and clubId for members/*", () => {
    const provider = new EaProvider(options);
    const matches = provider.buildUrl("clubs/matches", { matchType: "leagueMatch", maxResultCount: "10" });
    expect(matches.toString()).toBe("https://proclubs.ea.com/api/fc/clubs/matches?platform=common-gen5&clubIds=55725&matchType=leagueMatch&maxResultCount=10");
    expect(provider.buildUrl("clubs/overallStats").searchParams.get("clubIds")).toBe("55725");
    const members = provider.buildUrl("members/stats");
    expect(members.searchParams.get("clubId")).toBe("55725");
    expect(members.searchParams.has("clubIds")).toBe(false);
  });

  it("requests each matchType with maxResultCount 10 and normalizes matches", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      urls.push(url.toString());
      const type = url.searchParams.get("matchType");
      const body = type === "leagueMatch" ? [matchPayload("1", "3", "1")] : type === "friendlyMatch" ? [matchPayload("2", "0", "0")] : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const matches = await new EaProvider(options).getRecentMatches();
    expect(urls.map((u) => new URL(u).searchParams.get("matchType"))).toEqual(["leagueMatch", "friendlyMatch", "playoffMatch"]);
    expect(urls.every((u) => new URL(u).searchParams.get("maxResultCount") === "10")).toBe(true);
    expect(matches.map((m) => [m.id, m.result, m.competitionType, m.opponentName])).toEqual([
      ["1", "win", "league", "Opponent A"],
      ["2", "draw", "friendly", "Opponent A"]
    ]);
  });

  it("reports sanitized URL, status and a bounded excerpt on HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad request ".repeat(100), { status: 400 })));
    const warn = vi.fn();
    const result = await new EaProvider({ ...options, logger: { warn } }).check();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("HTTP 400");
    expect(result.detail).toContain("clubIds=55725");
    expect(result.detail.length).toBeLessThan(500);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }), "EA request failed");
  });
});
