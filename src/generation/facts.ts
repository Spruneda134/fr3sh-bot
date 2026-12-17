import { EventEngine, passingAccuracy } from "../events/event-engine.js";
import type { DetectedEvent, Match, PlayerMatchStats } from "../types/index.js";
import { achievementFacts, parseClaims, verifyClaimAgainstMatch, type AchievementFacts } from "./achievements.js";
import { summarizeSession, type RecapSummary } from "../services/session-recap.js";
import { divisionName } from "../divisions/divisions.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "../services/match-timestamp-policy.js";

export interface PlayerFacts {
  username: string;
  goals?: number;
  assists?: number;
  /** Only present when both goals and assists are known. */
  goalContributions?: number;
  rating?: number;
  saves?: number;
  cleanSheet?: boolean;
  /** Only present when the attempt count is known. */
  passing?: { attempts: number; accuracyPercent: number };
  /** Ready-to-use stat lines. Only known statistics appear. */
  statLines: string[];
  /** Totals over the last (up to) 5 competitive matches; a total is omitted unless known for every match. */
  last5?: { matches: number; goals?: number; assists?: number };
}

export interface ResultFacts {
  opponent: string;
  clubScore: number;
  opponentScore: number;
  result: "win" | "loss" | "draw";
  /** Goals by Fr3sh FC only. */
  clubGoals: number;
  opponentGoals: number;
  goalDifference: number;
  /** Goals by BOTH teams added together. Never describe this as goals scored by the club. */
  combinedGoals: number;
  competition: string;
  /** Number of 10.0 ratings, only when every player's rating is known. */
  perfectRatings?: number;
}

export interface RecentResultFacts {
  matchesAgo: number;
  opponent: string;
  scoreline: string;
  result: "win" | "loss" | "draw";
}

export interface CallbackFacts {
  bigWin: { scoreline: string; opponent: string; matchesAgo: number };
  /** Results of the matches played after that win, including the current match. */
  since: { matches: number; wins: number; draws: number; losses: number };
}

export interface FactSheet {
  /** False when the facts could not be tied to a verified match; the AI must not be used. */
  verified: boolean;
  unverifiedReason?: string;
  eventType: string;
  club: string;
  scoreline?: string;
  match?: ResultFacts;
  player?: PlayerFacts;
  /** Players who may be named in a result tweet, with their own verified stats. */
  topPerformers?: PlayerFacts[];
  /** Players getting their own tweet for this match. A result tweet must not repeat their statistics. */
  separatelyAnnounced?: string[];
  achievements?: string[];
  streak?: { type: "winning" | "losing" | "unbeaten"; length: number; /** Unbeaten run length when it differs from a winning streak. */ unbeaten?: number };
  form?: string;
  recentResults: RecentResultFacts[];
  callback?: CallbackFacts;
  /** True only when the same player earned a comparable achievement in the immediately previous match. */
  repeatPerformance?: boolean;
  /** Visible name of the club's current division, from a supported EA identifier only. */
  division?: string;
  /** Verified promotions, relegations, milestones and records. Absent unless the detector produced them. */
  achievement?: AchievementFacts;
  /** Verified session summary, derived from stored matches. */
  recap?: RecapSummary;
  /** Verified source data for context only; EA player totals do not have a verified historical scope. */
  historicalContext?: {
    eaPlayer?: { appearances?: number; goals?: number; assists?: number; scope: "unverified" };
    club?: { gamesPlayed?: number; wins?: number; goalsFor?: number };
    upcoming?: { metric: string; current: number; threshold: number };
    recentClubChanges?: { promotions?: number; relegations?: number };
    playerForm?: { matches: number; goals?: number; assists?: number; averageRating?: number };
  };
}

const DASH = "–";

/** Event types that describe the club as a whole and are not tied to a match. */
const CLUB_LEVEL_TYPES = new Set(["CLUB_PROMOTION", "CLUB_RELEGATION", "CLUB_BEST_DIVISION", "CLUB_MILESTONE"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function formatScoreline(club: string, clubScore: number, opponent: string, opponentScore: number): string {
  return `${club} ${clubScore}${DASH}${opponentScore} ${opponent}`;
}

export function playerFacts(stats: PlayerMatchStats, last5?: PlayerFacts["last5"], options: { includePassing?: boolean } = {}): PlayerFacts {
  const goalContributions = stats.goals !== undefined && stats.assists !== undefined ? stats.goals + stats.assists : undefined;
  const statLines: string[] = [];
  if (stats.goals !== undefined && stats.goals > 0) statLines.push(`⚽ ${stats.goals} ${stats.goals === 1 ? "goal" : "goals"}`);
  if (stats.assists !== undefined && stats.assists > 0) statLines.push(`🅰️ ${stats.assists} ${stats.assists === 1 ? "assist" : "assists"}`);
  if (stats.saves !== undefined && stats.saves > 0) statLines.push(`🧤 ${stats.saves} ${stats.saves === 1 ? "save" : "saves"}`);
  if (stats.rating !== undefined) statLines.push(`⭐ ${stats.rating.toFixed(1)} rating`);
  // Ordinary passing accuracy is noise; it is only supplied when it is part of the detected achievement.
  const passing = options.includePassing ? passingAccuracy(stats) : undefined;
  const passingFacts = passing ? { attempts: passing.attempts, accuracyPercent: Math.round(passing.accuracy) } : undefined;
  if (passingFacts) statLines.push(`🎯 ${passingFacts.accuracyPercent}% passing (${passingFacts.attempts} attempts)`);
  return {
    username: stats.username,
    goals: stats.goals,
    assists: stats.assists,
    goalContributions,
    rating: stats.rating,
    saves: stats.saves,
    cleanSheet: stats.cleanSheet,
    passing: passingFacts,
    statLines,
    last5
  };
}

function resultOf(match: Match): "win" | "loss" | "draw" {
  return match.result === "win" ? "win" : match.result === "loss" ? "loss" : "draw";
}

function last5Of(playerId: string, matches: Match[]): PlayerFacts["last5"] {
  const goals: number[] = [];
  const assists: number[] = [];
  let played = 0;
  for (const m of matches) {
    const p = m.playerStats.find(s => s.playerId === playerId);
    if (!p) continue;
    played++;
    if (p.goals !== undefined) goals.push(p.goals);
    if (p.assists !== undefined) assists.push(p.assists);
  }
  const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
  return {
    matches: played,
    goals: played > 0 && goals.length === played ? sum(goals) : undefined,
    assists: played > 0 && assists.length === played ? sum(assists) : undefined
  };
}

function streakCounts(history: Match[]): { wins: number; losses: number; unbeaten: number } {
  // history is newest first; a run counts only when an earlier match is known to have broken it.
  const count = (predicate: (m: Match) => boolean) => {
    let n = 0;
    while (n < history.length && predicate(history[n]!)) n++;
    return n < history.length ? n : 0;
  };
  return { wins: count(m => m.result === "win"), losses: count(m => m.result === "loss"), unbeaten: count(m => m.result !== "loss") };
}

function confirmedStreak(history: Match[]): FactSheet["streak"] {
  const { wins, losses, unbeaten } = streakCounts(history);
  if (wins >= 3) return { type: "winning", length: wins };
  if (losses >= 3) return { type: "losing", length: losses };
  if (unbeaten >= 5) return { type: "unbeaten", length: unbeaten };
  return undefined;
}

function callbackFor(current: Match, previous: Match[]): CallbackFacts | undefined {
  const index = previous.findIndex(m => m.result === "win" && m.clubScore - m.opponentScore >= 4);
  if (index < 0) return undefined;
  const big = previous[index]!;
  const after = [...previous.slice(0, index), current];
  const since = {
    matches: after.length,
    wins: after.filter(m => m.result === "win").length,
    draws: after.filter(m => m.result === "draw").length,
    losses: after.filter(m => m.result === "loss").length
  };
  return {
    bigWin: { scoreline: `${big.clubScore}${DASH}${big.opponentScore}`, opponent: big.opponentName, matchesAgo: index + 1 },
    since
  };
}

export interface FactInput {
  event: DetectedEvent;
  clubName: string;
  matches: Match[];
  currentDivision?: number;
  timestampPolicy?: MatchTimestampPolicy;
}

const unverified = (event: DetectedEvent, club: string, reason: string): FactSheet => ({
  verified: false, unverifiedReason: reason, eventType: event.type, club, recentResults: []
});

function recapDataMatches(event: DetectedEvent, recap: RecapSummary): boolean {
  const keys = ["matches", "wins", "draws", "losses", "goalsFor", "goalsAgainst"] as const;
  return keys.every(key => event.data[key] === recap[key]);
}

/**
 * Builds the only facts the AI may use. Everything is derived from the verified match records
 * available at or before the event's match; nothing from later matches is included.
 */
export function buildFactSheet(input: FactInput): FactSheet {
  const { event, clubName } = input;
  const claims = parseClaims(event.data);
  if (claims === null) return unverified(event, clubName, "the achievement claims are malformed");
  if (CLUB_LEVEL_TYPES.has(event.type)) {
    if (claims.length === 0) return unverified(event, clubName, "the club achievement has no verified claims");
    return { verified: true, eventType: event.type, club: clubName, recentResults: [], division: divisionName(input.currentDivision), achievement: achievementFacts(claims, clubName) };
  }
  if ((event.type === "PLAYER_MILESTONE" && !event.matchId) || event.type === "MILESTONE_WATCH") {
    if (claims.length === 0 || claims.some(claim => claim.scope !== "ea_reported" || claim.threshold === undefined
      || (claim.kind === "player_milestone" && (claim.previous === undefined || claim.previous >= claim.threshold || claim.value < claim.threshold))
      || (claim.kind === "milestone_watch" && claim.value >= claim.threshold))) {
      return unverified(event, clubName, "the EA milestone claims are incomplete or inconsistent");
    }
    return { verified: true, eventType: event.type, club: clubName, recentResults: [], achievement: achievementFacts(claims, clubName) };
  }
  if (event.type === "SESSION_RECAP" || event.type === "WEEKLY_RECAP") {
    const ids = Array.isArray(event.data.matchIds) ? event.data.matchIds.map(String) : [];
    const byId = new Map(input.matches.map(m => [m.id, m]));
    const sessionMatches = ids.map(id => byId.get(id));
    if (ids.length === 0 || new Set(ids).size !== ids.length || sessionMatches.some(m => m === undefined)) {
      return unverified(event, clubName, "the recap's matches are not all in the verified match history");
    }
    const matches = sessionMatches as Match[];
    if (matches.some(match => !match.completed || (event.type === "WEEKLY_RECAP" && match.competitionType === "friendly"))) {
      return unverified(event, clubName, "the recap includes an ineligible match");
    }
    if (event.type === "WEEKLY_RECAP") {
      const start = Date.parse(String(event.data.intervalStartAt ?? ""));
      const end = Date.parse(String(event.data.intervalEndAt ?? ""));
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end
        || matches.some(match => {
          const at = Date.parse(match.completedAt);
          return completionTimestampEvidence(match, input.timestampPolicy ?? { eaSemantics: "unverified", legacySource: "unknown" }) === "unverified"
            || !Number.isFinite(at) || at < start || at >= end;
        })) {
        return unverified(event, clubName, "weekly match completion times or interval bounds are not verified");
      }
    } else {
      const times = matches.map(match => Date.parse(match.completedAt));
      const expectedStart = Math.min(...times);
      const expectedEnd = Math.max(...times);
      if (times.some(time => !Number.isFinite(time))
        || Date.parse(String(event.data.sessionStartAt ?? "")) !== expectedStart
        || Date.parse(String(event.data.sessionEndAt ?? "")) !== expectedEnd) {
        return unverified(event, clubName, "session dates do not match the first and last archived matches");
      }
    }
    const recap = summarizeSession(matches);
    if (!recapDataMatches(event, recap)) return unverified(event, clubName, "the recap totals do not match its stored matches");
    const attributed = isRecord(event.data.clubChanges) ? event.data.clubChanges : {};
    if (typeof attributed.promotions === "number") recap.promotions = attributed.promotions;
    if (typeof attributed.relegations === "number") recap.relegations = attributed.relegations;
    return { verified: true, eventType: event.type, club: clubName, recentResults: [], recap };
  }
  const competitive = input.matches
    .filter(m => m.completed && m.competitionType !== "friendly")
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  const current = event.matchId ? input.matches.find(m => m.id === event.matchId) : undefined;
  if (!current) return unverified(event, clubName, "the event's match is not in the verified match history");
  if (event.data.clubScore !== undefined && (Number(event.data.clubScore) !== current.clubScore || Number(event.data.opponentScore) !== current.opponentScore)) {
    return unverified(event, clubName, "event score does not match the stored match");
  }
  for (const claim of claims) {
    const problem = verifyClaimAgainstMatch(claim, current);
    if (problem) return unverified(event, clubName, problem);
  }

  const history = competitive.filter(m => m.completedAt <= current.completedAt);
  const recent = history.slice(0, 5);
  const previous = history.filter(m => m.id !== current.id).slice(0, 5);
  const isPlayerEvent = event.data.playerId !== undefined;

  const sheet: FactSheet = {
    verified: true,
    eventType: event.type,
    club: clubName,
    scoreline: formatScoreline(clubName, current.clubScore, current.opponentName, current.opponentScore),
    match: {
      opponent: current.opponentName,
      clubScore: current.clubScore,
      opponentScore: current.opponentScore,
      result: resultOf(current),
      goalDifference: Math.abs(current.clubScore - current.opponentScore),
      clubGoals: current.clubScore,
      opponentGoals: current.opponentScore,
      combinedGoals: current.clubScore + current.opponentScore,
      competition: current.competitionType
    },
    achievements: Array.isArray(event.data.achievements) ? event.data.achievements.map(String) : undefined,
    form: recent.length > 0 ? recent.map(m => (m.result === "win" ? "W" : m.result === "loss" ? "L" : "D")).join(" ") : undefined,
    recentResults: previous.map((m, i) => ({
      matchesAgo: i + 1,
      opponent: m.opponentName,
      scoreline: `${m.clubScore}${DASH}${m.opponentScore}`,
      result: resultOf(m)
    })),
    division: divisionName(input.currentDivision),
    achievement: achievementFacts(claims, clubName)
  };

  const ratings = current.playerStats.map(p => p.rating);
  if (ratings.length > 0 && ratings.every(r => r !== undefined)) {
    const perfect = ratings.filter(r => r === 10).length;
    if (perfect > 0) sheet.match!.perfectRatings = perfect;
  }

  if (isPlayerEvent) {
    const stats = current.playerStats.find(p => p.playerId === String(event.data.playerId));
    if (!stats) return unverified(event, clubName, "the featured player is not in the stored match");
    if (event.type === "PLAYER_DEBUT") {
      if (current.competitionType === "friendly" || !current.completed || event.data.username !== stats.username
        || !["confirmed", "first_recorded"].includes(String(event.data.debutKind))
        || (["goals", "assists", "rating", "saves", "cleanSheet"] as const).some(key => event.data[key] !== stats[key])) {
        return unverified(event, clubName, "the appearance or its player statistics are not verified");
      }
      if (event.data.passing !== undefined) {
        const passing = event.data.passing;
        const verified = passingAccuracy(stats);
        if (!passing || typeof passing !== "object" || !verified
          || !("accuracyPercent" in passing) || !("attempts" in passing)
          || passing.accuracyPercent !== Math.round(verified.accuracy) || passing.attempts !== verified.attempts) {
          return unverified(event, clubName, "the appearance's passing statistics are not verified");
        }
      }
    }
    sheet.player = playerFacts(stats, last5Of(stats.playerId, recent), { includePassing: Boolean(sheet.achievements?.includes("EXCEPTIONAL_PASSING")) });
    const engine = new EventEngine({ postFriendlyMatches: false, clubName });
    const before = previous[0];
    if (before && sheet.achievements) {
      sheet.repeatPerformance = engine.detect(before).some(e =>
        String(e.data.playerId ?? "") === stats.playerId && Array.isArray(e.data.achievements) && e.data.achievements.some(a => sheet.achievements!.includes(String(a)))
      );
    }
  } else if (event.type.startsWith("MATCH_")) {
    // Players with their own announcement are left out so the result tweet does not repeat their stats.
    const announced = Array.isArray(event.data.announcedPlayerIds) ? new Set(event.data.announcedPlayerIds.map(String)) : new Set<string>();
    sheet.topPerformers = [...current.playerStats]
      .filter(p => !announced.has(p.playerId))
      .filter(p => (p.goals ?? 0) + (p.assists ?? 0) >= 3 || (p.rating ?? 0) >= 9.5)
      .sort((a, b) => ((b.goals ?? 0) + (b.assists ?? 0)) - ((a.goals ?? 0) + (a.assists ?? 0)) || a.username.localeCompare(b.username))
      .slice(0, 3)
      .map(p => playerFacts(p));
    if (announced.size > 0) {
      sheet.separatelyAnnounced = current.playerStats.filter(p => announced.has(p.playerId)).map(p => p.username);
    }
    const callback = callbackFor(current, previous);
    if (callback) sheet.callback = callback;
    const streak = confirmedStreak(history);
    if (streak) sheet.streak = streak;
  } else if (event.data.wins !== undefined || event.data.losses !== undefined || event.data.unbeaten !== undefined) {
    const counts = streakCounts(history);
    const mismatch = () => unverified(event, clubName, "the streak is not confirmed by a breaking match in the known history");
    if (event.data.wins !== undefined) {
      if (counts.wins !== Number(event.data.wins) || counts.wins < 3) return mismatch();
      if (event.data.unbeaten !== undefined && counts.unbeaten !== Number(event.data.unbeaten)) return mismatch();
      sheet.streak = { type: "winning", length: counts.wins, ...(event.data.unbeaten !== undefined ? { unbeaten: counts.unbeaten } : {}) };
    } else if (event.data.losses !== undefined) {
      if (counts.losses !== Number(event.data.losses) || counts.losses < 3) return mismatch();
      sheet.streak = { type: "losing", length: counts.losses };
    } else {
      if (counts.unbeaten !== Number(event.data.unbeaten) || counts.unbeaten < 5) return mismatch();
      sheet.streak = { type: "unbeaten", length: counts.unbeaten };
    }
  }
  return sheet;
}

/** Every numeric value the AI may state, keyed to the subject it belongs to. */
export interface AllowedNumbers {
  /** Match-level numbers (scores, margins, streaks, callbacks, division). */
  shared: Set<string>;
  /** Per-player numbers keyed by lowercase username. */
  players: Map<string, Set<string>>;
}

const norm = (n: number | undefined): string[] => (n === undefined || !Number.isFinite(n) ? [] : [String(Number(n.toFixed(2)))]);

function playerNumbers(p: PlayerFacts): Set<string> {
  return new Set([
    ...norm(p.goals), ...norm(p.assists), ...norm(p.goalContributions), ...norm(p.rating), ...norm(p.saves),
    ...norm(p.last5?.matches), ...norm(p.last5?.goals), ...norm(p.last5?.assists), ...norm(p.passing?.attempts), ...norm(p.passing?.accuracyPercent)
  ]);
}

export function allowedNumbers(facts: FactSheet): AllowedNumbers {
  const shared = new Set<string>();
  const add = (...values: Array<number | undefined>) => values.forEach(v => norm(v).forEach(n => shared.add(n)));
  if (facts.match) add(facts.match.clubScore, facts.match.opponentScore, facts.match.goalDifference, facts.match.combinedGoals, facts.match.perfectRatings);
  add(facts.streak?.length, facts.streak?.unbeaten, Number(/\d+/.exec(facts.division ?? "")?.[0]) || undefined);
  if (facts.achievement) add(...facts.achievement.numbers);
  if (facts.recap) {
    const r = facts.recap;
    add(r.matches, r.wins, r.draws, r.losses, r.goalsFor, r.goalsAgainst, r.promotions, r.relegations);
  }
  if (facts.match?.perfectRatings) add(10);
  for (const r of facts.recentResults) for (const n of r.scoreline.match(/\d+/g) ?? []) shared.add(String(Number(n)));
  if (facts.callback) {
    for (const n of facts.callback.bigWin.scoreline.match(/\d+/g) ?? []) shared.add(String(Number(n)));
    add(facts.callback.bigWin.matchesAgo, facts.callback.since.matches, facts.callback.since.wins, facts.callback.since.draws, facts.callback.since.losses);
  }
  const players = new Map<string, Set<string>>();
  if (facts.player) players.set(facts.player.username.toLowerCase(), playerNumbers(facts.player));
  for (const p of facts.topPerformers ?? []) players.set(p.username.toLowerCase(), playerNumbers(p));
  for (const [name, numbers] of Object.entries(facts.achievement?.playerNumbers ?? {})) {
    const pool = players.get(name) ?? new Set<string>();
    for (const n of numbers) norm(n).forEach(v => pool.add(v));
    players.set(name, pool);
  }
  return { shared, players };
}

/** Names whose digits are part of an identity (opponents, gamertags), not a statistic. */
export function knownNames(facts: FactSheet): string[] {
  return [
    facts.club,
    facts.match?.opponent,
    facts.player?.username,
    ...(facts.topPerformers ?? []).map(p => p.username),
    ...facts.recentResults.map(r => r.opponent),
    facts.callback?.bigWin.opponent,
    ...Object.keys(facts.achievement?.playerNumbers ?? {})
  ].filter((n): n is string => Boolean(n)).sort((a, b) => b.length - a.length);
}
