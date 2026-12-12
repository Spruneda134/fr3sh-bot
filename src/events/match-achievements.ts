import type { Match, DetectedEvent } from "../types/index.js";
import type { AchievementClaim } from "./achievement-types.js";
import { CLUB_PLAYER_RECORD_PERSONAL_KEY, RECORD_KEYS } from "./achievement-types.js";
import { recordClaim, type RecordBreak } from "./records.js";

const STREAK_KEYS: string[] = [RECORD_KEYS.winningStreak, RECORD_KEYS.unbeatenStreak];
const STREAK_EVENTS = new Set(["WINNING_STREAK", "UNBEATEN_STREAK"]);

export interface MatchAchievementInput {
  /** Events from the existing engine (result, performances, streaks). */
  events: DetectedEvent[];
  match: Match;
  clubName: string;
  recordBreaks: RecordBreak[];
  /** Player milestones crossed in this match, by player id. */
  milestones: Map<string, AchievementClaim[]>;
}

const withClaims = (event: DetectedEvent, claims: AchievementClaim[]): DetectedEvent => ({
  ...event,
  data: { ...event.data, claims: [...(Array.isArray(event.data.claims) ? event.data.claims : []), ...claims] }
});

/**
 * Folds records and player milestones into the match's existing events so one match never produces redundant
 * announcements: player claims join that player's performance event, match-level club records join the result
 * event, and whatever is left is combined into as few standalone events as possible. Ids are deterministic.
 */
export function mergeMatchAchievements(input: MatchAchievementInput): DetectedEvent[] {
  const { match, clubName } = input;
  const playerClaims = new Map<string, AchievementClaim[]>();
  const clubMatchClaims: AchievementClaim[] = [];
  const streakClaims: AchievementClaim[] = [];

  for (const [playerId, claims] of input.milestones) playerClaims.set(playerId, [...claims]);
  for (const brk of input.recordBreaks) {
    const claim = recordClaim(brk, match);
    if ((claim.kind === "personal_best" || claim.kind === "club_player_record") && brk.playerId) {
      playerClaims.set(brk.playerId, [...(playerClaims.get(brk.playerId) ?? []), claim]);
    } else if (STREAK_KEYS.includes(brk.key)) streakClaims.push(claim);
    else clubMatchClaims.push(claim);
  }
  // A club-wide record already says more than the same player's personal best for that statistic.
  for (const [playerId, claims] of playerClaims) {
    const covered = new Set(claims.filter(c => c.kind === "club_player_record").map(c => CLUB_PLAYER_RECORD_PERSONAL_KEY[c.metric]));
    playerClaims.set(playerId, claims.filter(c => !(c.kind === "personal_best" && covered.has(c.metric))));
  }

  // A streak record already says more than the plain streak announcement.
  const base = input.events.filter(e => !(STREAK_EVENTS.has(e.type) && streakClaims.length > 0));
  const merged: DetectedEvent[] = base.map(event => {
    const playerId = event.data.playerId === undefined ? undefined : String(event.data.playerId);
    if (playerId !== undefined && playerClaims.has(playerId)) {
      const claims = playerClaims.get(playerId)!;
      playerClaims.delete(playerId);
      return withClaims(event, claims);
    }
    if (event.type.startsWith("MATCH_") && clubMatchClaims.length > 0) {
      const claims = clubMatchClaims.splice(0, clubMatchClaims.length);
      return withClaims(event, claims);
    }
    return event;
  });

  const orphanRecords: AchievementClaim[] = [...clubMatchClaims, ...streakClaims];
  for (const [playerId, claims] of playerClaims) {
    const milestones = claims.filter(c => c.kind === "player_milestone");
    // A personal best without a performance event to attach to is recorded but never announced on its own.
    orphanRecords.push(...claims.filter(c => c.kind === "club_player_record"));
    if (milestones.length === 0) continue;
    const username = milestones[0]!.username ?? match.playerStats.find(p => p.playerId === playerId)?.username;
    merged.push({
      id: `player-milestone:${playerId}:${milestones.map(c => `${c.metric}-${c.threshold}`).join("+")}`,
      type: "PLAYER_MILESTONE",
      priority: 4,
      matchId: match.id,
      data: { clubName, playerId, username, claims: milestones }
    });
  }
  if (orphanRecords.length > 0) {
    merged.push({ id: `records:${match.id}`, type: "RECORD_BROKEN", priority: 3, matchId: match.id, data: { clubName, claims: orphanRecords } });
  }
  return merged;
}
