import { z } from "zod";

export interface PerformanceConfig {
  goals: {
    /** Hat trick: this many goals or more (below the five-goal threshold). */
    hatTrick: number;
    fiveGoal: number;
    extraordinary: number;
  };
  /** `extraordinaryPlaymaking` assists exempt a performance from the ordinary per-match cap. */
  assists: { exceptionalPlaymaking: number; extraordinaryPlaymaking: number };
  /** Goals + assists. Evaluated only when both statistics are reported. `extraordinaryContributions` exempts from the cap. */
  attack: { combinedContributions: number; extraordinaryContributions: number };
  rating: {
    perfect: number;
    exceptional: number;
    /**
     * A rating in the exceptional band (>= exceptional and < perfect) is only announced together with at least
     * one of these supporting conditions. Only statistics EA reported are evaluated; a missing statistic never
     * counts as zero and never satisfies a condition.
     */
    support: {
      /** Reported goals + reported assists (a single reported value is a valid lower bound). */
      minContributions: number;
      /** Saves, for goalkeepers. */
      minSaves: number;
      /** Successful tackles (interceptions are excluded because EA's mapping is unconfirmed). */
      minSuccessfulTackles: number;
      /** EA's man-of-the-match flag. */
      playerOfTheMatch: boolean;
      /** Exceptional passing (see `passing`) also supports the rating. */
      exceptionalPassing: boolean;
    };
  };
  goalkeeping: { saves: number; extraordinarySaves: number };
  passing: { minAccuracyPercent: number; minAttempts: number };
  streaks: {
    winning: number[];
    losing: number[];
    unbeaten: number[];
  };
  announcements: {
    /** Ordinary individual performance tweets per match. Exceptions are listed in the README. */
    maxOrdinaryPerformances: number;
    /** A player milestone at or above these totals is "major" and exempt from the cap. */
    majorPlayerMilestones: { appearances: number; goals: number; assists: number; cleanSheets: number };
  };
  recap: {
    /** Rated appearances in the session required before a player can be named best average rating. */
    minRatedAppearances: number;
    maxExceptionalPerformances: number;
  };
}

export const defaultPerformanceConfig: PerformanceConfig = {
  goals: { hatTrick: 3, fiveGoal: 5, extraordinary: 6 },
  assists: { exceptionalPlaymaking: 3, extraordinaryPlaymaking: 6 },
  attack: { combinedContributions: 5, extraordinaryContributions: 8 },
  rating: {
    perfect: 10,
    exceptional: 9.5,
    support: { minContributions: 2, minSaves: 5, minSuccessfulTackles: 5, playerOfTheMatch: true, exceptionalPassing: true }
  },
  goalkeeping: { saves: 6, extraordinarySaves: 10 },
  passing: { minAccuracyPercent: 95, minAttempts: 25 },
  streaks: { winning: [3, 5, 10, 15], losing: [3, 5, 10], unbeaten: [5, 10, 15, 20] },
  announcements: {
    maxOrdinaryPerformances: 2,
    majorPlayerMilestones: { appearances: 100, goals: 50, assists: 50, cleanSheets: 25 }
  },
  recap: { minRatedAppearances: 2, maxExceptionalPerformances: 3 }
};

const count = z.number().int().positive();
const streakList = (min: number) => z.array(z.number().int().min(min)).min(1).max(30);

const overrideSchema = z.object({
  goals: z.object({ hatTrick: count.optional(), fiveGoal: count.optional(), extraordinary: count.optional() }).strict().optional(),
  assists: z.object({ exceptionalPlaymaking: count.optional(), extraordinaryPlaymaking: count.optional() }).strict().optional(),
  attack: z.object({ combinedContributions: count.optional(), extraordinaryContributions: count.optional() }).strict().optional(),
  rating: z.object({
    perfect: z.number().min(1).max(10).optional(),
    exceptional: z.number().min(1).max(10).optional(),
    support: z.object({
      minContributions: count.optional(),
      minSaves: count.optional(),
      minSuccessfulTackles: count.optional(),
      playerOfTheMatch: z.boolean().optional(),
      exceptionalPassing: z.boolean().optional()
    }).strict().optional()
  }).strict().optional(),
  goalkeeping: z.object({ saves: count.optional(), extraordinarySaves: count.optional() }).strict().optional(),
  passing: z.object({ minAccuracyPercent: z.number().min(1).max(100).optional(), minAttempts: count.optional() }).strict().optional(),
  // Streak announcements require a confirmed streak of at least this length (the fact sheet cannot verify shorter ones).
  streaks: z.object({ winning: streakList(3).optional(), losing: streakList(3).optional(), unbeaten: streakList(5).optional() }).strict().optional(),
  announcements: z.object({
    maxOrdinaryPerformances: z.number().int().nonnegative().optional(),
    majorPlayerMilestones: z.object({ appearances: count.optional(), goals: count.optional(), assists: count.optional(), cleanSheets: count.optional() }).strict().optional()
  }).strict().optional(),
  recap: z.object({ minRatedAppearances: count.optional(), maxExceptionalPerformances: z.number().int().nonnegative().optional() }).strict().optional()
}).strict();

const normalize = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);

/** Applies a partial override (e.g. PERFORMANCE_THRESHOLDS JSON) on top of the defaults. Throws on invalid input. */
export function resolvePerformanceConfig(override?: unknown): PerformanceConfig {
  const parsed = override === undefined ? {} : overrideSchema.parse(override);
  const base = structuredClone(defaultPerformanceConfig);
  const merged: PerformanceConfig = {
    goals: { ...base.goals, ...strip(parsed.goals) },
    assists: { ...base.assists, ...strip(parsed.assists) },
    attack: { ...base.attack, ...strip(parsed.attack) },
    rating: {
      ...base.rating,
      ...strip({ perfect: parsed.rating?.perfect, exceptional: parsed.rating?.exceptional }),
      support: { ...base.rating.support, ...strip(parsed.rating?.support) }
    },
    goalkeeping: { ...base.goalkeeping, ...strip(parsed.goalkeeping) },
    passing: { ...base.passing, ...strip(parsed.passing) },
    streaks: {
      winning: normalize(parsed.streaks?.winning ?? base.streaks.winning),
      losing: normalize(parsed.streaks?.losing ?? base.streaks.losing),
      unbeaten: normalize(parsed.streaks?.unbeaten ?? base.streaks.unbeaten)
    },
    announcements: {
      ...base.announcements,
      ...strip({ maxOrdinaryPerformances: parsed.announcements?.maxOrdinaryPerformances }),
      majorPlayerMilestones: { ...base.announcements.majorPlayerMilestones, ...strip(parsed.announcements?.majorPlayerMilestones) }
    },
    recap: { ...base.recap, ...strip(parsed.recap) }
  };
  if (!(merged.goals.hatTrick <= merged.goals.fiveGoal && merged.goals.fiveGoal <= merged.goals.extraordinary)) {
    throw new Error("goals thresholds must satisfy hatTrick <= fiveGoal <= extraordinary");
  }
  if (merged.goalkeeping.saves > merged.goalkeeping.extraordinarySaves) {
    throw new Error("goalkeeping.saves must not exceed goalkeeping.extraordinarySaves");
  }
  if (merged.assists.exceptionalPlaymaking > merged.assists.extraordinaryPlaymaking) {
    throw new Error("assists.exceptionalPlaymaking must not exceed assists.extraordinaryPlaymaking");
  }
  if (merged.attack.combinedContributions > merged.attack.extraordinaryContributions) {
    throw new Error("attack.combinedContributions must not exceed attack.extraordinaryContributions");
  }
  if (merged.rating.exceptional > merged.rating.perfect) throw new Error("rating.exceptional must not exceed rating.perfect");
  return merged;
}

function strip<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Reads the optional PERFORMANCE_THRESHOLDS JSON override. */
export function performanceConfigFromEnv(env: { PERFORMANCE_THRESHOLDS?: string }): PerformanceConfig {
  const raw = env.PERFORMANCE_THRESHOLDS?.trim();
  let override: unknown;
  if (raw) {
    try {
      override = JSON.parse(raw);
    } catch {
      throw new Error("PERFORMANCE_THRESHOLDS must be valid JSON.");
    }
  }
  return resolvePerformanceConfig(override);
}
