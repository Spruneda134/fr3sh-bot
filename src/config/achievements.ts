import { z } from "zod";

export interface AchievementConfig {
  enabled: boolean;
  /** Cumulative club totals reported by EA. The highest threshold crossed between two snapshots is announced. */
  clubMilestones: {
    matches: number[];
    wins: number[];
    goals: number[];
    promotions: number[];
    cleanSheets: number[];
  };
  /** Totals tracked locally by this bot since activation (never complete career totals). */
  playerMilestones: {
    appearances: number[];
    goals: number[];
    assists: number[];
    cleanSheets: number[];
  };
  /** A record is always stored, but only announced when it breaks the previous value AND meets this minimum. */
  recordMinimums: {
    biggestVictory: number;
    heaviestDefeat: number;
    mostGoalsScored: number;
    highestScoringMatch: number;
    winningStreak: number;
    unbeatenStreak: number;
    playerGoals: number;
    playerAssists: number;
    playerContributions: number;
    playerSaves: number;
  };
}

export const defaultAchievementConfig: AchievementConfig = {
  enabled: true,
  clubMilestones: {
    matches: [100, 250, 500, 750, 1000, 1500, 2000, 2500, 3000],
    wins: [100, 250, 500, 750, 1000, 1500, 2000],
    goals: [500, 1000, 2000, 2500, 5000, 7500, 10000],
    promotions: [5, 10, 25, 50],
    cleanSheets: [25, 50, 100, 250, 500]
  },
  playerMilestones: {
    appearances: [25, 50, 100, 250, 500],
    goals: [10, 25, 50, 100, 250, 500],
    assists: [10, 25, 50, 100, 250, 500],
    cleanSheets: [5, 10, 25, 50, 100]
  },
  recordMinimums: {
    biggestVictory: 3,
    heaviestDefeat: 3,
    mostGoalsScored: 4,
    highestScoringMatch: 6,
    winningStreak: 3,
    unbeatenStreak: 5,
    playerGoals: 3,
    playerAssists: 3,
    playerContributions: 4,
    playerSaves: 5
  }
};

const thresholdList = z.array(z.number().int().positive()).max(50);
const minimum = z.number().int().nonnegative();

const overrideSchema = z.object({
  enabled: z.boolean().optional(),
  clubMilestones: z.object({
    matches: thresholdList.optional(),
    wins: thresholdList.optional(),
    goals: thresholdList.optional(),
    promotions: thresholdList.optional(),
    cleanSheets: thresholdList.optional()
  }).strict().optional(),
  playerMilestones: z.object({
    appearances: thresholdList.optional(),
    goals: thresholdList.optional(),
    assists: thresholdList.optional(),
    cleanSheets: thresholdList.optional()
  }).strict().optional(),
  recordMinimums: z.object({
    biggestVictory: minimum.optional(),
    heaviestDefeat: minimum.optional(),
    mostGoalsScored: minimum.optional(),
    highestScoringMatch: minimum.optional(),
    winningStreak: minimum.optional(),
    unbeatenStreak: minimum.optional(),
    playerGoals: minimum.optional(),
    playerAssists: minimum.optional(),
    playerContributions: minimum.optional(),
    playerSaves: minimum.optional()
  }).strict().optional()
}).strict();

const normalize = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);

/** Applies a partial override (e.g. from ACHIEVEMENT_THRESHOLDS JSON) on top of the defaults. Throws on invalid input. */
export function resolveAchievementConfig(override?: unknown): AchievementConfig {
  const parsed = override === undefined ? {} : overrideSchema.parse(override);
  const base = structuredClone(defaultAchievementConfig);
  const merged: AchievementConfig = {
    enabled: parsed.enabled ?? base.enabled,
    clubMilestones: { ...base.clubMilestones, ...stripUndefined(parsed.clubMilestones) },
    playerMilestones: { ...base.playerMilestones, ...stripUndefined(parsed.playerMilestones) },
    recordMinimums: { ...base.recordMinimums, ...stripUndefined(parsed.recordMinimums) }
  };
  for (const group of [merged.clubMilestones, merged.playerMilestones] as Array<Record<string, number[]>>) {
    for (const key of Object.keys(group)) group[key] = normalize(group[key]!);
  }
  return merged;
}

function stripUndefined<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Reads ACHIEVEMENTS_ENABLED and the optional ACHIEVEMENT_THRESHOLDS JSON override. */
export function achievementConfigFromEnv(env: { ACHIEVEMENTS_ENABLED?: boolean; ACHIEVEMENT_THRESHOLDS?: string }): AchievementConfig {
  const raw = env.ACHIEVEMENT_THRESHOLDS?.trim();
  let override: unknown;
  if (raw) {
    try {
      override = JSON.parse(raw);
    } catch {
      throw new Error("ACHIEVEMENT_THRESHOLDS must be valid JSON.");
    }
  }
  const config = resolveAchievementConfig(override);
  if (env.ACHIEVEMENTS_ENABLED === false) config.enabled = false;
  return config;
}
