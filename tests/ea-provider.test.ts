import { afterEach, describe, expect, it, vi } from "vitest";
import { EaProvider, mapMemberStats, mapPlayerStats } from "../src/providers/ea.provider.js";
import { collectInspectReport, renderInspectReport } from "../src/diagnostics/inspect-club.js";
import { divisionName } from "../src/divisions/divisions.js";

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

describe("EA member statistics", () => {
  it("retrieves the two endpoints independently and retains character names and reported statistics", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      calls.push(url.toString());
      const extended = url.pathname.endsWith("/members/stats");
      return json({ members: [{
        name: "Player1", gamesPlayed: "100", goals: "20", assists: "9", ratingAve: "7.5",
        manOfTheMatch: "4", proPos: "25", favoritePosition: "forward",
        ...(extended ? { proName: "Ace", cleanSheetsDef: "2", cleanSheetsGK: "0", passesMade: "50", passSuccessRate: "75", tacklesMade: "4", tackleSuccessRate: "20", winRate: "40", shotSuccessRate: "30", redCards: "1", proOverall: "84" } : {})
      }] });
    }));
    const provider = new EaProvider(options);
    expect(await provider.getMemberStats()).toEqual([expect.objectContaining({
      gamertag: "Player1", characterName: "Ace", appearances: 100, goals: 20, assists: 9, averageRating: 7.5,
      playerOfTheMatch: 4, cleanSheetsDefender: 2, cleanSheetsGoalkeeper: 0, passesMade: 50,
      passSuccessRate: 75, tacklesMade: 4, tackleSuccessRate: 20, winRate: 40, favoritePosition: "forward"
    })]);
    expect(await provider.getMemberCareerStats()).toEqual([expect.objectContaining({ gamertag: "Player1", appearances: 100, characterName: undefined })]);
    expect(calls.map(url => new URL(url).pathname)).toEqual(["/api/fc/members/stats", "/api/fc/members/career/stats"]);
    expect(calls.every(url => new URL(url).searchParams.get("clubId") === "55725")).toBe(true);
  });

  it("does not turn blank names or missing statistics into values and rejects ambiguous or invalid responses", () => {
    expect(mapMemberStats({ members: [{ name: "Player", proName: "", goals: "" }] })[0]).toMatchObject({
      gamertag: "Player", characterName: undefined, goals: undefined
    });

    expect(() => mapMemberStats({ members: [{ name: "Player" }, { name: "player" }] })).toThrow(/duplicate/);
    expect(() => mapMemberStats({ members: [{ name: "Player", goals: "-1" }] })).toThrow(/invalid statistic/);
    expect(() => mapMemberStats({})).toThrow(/members array/);
  });
  it("retains additional EA fields without assigning them a season or other unverified scope", () => {
    const raw = { name: "Player", prevGoals: "12", proAttributes: { pace: "80" } };
    expect(mapMemberStats({ members: [raw] })[0]?.raw).toEqual(raw);
  });
});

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
    const fetchMock = vi.fn(async (url: URL) => {
      expect(url.pathname).toContain("currentSeasonLeaderboard/search");
      return json([{ clubId: "1", currentDivision: "5" }, { clubId: "55725", currentDivision: "3" }]);
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(divisionName(await new EaProvider(options).getCurrentDivision("Fr3sh FC"))).toBe("Division 2");
    expect(fetchMock.mock.calls[0]![0].toString()).toContain("currentSeasonLeaderboard/search");
  });

  it("rejects ambiguous or malformed leaderboard matches and unsupported values", async () => {
    const provider = new EaProvider(options);
    for (const payload of [null, {}, [], [{ clubId: "1", currentDivision: "3" }], [{ clubId: "55725" }, { clubId: "55725" }]]) {
      vi.stubGlobal("fetch", vi.fn(async () => json(payload)));
      await expect(provider.getCurrentDivision("Fr3sh FC")).rejects.toThrow();
    }
    for (const value of ["7", "0", "-1", "3.5", "", null, "bad", "0x3", "3e0"]) {
      vi.stubGlobal("fetch", vi.fn(async () => json([{ clubId: "55725", currentDivision: value }])));
      expect(await provider.getCurrentDivision("Fr3sh FC")).toBeUndefined();
    }
  });

  it("keeps all-time comparison separate from current-season division and lifetime counters", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      if (url.pathname.endsWith("clubs/overallStats")) return json([{ clubId: "55725", promotions: "26", relegations: "19" }]);
      return json([{ clubId: "55725", currentDivision: url.pathname.includes("allTime") ? "7" : "3" }]);
    }));
    const provider = new EaProvider(options);
    expect(await provider.getCurrentDivision("Fr3sh FC")).toBe(3);
    expect(await provider.getDivisionObservation("Fr3sh FC", "allTimeLeaderboard/search")).toMatchObject({ rawDivision: 7, valid: false });
    expect(await provider.getClub()).toMatchObject({ promotions: 26, relegations: 19 });
  });

  it("reports an HTTP rejection without trying another source", async () => {
    const fetchMock = vi.fn(async (_url: URL) => {
      void _url;
      return new Response("Forbidden", { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(new EaProvider(options).getCurrentDivision("Fr3sh FC")).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
      playerId: "9001", username: "Player1", position: "midfielder", matchPosition: "midfielder", rating: 7.4, goals: 2, assists: 1, shots: 4,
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
  it("reports the observed source and disagreement without using the all-time value", async () => {
    const provider = new EaProvider(options);
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      if (url.pathname.endsWith("clubs/info")) return json({ "55725": { clubId: 55725, name: "Fr3sh FC" } });
      if (url.pathname.endsWith("clubs/overallStats")) return json([{ clubId: "55725" }]);
      if (url.pathname.endsWith("clubs/matches")) return json([]);
      return json([{ clubId: "55725", currentDivision: url.pathname.includes("allTime") ? "7" : "3" }]);
    }));
    const report = await collectInspectReport(provider, { clubId: "55725", platform: "common-gen5", clubName: "Fr3sh FC" });
    const text = renderInspectReport(report);
    expect(text).toContain("Division 2 (raw EA 3)");
    expect(text).toContain("currentSeasonLeaderboard/search");
    expect(text).toContain("current-season raw 3, all-time raw 7");
    expect(report.currentDivision).toBe(3);
  });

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

  it("rejects a match returned under conflicting competition types", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      const type = url.searchParams.get("matchType");
      return json(type === "leagueMatch" || type === "playoffMatch" ? [matchPayload("same", "2", "1")] : []);
    }));
    await expect(new EaProvider(options).getRecentMatches()).rejects.toThrow(/conflicting competition/);
  });

  it("deduplicates identical match IDs but rejects conflicting scores and invalid scores", async () => {
    let rows = [matchPayload("same", "5", "3"), matchPayload("same", "5", "3")];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => json(url.searchParams.get("matchType") === "leagueMatch" ? rows : [])));
    const provider = new EaProvider(options);
    expect(await provider.getRecentMatches()).toHaveLength(1);
    rows = [matchPayload("same", "5", "3"), matchPayload("same", "4", "3")];
    await expect(provider.getRecentMatches()).rejects.toThrow(/conflicting details/);
    rows = [matchPayload("bad", "-1", "3")];
    await expect(provider.getRecentMatches()).rejects.toThrow(/invalid match/);
  });

  it("fails the poll rather than treating malformed match data as complete history", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unavailable" })));
    await expect(new EaProvider(options).getRecentMatches()).rejects.toThrow(/not a match list/);
    vi.stubGlobal("fetch", vi.fn(async () => json([{ matchId: "broken" }])));
    await expect(new EaProvider(options).getRecentMatches()).rejects.toThrow(/invalid match/);
  });

  it("reports HTTP errors without logging credentials or response bodies", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("authorization: Bearer private-token", { status: 400 })));
    const warn = vi.fn();
    const result = await new EaProvider({ ...options, baseUrl: "https://user:password@proclubs.ea.com/api/fc", logger: { warn } }).check();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("HTTP 400");
    expect(result.detail).toContain("clubIds=55725");
    expect(result.detail.length).toBeLessThan(500);
    expect(result.detail).not.toMatch(/password|private-token/);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ status: 400 }), "EA request failed");
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/password|private-token/);
  });
});
