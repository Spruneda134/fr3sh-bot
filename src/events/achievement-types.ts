import type { DivisionTransition } from "../divisions/divisions.js";

export type AchievementKind =
  | "promotion"
  | "relegation"
  | "best_division"
  | "club_milestone"
  | "player_milestone"
  | "milestone_watch"
  | "record"
  | "personal_best"
  | "club_player_record";

/**
 * ea_reported: verified cumulative totals supplied by EA.
 * bot_tracked: derived from matches stored by this bot since activation; never a complete career/all-time figure.
 */
export type AchievementScope = "ea_reported" | "bot_tracked";

/** A single verified claim attached to a detected event. The AI may only restate claims it is given. */
export interface AchievementClaim {
  kind: AchievementKind;
  scope: AchievementScope;
  /** Machine key, e.g. "promotions", "wins", "biggest_victory", "goals". */
  metric: string;
  /** The new total, the threshold reached, or the new record value. */
  value: number;
  previous?: number;
  /** Number of promotions/relegations since the previous verified snapshot. */
  delta?: number;
  threshold?: number;
  /** Division confirmed by corroborating evidence; omitted when uncertain. */
  division?: number;
  /** Verified single adjacent division move established when the event was detected. Never recomputed later. */
  divisionTransition?: DivisionTransition;
  playerId?: string;
  username?: string;
  /** Verified club-first scoreline for match-level records, e.g. "9–2". */
  scoreline?: string;
}

export const MILESTONE_LABELS: Record<string, string> = {
  matches: "matches played",
  wins: "wins",
  goals: "goals scored",
  promotions: "promotions",
  cleanSheets: "clean sheets"
};

export const PLAYER_MILESTONE_LABELS: Record<string, string> = {
  appearances: "appearances",
  goals: "goals",
  assists: "assists",
  cleanSheets: "clean sheets"
};

export const RECORD_KEYS = {
  biggestVictory: "biggest_victory",
  heaviestDefeat: "heaviest_defeat",
  mostGoalsScored: "most_goals_scored",
  highestScoringMatch: "highest_scoring_match",
  winningStreak: "longest_winning_streak",
  unbeatenStreak: "longest_unbeaten_streak",
  playerGoals: "most_goals_in_match",
  playerAssists: "most_assists_in_match",
  playerContributions: "most_contributions_in_match",
  playerSaves: "most_saves_in_match",
  clubPlayerGoals: "club_most_goals_by_player",
  clubPlayerAssists: "club_most_assists_by_player",
  clubPlayerContributions: "club_most_contributions_by_player",
  clubPlayerSaves: "club_most_saves_by_player"
} as const;

/** Club-wide individual record key -> the matching per-player personal-best key. */
export const CLUB_PLAYER_RECORD_PERSONAL_KEY: Record<string, string> = {
  [RECORD_KEYS.clubPlayerGoals]: RECORD_KEYS.playerGoals,
  [RECORD_KEYS.clubPlayerAssists]: RECORD_KEYS.playerAssists,
  [RECORD_KEYS.clubPlayerContributions]: RECORD_KEYS.playerContributions,
  [RECORD_KEYS.clubPlayerSaves]: RECORD_KEYS.playerSaves
};
