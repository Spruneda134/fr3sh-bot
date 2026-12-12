import { defaultPerformanceConfig, type PerformanceConfig } from "../config/performance.js";
import type { DetectedEvent, Match, PlayerMatchStats } from "../types/index.js";
import { confirmedStreaks } from "./records.js";

/** Strongest first: the lead achievement decides the event type of a player's combined event. */
export const PERFORMANCE_LEAD_ORDER = [
  "EXTRAORDINARY_GOALSCORING",
  "FIVE_GOAL_PERFORMANCE",
  "HAT_TRICK",
  "EXCEPTIONAL_PLAYMAKING",
  "EXCEPTIONAL_ATTACK",
  "EXTRAORDINARY_GOALKEEPING",
  "GOALKEEPING",
  "PERFECT_RATING",
  "EXCEPTIONAL_RATING",
  "EXCEPTIONAL_PASSING"
] as const;

export const PERFORMANCE_TYPES: ReadonlySet<string> = new Set(PERFORMANCE_LEAD_ORDER);

/** Passing accuracy from reported statistics only; undefined unless the attempt count is known. */
export function passingAccuracy(player: PlayerMatchStats): { accuracy: number; attempts: number } | undefined {
  const { passAttempts, passes, passCompletionPercentage } = player;
  if (passAttempts === undefined || passAttempts <= 0) return undefined;
  if (passes !== undefined) return { accuracy: (passes / passAttempts) * 100, attempts: passAttempts };
  if (passCompletionPercentage !== undefined) return { accuracy: passCompletionPercentage, attempts: passAttempts };
  return undefined;
}

export function detectPlayerAchievements(player: PlayerMatchStats, config: PerformanceConfig): string[] {
  // Every condition is evaluated only against statistics EA actually supplied; a missing value never counts as 0.
  const found = new Set<string>();
  const { goals, assists, rating, saves } = player;
  let goalOrAssistTier = false;
  if (goals !== undefined && goals >= config.goals.hatTrick) {
    found.add(goals >= config.goals.extraordinary ? "EXTRAORDINARY_GOALSCORING" : goals >= config.goals.fiveGoal ? "FIVE_GOAL_PERFORMANCE" : "HAT_TRICK");
    goalOrAssistTier = true;
  }
  if (assists !== undefined && assists >= config.assists.exceptionalPlaymaking) {
    found.add("EXCEPTIONAL_PLAYMAKING");
    goalOrAssistTier = true;
  }
  if (!goalOrAssistTier && goals !== undefined && assists !== undefined && goals + assists >= config.attack.combinedContributions) {
    found.add("EXCEPTIONAL_ATTACK");
  }
  if (saves !== undefined && saves >= config.goalkeeping.extraordinarySaves) found.add("EXTRAORDINARY_GOALKEEPING");
  else if (saves !== undefined && saves >= config.goalkeeping.saves) found.add("GOALKEEPING");

  const passing = passingAccuracy(player);
  const exceptionalPassing = passing !== undefined && passing.attempts >= config.passing.minAttempts && passing.accuracy >= config.passing.minAccuracyPercent;
  if (exceptionalPassing) found.add("EXCEPTIONAL_PASSING");

  if (rating !== undefined && rating >= config.rating.perfect) found.add("PERFECT_RATING");
  else if (rating !== undefined && rating >= config.rating.exceptional && ratingIsSupported(player, config, exceptionalPassing)) found.add("EXCEPTIONAL_RATING");

  return PERFORMANCE_LEAD_ORDER.filter(type => found.has(type));
}

function ratingIsSupported(player: PlayerMatchStats, config: PerformanceConfig, exceptionalPassing: boolean): boolean {
  const support = config.rating.support;
  const contributions = (player.goals ?? 0) + (player.assists ?? 0);
  return (
    ((player.goals !== undefined || player.assists !== undefined) && contributions >= support.minContributions)
    || (player.saves !== undefined && player.saves >= support.minSaves)
    || (player.tackles !== undefined && player.tackles >= support.minSuccessfulTackles)
    || (support.playerOfTheMatch && player.playerOfTheMatch === true)
    || (support.exceptionalPassing && exceptionalPassing)
  );
}

export interface EventEngineOptions {
  postFriendlyMatches: boolean;
  clubName: string;
  performance?: PerformanceConfig;
}

export class EventEngine {
  private readonly config: PerformanceConfig;

  constructor(private readonly options: EventEngineOptions) {
    this.config = options.performance ?? defaultPerformanceConfig;
  }

  /**
   * Streak announcements for one match. Only competitive matches completed up to and including `match` are
   * considered, so processing a batch of pending matches never lets a later match influence an earlier one.
   * A streak is announced only when it is confirmed (an earlier match proves where it started).
   */
  detectStreaks(match: Match, history: Match[]): DetectedEvent[] {
    const eligibility = { postFriendlyMatches: this.options.postFriendlyMatches };
    if (!match.completed || (match.competitionType === "friendly" && !this.options.postFriendlyMatches)) return [];
    const upTo = history
      .filter(m => m.id !== match.id && (m.completedAt < match.completedAt || (m.completedAt === match.completedAt && m.id < match.id)))
      .concat(match);
    const wins = confirmedStreaks(upTo, "win", eligibility).get(match.id) ?? 0;
    const unbeaten = confirmedStreaks(upTo, "unbeaten", eligibility).get(match.id) ?? 0;
    const losses = confirmedStreaks(upTo, "loss", eligibility).get(match.id) ?? 0;
    const clubName = this.options.clubName;
    const events: DetectedEvent[] = [];
    const winHit = this.config.streaks.winning.includes(wins);
    const unbeatenHit = this.config.streaks.unbeaten.includes(unbeaten);
    if (winHit) {
      // A win streak is also an unbeaten run of at least the same length; one tweet carries both when they differ.
      const data: Record<string, unknown> = { clubName, wins };
      if (unbeatenHit && unbeaten !== wins) data.unbeaten = unbeaten;
      events.push({ id: `club-winning-streak:${wins}:${match.id}`, type: "WINNING_STREAK", priority: 4, matchId: match.id, data });
    } else if (unbeatenHit) {
      events.push({ id: `club-unbeaten-streak:${unbeaten}:${match.id}`, type: "UNBEATEN_STREAK", priority: 4, matchId: match.id, data: { clubName, unbeaten } });
    }
    if (this.config.streaks.losing.includes(losses)) {
      events.push({ id: `club-losing-streak:${losses}:${match.id}`, type: "LOSING_STREAK", priority: 4, matchId: match.id, data: { clubName, losses } });
    }
    return events;
  }

  detect(match: Match): DetectedEvent[] {
    if (match.competitionType === "friendly" && !this.options.postFriendlyMatches) return [];
    const events: DetectedEvent[] = [];
    const resultType = match.result === "win" ? "MATCH_WIN" : match.result === "loss" ? "MATCH_LOSS" : "MATCH_DRAW";
    events.push({
      id: `match-result:${match.id}`,
      type: resultType,
      priority: 2,
      matchId: match.id,
      data: { clubName: this.options.clubName, opponentName: match.opponentName, clubScore: match.clubScore, opponentScore: match.opponentScore }
    });

    for (const player of match.playerStats) {
      const achievements = detectPlayerAchievements(player, this.config);
      if (achievements.length === 0) continue;
      // Overlapping achievements for one player in one match become a single event led by the strongest one.
      events.push({
        id: `player-performance:${match.id}:${player.playerId}`,
        type: achievements[0]!,
        priority: 3,
        matchId: match.id,
        data: {
          clubName: this.options.clubName,
          opponentName: match.opponentName,
          clubScore: match.clubScore,
          opponentScore: match.opponentScore,
          playerId: player.playerId,
          username: player.username,
          goals: player.goals,
          assists: player.assists,
          rating: player.rating,
          saves: player.saves,
          ...(achievements.includes("EXCEPTIONAL_PASSING") && passingAccuracy(player)
            ? { passing: { accuracyPercent: Math.round(passingAccuracy(player)!.accuracy), attempts: passingAccuracy(player)!.attempts } }
            : {}),
          achievements
        }
      });
    }
    return events;
  }
}
