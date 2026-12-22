import type { CoverageGap, EaPlayerIdentity, SyncDiscrepancy, SyncState } from "../database/repository.js";
import type { ClubSnapshot, Match } from "../types/index.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "./match-timestamp-policy.js";
import { intervalsOverlapHalfOpen } from "./weekly-calendar.js";

const CONFIRMATION_DELAY_MS = 15 * 60_000;
const clubMetrics = ["gamesPlayed", "wins", "draws", "losses", "goalsFor", "goalsAgainst"] as const;
type ClubMetric = typeof clubMetrics[number];

const valid = (value: number | undefined): value is number => value !== undefined && Number.isSafeInteger(value) && value >= 0;

export function possibleGap(input: {
  state: SyncState; activationAt: string; now: string; retrieved: Match[]; previouslyArchived: Match[];
}): CoverageGap | undefined {
  const prior = new Set(input.previouslyArchived.map(match => match.id));
  const startAt = input.state.lastMatchAt ?? input.activationAt;
  const ends: string[] = [];
  for (const competition of ["league", "playoff"] as const) {
    const matches = input.retrieved.filter(match => match.completed && match.competitionType === competition);
    if (matches.length < 10 || matches.some(match => prior.has(match.id))) continue;
    const endAt = matches.map(match => match.completedAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    if (endAt && Date.parse(endAt) > Date.parse(startAt)) ends.push(endAt);
  }
  const endAt = ends.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  if (!endAt || input.state.gaps.some(gap => Date.parse(gap.startAt) < Date.parse(endAt)
    && Date.parse(gap.endAt) > Date.parse(startAt))) return undefined;
  return { id: `gap:archive:${startAt}`, startAt, endAt, status: "pending", evidence: "window" };
}

export function comparableClubDeltas(anchor: ClubSnapshot, latest: ClubSnapshot, matches: Match[]): {
  discrepancies: SyncDiscrepancy[]; deficit?: number; consistent: boolean; reset: boolean;
} {
  const eligible = matches.filter(match => match.completed && match.competitionType !== "friendly");
  const local: Record<ClubMetric, number> = {
    gamesPlayed: eligible.length,
    wins: eligible.filter(match => match.result === "win").length,
    draws: eligible.filter(match => match.result === "draw").length,
    losses: eligible.filter(match => match.result === "loss").length,
    goalsFor: eligible.reduce((sum, match) => sum + match.clubScore, 0),
    goalsAgainst: eligible.reduce((sum, match) => sum + match.opponentScore, 0)
  };
  const deltas: Partial<Record<ClubMetric, number>> = {};
  const discrepancies: SyncDiscrepancy[] = [];
  let reset = false;
  for (const metric of clubMetrics) {
    const before = anchor[metric];
    const after = latest[metric];
    if (!valid(before) || !valid(after)) continue;
    const eaDelta = after - before;
    deltas[metric] = eaDelta;
    if (eaDelta < 0) reset = true;
    if (eaDelta !== local[metric]) discrepancies.push({ scope: "club", subject: "club", metric, eaDelta, archivedDelta: local[metric] });
  }
  const competitionValues = [anchor.leagueMatches, anchor.playoffMatches, latest.leagueMatches, latest.playoffMatches];
  let competitionConsistent = competitionValues.every(value => value === undefined);
  if (valid(anchor.leagueMatches) && valid(anchor.playoffMatches) && valid(anchor.gamesPlayed)
    && valid(latest.leagueMatches) && valid(latest.playoffMatches) && valid(latest.gamesPlayed)
    && anchor.leagueMatches + anchor.playoffMatches === anchor.gamesPlayed
    && latest.leagueMatches + latest.playoffMatches === latest.gamesPlayed) {
    competitionConsistent = true;
    for (const [metric, competition] of [["leagueMatches", "league"], ["playoffMatches", "playoff"]] as const) {
      const eaDelta = latest[metric]! - anchor[metric]!;
      const archivedDelta = eligible.filter(match => match.competitionType === competition).length;
      if (eaDelta < 0) reset = true;
      if (eaDelta < archivedDelta) competitionConsistent = false;
      if (eaDelta !== archivedDelta) discrepancies.push({ scope: "club", subject: "club", metric, eaDelta, archivedDelta });
    }
  }
  const { gamesPlayed, wins, draws, losses } = deltas;
  const consistent = gamesPlayed !== undefined && wins !== undefined && draws !== undefined && losses !== undefined
    && gamesPlayed >= 0 && wins >= 0 && draws >= 0 && losses >= 0 && gamesPlayed === wins + draws + losses
    && clubMetrics.every(metric => deltas[metric] !== undefined && deltas[metric]! >= local[metric])
    && competitionConsistent;
  return { discrepancies, deficit: gamesPlayed === undefined ? undefined : gamesPlayed - local.gamesPlayed, consistent, reset };
}

export function comparablePlayerDeltas(
  before: EaPlayerIdentity[], after: EaPlayerIdentity[], matches: Match[]
): SyncDiscrepancy[] {
  const old = new Map(before.filter(identity => identity.active).map(identity => [identity.playerId, identity]));
  const result: SyncDiscrepancy[] = [];
  for (const identity of after) {
    const previous = old.get(identity.playerId);
    if (!identity.active || !previous || previous.gamertag !== identity.gamertag) continue;
    const appearances = matches.filter(match => match.completed && match.competitionType !== "friendly")
      .flatMap(match => match.playerStats.filter(player => player.playerId === identity.playerId));
    for (const metric of ["appearances", "goals", "assists"] as const) {
      const start = previous.trusted[metric];
      const end = identity.trusted[metric];
      if (!valid(start) || !valid(end)) continue;
      const values = metric === "appearances" ? appearances.map(() => 1) : appearances.map(player => player[metric]);
      if (values.some(value => value === undefined)) continue;
      const archivedDelta = values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
      if (end - start !== archivedDelta) result.push({ scope: "player", subject: identity.playerId, metric, eaDelta: end - start, archivedDelta });
    }
  }
  return result;
}

export function isHistoricalCoverageCandidate(state: SyncState, before: string): boolean {
  const candidate = state.candidate;
  const boundary = Date.parse(before);
  if (!candidate || !Number.isFinite(boundary) || !Number.isSafeInteger(candidate.deficit) || candidate.deficit <= 0) return false;
  return state.gaps.some(gap => gap.startAt === candidate.startAt && Date.parse(gap.endAt) <= boundary)
    && state.discrepancies.some(item => item.scope === "club" && item.metric === "gamesPlayed"
      && item.eaDelta - item.archivedDelta === candidate.deficit);
}

export function safeHistoricalDiscrepancy(item: SyncDiscrepancy): boolean {
  const metrics = item.scope === "club"
    ? ["gamesPlayed", "wins", "draws", "losses", "goalsFor", "goalsAgainst", "leagueMatches", "playoffMatches"]
    : item.scope === "player" ? ["appearances", "goals", "assists"] : [];
  return metrics.includes(item.metric) && Boolean(item.subject)
    && Number.isSafeInteger(item.eaDelta) && Number.isSafeInteger(item.archivedDelta)
    && item.archivedDelta >= 0 && item.eaDelta > item.archivedDelta;
}

export function hasIndependentWeeklyCoverage(
  state: SyncState, startAt: string, endAt: string, policy: MatchTimestampPolicy, now: Date
): boolean {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  const proof = state.verifiedCoverage;
  if (!proof) return false;
  return Number.isFinite(start) && Number.isFinite(end) && start < end
    && proof.timestampPolicy?.eaSemantics === policy.eaSemantics && proof.timestampPolicy?.legacySource === policy.legacySource
    && Date.parse(proof.startAt) <= start && Date.parse(proof.endAt) >= end && Date.parse(proof.endAt) <= now.getTime()
    && state.discrepancies.every(safeHistoricalDiscrepancy)
    && !state.gaps.some(gap => intervalsOverlapHalfOpen(gap.startAt, gap.endAt, startAt, endAt))
    && (!state.discrepancies.some(item => item.scope === "player")
      || Boolean(state.lastMemberAt && Date.parse(state.lastMemberAt) >= end && Date.parse(state.lastMemberAt) <= now.getTime()));
}

export function updateVerifiedCoverage(input: {
  previous: SyncState; current: SyncState; now: string; matches: Match[]; ambiguous: boolean; policy: MatchTimestampPolicy;
}): SyncState["verifiedCoverage"] {
  const { previous, current, matches, now, ambiguous } = input;
  const start = previous.lastMatchAt;
  const unhealthy = (state: SyncState) => state.consecutiveFailures > 0 || state.matchError || state.clubError
    || state.pollError || state.memberUnavailable || state.warnings?.length || state.clubWarnings?.length
    || (state.candidate && (!start || !isHistoricalCoverageCandidate(state, start)));
  const deficits = (state: SyncState) => JSON.stringify(state.discrepancies.map(item =>
    [item.scope, item.subject, item.metric, item.eaDelta - item.archivedDelta]).sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b))));
  if (!start || !previous.latestClub || !current.latestClub || previous.lastClubAt !== start
    || current.lastMatchAt !== now || current.lastClubAt !== now || unhealthy(previous) || unhealthy(current)
    || deficits(previous) !== deficits(current)
    || !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(now)) || Date.parse(start) >= Date.parse(now)
    || ambiguous || intersectsGap(start, now, current.gaps)
    || matches.some(match => !match.completed || completionTimestampEvidence(match, input.policy) === "unverified"
      || !Number.isSafeInteger(match.clubScore) || match.clubScore < 0
      || !Number.isSafeInteger(match.opponentScore) || match.opponentScore < 0
      || match.result !== (match.clubScore > match.opponentScore ? "win" : match.clubScore < match.opponentScore ? "loss" : "draw"))) {
    return undefined;
  }
  const comparison = comparableClubDeltas(previous.latestClub, current.latestClub, matches);
  if (!comparison.consistent || comparison.reset || comparison.discrepancies.length) return undefined;
  return {
    startAt: previous.verifiedCoverage?.endAt === start
      && previous.verifiedCoverage.timestampPolicy?.eaSemantics === input.policy.eaSemantics
      && previous.verifiedCoverage.timestampPolicy?.legacySource === input.policy.legacySource
      ? previous.verifiedCoverage.startAt : start,
    endAt: now,
    timestampPolicy: input.policy
  };
}

export function reconcileClub(input: {
  state: SyncState; now: string; latest: ClubSnapshot; matches: Match[];
}): SyncState {
  const state = structuredClone(input.state);
  const anchor = state.clubAnchor;
  if (!anchor) {
    if (comparableClubDeltas(input.latest, input.latest, []).consistent) {
      state.clubAnchor = { at: input.now, snapshot: input.latest, settled: false };
    }
    return state;
  }
  const comparison = comparableClubDeltas(anchor.snapshot, input.latest, input.matches);
  state.discrepancies = [...state.discrepancies.filter(item => item.scope !== "club"), ...comparison.discrepancies];
  const pending = state.gaps.filter(gap => gap.status === "pending" && Date.parse(gap.startAt) >= Date.parse(anchor.at));
  const fields = [...clubMetrics, "leagueMatches" as const, "playoffMatches" as const].map(field => input.latest[field] ?? null);
  const signature = JSON.stringify(fields);
  const deficit = comparison.deficit;
  const candidate = state.candidate;
  if (comparison.reset) {
    if (candidate?.startAt === anchor.at && candidate.signature === signature && candidate.deficit === -1
      && Date.parse(input.now) - Date.parse(candidate.firstSeenAt) >= CONFIRMATION_DELAY_MS) {
      state.clubAnchor = { at: input.now, snapshot: input.latest, settled: true };
      state.candidate = undefined;
      state.discrepancies = state.discrepancies.filter(item => item.scope !== "club");
    } else if (!candidate || candidate.startAt !== anchor.at || candidate.signature !== signature || candidate.deficit !== -1) {
      state.candidate = { startAt: anchor.at, firstSeenAt: input.now, signature, deficit: -1 };
    }
  } else if (comparison.consistent && deficit !== undefined && deficit >= 0 && pending.length === 1) {
    if (candidate && candidate.startAt === pending[0]!.startAt && candidate.signature === signature && candidate.deficit === deficit) {
      if (Date.parse(input.now) - Date.parse(candidate.firstSeenAt) >= CONFIRMATION_DELAY_MS) {
        if (deficit > 0 && pending[0]!.evidence === "window" && anchor.settled
          && Date.parse(pending[0]!.startAt) === Date.parse(anchor.at)) {
          pending[0]!.status = "confirmed";
          pending[0]!.missingMatches = deficit;
        } else if (deficit === 0) {
          state.gaps = state.gaps.filter(gap => gap.id !== pending[0]!.id);
        }
        if (deficit === 0 || pending[0]!.status === "confirmed") {
          state.candidate = undefined;
          state.clubAnchor = { at: input.now, snapshot: input.latest, settled: true };
        }
      }
    } else {
      state.candidate = { startAt: pending[0]!.startAt, firstSeenAt: input.now, signature, deficit };
    }
  } else {
    state.candidate = undefined;
    if (!comparison.reset && comparison.consistent && comparison.discrepancies.length === 0 && pending.length === 0) {
      const settled = Boolean(anchor.settled || (input.matches.length === 0
        && Date.parse(input.now) - Date.parse(anchor.at) >= CONFIRMATION_DELAY_MS));
      if (settled || input.matches.length > 0) state.clubAnchor = { at: input.now, snapshot: input.latest, settled };
    }
  }
  return state;
}

export function historyAfterGaps(matches: Match[], at: string, gaps: CoverageGap[]): Match[] {
  const relevant = gaps.filter(gap => Date.parse(gap.startAt) < Date.parse(at)).sort((a, b) => Date.parse(b.endAt) - Date.parse(a.endAt));
  const gap = relevant[0];
  if (!gap) return matches;
  if (Date.parse(at) <= Date.parse(gap.endAt)) return matches.filter(match => Date.parse(match.completedAt) === Date.parse(at));
  return matches.filter(match => Date.parse(match.completedAt) > Date.parse(gap.endAt));
}

export function intersectsGap(start: string, end: string, gaps: CoverageGap[]): boolean {
  return gaps.some(gap => Date.parse(gap.startAt) <= Date.parse(end) && Date.parse(gap.endAt) >= Date.parse(start));
}

export function synchronizationHealth(state: SyncState, now: Date, archivedMatches: number) {
  const age = (value?: string) => {
    const elapsed = value ? now.getTime() - Date.parse(value) : Infinity;
    return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : Infinity;
  };
  const offline = age(state.lastMatchAt) > 2 * 60 * 60_000;
  const matchHealth = offline ? "offline" : state.matchError ? "degraded" : "healthy";
  const clubHealth = age(state.lastClubAt) > 2 * 60 * 60_000 ? "offline" : state.clubError || state.clubWarnings?.length ? "degraded" : "healthy";
  const playerHealth = age(state.lastMemberAt) > 2 * 60 * 60_000 ? "offline" : state.memberUnavailable || state.warnings?.length ? "degraded" : "healthy";
  const cumulative = offline ? "offline" : state.consecutiveFailures > 0 || !state.lastClubAt || !state.lastMemberAt ? "degraded"
    : state.discrepancies.length || state.warnings?.length || state.clubWarnings?.length ? "pending verification" : "synchronized";
  const coverage = offline ? "offline" : state.gaps.some(gap => gap.status === "confirmed") ? "degraded"
    : "pending verification";
  return {
    lastSuccessfulMatchSync: state.lastMatchAt, lastSuccessfulClubRefresh: state.lastClubAt,
    lastSuccessfulMemberRefresh: state.lastMemberAt, lastFullReconciliation: state.lastFullAt,
    eaClubMatches: state.clubGames, archivedMatches, pendingDiscrepancies: state.discrepancies,
    pendingVerification: state.candidate, warnings: [...(state.clubWarnings ?? []), ...(state.warnings ?? [])],
    confirmedMissingMatches: state.gaps.reduce((sum, gap) => sum + (gap.status === "confirmed" ? gap.missingMatches ?? 0 : 0), 0),
    unresolvedCoverageGaps: state.gaps, consecutiveFailures: state.consecutiveFailures,
    matchHealth, clubHealth, playerHealth,
    failureReasons: { match: state.matchError, club: state.clubError, player: state.warnings ?? [], poll: state.pollError },
    cumulativeHealth: cumulative, archiveCoverageHealth: coverage,
    coverageNote: "Complete historical archive coverage has not been established by cumulative synchronization."
  };
}
