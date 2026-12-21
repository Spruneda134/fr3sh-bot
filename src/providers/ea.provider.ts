import type { ClubsProvider } from "./provider.interface.js";
import type { ClubSnapshot, CompetitionType, EaMemberStats, Match, PlayerMatchStats } from "../types/index.js";
import { normalizeDivision } from "../divisions/divisions.js";

interface EaProviderOptions {
  baseUrl: string;
  clubId: string;
  platform: string;
  clubName?: string;
  timeoutMs?: number;
  logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
  fetcher?: typeof fetch;
}

export const EA_MAX_RESULT_COUNT = 10;
export const EA_MATCH_TYPES = ["leagueMatch", "friendlyMatch", "playoffMatch"] as const;
export type EaMatchType = typeof EA_MATCH_TYPES[number];

// clubs/info, clubs/overallStats and clubs/matches take the plural `clubIds`; members/* take `clubId`.
const PLURAL_CLUB_PARAM_ENDPOINTS = new Set(["clubs/info", "clubs/overallStats", "clubs/matches"]);

export class EaHttpError extends Error {
  constructor(readonly status: number, readonly url: string, readonly excerpt: string) {
    super(`EA request failed: HTTP ${status} for ${url}${excerpt ? ` — ${excerpt}` : ""}`);
  }
}

const COMPETITION_BY_TYPE: Record<EaMatchType, CompetitionType> = {
  leagueMatch: "league",
  friendlyMatch: "friendly",
  playoffMatch: "playoff"
};

export function num(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function memberNumber(value: unknown, max?: number, integer = true): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = num(value);
  if (parsed === undefined || parsed < 0 || (max !== undefined && parsed > max) || (integer && !Number.isSafeInteger(parsed))) {
    throw new Error("EA members response contains an invalid statistic.");
  }
  return parsed;
}

export function mapMemberStats(payload: unknown): EaMemberStats[] {
  const members = record(payload)?.members;
  if (!Array.isArray(members)) throw new Error("EA members response has no members array.");
  const seen = new Set<string>();
  return members.map((value): EaMemberStats => {
    const member = record(value);
    const gamertag = str(member?.name);
    if (!member || !gamertag) throw new Error("EA members response contains a member without a name.");
    const key = gamertag.toLowerCase();
    if (seen.has(key)) throw new Error("EA members response contains ambiguous duplicate member names.");
    seen.add(key);
    return {
      gamertag,
      characterName: str(member.proName),
      appearances: memberNumber(member.gamesPlayed),
      goals: memberNumber(member.goals),
      assists: memberNumber(member.assists),
      averageRating: memberNumber(member.ratingAve, 10, false),
      playerOfTheMatch: memberNumber(member.manOfTheMatch),
      cleanSheetsDefender: memberNumber(member.cleanSheetsDef),
      cleanSheetsGoalkeeper: memberNumber(member.cleanSheetsGK),
      winRate: memberNumber(member.winRate, 100, false),
      shotSuccessRate: memberNumber(member.shotSuccessRate, 100, false),
      passesMade: memberNumber(member.passesMade),
      passSuccessRate: memberNumber(member.passSuccessRate, 100, false),
      tacklesMade: memberNumber(member.tacklesMade),
      tackleSuccessRate: memberNumber(member.tackleSuccessRate, 100, false),
      redCards: memberNumber(member.redCards),
      proPosition: memberNumber(member.proPos),
      favoritePosition: str(member.favoritePosition),
      proOverall: memberNumber(member.proOverall, 100),
      raw: member
    };
  });
}

// Community-derived (not EA-documented) event id for interceptions.
const INTERCEPTION_EVENT_ID = "6";

function eventCount(player: Record<string, unknown>, eventId: string): number | undefined {
  const buckets = [0, 1, 2, 3].map((i) => player[`match_event_aggregate_${i}`]).filter((v): v is string => typeof v === "string");
  // Without any aggregate bucket the count is unknown; an id absent from present buckets means 0.
  if (buckets.length === 0) return undefined;
  let total = 0;
  for (const bucket of buckets) {
    for (const pair of bucket.split(",")) {
      const [id, count] = pair.split(":");
      if (id?.trim() === eventId) total += num(count) ?? 0;
    }
  }
  return total;
}

export function mapPlayerStats(players: unknown): PlayerMatchStats[] {
  const entries = record(players);
  if (!entries) return [];
  const result: PlayerMatchStats[] = [];
  for (const [playerId, value] of Object.entries(entries)) {
    const p = record(value);
    if (!p) continue;
    const passAttempts = num(p.passattempts);
    const passes = num(p.passesmade);
    const cleanSheets = num(p.cleansheetsany);
    const mom = num(p.mom);
    const stats: PlayerMatchStats = {
      playerId,
      username: str(p.playername) ?? "(unknown)",
      position: str(p.pos),
      matchPosition: str(p.pos),
      goals: num(p.goals),
      assists: num(p.assists),
      rating: num(p.rating),
      shots: num(p.shots),
      passAttempts,
      passes,
      passCompletionPercentage: passes !== undefined && passAttempts !== undefined && passAttempts > 0
        ? Math.round((passes / passAttempts) * 1000) / 10
        : undefined,
      tackleAttempts: num(p.tackleattempts),
      tackles: num(p.tacklesmade),
      interceptions: eventCount(p, INTERCEPTION_EVENT_ID),
      saves: num(p.saves),
      goalsConceded: num(p.goalsconceded),
      cleanSheet: cleanSheets === undefined ? undefined : cleanSheets > 0,
      playerOfTheMatch: mom === undefined ? undefined : mom > 0,
      redCards: num(p.redcards),
      secondsPlayed: num(p.secondsPlayed)
    };
    for (const key of Object.keys(stats) as (keyof PlayerMatchStats)[]) {
      if (stats[key] === undefined) delete stats[key];
    }
    result.push(stats);
  }
  return result;
}

export interface ClubIdentity {
  clubId: string;
  name: string;
  platform: string;
  regionId?: number;
  teamId?: number;
}

export interface ClubVerification {
  verified: boolean;
  identity?: ClubIdentity;
  reason?: string;
}

export const CURRENT_DIVISION_ENDPOINT = "currentSeasonLeaderboard/search";

export interface DivisionObservation {
  source: string;
  observedAt: string;
  rawDivision?: number;
  valid: boolean;
}

export class EaProvider implements ClubsProvider {
  name = "ea";

  constructor(private readonly options: EaProviderOptions) {}

  async check() {
    if (!this.options.clubId || !this.options.platform) {
      return { ok: false, detail: "CLUB_ID and CLUB_PLATFORM are required for EA provider access." };
    }
    try {
      await this.getJson("clubs/matches", { matchType: "leagueMatch", maxResultCount: "1" });
      return { ok: true, detail: "EA endpoint responded successfully." };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : "EA endpoint check failed." };
    }
  }

  async getClub(): Promise<ClubSnapshot> {
    const payload = await this.getJson("clubs/overallStats");
    const data = (Array.isArray(payload) ? payload[0] : payload) as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") throw new Error("EA clubs/overallStats returned no club data.");
    return {
      clubId: this.options.clubId,
      name: this.options.clubName ?? "Fr3sh FC",
      gamesPlayed: num(data.gamesPlayed),
      leagueMatches: num(data.leagueAppearances),
      playoffMatches: num(data.gamesPlayedPlayoff),
      wins: num(data.wins),
      draws: num(data.ties),
      losses: num(data.losses),
      goalsFor: num(data.goals),
      goalsAgainst: num(data.goalsAgainst),
      highestDivision: num(data.bestDivision),
      winStreak: num(data.wstreak),
      unbeatenStreak: num(data.unbeatenstreak),
      skillRating: num(data.skillRating),
      promotions: num(data.promotions),
      relegations: num(data.relegations)
    };
  }

  async getMemberStats(): Promise<EaMemberStats[]> {
    return mapMemberStats(await this.getJson("members/stats"));
  }

  async getMemberCareerStats(): Promise<EaMemberStats[]> {
    return mapMemberStats(await this.getJson("members/career/stats"));
  }

  /** Read-only identity lookup via clubs/info; confirms the configured ID/platform belongs to the expected club. */
  async verifyClub(expectedName = this.options.clubName ?? "Fr3sh FC"): Promise<ClubVerification> {
    const payload = record(await this.getJson("clubs/info"));
    const entry = record(payload?.[this.options.clubId]);
    if (!entry) return { verified: false, reason: `clubs/info returned no club for ID ${this.options.clubId} on ${this.options.platform}.` };
    const name = str(entry.name);
    if (!name) return { verified: false, reason: "clubs/info returned a club without a name." };
    const identity: ClubIdentity = {
      clubId: String(entry.clubId ?? this.options.clubId),
      name,
      platform: this.options.platform,
      regionId: num(entry.regionId),
      teamId: num(entry.teamId)
    };
    if (identity.clubId !== this.options.clubId) return { verified: false, identity, reason: `clubs/info returned club ID ${identity.clubId}, expected ${this.options.clubId}.` };
    if (name.toLowerCase() !== expectedName.trim().toLowerCase()) return { verified: false, identity, reason: `Club name "${name}" does not match expected "${expectedName}".` };
    return { verified: true, identity };
  }

  async getDivisionObservation(clubName: string, source = CURRENT_DIVISION_ENDPOINT): Promise<DivisionObservation> {
    if (source !== CURRENT_DIVISION_ENDPOINT && source !== "allTimeLeaderboard/search") {
      throw new Error("Unsupported division leaderboard source.");
    }
    const payload = await this.getJson(source, { clubName });
    if (!Array.isArray(payload)) throw new Error(`EA ${source} did not return a leaderboard list.`);
    const matches = payload.map(record).filter((item) => item && String(item.clubId) === this.options.clubId);
    if (matches.length !== 1) throw new Error(`EA ${source} did not return exactly one matching club.`);
    const raw = matches[0]?.currentDivision;
    const rawDivision = typeof raw === "string" && !/^-?\d+(?:\.\d+)?$/.test(raw.trim()) ? undefined : num(raw);
    return { source, observedAt: new Date().toISOString(), rawDivision, valid: Boolean(normalizeDivision(rawDivision)) };
  }

  /** Current-season division for the exact club ID; unsupported values are unavailable. */
  async getCurrentDivision(clubName: string): Promise<number | undefined> {
    const observation = await this.getDivisionObservation(clubName);
    if (!observation.valid) {
      this.options.logger?.warn({ source: observation.source, rawDivision: observation.rawDivision }, "EA current division is unavailable or unsupported");
      return undefined;
    }
    return observation.rawDivision;
  }

  async getRecentMatches(): Promise<Match[]> {
    const matches = new Map<string, Match>();
    for (const matchType of EA_MATCH_TYPES) {
      const payload = await this.getJson("clubs/matches", { matchType, maxResultCount: String(EA_MAX_RESULT_COUNT) });
      if (!Array.isArray(payload)) throw new Error(`EA ${matchType} response is not a match list.`);
      for (const value of payload) {
        const match = this.normalize(value, COMPETITION_BY_TYPE[matchType]);
        if (!match) throw new Error(`EA ${matchType} response contains an invalid match.`);
        const existing = matches.get(match.id);
        if (existing && existing.competitionType !== match.competitionType) {
          throw new Error(`EA returned match ${match.id} for conflicting competition types.`);
        }
        if (existing && (existing.completedAt !== match.completedAt || existing.clubScore !== match.clubScore
          || existing.opponentScore !== match.opponentScore || existing.opponentId !== match.opponentId)) {
          throw new Error(`EA returned conflicting details for match ${match.id}.`);
        }
        matches.set(match.id, match);
      }
    }
    return [...matches.values()].sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  }

  buildUrl(endpoint: string, extra: Record<string, string> = {}): URL {
    const path = endpoint.replace(/^\//, "");
    const url = new URL(path, `${this.options.baseUrl.replace(/\/$/, "")}/`);
    url.searchParams.set("platform", this.options.platform);
    if (!path.endsWith("Leaderboard/search")) {
      url.searchParams.set(PLURAL_CLUB_PARAM_ENDPOINTS.has(path) ? "clubIds" : "clubId", this.options.clubId);
    }
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
    return url;
  }

  private async getJson(endpoint: string, extra: Record<string, string> = {}): Promise<unknown> {
    const url = this.buildUrl(endpoint, extra);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 10_000);
    try {
      const response = await (this.options.fetcher ?? fetch)(url, { signal: controller.signal, headers: { Accept: "application/json" } });
      if (!response.ok) {
        const safeUrl = new URL(url);
        safeUrl.username = "";
        safeUrl.password = "";
        this.options.logger?.warn({ url: safeUrl.toString(), status: response.status }, "EA request failed");
        throw new EaHttpError(response.status, safeUrl.toString(), "");
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  private normalize(value: unknown, competitionType: CompetitionType): Match | null {
    if (!value || typeof value !== "object") return null;
    const raw = value as Record<string, unknown>;
    const clubs = raw.clubs as Record<string, Record<string, unknown>> | undefined;
    const own = clubs?.[this.options.clubId];
    const opponentId = clubs ? Object.keys(clubs).find((id) => id !== this.options.clubId) : undefined;
    const opponent = opponentId ? clubs?.[opponentId] : undefined;
    const clubScore = num(own?.goals);
    const opponentScore = num(own?.goalsAgainst);
    const timestamp = num(raw.timestamp);
    if (!own || clubScore === undefined || opponentScore === undefined || timestamp === undefined || raw.matchId === undefined
      || !String(raw.matchId).trim() || !Number.isSafeInteger(clubScore) || clubScore < 0
      || !Number.isSafeInteger(opponentScore) || opponentScore < 0
      || !Number.isFinite(new Date(timestamp * 1000).getTime())) return null;
    const details = opponent?.details as Record<string, unknown> | undefined;
    const resultCode = String(own.result ?? "");
    // Friendlies zero out result codes, so the score decides. 10 = loss by DNF.
    const result = clubScore > opponentScore ? "win" : clubScore < opponentScore ? "loss" : "draw";
    return {
      id: String(raw.matchId),
      matchSource: "ea",
      completedAt: new Date(timestamp * 1000).toISOString(),
      completedAtVerified: false,
      opponentName: typeof details?.name === "string" ? details.name : "Unknown opponent",
      opponentId,
      clubScore,
      opponentScore,
      result,
      competitionType,
      completed: true,
      forfeitedByOpponent: resultCode === "16385" ? true : undefined,
      forfeitedByClub: resultCode === "10" ? true : undefined,
      playerStats: mapPlayerStats(record(raw.players)?.[this.options.clubId]),
      raw
    };
  }
}
