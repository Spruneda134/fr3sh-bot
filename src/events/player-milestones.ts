import type { AchievementConfig } from "../config/achievements.js";
import type { CareerStatsRow } from "../database/repository.js";
import type { Match, PlayerMatchStats } from "../types/index.js";
import type { AchievementClaim } from "./achievement-types.js";
import { crossedThreshold, type PlayerTotals } from "./club-achievements.js";

export type TotalsBook = Map<string, PlayerTotals>;

export const isGoalkeeper = (stats: PlayerMatchStats) => stats.position?.toLowerCase() === "goalkeeper";

/** A clean sheet only counts for goalkeepers; EA reports the flag for every player. */
const cleanSheetOf = (stats: PlayerMatchStats): number | undefined =>
  isGoalkeeper(stats) && stats.cleanSheet !== undefined ? (stats.cleanSheet ? 1 : 0) : undefined;

function addStats(totals: PlayerTotals, stats: PlayerMatchStats, sign: 1 | -1): PlayerTotals {
  const next: PlayerTotals = { ...totals, appearances: totals.appearances + sign };
  if (stats.goals !== undefined) next.goals = (totals.goals ?? 0) + sign * stats.goals;
  if (stats.assists !== undefined) next.assists = (totals.assists ?? 0) + sign * stats.assists;
  const clean = cleanSheetOf(stats);
  if (clean !== undefined) next.cleanSheets = (totals.cleanSheets ?? 0) + sign * clean;
  return next;
}

/**
 * Locally tracked totals immediately before the oldest pending match. The stored career rows already include every
 * ingested match (pending ones too), so the pending matches are subtracted again and then replayed one by one.
 */
export function totalsBeforePending(career: CareerStatsRow[], pending: Match[]): TotalsBook {
  const book: TotalsBook = new Map();
  for (const row of career) {
    if (row.source !== "bot_tracked") continue;
    book.set(row.playerId, { appearances: row.matchesPlayed, goals: row.goals, assists: row.assists, cleanSheets: row.cleanSheets });
  }
  for (const match of pending) {
    for (const stats of match.playerStats) {
      const current = book.get(stats.playerId);
      if (!current) continue;
      const reduced = addStats(current, stats, -1);
      book.set(stats.playerId, {
        appearances: Math.max(0, reduced.appearances),
        goals: reduced.goals === undefined ? undefined : Math.max(0, reduced.goals),
        assists: reduced.assists === undefined ? undefined : Math.max(0, reduced.assists),
        cleanSheets: reduced.cleanSheets === undefined ? undefined : Math.max(0, reduced.cleanSheets)
      });
    }
  }
  return book;
}

/** Adds a match to the running totals and returns the milestones it crossed, per player. Mutates the book. */
export function applyMatchToTotals(book: TotalsBook, match: Match, config: AchievementConfig, announce: boolean): Map<string, AchievementClaim[]> {
  const claims = new Map<string, AchievementClaim[]>();
  for (const stats of match.playerStats) {
    const before = book.get(stats.playerId) ?? { appearances: 0 };
    const after = addStats(before, stats, 1);
    book.set(stats.playerId, after);
    if (!announce) continue;

    const found: AchievementClaim[] = [];
    const check = (metric: keyof PlayerTotals, thresholds: number[], was: number | undefined, now: number | undefined) => {
      // A statistic EA did not report for this match can never trigger a milestone.
      if (now === undefined || was === undefined || now === was) return;
      const threshold = crossedThreshold(was, now, thresholds);
      if (threshold !== undefined) {
        found.push({ kind: "player_milestone", scope: "bot_tracked", metric, value: threshold, previous: was, threshold, playerId: stats.playerId, username: stats.username });
      }
    };
    check("appearances", config.playerMilestones.appearances, before.appearances, after.appearances);
    check("goals", config.playerMilestones.goals, before.goals ?? (stats.goals !== undefined ? 0 : undefined), after.goals);
    check("assists", config.playerMilestones.assists, before.assists ?? (stats.assists !== undefined ? 0 : undefined), after.assists);
    check("cleanSheets", config.playerMilestones.cleanSheets, before.cleanSheets ?? (cleanSheetOf(stats) !== undefined ? 0 : undefined), after.cleanSheets);
    if (found.length > 0) claims.set(stats.playerId, found);
  }
  return claims;
}
