import { z } from "zod";
import type { Match } from "../types/index.js";
import type { CoverageGap } from "../database/repository.js";
import { intersectsGap } from "./reconciliation.js";

const instant = z.string().datetime({ offset: true });
const calendarSchema = z.array(z.object({
  id: z.string().trim().min(1),
  start: instant,
  end: instant,
  coverageVerifiedThrough: instant.optional()
}).strict()).superRefine((seasons, context) => {
  const ids = new Set<string>();
  const sorted = [...seasons].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  for (const [index, season] of sorted.entries()) {
    if (ids.has(season.id)) context.addIssue({ code: z.ZodIssueCode.custom, message: "Season IDs must be unique." });
    ids.add(season.id);
    if (Date.parse(season.start) >= Date.parse(season.end)) context.addIssue({ code: z.ZodIssueCode.custom, message: "Season end must follow its start." });
    if (index > 0 && Date.parse(sorted[index - 1]!.end) > Date.parse(season.start)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "Season intervals must not overlap." });
    }
  }
});

export type VerifiedSeason = z.infer<typeof calendarSchema>[number];

export function parseSeasonCalendar(raw: string): VerifiedSeason[] {
  if (!raw.trim()) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("SEASON_CALENDAR must be valid JSON.");
  }
  return calendarSchema.parse(value);
}

export interface SeasonTotals {
  seasonId: string;
  through: string;
  complete: boolean;
  matches: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  players: Array<{ playerId: string; appearances: number; goals?: number; assists?: number; averageRating?: number }>;
}

/**
 * The caller must pass all available matches up to the query limit, including one extra row to detect truncation.
 * coverageVerifiedThrough is an operator assertion of gap-free capture, not an inference from the match count.
 */
export function calculateSeasonTotals(
  season: VerifiedSeason,
  matchesNewestFirst: Match[],
  options: { now: Date; queryLimit: number; reconciled?: boolean; gaps?: CoverageGap[] }
): SeasonTotals {
  const start = Date.parse(season.start);
  const end = Date.parse(season.end);
  const through = Math.min(end, options.now.getTime());
  if (!Number.isFinite(through)) throw new Error("Season calculation requires a valid current time.");
  if (!Number.isInteger(options.queryLimit) || options.queryLimit < 1) throw new Error("Season query limit must be positive.");
  const extra = matchesNewestFirst[options.queryLimit];
  const truncated = extra !== undefined && Date.parse(extra.completedAt) >= start;
  const coverage = season.coverageVerifiedThrough ? Date.parse(season.coverageVerifiedThrough) : undefined;
  const selected = matchesNewestFirst.slice(0, options.queryLimit).filter(match => {
    const at = Date.parse(match.completedAt);
    return match.completed && match.competitionType !== "friendly" && at >= start && at < end && at <= through;
  });
  const players = new Map<string, { appearances: number; goals: number[]; assists: number[]; ratings: number[] }>();
  for (const match of selected) {
    for (const player of match.playerStats) {
      const current = players.get(player.playerId) ?? { appearances: 0, goals: [], assists: [], ratings: [] };
      current.appearances++;
      if (player.goals !== undefined) current.goals.push(player.goals);
      if (player.assists !== undefined) current.assists.push(player.assists);
      if (player.rating !== undefined) current.ratings.push(player.rating);
      players.set(player.playerId, current);
    }
  }
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  return {
    seasonId: season.id,
    through: new Date(through).toISOString(),
    complete: through >= start && coverage !== undefined && coverage >= through && !truncated
      && options.reconciled === true && !intersectsGap(season.start, new Date(through).toISOString(), options.gaps ?? []),
    matches: selected.length,
    wins: selected.filter(match => match.result === "win").length,
    draws: selected.filter(match => match.result === "draw").length,
    losses: selected.filter(match => match.result === "loss").length,
    goalsFor: sum(selected.map(match => match.clubScore)),
    goalsAgainst: sum(selected.map(match => match.opponentScore)),
    players: [...players.entries()].map(([playerId, player]) => ({
      playerId,
      appearances: player.appearances,
      ...(player.goals.length === player.appearances ? { goals: sum(player.goals) } : {}),
      ...(player.assists.length === player.appearances ? { assists: sum(player.assists) } : {}),
      ...(player.ratings.length === player.appearances ? { averageRating: sum(player.ratings) / player.appearances } : {})
    }))
  };
}
