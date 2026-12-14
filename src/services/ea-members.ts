import type { EaMemberState, EaPlayerIdentity } from "../database/repository.js";
import type { DetectedEvent, EaMemberStats, Match } from "../types/index.js";
import type { AchievementClaim } from "../events/achievement-types.js";

type Metric = "appearances" | "goals" | "assists";
type NumericField = Exclude<{
  [K in keyof EaMemberStats]: NonNullable<EaMemberStats[K]> extends number ? K : never
}[keyof EaMemberStats], undefined>;

const numericFields: NumericField[] = [
  "appearances", "goals", "assists", "averageRating", "playerOfTheMatch", "cleanSheetsDefender",
  "cleanSheetsGoalkeeper", "winRate", "shotSuccessRate", "passesMade", "passSuccessRate", "tacklesMade",
  "tackleSuccessRate", "redCards", "proPosition", "proOverall"
];
const sharedFields = new Set<NumericField>(["appearances", "goals", "assists", "averageRating", "playerOfTheMatch", "proPosition"]);
const monotonic = new Set<NumericField>([
  "appearances", "goals", "assists", "playerOfTheMatch", "cleanSheetsDefender", "cleanSheetsGoalkeeper",
  "passesMade", "tacklesMade", "redCards"
]);
const metrics: Metric[] = ["appearances", "goals", "assists"];

export function hasAutomationReference(text: string): boolean {
  return /\b(?:bots?|robots?|ai|artificial intelligence|automated|automatic(?:ally)?|automation|tracking software|tracking system|software that tracks)\b/i.test(text);
}

export function characterOverrides(raw: string): Record<string, string> {
  return raw.trim() ? JSON.parse(raw) as Record<string, string> : {};
}

function safeName(value: string | undefined): string | undefined {
  const name = value?.trim();
  if (!name || name.length > 64 || name.includes("@") || [...name].some(char => char.charCodeAt(0) < 32)
    || hasAutomationReference(name)) return undefined;
  return name;
}

function uniqueCandidates(state: EaMemberState): Map<string, string> {
  const counts = new Map<string, number>();
  for (const candidate of state.candidates) {
    const key = candidate.gamertag.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(state.candidates.filter(candidate => counts.get(candidate.gamertag.toLowerCase()) === 1)
    .map(candidate => [candidate.playerId, candidate.gamertag]));
}

/** No existing binding may silently move to a different match ID or gamertag. */
export function publicPlayerNames(state: EaMemberState, overrides: Record<string, string>): Map<string, string> {
  const candidates = uniqueCandidates(state);
  const identities = new Map(state.identities.map(identity => [identity.playerId, identity]));
  const claimed = new Map(state.identities.map(identity => [identity.gamertag.toLowerCase(), identity.playerId]));
  const names = new Map<string, string>();
  for (const [playerId, gamertag] of candidates) {
    const identity = identities.get(playerId);
    if (identity && (!identity.active || identity.gamertag !== gamertag)) continue;
    if (claimed.has(gamertag.toLowerCase()) && claimed.get(gamertag.toLowerCase()) !== playerId) continue;
    const override = Object.hasOwn(overrides, playerId) ? overrides[playerId] : undefined;
    const name = safeName(override ?? identity?.characterName);
    if (name) names.set(playerId, name);
  }
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  const bindings = [...state.candidates, ...state.identities];
  for (const [playerId, name] of names) {
    if ((counts.get(name.toLowerCase()) ?? 0) > 1
      || bindings.some(binding => binding.playerId !== playerId && binding.gamertag.toLowerCase() === name.toLowerCase())) names.delete(playerId);
  }
  return names;
}

export function publicCopyProblem(text: string, state: EaMemberState, names: Map<string, string>): string | undefined {
  if (hasAutomationReference(text)) return "public copy refers to automation";
  const lower = text.toLowerCase();
  for (const { playerId, gamertag } of [...state.candidates, ...state.identities]) {
    if (gamertag && names.get(playerId)?.toLowerCase() !== gamertag.toLowerCase() && lower.includes(gamertag.toLowerCase())) {
      return "public copy contains an internal gamertag";
    }
  }
  return undefined;
}

export function safeRecentTweets(tweets: string[], state: EaMemberState, names: Map<string, string>): string[] {
  return tweets.filter(tweet => !publicCopyProblem(tweet, state, names));
}

/** Public facts are built from this copy only; the original match keeps internal IDs and gamertags. */
export function publicMatches(matches: Match[], names: Map<string, string>): Match[] {
  return matches.map(match => ({
    ...match,
    raw: null,
    playerStats: match.playerStats.flatMap(player => {
      const username = names.get(player.playerId);
      return username ? [{ ...player, username }] : [];
    })
  }));
}

export interface MemberEvaluation {
  identities: EaPlayerIdentity[];
  events: DetectedEvent[];
  warnings: string[];
}

export function evaluateMembers(input: {
  state: EaMemberState;
  memberStats?: EaMemberStats[];
  careerStats?: EaMemberStats[];
  overrides: Record<string, string>;
  clubId: string;
  clubName: string;
  intervals: Record<Metric, number>;
  watchDistance: number;
  watchEnabled: boolean;
  announcementsEnabled: boolean;
}): MemberEvaluation {
  const { state, memberStats, careerStats } = input;
  const identities = new Map(state.identities.map(identity => [identity.playerId, structuredClone(identity)]));
  const candidates = uniqueCandidates(state);
  const memberByName = new Map(memberStats?.map(member => [member.gamertag, member]));
  const careerByName = new Map(careerStats?.map(member => [member.gamertag, member]));
  const ownerByName = new Map(state.identities.map(identity => [identity.gamertag.toLowerCase(), identity.playerId]));
  const events: DetectedEvent[] = [];
  const warnings: string[] = [];
  if (candidates.size < state.candidates.length) warnings.push("Duplicate match-player gamertags were withheld.");
  if (memberStats && careerStats
    && (memberStats.some(member => !careerByName.has(member.gamertag)) || careerStats.some(member => !memberByName.has(member.gamertag)))) {
    warnings.push("EA member endpoint rosters disagree; affected totals were withheld.");
  }

  for (const identity of identities.values()) {
    if (candidates.get(identity.playerId) !== identity.gamertag) {
      if (identity.active) warnings.push("A changed or ambiguous member identity was withheld.");
      identity.active = false;
    }
    else if (memberStats) identity.active = memberByName.has(identity.gamertag);
  }
  if (memberStats) {
    for (const [playerId, gamertag] of candidates) {
      const member = memberByName.get(gamertag);
      if (!member) continue;
      const existing = identities.get(playerId);
      const owner = ownerByName.get(gamertag.toLowerCase());
      if ((existing && existing.gamertag !== gamertag) || (owner !== undefined && owner !== playerId)) {
        warnings.push("A changed or conflicting member identity was withheld.");
        continue;
      }
      const identity = existing ?? { playerId, gamertag, active: true, trusted: {}, milestoneBasis: {}, watchTargets: {} };
      identity.active = true;
      identity.characterName = safeName(member.characterName);
      identities.set(playerId, identity);
      ownerByName.set(gamertag.toLowerCase(), playerId);
    }
  }

  const resolvedNames = publicPlayerNames({ ...state, identities: [...identities.values()] }, input.overrides);
  for (const [playerId, gamertag] of candidates) {
    const identity = identities.get(playerId);
    if (!identity || !identity.active || identity.gamertag !== gamertag) continue;
    const member = memberByName.get(gamertag);
    const career = careerByName.get(gamertag);
    const accepted = new Set<NumericField>();
    for (const field of numericFields) {
      const fromMember = member?.[field];
      const fromCareer = career?.[field];
      if (sharedFields.has(field) && (fromMember === undefined || fromCareer === undefined || fromMember !== fromCareer)) {
        if (fromMember !== undefined && fromCareer !== undefined && fromMember !== fromCareer) warnings.push(`EA member endpoints disagree on ${field}.`);
        continue;
      }
      const value = fromMember ?? fromCareer;
      const previous = identity.trusted[field];
      if (value === undefined) continue;
      if (monotonic.has(field) && previous !== undefined && value < previous) {
        warnings.push(`EA ${field} decreased; the last trusted value was retained.`);
        continue;
      }
      identity.trusted[field] = value;
      accepted.add(field);
    }
    if (member?.favoritePosition && (!career?.favoritePosition || member.favoritePosition === career.favoritePosition)) {
      identity.trusted.favoritePosition = member.favoritePosition;
    }
    const name = resolvedNames.get(playerId);
    for (const metric of metrics) {
      if (!accepted.has(metric)) continue;
      const current = identity.trusted[metric];
      if (current === undefined) continue;
      const previous = identity.milestoneBasis[metric];
      if (previous === undefined) {
        identity.milestoneBasis[metric] = current;
        continue;
      }
      if (!input.announcementsEnabled) {
        identity.milestoneBasis[metric] = current;
        continue;
      }
      if (!name || current < previous) continue;
      const interval = input.intervals[metric];
      const first = (Math.floor(previous / interval) + 1) * interval;
      const count = current >= first ? Math.floor((current - first) / interval) + 1 : 0;
      if (count > 1000) {
        warnings.push(`EA ${metric} increased across too many milestones; the baseline was retained for review.`);
        continue;
      }
      for (let threshold = first; threshold <= current; threshold += interval) {
        const claim: AchievementClaim = { kind: "player_milestone", scope: "ea_reported", metric, value: current, previous, threshold, playerId, username: name };
        events.push({
          id: `ea-player-milestone:${input.clubId}:${playerId}:${metric}:${threshold}`, type: "PLAYER_MILESTONE", priority: 3,
          data: { clubName: input.clubName, playerId, username: name, claims: [claim] }
        });
      }
      const next = (Math.floor(current / interval) + 1) * interval;
      if (input.watchEnabled && next - current <= input.watchDistance && (identity.watchTargets[metric] ?? 0) < next) {
        const claim: AchievementClaim = { kind: "milestone_watch", scope: "ea_reported", metric, value: current, threshold: next, playerId, username: name };
        events.push({
          id: `ea-player-watch:${input.clubId}:${playerId}:${metric}:${next}`, type: "MILESTONE_WATCH", priority: 5,
          data: { clubName: input.clubName, playerId, username: name, claims: [claim] }
        });
        identity.watchTargets[metric] = next;
      }
      identity.milestoneBasis[metric] = current;
    }
  }
  return { identities: [...identities.values()], events, warnings };
}
