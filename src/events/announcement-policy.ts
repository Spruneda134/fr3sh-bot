import type { PerformanceConfig } from "../config/performance.js";
import type { DetectedEvent } from "../types/index.js";
import type { AchievementClaim } from "./achievement-types.js";
import { PERFORMANCE_LEAD_ORDER, PERFORMANCE_TYPES } from "./event-engine.js";

export interface PolicyEvent extends DetectedEvent {
  /** Set when the event is recorded but deliberately not published. */
  suppressedReason?: string;
  /** Event that must leave the publishing queue (published, failed, expired...) before this one is claimed. */
  dependsOnEventId?: string;
}

const claimsOf = (event: DetectedEvent): AchievementClaim[] => (Array.isArray(event.data.claims) ? (event.data.claims as AchievementClaim[]) : []);

export function isMajorPlayerMilestone(claim: AchievementClaim, config: PerformanceConfig): boolean {
  if (claim.kind !== "player_milestone") return false;
  const minimum = (config.announcements.majorPlayerMilestones as Record<string, number | undefined>)[claim.metric];
  return minimum !== undefined && (claim.threshold ?? claim.value) >= minimum;
}

/** Why an individual performance is exempt from the per-match cap, or undefined when it is ordinary. */
export function exemptionReason(event: DetectedEvent, config: PerformanceConfig): string | undefined {
  if (event.type === "PLAYER_DEBUT") return "player debut";
  if (event.type === "EXTRAORDINARY_GOALSCORING" || event.type === "EXTRAORDINARY_GOALKEEPING") return "extraordinary performance";
  const assists = known(event.data.assists);
  if (assists !== undefined && assists >= config.assists.extraordinaryPlaymaking) return "extraordinary playmaking";
  const goals = known(event.data.goals);
  if (goals !== undefined && assists !== undefined && goals + assists >= config.attack.extraordinaryContributions) return "extraordinary attacking contribution";
  const claims = claimsOf(event);
  if (claims.some(c => c.kind === "club_player_record" || c.kind === "record")) return "club record";
  if (claims.some(c => isMajorPlayerMilestone(c, config))) return "major milestone";
  return undefined;
}

const known = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** Reported goals + reported assists; a single reported value is a valid lower bound. Undefined when neither is known. */
function contributions(event: DetectedEvent): number | undefined {
  const goals = known(event.data.goals);
  const assists = known(event.data.assists);
  return goals === undefined && assists === undefined ? undefined : (goals ?? 0) + (assists ?? 0);
}

/**
 * Overall strength used for ranking: goal contributions for outfield players, half the saves for goalkeepers
 * (so a 6-save game ranks alongside a hat-trick). Missing statistics contribute nothing.
 */
export function performanceStrength(event: DetectedEvent): number {
  return Math.max(contributions(event) ?? 0, (known(event.data.saves) ?? 0) / 2);
}

/** Deterministic ranking, strongest first: overall strength, then rating, then breadth of achievements, then lead type, then name. */
export function comparePerformances(a: DetectedEvent, b: DetectedEvent): number {
  const strength = performanceStrength(b) - performanceStrength(a);
  if (strength !== 0) return strength;
  const rating = (known(b.data.rating) ?? 0) - (known(a.data.rating) ?? 0);
  if (rating !== 0) return rating;
  const achievements = (Array.isArray(b.data.achievements) ? b.data.achievements.length : 0) - (Array.isArray(a.data.achievements) ? a.data.achievements.length : 0);
  if (achievements !== 0) return achievements;
  const lead = PERFORMANCE_LEAD_ORDER.indexOf(a.type as never) - PERFORMANCE_LEAD_ORDER.indexOf(b.type as never);
  if (lead !== 0) return lead;
  return String(a.data.username ?? "").localeCompare(String(b.data.username ?? "")) || String(a.data.playerId ?? "").localeCompare(String(b.data.playerId ?? ""));
}

/**
 * Applies the per-match posting policy to one match's merged events:
 * - the result announcement is always kept;
 * - ordinary individual performances are limited to the strongest N, exceptions are always kept;
 * - suppressed events keep a stored reason (they are still recorded, just not queued);
 * - every non-result event of the match depends on the result announcement so it cannot publish first.
 */
export function applyAnnouncementPolicy(events: DetectedEvent[], config: PerformanceConfig): PolicyEvent[] {
  const resultId = events.find(e => e.type.startsWith("MATCH_"))?.id;
  const performances = events.filter(e => PERFORMANCE_TYPES.has(e.type));
  const ordinary = performances.filter(e => !exemptionReason(e, config)).sort(comparePerformances);
  const limit = config.announcements.maxOrdinaryPerformances;
  const suppressed = new Map<string, string>();
  ordinary.slice(limit).forEach((event, index) => {
    suppressed.set(event.id, `ordinary performance limit: ranked ${limit + index + 1} of ${ordinary.length}, only the strongest ${limit} per match are announced`);
  });

  const out: PolicyEvent[] = [];
  for (const event of events) {
    const reason = suppressed.get(event.id);
    if (reason) {
      const claims = claimsOf(event);
      const milestones = claims.filter(c => c.kind === "player_milestone");
      out.push({ ...event, suppressedReason: reason });
      // A milestone is not lost just because the performance that happened alongside it was suppressed.
      if (milestones.length > 0) {
        out.push({
          id: `player-milestone:${event.data.playerId}:${milestones.map(c => `${c.metric}-${c.threshold}`).join("+")}`,
          type: "PLAYER_MILESTONE",
          priority: 4,
          matchId: event.matchId,
          data: { clubName: event.data.clubName, playerId: event.data.playerId, username: event.data.username, claims: milestones }
        });
      }
      continue;
    }
    out.push(event);
  }

  const seen = new Set<string>();
  const unique = out.filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  // The result tweet must not repeat stats of players who get their own announcement.
  const announcedPlayerIds = unique
    .filter(e => (PERFORMANCE_TYPES.has(e.type) || e.type === "PLAYER_DEBUT") && !e.suppressedReason && e.data.playerId !== undefined)
    .map(e => String(e.data.playerId))
    .sort();
  return unique.map(e => {
    if (e.id === resultId) return { ...e, data: { ...e.data, announcedPlayerIds } };
    return resultId && e.matchId !== undefined && !e.suppressedReason ? { ...e, dependsOnEventId: resultId } : e;
  });
}
