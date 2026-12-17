import type { DivisionTransitionResolution, PendingDivisionTransition, StoredSnapshot } from "../database/repository.js";
import type { CoverageGap } from "../database/repository.js";
import type { AchievementClaim } from "../events/achievement-types.js";
import { isAdjacentTransition, normalizeDivision } from "../divisions/divisions.js";
import { CURRENT_DIVISION_ENDPOINT } from "../providers/ea.provider.js";
import { intersectsGap } from "./reconciliation.js";
import { parseSeasonCalendar } from "./season-calendar.js";
import type { ClubSnapshot, DetectedEvent } from "../types/index.js";
import type { Env } from "../config/env.js";

type Direction = "promotion" | "relegation";

export function disabledDivisionDirections(env: Env): Direction[] {
  const live = env.ACHIEVEMENTS_ENABLED && env.GRAPHICS_ENABLED && env.BOT_ENABLED && !env.DRY_RUN;
  return [
    ...(!live || !env.PROMOTION_GRAPHICS_ENABLED ? ["promotion" as const] : []),
    ...(!live || !env.RELEGATION_GRAPHICS_ENABLED ? ["relegation" as const] : [])
  ];
}

function withoutDivision(event: DetectedEvent): DetectedEvent {
  const claims = Array.isArray(event.data.claims) ? event.data.claims : [];
  return { ...event, data: { ...event.data, claims: claims.map((value: AchievementClaim) => {
    if (value.kind !== "promotion" && value.kind !== "relegation") return value;
    const { division, divisionTransition, ...rest } = value;
    void division;
    void divisionTransition;
    return rest;
  }) } };
}

function withTransition(event: DetectedEvent, direction: Direction, previous: number, next: number,
  before: number, after: number, previousAt: string, detectedAt: string): DetectedEvent {
  const claims = Array.isArray(event.data.claims) ? event.data.claims : [];
  return { ...event, data: { ...event.data, claims: claims.map((value: AchievementClaim) => value.kind !== direction ? value : {
    ...value, division: next, divisionTransition: { direction, previousDivision: previous, newDivision: next,
      evidence: { source: "observed", counter: direction === "promotion" ? "promotions" : "relegations",
        counterBefore: before, counterAfter: after, previousSnapshotAt: previousAt, detectedAt } }
  }) } };
}

function isTrusted(snapshot: ClubSnapshot, requireEaSource: boolean): boolean {
  return Boolean(normalizeDivision(snapshot.division)) && (!requireEaSource || snapshot.divisionSource === CURRENT_DIVISION_ENDPOINT);
}

function boundaryBetween(calendar: string, start: string, end: string): boolean {
  return parseSeasonCalendar(calendar).some(season => [season.start, season.end]
    .some(edge => Date.parse(edge) > Date.parse(start) && Date.parse(edge) <= Date.parse(end)));
}

export function planDivisionTransitions(input: {
  events: DetectedEvent[];
  latest: ClubSnapshot;
  history: StoredSnapshot[];
  pending: PendingDivisionTransition[];
  now: string;
  windowMinutes: number;
  enabled: { promotion: boolean; relegation: boolean };
  requireEaSource: boolean;
  outage: boolean;
  gaps: CoverageGap[];
  calendar: string;
  anomalies: string[];
}): { events: DetectedEvent[]; pending: PendingDivisionTransition[]; resolutions: DivisionTransitionResolution[] } {
  const { latest, history, now } = input;
  const previous = history[0];
  const active = input.pending.filter(p => p.state === "pending");
  const resolutions: DivisionTransitionResolution[] = [];
  let conflicted = active.length > 1 || input.pending.some(p =>
    (p.state === "expired" || p.state === "ambiguous") && p.resolvedAt !== undefined
    && (!previous || previous.at <= p.resolvedAt));
  for (const p of active) {
    const countersChanged = (latest.promotions !== undefined && latest.promotions !== p.promotionsAfter)
      || (latest.relegations !== undefined && latest.relegations !== p.relegationsAfter);
    const boundary = boundaryBetween(p.seasonCalendar, p.previousObservedAt, now)
      || boundaryBetween(input.calendar, p.previousObservedAt, now);
    const gap = input.outage || intersectsGap(p.previousObservedAt, now, input.gaps);
    const supported = isTrusted(latest, input.requireEaSource);
    const unsupportedRaw = latest.divisionObservation?.rawDivision !== undefined && !latest.divisionObservation.valid;
    const changed = supported && latest.division !== p.previousDivision;
    const contradictory = changed && !isAdjacentTransition(p.direction, p.previousDivision, latest.division);
    const invalidTime = !Number.isFinite(Date.parse(p.previousObservedAt)) || !Number.isFinite(Date.parse(p.detectedAt))
      || Date.parse(now) < Date.parse(p.detectedAt) || Date.parse(now) < Date.parse(p.previousObservedAt);
    const reason = invalidTime ? "invalid_observation_time" : !input.enabled[p.direction] ? "graphics_disabled"
      : boundary ? "season_boundary" : p.seasonCalendar !== input.calendar ? "season_calendar_changed" : gap ? "coverage_gap"
        : input.anomalies.length || history.some(s => s.at >= p.detectedAt && s.anomalies.length > 0) ? "snapshot_anomaly"
          : countersChanged || active.length > 1 ? "additional_movement"
            : unsupportedRaw ? "unsupported_division"
          : contradictory ? "contradictory_division" : undefined;
    if (reason) {
      conflicted = true;
      resolutions.push({ eventId: p.eventId, state: "ambiguous", at: now, reason, event: p.event });
    } else if (changed && now < p.deadlineAt
      && latest.promotions === p.promotionsAfter && latest.relegations === p.relegationsAfter) {
      const before = p.direction === "promotion" ? p.promotionsBefore : p.relegationsBefore;
      const after = p.direction === "promotion" ? p.promotionsAfter : p.relegationsAfter;
      resolutions.push({ eventId: p.eventId, state: "verified", at: now,
        event: withTransition(p.event, p.direction, p.previousDivision, latest.division!, before, after, p.previousObservedAt, p.detectedAt) });
    }
  }

  const pending: PendingDivisionTransition[] = [];
  const events = input.events.map(original => {
    const direction: Direction | undefined = original.type === "CLUB_PROMOTION" ? "promotion"
      : original.type === "CLUB_RELEGATION" ? "relegation" : undefined;
    if (!direction) return original;
    if (conflicted || active.length > 0) return withoutDivision(original);
    if (!previous || !Number.isFinite(Date.parse(previous.at)) || Date.parse(previous.at) > Date.parse(now)) return withoutDivision(original);
    const claims = Array.isArray(original.data.claims) ? original.data.claims as AchievementClaim[] : [];
    const claim = claims.find(c => c.kind === direction);
    if (!claim || claim.delta !== 1 || claim.previous === undefined || previous.anomalies.length || input.anomalies.length
      || input.outage || (input.requireEaSource && (previous.snapshot.divisionCalendar ?? "") !== input.calendar)
      || boundaryBetween(input.calendar, previous.at, now) || intersectsGap(previous.at, now, input.gaps)
      || latest.promotions === undefined || latest.relegations === undefined
      || previous.snapshot.promotions === undefined || previous.snapshot.relegations === undefined
      || (direction === "promotion" ? latest.relegations !== previous.snapshot.relegations : latest.promotions !== previous.snapshot.promotions)) {
      return claim?.divisionTransition ? original : withoutDivision(original);
    }
    if (claim.divisionTransition) return original;

    // The division may have changed on an earlier poll while the counters were still unchanged.
    let priorUnpairedChange = false;
    if (isTrusted(latest, input.requireEaSource) && isTrusted(previous.snapshot, input.requireEaSource)
      && latest.division === previous.snapshot.division) {
      for (let i = 1; i < history.length; i++) {
        const older = history[i]!;
        const newer = history[i - 1]!;
        if (older.anomalies.length || !isTrusted(older.snapshot, input.requireEaSource)
          || (input.requireEaSource && (older.snapshot.divisionCalendar ?? "") !== input.calendar)
          || older.snapshot.promotions !== previous.snapshot.promotions || older.snapshot.relegations !== previous.snapshot.relegations) break;
        if (older.snapshot.division === latest.division) continue;
        priorUnpairedChange = true;
        const timely = Date.parse(now) - Date.parse(newer.at) >= 0
          && Date.parse(now) - Date.parse(newer.at) <= input.windowMinutes * 60_000;
        const contradictoryEarlierChange = history.slice(i).some((entry, offset) => {
          const earlier = history[i + offset + 1];
          return earlier !== undefined && Date.parse(now) - Date.parse(entry.at) <= input.windowMinutes * 60_000
            && isTrusted(entry.snapshot, input.requireEaSource) && isTrusted(earlier.snapshot, input.requireEaSource)
            && entry.snapshot.promotions === previous.snapshot.promotions && earlier.snapshot.promotions === previous.snapshot.promotions
            && entry.snapshot.relegations === previous.snapshot.relegations && earlier.snapshot.relegations === previous.snapshot.relegations
            && entry.snapshot.division !== earlier.snapshot.division;
        });
        if (timely && isAdjacentTransition(direction, older.snapshot.division, latest.division)
          && !contradictoryEarlierChange && !boundaryBetween(input.calendar, older.at, now) && !intersectsGap(older.at, now, input.gaps)) {
          return withTransition(original, direction, older.snapshot.division!, latest.division!, claim.previous, claim.value, older.at, now);
        }
        break;
      }
    }
    if (priorUnpairedChange || !input.enabled[direction] || !isTrusted(previous.snapshot, input.requireEaSource)
      || (latest.divisionObservation?.rawDivision !== undefined && !latest.divisionObservation.valid)
      || (latest.division !== undefined && latest.division !== previous.snapshot.division)) return withoutDivision(original);
    const event = withoutDivision(original);
    pending.push({
      eventId: event.id, clubId: latest.clubId, direction, previousDivision: previous.snapshot.division!,
      previousObservedAt: previous.at, previousSnapshotId: previous.id,
      source: previous.snapshot.divisionSource ?? "provider",
      promotionsBefore: previous.snapshot.promotions, promotionsAfter: latest.promotions,
      relegationsBefore: previous.snapshot.relegations, relegationsAfter: latest.relegations,
      detectedAt: now, deadlineAt: new Date(Date.parse(now) + input.windowMinutes * 60_000).toISOString(),
      coverageGap: false, seasonBoundary: false, seasonCalendarConfigured: Boolean(input.calendar.trim()),
      seasonCalendar: input.calendar, event, state: "pending"
    });
    return null;
  }).filter((event): event is DetectedEvent => event !== null);
  return { events, pending, resolutions };
}
