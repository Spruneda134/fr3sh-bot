import type { AchievementConfig } from "../config/achievements.js";
import type { StoredSnapshot } from "../database/repository.js";
import type { ClubSnapshot, DetectedEvent } from "../types/index.js";
import type { AchievementClaim } from "./achievement-types.js";
import { isAdjacentTransition, normalizeDivision, type DivisionTransition } from "../divisions/divisions.js";

type CounterField = "promotions" | "relegations" | "gamesPlayed" | "wins" | "goalsFor" | "cleanSheets";
type TrackedField = CounterField | "highestDivision";

const COUNTERS: CounterField[] = ["promotions", "relegations", "gamesPlayed", "wins", "goalsFor", "cleanSheets"];

const MILESTONE_FIELDS: Array<{ field: CounterField; metric: "matches" | "wins" | "goals" | "cleanSheets" }> = [
  { field: "gamesPlayed", metric: "matches" },
  { field: "wins", metric: "wins" },
  { field: "goalsFor", metric: "goals" },
  { field: "cleanSheets", metric: "cleanSheets" }
];

export interface SnapshotEvaluation {
  events: DetectedEvent[];
  /** Fields whose value contradicted the verified history. They are stored but never used as a comparison basis. */
  anomalies: string[];
  /** True when no earlier snapshot exists, so nothing can be announced. */
  baseline: boolean;
  notes: string[];
}

const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;

/** Most recent value that was not flagged as inconsistent. */
function reference(history: StoredSnapshot[], field: TrackedField): number | undefined {
  for (const stored of history) {
    const value = stored.snapshot[field];
    if (valid(value) && !stored.anomalies.includes(field)) return value;
  }
  return undefined;
}

/** The highest configured threshold in (previous, current]; a jump over several thresholds reports only the highest. */
export function crossedThreshold(previous: number, current: number, thresholds: number[]): number | undefined {
  return thresholds.filter(t => previous < t && current >= t).sort((a, b) => b - a)[0];
}

/**
 * Compares the latest verified EA snapshot against the persisted history. Promotions and relegations are only
 * ever derived from the counters, never from a division change, and are never tied to a specific match.
 * Decreasing counters and contradictory totals produce no announcement and are flagged instead.
 */
export interface TransitionContext {
  /** A coverage gap, recent failure or recovery makes it impossible to prove only one step happened. */
  outage?: boolean;
  /** A verified season boundary lies between the previous snapshot and now. */
  seasonBoundary?: boolean;
  now?: string;
}

export function evaluateSnapshot(input: {
  history: StoredSnapshot[];
  latest: ClubSnapshot;
  config: AchievementConfig;
  clubName: string;
  transitionContext?: TransitionContext;
}): SnapshotEvaluation {
  const { history, latest, config, clubName } = input;
  const context = input.transitionContext ?? {};
  const result: SnapshotEvaluation = { events: [], anomalies: [], baseline: history.length === 0, notes: [] };
  if (history.length === 0) return result;

  const deltas: Partial<Record<CounterField, number>> = {};
  const refs: Partial<Record<CounterField, number>> = {};
  for (const field of COUNTERS) {
    const value = latest[field];
    if (value === undefined) continue;
    if (!valid(value)) {
      result.anomalies.push(field);
      result.notes.push(`${field} is not a valid count`);
      continue;
    }
    const ref = reference(history, field);
    if (ref === undefined) continue;
    if (value >= ref) {
      deltas[field] = value - ref;
      refs[field] = ref;
      continue;
    }
    const last = history[0]!;
    if (last.anomalies.includes(field) && last.snapshot[field] === value) {
      result.notes.push(`${field} reset to ${value} and was confirmed twice; accepted as the new basis without an announcement`);
    } else {
      result.anomalies.push(field);
      result.notes.push(`${field} decreased from ${ref} to ${value}; not announced`);
    }
  }

  // Wins cannot grow faster than matches played, and cannot exceed them.
  if ((deltas.wins !== undefined && deltas.gamesPlayed !== undefined && deltas.wins > deltas.gamesPlayed)
    || (valid(latest.wins) && valid(latest.gamesPlayed) && latest.wins > latest.gamesPlayed)) {
    for (const field of ["wins", "gamesPlayed"] as const) {
      if (!result.anomalies.includes(field)) result.anomalies.push(field);
      delete deltas[field];
    }
    result.notes.push("wins and matches played are inconsistent; neither is announced");
  }

  // Division 1 is the best division, so an improvement is a lower number.
  let bestDivision: { previous: number; value: number } | undefined;
  if (latest.highestDivision !== undefined) {
    const value = latest.highestDivision;
    const previous = reference(history, "highestDivision");
    if (!valid(value) || value < 1) {
      result.anomalies.push("highestDivision");
    } else if (previous !== undefined && value < previous) {
      bestDivision = { previous, value };
    } else if (previous !== undefined && value > previous) {
      const last = history[0]!;
      if (!(last.anomalies.includes("highestDivision") && last.snapshot.highestDivision === value)) {
        result.anomalies.push("highestDivision");
        result.notes.push(`highestDivision worsened from ${previous} to ${value}; not announced`);
      }
    }
  }

  const divisionFor = (direction: "promotion" | "relegation"): number | undefined => {
    const division = latest.division;
    if (!valid(division) || division < 1) return undefined;
    // Never enrich when both counters moved: the net direction is ambiguous.
    if ((deltas.promotions ?? 0) > 0 && (deltas.relegations ?? 0) > 0) return undefined;
    const previous = history.find(s => valid(s.snapshot.division))?.snapshot.division;
    if (previous !== undefined) {
      if (direction === "promotion" && division >= previous) return undefined;
      if (direction === "relegation" && division <= previous) return undefined;
    }
    return division;
  };

  const transitionFor = (direction: "promotion" | "relegation"): DivisionTransition | undefined => {
    const counter = direction === "promotion" ? "promotions" : "relegations";
    const opposite = direction === "promotion" ? "relegations" : "promotions";
    const before = refs[counter];
    const after = latest[counter];
    const last = history[0]!;
    if (context.outage || context.seasonBoundary) return undefined;
    if (deltas[counter] !== 1 || before === undefined || after !== before + 1) return undefined;
    if ((deltas[opposite] ?? 0) > 0 || result.anomalies.includes(opposite) || result.anomalies.includes(counter)) return undefined;
    // The delta must be measured against the immediately preceding, consistent snapshot.
    if (last.anomalies.length > 0 || last.snapshot[counter] !== before) return undefined;
    if (last.snapshot[opposite] !== undefined && latest[opposite] !== undefined && last.snapshot[opposite] !== latest[opposite]) return undefined;
    const destination = normalizeDivision(latest.division);
    if (!destination) return undefined;
    const evidence = { counter, counterBefore: before, counterAfter: after, previousSnapshotAt: last.at, detectedAt: context.now } as const;
    const observed = last.snapshot.division;
    if (observed !== undefined) {
      if (!isAdjacentTransition(direction, observed, destination.rawValue)) return undefined;
      return { direction, previousDivision: observed, newDivision: destination.rawValue, evidence: { ...evidence, source: "observed" } };
    }
    // The previous division was never recorded: infer the single adjacent step, unless any older snapshot contradicts it.
    const inferred = direction === "promotion" ? destination.rawValue + 1 : destination.rawValue - 1;
    if (!isAdjacentTransition(direction, inferred, destination.rawValue)) return undefined;
    if (history.some(s => s.snapshot.division !== undefined && s.snapshot.division !== inferred)) return undefined;
    return { direction, previousDivision: inferred, newDivision: destination.rawValue, evidence: { ...evidence, source: "inferred_adjacent" } };
  };

  const milestoneClaims: AchievementClaim[] = [];
  for (const { field, metric } of MILESTONE_FIELDS) {
    const value = latest[field];
    const ref = refs[field];
    if (!valid(value) || ref === undefined || deltas[field] === undefined) continue;
    const threshold = crossedThreshold(ref, value, config.clubMilestones[metric]);
    if (threshold !== undefined) milestoneClaims.push({ kind: "club_milestone", scope: "ea_reported", metric, value: threshold, previous: ref, threshold });
  }

  const promotionDelta = deltas.promotions ?? 0;
  if (promotionDelta > 0 && valid(latest.promotions)) {
    const claims: AchievementClaim[] = [{
      kind: "promotion", scope: "ea_reported", metric: "promotions", value: latest.promotions, previous: refs.promotions, delta: promotionDelta,
      division: divisionFor("promotion"), divisionTransition: transitionFor("promotion")
    }];
    const total = crossedThreshold(refs.promotions ?? latest.promotions, latest.promotions, config.clubMilestones.promotions);
    if (total !== undefined) claims.push({ kind: "club_milestone", scope: "ea_reported", metric: "promotions", value: total, threshold: total });
    if (bestDivision) {
      claims.push({ kind: "best_division", scope: "ea_reported", metric: "highestDivision", value: bestDivision.value, previous: bestDivision.previous });
      bestDivision = undefined;
    }
    result.events.push({
      id: `club-promotion:${latest.promotions}`,
      type: "CLUB_PROMOTION",
      priority: 1,
      data: { clubName, claims: stripUndefined(claims) }
    });
  }

  const relegationDelta = deltas.relegations ?? 0;
  if (relegationDelta > 0 && valid(latest.relegations)) {
    result.events.push({
      id: `club-relegation:${latest.relegations}`,
      type: "CLUB_RELEGATION",
      priority: 3,
      data: {
        clubName,
        claims: stripUndefined([{
          kind: "relegation", scope: "ea_reported", metric: "relegations", value: latest.relegations, previous: refs.relegations, delta: relegationDelta,
          division: divisionFor("relegation"), divisionTransition: transitionFor("relegation")
        } satisfies AchievementClaim])
      }
    });
  }

  if (bestDivision) {
    result.events.push({
      id: `club-best-division:${bestDivision.value}`,
      type: "CLUB_BEST_DIVISION",
      priority: 3,
      data: { clubName, claims: [{ kind: "best_division", scope: "ea_reported", metric: "highestDivision", value: bestDivision.value, previous: bestDivision.previous }] }
    });
  }

  // Several milestones crossed in one poll are combined into one announcement.
  if (milestoneClaims.length > 0) {
    result.events.push({
      id: `club-milestone:${milestoneClaims.map(c => `${c.metric}-${c.threshold}`).join("+")}`,
      type: "CLUB_MILESTONE",
      priority: 1,
      data: { clubName, claims: milestoneClaims }
    });
  }
  return result;
}

function stripUndefined(claims: AchievementClaim[]): AchievementClaim[] {
  return claims.map(claim => Object.fromEntries(Object.entries(claim).filter(([, v]) => v !== undefined)) as unknown as AchievementClaim);
}

export interface PlayerTotals {
  appearances: number;
  goals?: number;
  assists?: number;
  cleanSheets?: number;
}
