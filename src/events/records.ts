import type { AchievementConfig } from "../config/achievements.js";
import type { Match } from "../types/index.js";
import { CLUB_PLAYER_RECORD_PERSONAL_KEY, RECORD_KEYS, type AchievementClaim } from "./achievement-types.js";

export interface RecordEntry {
  value: number;
  matchId?: string;
}

/** Keyed by recordKey(); mirrors the club_records / player_records tables. */
export type RecordBook = Map<string, RecordEntry>;

export interface RecordCandidate {
  scope: "club" | "player";
  key: string;
  playerId?: string;
  username?: string;
  value: number;
  matchId: string;
  achievedAt: string;
}

export interface RecordBreak extends RecordCandidate {
  previous: number;
}

export const recordKey = (scope: "club" | "player", key: string, playerId?: string) => `${scope}:${scope === "club" ? "" : playerId ?? ""}:${key}`;

const SCOREDASH = "–";

export interface EligibilityOptions {
  postFriendlyMatches: boolean;
}

/** Forfeit mappings are unconfirmed, so forfeited matches never set or break records. */
export function recordEligible(match: Match, options: EligibilityOptions): boolean {
  if (!match.completed || match.forfeitedByClub || match.forfeitedByOpponent) return false;
  return match.competitionType !== "friendly" || options.postFriendlyMatches;
}

const chronological = (matches: Match[]) => [...matches].sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.id.localeCompare(b.id));

/**
 * Length of the current streak after each match, or 0 when the streak is not confirmed. A streak is confirmed only
 * if a known match before it broke the previous run; a run that begins at the start of the known history, or right
 * after a forfeited match, may have started earlier and is therefore not counted.
 */
export function confirmedStreaks(matches: Match[], kind: "win" | "unbeaten" | "loss", options: EligibilityOptions): Map<string, number> {
  const lengths = new Map<string, number>();
  let run = 0;
  let confirmed = false;
  let nextConfirmed = false;
  for (const match of chronological(matches)) {
    if (!match.completed || (match.competitionType === "friendly" && !options.postFriendlyMatches)) continue;
    if (match.forfeitedByClub || match.forfeitedByOpponent) {
      run = 0;
      nextConfirmed = false;
      lengths.set(match.id, 0);
      continue;
    }
    const extends_ = kind === "win" ? match.result === "win" : kind === "loss" ? match.result === "loss" : match.result !== "loss";
    if (extends_) {
      if (run === 0) confirmed = nextConfirmed;
      run++;
      lengths.set(match.id, confirmed ? run : 0);
    } else {
      run = 0;
      nextConfirmed = true;
      lengths.set(match.id, 0);
    }
  }
  return lengths;
}

/** Single-match record values (no streaks). */
export function matchCandidates(match: Match): RecordCandidate[] {
  const base = { matchId: match.id, achievedAt: match.completedAt };
  const margin = match.clubScore - match.opponentScore;
  const candidates: RecordCandidate[] = [
    { ...base, scope: "club", key: RECORD_KEYS.mostGoalsScored, value: match.clubScore },
    { ...base, scope: "club", key: RECORD_KEYS.highestScoringMatch, value: match.clubScore + match.opponentScore }
  ];
  if (margin > 0) candidates.push({ ...base, scope: "club", key: RECORD_KEYS.biggestVictory, value: margin });
  if (margin < 0) candidates.push({ ...base, scope: "club", key: RECORD_KEYS.heaviestDefeat, value: -margin });
  for (const p of match.playerStats) {
    const player = { ...base, scope: "player" as const, playerId: p.playerId, username: p.username };
    // Missing statistics never produce a candidate.
    if (p.goals !== undefined) candidates.push({ ...player, key: RECORD_KEYS.playerGoals, value: p.goals });
    if (p.assists !== undefined) candidates.push({ ...player, key: RECORD_KEYS.playerAssists, value: p.assists });
    if (p.goals !== undefined && p.assists !== undefined) candidates.push({ ...player, key: RECORD_KEYS.playerContributions, value: p.goals + p.assists });
    if (p.saves !== undefined) candidates.push({ ...player, key: RECORD_KEYS.playerSaves, value: p.saves });
  }
  candidates.push(...clubPlayerCandidates(match, base));
  return candidates;
}

/** Club-wide individual records: only the best value in the match (all tied holders) can be a candidate. */
function clubPlayerCandidates(match: Match, base: { matchId: string; achievedAt: string }): RecordCandidate[] {
  const out: RecordCandidate[] = [];
  const add = (key: string, values: Array<{ playerId: string; username: string; value: number }>) => {
    if (values.length === 0) return;
    const best = Math.max(...values.map(v => v.value));
    for (const v of values.filter(x => x.value === best)) {
      out.push({ ...base, scope: "club", key, playerId: v.playerId, username: v.username, value: v.value });
    }
  };
  const who = (p: { playerId: string; username: string }) => ({ playerId: p.playerId, username: p.username });
  add(RECORD_KEYS.clubPlayerGoals, match.playerStats.filter(p => p.goals !== undefined).map(p => ({ ...who(p), value: p.goals! })));
  add(RECORD_KEYS.clubPlayerAssists, match.playerStats.filter(p => p.assists !== undefined).map(p => ({ ...who(p), value: p.assists! })));
  add(RECORD_KEYS.clubPlayerContributions, match.playerStats.filter(p => p.goals !== undefined && p.assists !== undefined).map(p => ({ ...who(p), value: p.goals! + p.assists! })));
  add(RECORD_KEYS.clubPlayerSaves, match.playerStats.filter(p => p.saves !== undefined).map(p => ({ ...who(p), value: p.saves! })));
  return out;
}

function streakCandidates(match: Match, winStreaks: Map<string, number>, unbeatenStreaks: Map<string, number>): RecordCandidate[] {
  const base = { matchId: match.id, achievedAt: match.completedAt, scope: "club" as const };
  const out: RecordCandidate[] = [];
  const wins = winStreaks.get(match.id) ?? 0;
  const unbeaten = unbeatenStreaks.get(match.id) ?? 0;
  if (wins > 0) out.push({ ...base, key: RECORD_KEYS.winningStreak, value: wins });
  if (unbeaten > 0) out.push({ ...base, key: RECORD_KEYS.unbeatenStreak, value: unbeaten });
  return out;
}

/** Highest value per key over the given history; ties keep the earliest match. Used to establish records silently. */
export function seedRecords(history: Match[], options: EligibilityOptions): RecordBook {
  const book: RecordBook = new Map();
  const ordered = chronological(history);
  const wins = confirmedStreaks(ordered, "win", options);
  const unbeaten = confirmedStreaks(ordered, "unbeaten", options);
  for (const match of ordered) {
    if (!recordEligible(match, options)) continue;
    for (const c of [...matchCandidates(match), ...streakCandidates(match, wins, unbeaten)]) {
      const key = recordKey(c.scope, c.key, c.playerId);
      if (!book.has(key) || c.value > book.get(key)!.value) book.set(key, { value: c.value, matchId: c.matchId });
    }
  }
  return book;
}

export interface RecordEvaluation {
  /** Every raised or newly established value; persisted atomically with the match. */
  updates: RecordCandidate[];
  /** Only records that beat an existing value and meet the configured minimum. */
  breaks: RecordBreak[];
}

const MINIMUMS: Record<string, keyof AchievementConfig["recordMinimums"]> = {
  [RECORD_KEYS.biggestVictory]: "biggestVictory",
  [RECORD_KEYS.heaviestDefeat]: "heaviestDefeat",
  [RECORD_KEYS.mostGoalsScored]: "mostGoalsScored",
  [RECORD_KEYS.highestScoringMatch]: "highestScoringMatch",
  [RECORD_KEYS.winningStreak]: "winningStreak",
  [RECORD_KEYS.unbeatenStreak]: "unbeatenStreak",
  [RECORD_KEYS.playerGoals]: "playerGoals",
  [RECORD_KEYS.playerAssists]: "playerAssists",
  [RECORD_KEYS.playerContributions]: "playerContributions",
  [RECORD_KEYS.playerSaves]: "playerSaves",
  [RECORD_KEYS.clubPlayerGoals]: "playerGoals",
  [RECORD_KEYS.clubPlayerAssists]: "playerAssists",
  [RECORD_KEYS.clubPlayerContributions]: "playerContributions",
  [RECORD_KEYS.clubPlayerSaves]: "playerSaves"
};

/**
 * Evaluates one match against the current record book and updates the book in place. A missing record is
 * established silently; only a later, strictly larger value is announced. Extending the streak that set the
 * current record is announced only on multiples of five to avoid a tweet per win.
 */
export function evaluateRecords(input: {
  book: RecordBook;
  match: Match;
  /** Every known match up to and including this one. */
  history: Match[];
  config: AchievementConfig;
  options: EligibilityOptions;
}): RecordEvaluation {
  const { book, match, history, config, options } = input;
  const evaluation: RecordEvaluation = { updates: [], breaks: [] };
  if (!recordEligible(match, options)) return evaluation;

  const ordered = chronological(history.some(m => m.id === match.id) ? history : [...history, match]);
  const winStreaks = confirmedStreaks(ordered, "win", options);
  const unbeatenStreaks = confirmedStreaks(ordered, "unbeaten", options);
  const index = ordered.findIndex(m => m.id === match.id);
  const previousMatchId = ordered.slice(0, index).reverse()
    .find(m => m.completed && (m.competitionType !== "friendly" || options.postFriendlyMatches))?.id;
  const before = new Map(book);
  for (const c of [...matchCandidates(match), ...streakCandidates(match, winStreaks, unbeatenStreaks)]) {
    const key = recordKey(c.scope, c.key, c.playerId);
    // Compare with the book as it was before this match so one match cannot "break" a record it just set.
    const existing = before.get(key);
    if (existing && c.value <= existing.value) continue;
    book.set(key, { value: c.value, matchId: c.matchId });
    evaluation.updates.push(c);
    if (!existing) continue;

    const isStreak = c.key === RECORD_KEYS.winningStreak || c.key === RECORD_KEYS.unbeatenStreak;
    const extendsOwnStreak = isStreak && existing.matchId !== undefined && existing.matchId === previousMatchId;
    if (extendsOwnStreak && c.value % 5 !== 0) continue;
    if (c.value < config.recordMinimums[MINIMUMS[c.key]!]) continue;
    evaluation.breaks.push({ ...c, previous: existing.value });
  }
  return evaluation;
}

export function recordClaim(brk: RecordBreak, match: Match): AchievementClaim {
  const scoreline = `${match.clubScore}${SCOREDASH}${match.opponentScore}`;
  const matchLevel = brk.key === RECORD_KEYS.biggestVictory || brk.key === RECORD_KEYS.heaviestDefeat
    || brk.key === RECORD_KEYS.mostGoalsScored || brk.key === RECORD_KEYS.highestScoringMatch;
  // Three distinct claim kinds so a personal best is never worded as a club-wide record.
  const kind = brk.scope === "player" ? "personal_best" : brk.key in CLUB_PLAYER_RECORD_PERSONAL_KEY ? "club_player_record" : "record";
  return {
    kind,
    scope: "bot_tracked",
    metric: brk.key,
    value: brk.value,
    previous: brk.previous,
    playerId: brk.playerId,
    username: brk.username,
    ...(matchLevel ? { scoreline } : {})
  };
}
