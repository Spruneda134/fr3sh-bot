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

export interface RecapSummary {
  matches: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  /** Only when the snapshots reliably place the change inside the session. */
  promotions?: number;
  relegations?: number;
}

/** Deterministic team-only totals derived from stored session matches. */
export function summarizeSession(matches: Match[]): RecapSummary {
  return {
    matches: matches.length,
    wins: matches.filter(m => m.result === "win").length,
    draws: matches.filter(m => m.result === "draw").length,
    losses: matches.filter(m => m.result === "loss").length,
    goalsFor: matches.reduce((sum, m) => sum + m.clubScore, 0),
    goalsAgainst: matches.reduce((sum, m) => sum + m.opponentScore, 0)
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
