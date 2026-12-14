import type { AchievementConfig } from "../config/achievements.js";
import type { StoredSnapshot } from "../database/repository.js";
import type { ClubSnapshot, DetectedEvent } from "../types/index.js";
import type { AchievementClaim } from "./achievement-types.js";

export function clubMilestoneWatches(input: {
  history: StoredSnapshot[];
  latest: ClubSnapshot;
  anomalies: string[];
  config: AchievementConfig;
  clubId: string;
  clubName: string;
  distance: number;
}): DetectedEvent[] {
  const previous = input.history[0];
  if (!previous) return [];
  const fields = [
    { field: "gamesPlayed", metric: "matches" },
    { field: "wins", metric: "wins" },
    { field: "goalsFor", metric: "goals" },
    { field: "promotions", metric: "promotions" },
    { field: "cleanSheets", metric: "cleanSheets" }
  ] as const;
  const events: DetectedEvent[] = [];
  for (const { field, metric } of fields) {
    const current = input.latest[field];
    const before = previous.snapshot[field];
    if (current === undefined || before === undefined || !Number.isInteger(current) || !Number.isInteger(before)
      || current < 0 || current < before || input.anomalies.includes(field) || previous.anomalies.includes(field)) continue;
    const threshold = input.config.clubMilestones[metric]
      .filter(value => value > current && value - current <= input.distance)
      .sort((a, b) => a - b)[0];
    if (threshold === undefined) continue;
    const claim: AchievementClaim = { kind: "milestone_watch", scope: "ea_reported", metric, value: current, threshold };
    events.push({
      id: `club-watch:${input.clubId}:${metric}:${threshold}`, type: "MILESTONE_WATCH", priority: 5,
      data: { clubName: input.clubName, claims: [claim] }
    });
  }
  return events;
}
