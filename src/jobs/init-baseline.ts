import type { ClubSnapshot, Match } from "../types/index.js";
import type { ClubsProvider } from "../providers/provider.interface.js";
import type { BaselineResult, BotRepository } from "../database/repository.js";

export interface BaselinePlan {
  matches: Match[];
  snapshot?: ClubSnapshot;
  oldestMatchAt?: string;
  newestMatchAt?: string;
}

export class BaselineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineError";
  }
}

/** Read-only: gathers what a baseline would store. Nothing is written. */
export async function planBaseline(provider: ClubsProvider, options: { verifyClub?: () => Promise<{ verified: boolean; reason?: string }> } = {}): Promise<BaselinePlan> {
  if (options.verifyClub) {
    const verification = await options.verifyClub();
    if (!verification.verified) throw new BaselineError(`Club identity could not be verified; refusing to baseline. ${verification.reason ?? ""}`.trim());
  }
  const matches = (await provider.getRecentMatches()).filter(match => match.completed);
  const snapshot = await provider.getClub().catch(() => undefined);
  const times = matches.map(match => match.completedAt).sort();
  return { matches, snapshot, oldestMatchAt: times[0], newestMatchAt: times[times.length - 1] };
}

/**
 * Stores the plan as baseline history only. No events, queue items, tweets, milestones, records, promotion or
 * relegation announcements are generated; matches before the activation timestamp can never be announced later.
 */
export async function applyBaseline(repository: BotRepository, plan: BaselinePlan, options: { now?: string; force?: boolean } = {}): Promise<BaselineResult> {
  await repository.ensureClub();
  return repository.initializeBaseline({ matches: plan.matches, snapshot: plan.snapshot, now: options.now, force: options.force });
}

export function renderBaselinePlan(plan: BaselinePlan, confirmed: boolean): string {
  return [
    confirmed ? "Historical baseline" : "Historical baseline - DRY RUN (nothing has been written)",
    `Matches available from EA: ${plan.matches.length} (EA only exposes recent matches; this is NOT the full club history)`,
    `Oldest / newest: ${plan.oldestMatchAt ?? "n/a"} / ${plan.newestMatchAt ?? "n/a"}`,
    `Club statistics snapshot: ${plan.snapshot ? "available" : "unavailable"}`,
    "No tweets, events, milestones, records, promotions or relegations will be generated from this baseline.",
    "EA-reported career totals are unavailable and are not populated; locally tracked totals start at the activation time.",
    confirmed ? "" : "Re-run with --confirm to write the baseline to the configured Supabase project."
  ].filter(Boolean).join("\n");
}
