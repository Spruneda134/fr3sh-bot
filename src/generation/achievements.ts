import { CLUB_PLAYER_RECORD_PERSONAL_KEY, MILESTONE_LABELS, PLAYER_MILESTONE_LABELS, RECORD_KEYS, type AchievementClaim, type AchievementKind } from "../events/achievement-types.js";
import type { Match } from "../types/index.js";
import { divisionName, verifiedTransition, visibleDivisionNumber as divisionNumber } from "../divisions/divisions.js";

const KINDS: AchievementKind[] = ["promotion", "relegation", "best_division", "club_milestone", "player_milestone", "milestone_watch", "record", "personal_best", "club_player_record"];

/** Claims the bot derived itself; they must be labelled as tracked and are never EA-reported totals. */
const TRACKED_KINDS: AchievementKind[] = ["record", "personal_best", "club_player_record"];
const PLAYER_KINDS: AchievementKind[] = ["player_milestone", "personal_best", "club_player_record"];

const RECORD_LABELS: Record<string, string> = {
  [RECORD_KEYS.biggestVictory]: "biggest victory",
  [RECORD_KEYS.heaviestDefeat]: "heaviest defeat",
  [RECORD_KEYS.mostGoalsScored]: "most goals scored in a match",
  [RECORD_KEYS.highestScoringMatch]: "highest-scoring match",
  [RECORD_KEYS.winningStreak]: "longest winning streak",
  [RECORD_KEYS.unbeatenStreak]: "longest unbeaten streak",
  [RECORD_KEYS.playerGoals]: "goals in a match",
  [RECORD_KEYS.playerAssists]: "assists in a match",
  [RECORD_KEYS.playerContributions]: "goal contributions in a match",
  [RECORD_KEYS.playerSaves]: "saves in a match",
  [RECORD_KEYS.clubPlayerGoals]: "most goals by a player in a match",
  [RECORD_KEYS.clubPlayerAssists]: "most assists by a player in a match",
  [RECORD_KEYS.clubPlayerContributions]: "most goal contributions by a player in a match",
  [RECORD_KEYS.clubPlayerSaves]: "most saves by a goalkeeper in a match"
};

export interface AchievementFacts {
  kinds: AchievementKind[];
  /** Ready-to-use statements. The AI may rephrase them but may not add to them. */
  statements: string[];
  /** Numbers that belong to the event as a whole. */
  numbers: number[];
  /** Numbers that belong to one player, keyed by lowercase username. */
  playerNumbers: Record<string, number[]>;
  /** True when any claim is a locally tracked achievement, which must be labelled as such. */
  requiresTrackedLabel: boolean;
  /** Milestone thresholds that a milestone tweet must state. */
  thresholds: number[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionalNumber = (value: unknown) => value === undefined || (typeof value === "number" && Number.isFinite(value));

/** Returns the claims on an event, or null when they are malformed. An event without claims yields an empty list. */
export function parseClaims(data: Record<string, unknown>): AchievementClaim[] | null {
  if (data.claims === undefined) return [];
  if (!Array.isArray(data.claims)) return null;
  const claims: AchievementClaim[] = [];
  for (const raw of data.claims) {
    if (!isRecord(raw)) return null;
    if (!KINDS.includes(raw.kind as AchievementKind)) return null;
    if (raw.scope !== "ea_reported" && raw.scope !== "bot_tracked") return null;
    if (typeof raw.metric !== "string" || typeof raw.value !== "number" || !Number.isFinite(raw.value)) return null;
    if (!optionalNumber(raw.previous) || !optionalNumber(raw.delta) || !optionalNumber(raw.threshold) || !optionalNumber(raw.division)) return null;
    if (raw.divisionTransition !== undefined && (raw.kind !== (raw.divisionTransition as { direction?: unknown } | null)?.direction || !verifiedTransition(raw.divisionTransition))) return null;
    // Locally tracked statistics may never be presented as EA-reported totals, or the reverse.
    const tracked = TRACKED_KINDS.includes(raw.kind as AchievementKind);
    if (tracked && raw.scope !== "bot_tracked") return null;
    if (!tracked && raw.kind !== "player_milestone" && raw.scope !== "ea_reported") return null;
    if (PLAYER_KINDS.includes(raw.kind as AchievementKind) && (typeof raw.playerId !== "string" || typeof raw.username !== "string")) return null;
    if (raw.kind === "milestone_watch" && raw.playerId !== undefined && typeof raw.username !== "string") return null;
    claims.push(raw as unknown as AchievementClaim);
  }
  return claims;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Describes the verified move, or the destination alone; never prints a raw EA identifier or an unverified move. */
function movement(claim: AchievementClaim, add: (...values: Array<number | undefined>) => void): string {
  const verified = claim.divisionTransition ? verifiedTransition(claim.divisionTransition) : undefined;
  if (verified) {
    add(divisionNumber(verified.previous.rawValue), divisionNumber(verified.next.rawValue));
    return ` Moved from ${verified.previous.name} to ${verified.next.name}.`;
  }
  const name = divisionName(claim.division);
  if (name === undefined) return "";
  add(divisionNumber(claim.division));
  return ` Now in ${name}.`;
}

function bestDivisionStatement(club: string, claim: AchievementClaim): string {
  const now = divisionName(claim.value);
  if (now === undefined) return `${club} reached a new highest division.`;
  const before = divisionName(claim.previous);
  return `Highest division reached by ${club} is now ${now}${before ? `, previously ${before}` : ""}.`;
}
function describe(claim: AchievementClaim, club: string): { statement: string; numbers: number[] } {
  const numbers: number[] = [];
  const add = (...values: Array<number | undefined>) => values.forEach(v => { if (v !== undefined) numbers.push(v); });
  switch (claim.kind) {
    case "promotion": {
      add(claim.value, claim.previous, claim.delta);
      const gained = claim.delta && claim.delta > 1 ? `${claim.delta} promotions confirmed` : "Promotion confirmed";
      const division = movement(claim, add);
      return { statement: `${gained} for ${club}. EA lists ${plural(claim.value, "promotion")} in total.${division}`, numbers };
    }
    case "relegation": {
      add(claim.value, claim.previous, claim.delta);
      const lost = claim.delta && claim.delta > 1 ? `${claim.delta} relegations confirmed` : "Relegation confirmed";
      const division = movement(claim, add);
      return { statement: `${lost} for ${club}. EA lists ${plural(claim.value, "relegation")} in total.${division}`, numbers };
    }
    case "best_division":
      add(divisionNumber(claim.value), divisionNumber(claim.previous));
      return { statement: bestDivisionStatement(club, claim), numbers };
    case "club_milestone":
      add(claim.threshold);
      return { statement: `${club} reached ${claim.threshold} ${MILESTONE_LABELS[claim.metric] ?? claim.metric} (EA-reported club total).`, numbers };
    case "player_milestone":
      add(claim.threshold, claim.value);
      return {
        statement: claim.scope === "ea_reported"
          ? `${claim.username} has reached ${claim.threshold} ${PLAYER_MILESTONE_LABELS[claim.metric] ?? claim.metric}. EA reports ${claim.value} in total.`
          : `Tracked milestone: ${claim.username} reached ${claim.threshold} ${PLAYER_MILESTONE_LABELS[claim.metric] ?? claim.metric} in recorded matches.`,
        numbers
      };
    case "milestone_watch": {
      add(claim.value, claim.threshold);
      const label = claim.playerId ? PLAYER_MILESTONE_LABELS[claim.metric] : MILESTONE_LABELS[claim.metric];
      return { statement: `${claim.username ?? club}: ${claim.value} ${label ?? claim.metric}, with ${claim.threshold} in sight.`, numbers };
    }
    case "record": {
      add(claim.value, claim.previous);
      const label = RECORD_LABELS[claim.metric] ?? claim.metric;
      const score = claim.scoreline ? ` (${claim.scoreline})` : "";
      return { statement: `New tracked club record: ${label}: ${claim.value}${score}${claim.previous !== undefined ? `, previous tracked club record ${claim.previous}` : ""}.`, numbers };
    }
    case "club_player_record": {
      add(claim.value, claim.previous);
      const label = RECORD_LABELS[claim.metric] ?? claim.metric;
      return { statement: `New tracked club record, set by ${claim.username}: ${label}: ${claim.value}${claim.previous !== undefined ? `, previous tracked club record ${claim.previous}` : ""}.`, numbers };
    }
    case "personal_best": {
      add(claim.value, claim.previous);
      const label = RECORD_LABELS[claim.metric] ?? claim.metric;
      return {
        statement: `Tracked personal best for ${claim.username} (not a club record): ${label}: ${claim.value}${claim.previous !== undefined ? `, previous personal best ${claim.previous}` : ""}.`,
        numbers
      };
    }
  }
}

export function describeClaim(claim: AchievementClaim, club: string): string {
  return describe(claim, club).statement;
}

export function achievementFacts(claims: AchievementClaim[], club: string): AchievementFacts | undefined {
  if (claims.length === 0) return undefined;
  const facts: AchievementFacts = { kinds: [], statements: [], numbers: [], playerNumbers: {}, requiresTrackedLabel: false, thresholds: [] };
  for (const claim of claims) {
    const { statement, numbers } = describe(claim, club);
    if (!facts.kinds.includes(claim.kind)) facts.kinds.push(claim.kind);
    facts.statements.push(statement);
    if (claim.scope === "bot_tracked") facts.requiresTrackedLabel = true;
    if (claim.kind === "club_milestone" || claim.kind === "player_milestone" || claim.kind === "milestone_watch") facts.thresholds.push(claim.threshold ?? claim.value);
    if (claim.username) {
      const key = claim.username.toLowerCase();
      facts.playerNumbers[key] = [...(facts.playerNumbers[key] ?? []), ...numbers];
    } else {
      facts.numbers.push(...numbers);
    }
  }
  return facts;
}

/** Checks a claim against the stored match it is attached to; returns a reason when it does not hold. */
export function verifyClaimAgainstMatch(claim: AchievementClaim, match: Match): string | null {
  if (claim.playerId !== undefined) {
    const stats = match.playerStats.find(p => p.playerId === claim.playerId);
    if (!stats) return "the claimed player is not in the stored match";
    if (claim.username !== undefined && claim.username !== stats.username) return "the claimed player name does not match the stored player";
    if (claim.kind === "record") return "a team record cannot carry a player statistic (player record claim must be a personal best or club-wide individual record)";
    if (claim.kind === "personal_best" || claim.kind === "club_player_record") {
      const personalKey = CLUB_PLAYER_RECORD_PERSONAL_KEY[claim.metric] ?? claim.metric;
      const actual: Record<string, number | undefined> = {
        [RECORD_KEYS.playerGoals]: stats.goals,
        [RECORD_KEYS.playerAssists]: stats.assists,
        [RECORD_KEYS.playerContributions]: stats.goals !== undefined && stats.assists !== undefined ? stats.goals + stats.assists : undefined,
        [RECORD_KEYS.playerSaves]: stats.saves
      };
      if (actual[personalKey] !== claim.value) return "the claimed player record does not match the stored statistic";
    }
    return null;
  }
  if (claim.kind !== "record") return null;
  const margin = match.clubScore - match.opponentScore;
  const expected: Record<string, number | undefined> = {
    [RECORD_KEYS.biggestVictory]: margin > 0 ? margin : undefined,
    [RECORD_KEYS.heaviestDefeat]: margin < 0 ? -margin : undefined,
    [RECORD_KEYS.mostGoalsScored]: match.clubScore,
    [RECORD_KEYS.highestScoringMatch]: match.clubScore + match.opponentScore
  };
  if (claim.metric in expected) {
    if (expected[claim.metric] !== claim.value) return "the claimed match record does not match the stored score";
    if (claim.scoreline !== undefined && claim.scoreline !== `${match.clubScore}–${match.opponentScore}`) return "the claimed scoreline does not match the stored match";
  }
  return null;
}
