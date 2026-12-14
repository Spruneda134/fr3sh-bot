import type { CoverageGap, EaMemberState, PlayerDebutEvidence } from "../database/repository.js";
import type { DetectedEvent, Match, PlayerMatchStats } from "../types/index.js";
import { intersectsGap } from "./reconciliation.js";

export function debutConfirmations(raw: string): Record<string, string> {
  return raw.trim() ? JSON.parse(raw) as Record<string, string> : {};
}

export function eligibleDebut(input: {
  player: PlayerMatchStats; match: Match; name?: string; members: EaMemberState;
  evidence: PlayerDebutEvidence; gaps: CoverageGap[]; confirmed: boolean;
}): boolean {
  const { player, match, name, members, evidence } = input;
  const identity = members.identities.find(item => item.playerId === player.playerId);
  if (!name || !identity?.active || identity.gamertag !== player.username || !evidence.matchVerified
    || !evidence.newMember || !evidence.present || evidence.returned || evidence.nameCollision || evidence.previouslyPlayed
    || !evidence.baselineAt || !evidence.latestAt || !members.lastPollAt
    || Date.parse(evidence.baselineAt) >= Date.parse(match.completedAt)
    || Date.parse(evidence.latestAt) < Date.parse(match.completedAt)
    || Date.parse(evidence.latestAt) !== Date.parse(members.lastPollAt)
    || intersectsGap(evidence.baselineAt, match.completedAt, input.gaps)) return false;
  if (identity.trusted.appearances === undefined) return false;
  return input.confirmed || (identity.trusted.appearances === 1 && evidence.highestAppearances === 1);
}

export function makeDebutEvent(input: {
  player: PlayerMatchStats; match: Match; clubName: string; clubId: string; name: string;
  confirmed: boolean; performance?: DetectedEvent;
}): DetectedEvent {
  const { player, match, clubName, clubId, name, performance } = input;
  return {
    id: `player-debut:${clubId}:${player.playerId}`, type: "PLAYER_DEBUT", priority: 3, matchId: match.id,
    data: {
      ...performance?.data, clubName, playerId: player.playerId, username: name, opponentName: match.opponentName,
      clubScore: match.clubScore, opponentScore: match.opponentScore, competitionType: match.competitionType,
      goals: player.goals, assists: player.assists, rating: player.rating, saves: player.saves, cleanSheet: player.cleanSheet,
      debutKind: input.confirmed ? "confirmed" : "first_recorded"
    }
  };
}
