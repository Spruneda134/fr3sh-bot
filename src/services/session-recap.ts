import { defaultPerformanceConfig, type PerformanceConfig } from "../config/performance.js";
import { detectPlayerAchievements } from "../events/event-engine.js";
import type { GamingSession, Match } from "../types/index.js";
import type { DivisionObservation, PendingDivisionTransition } from "../database/repository.js";
import { normalizeDivision } from "../divisions/divisions.js";

const CURRENT_DIVISION_SOURCE = "currentSeasonLeaderboard/search";

export interface SessionEndingDivisionObservation {
  rawDivision: number;
  source: string;
  observedAt: string;
}

/** Requires final-poll evidence and withholds the badge while a related division move remains unresolved. */
export function sessionEndingDivisionObservation(
  matches: Match[],
  observations: DivisionObservation[],
  sessionBoundaryAt?: string,
  transitions: Array<Pick<PendingDivisionTransition, "state" | "detectedAt">> = []
): SessionEndingDivisionObservation | undefined {
  if (matches.length === 0 || !sessionBoundaryAt) return undefined;
  const timestamps = matches.map(match => Date.parse(match.completedAt));
  if (timestamps.some(timestamp => !Number.isFinite(timestamp))) return undefined;
  const boundary = Date.parse(sessionBoundaryAt);
  if (!Number.isFinite(boundary) || boundary < Math.max(...timestamps)) return undefined;
  const start = Math.min(...timestamps);
  const unresolvedDuringSession = transitions.some(transition => {
    if (transition.state === "verified") return false;
    const detectedAt = Date.parse(transition.detectedAt);
    if (!Number.isFinite(detectedAt)) return true;
    if (detectedAt > boundary) return false;
    return transition.state === "pending" || detectedAt >= start;
  });
  if (unresolvedDuringSession) return undefined;
  const ending = observations.filter(observation =>
    observation.source === CURRENT_DIVISION_SOURCE && Date.parse(observation.observedAt) === boundary
  );
  if (ending.length !== 1) return undefined;
  const latest = ending[0];
  if (!latest || !latest.valid || typeof latest.rawDivision !== "number" || !normalizeDivision(latest.rawDivision)) return undefined;
  return { rawDivision: latest.rawDivision, source: latest.source, observedAt: latest.observedAt };
}

export interface RecapLeader {
  usernames: string[];
  value: number;
}

export interface RecapSummary {
  matches: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  /** Present only when goals are reported for every appearance in the session; ties list every player. */
  topScorers?: RecapLeader;
  topAssisters?: RecapLeader;
  /** Average rating over rated appearances; only players with enough appearances, all of them rated. */
  bestAverageRating?: RecapLeader;
  exceptionalPerformances: Array<{ username: string; scoreline: string; achievements: string[] }>;
  /** Only when the snapshots reliably place the change inside the session. */
  promotions?: number;
  relegations?: number;
}

interface Tally {
  username: string;
  appearances: number;
  goals: number;
  goalsKnown: boolean;
  assists: number;
  assistsKnown: boolean;
  ratingSum: number;
  ratingCount: number;
}

function leader(entries: Array<{ username: string; value: number }>): RecapLeader | undefined {
  if (entries.length === 0) return undefined;
  const best = Math.max(...entries.map(e => e.value));
  if (!(best > 0)) return undefined;
  return { usernames: entries.filter(e => e.value === best).map(e => e.username).sort((a, b) => a.localeCompare(b)), value: best };
}

/** Deterministic, fully derived from stored matches; missing statistics are never treated as zero. */
export function summarizeSession(matches: Match[], config: PerformanceConfig = defaultPerformanceConfig): RecapSummary {
  const tallies = new Map<string, Tally>();
  const exceptional: RecapSummary["exceptionalPerformances"] = [];
  for (const match of matches) {
    for (const p of match.playerStats) {
      const t = tallies.get(p.playerId) ?? { username: p.username, appearances: 0, goals: 0, goalsKnown: true, assists: 0, assistsKnown: true, ratingSum: 0, ratingCount: 0 };
      t.appearances++;
      if (p.goals === undefined) t.goalsKnown = false; else t.goals += p.goals;
      if (p.assists === undefined) t.assistsKnown = false; else t.assists += p.assists;
      if (p.rating !== undefined) { t.ratingSum += p.rating; t.ratingCount++; }
      tallies.set(p.playerId, t);
      const achievements = detectPlayerAchievements(p, config);
      if (achievements.length > 0) exceptional.push({ username: p.username, scoreline: `${match.clubScore}–${match.opponentScore}`, achievements });
    }
  }
  const all = [...tallies.values()];
  const goalsComplete = all.length > 0 && all.every(t => t.goalsKnown);
  const assistsComplete = all.length > 0 && all.every(t => t.assistsKnown);
  const ratable = all.filter(t => t.appearances >= config.recap.minRatedAppearances && t.ratingCount === t.appearances);
  let bestAverageRating: RecapLeader | undefined;
  if (ratable.length > 0) {
    const averages = ratable.map(t => ({ username: t.username, value: Math.round((t.ratingSum / t.ratingCount) * 10) / 10 }));
    bestAverageRating = leader(averages);
  }
  return {
    matches: matches.length,
    wins: matches.filter(m => m.result === "win").length,
    draws: matches.filter(m => m.result === "draw").length,
    losses: matches.filter(m => m.result === "loss").length,
    goalsFor: matches.reduce((sum, m) => sum + m.clubScore, 0),
    goalsAgainst: matches.reduce((sum, m) => sum + m.opponentScore, 0),
    topScorers: goalsComplete ? leader(all.map(t => ({ username: t.username, value: t.goals }))) : undefined,
    topAssisters: assistsComplete ? leader(all.map(t => ({ username: t.username, value: t.assists }))) : undefined,
    bestAverageRating,
    exceptionalPerformances: exceptional.slice(0, config.recap.maxExceptionalPerformances)
  };
}

export interface SnapshotPoint {
  at: string;
  baseline: boolean;
  anomalies: unknown[];
  promotions?: number;
  relegations?: number;
}

const ATTRIBUTION_GRACE_MS = 10 * 60_000;

/**
 * A promotion/relegation is attributed to a session only when a trusted, non-baseline snapshot recorded inside
 * the session window (plus a short grace period) shows the counter increase against its predecessor. Snapshots are
 * stored only when something changed, so anything less direct is not attributed.
 */
export function attributeClubChanges(session: GamingSession, snapshotsNewestFirst: SnapshotPoint[]): { promotions?: number; relegations?: number } {
  const start = new Date(session.startAt).getTime();
  const end = new Date(session.endAt ?? session.startAt).getTime() + ATTRIBUTION_GRACE_MS;
  let promotions = 0;
  let relegations = 0;
  snapshotsNewestFirst.forEach((snap, index) => {
    const previous = snapshotsNewestFirst[index + 1];
    const at = new Date(snap.at).getTime();
    if (!previous || snap.baseline || snap.anomalies.length > 0 || previous.anomalies.length > 0 || at < start || at > end) return;
    if (snap.promotions !== undefined && previous.promotions !== undefined && snap.promotions > previous.promotions) promotions += snap.promotions - previous.promotions;
    if (snap.relegations !== undefined && previous.relegations !== undefined && snap.relegations > previous.relegations) relegations += snap.relegations - previous.relegations;
  });
  return { ...(promotions > 0 ? { promotions } : {}), ...(relegations > 0 ? { relegations } : {}) };
}
