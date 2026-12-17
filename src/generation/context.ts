import type { DetectedEvent, Match } from "../types/index.js";
import { buildFactSheet, type FactSheet } from "./facts.js";
import type { EaMemberState, StoredSnapshot } from "../database/repository.js";
import type { MatchTimestampPolicy } from "../services/match-timestamp-policy.js";

export interface RecentMatchSummary {
  opponent: string;
  score: string;
  result: Match["result"];
  competition: Match["competitionType"];
}

export interface PlayerFormSummary {
  username: string;
  matches: number;
  goals?: number;
  assists?: number;
  averageRating?: number;
}

export interface GenerationStyle {
  tone: string;
  humor: "none" | "light" | "sharp";
  format: string;
}

export interface GenerationContext {
  club: { name: string; currentDivision?: number };
  currentMatch?: RecentMatchSummary;
  /** Previous competitive matches, newest first, excluding the current one. */
  recentMatches: RecentMatchSummary[];
  /** Newest first, including the current match, e.g. "W L L". */
  form?: string;
  confirmedStreak?: { type: "winning" | "losing" | "unbeaten"; length: number };
  recentPlayerPerformances: PlayerFormSummary[];
  /** The only facts the AI may state. */
  facts: FactSheet;
  recentTweets: string[];
  otherTweetsThisMatch: string[];
  style: GenerationStyle;
}

export interface ContextInput {
  event: DetectedEvent;
  clubName: string;
  /** Every known match, in any order. */
  matches: Match[];
  currentDivision?: number;
  timestampPolicy?: MatchTimestampPolicy;
  recentTweets?: string[];
  otherTweetsThisMatch?: string[];
  historical?: {
    members: EaMemberState;
    names: Map<string, string>;
    snapshots: StoredSnapshot[];
    intervals: { appearances: number; goals: number; assists: number };
    watchDistance: number;
  };
}

const PROFESSIONAL_TYPES = new Set(["WINNING_STREAK", "LOSING_STREAK", "UNBEATEN_STREAK", "SESSION_RECAP", "WEEKLY_RECAP", "PERFECT_RATING", "EXTRAORDINARY_GOALSCORING", "EXTRAORDINARY_GOALKEEPING", "FIVE_GOAL_PERFORMANCE", "CLUB_PROMOTION", "CLUB_RELEGATION", "CLUB_BEST_DIVISION", "CLUB_MILESTONE", "RECORD_BROKEN", "PLAYER_MILESTONE", "MILESTONE_WATCH"]);
const PLAYER_TYPES = new Set(["HAT_TRICK", "EXCEPTIONAL_PLAYMAKING", "EXCEPTIONAL_ATTACK", "EXCEPTIONAL_RATING", "EXCEPTIONAL_PASSING", "GOALKEEPING", ...PROFESSIONAL_TYPES]);

function hash(text: string): number {
  let h = 0;
  for (const char of text) h = (h * 31 + char.charCodeAt(0)) >>> 0;
  return h;
}

function summarize(match: Match): RecentMatchSummary {
  return {
    opponent: match.opponentName,
    score: `${match.clubScore}-${match.opponentScore}`,
    result: match.result,
    competition: match.competitionType
  };
}

export function chooseStyle(event: DetectedEvent, match?: Match): GenerationStyle {
  const h = hash(event.id);
  const margin = match ? match.clubScore - match.opponentScore : 0;
  const formats = [
    "single-line reaction (one or two short sentences)",
    "traditional full-time announcement: 'FULL TIME | <scoreline>' then one short line",
    "multiline statistical summary using the supplied statLines verbatim, then at most one short line",
    "humorous commentary, dry and short"
  ];
  const statFormat = formats[2]!;
  const format = event.data.playerId !== undefined && h % 3 !== 0 ? statFormat : formats[h % formats.length]!;
  const bucket = (h >>> 3) % 100;

  if (match?.competitionType === "playoff") return { tone: "professional and spirited, without inventing stakes or placement", humor: "none", format: "playoff match announcement" };
  if (event.type === "SESSION_RECAP" || event.type === "WEEKLY_RECAP") return { tone: "professional statistical summary", humor: "none", format: "compact recap" };
  if (PROFESSIONAL_TYPES.has(event.type)) return { tone: "professional, celebrating a major achievement", humor: "none", format: "announcement" };
  if (PLAYER_TYPES.has(event.type)) return { tone: "celebratory and supportive of the player", humor: bucket < 35 ? "light" : "none", format };
  if (event.type === "MATCH_WIN") {
    return margin >= 4
      ? { tone: "ruthless but respectful after a dominant win; never mock or personally attack opponents", humor: bucket < 60 ? "sharp" : "light", format }
      : { tone: "confident and competitive", humor: bucket < 40 ? "light" : "none", format };
  }
  if (event.type === "MATCH_LOSS") {
    return margin <= -3
      ? { tone: "self-deprecating after an embarrassing defeat", humor: bucket < 70 ? "sharp" : "light", format }
      : { tone: "brief, dry and accepting", humor: bucket < 40 ? "light" : "none", format };
  }
  if (event.type === "MATCH_DRAW") return { tone: "wry and measured", humor: "light", format };
  return { tone: "confident and competitive", humor: "none", format };
}

function confirmedStreak(history: Match[]): GenerationContext["confirmedStreak"] {
  // history is newest first. A streak is only confirmed if a match before it breaks it.
  const count = (predicate: (m: Match) => boolean) => {
    let n = 0;
    while (n < history.length && predicate(history[n]!)) n++;
    return n < history.length ? n : 0;
  };
  const wins = count(m => m.result === "win");
  if (wins >= 3) return { type: "winning", length: wins };
  const losses = count(m => m.result === "loss");
  if (losses >= 3) return { type: "losing", length: losses };
  const unbeaten = count(m => m.result !== "loss");
  if (unbeaten >= 5) return { type: "unbeaten", length: unbeaten };
  return undefined;
}

function playerForm(matches: Match[]): PlayerFormSummary[] {
  const byPlayer = new Map<string, { username: string; matches: number; goals: number[]; assists: number[]; ratings: number[] }>();
  for (const match of matches) {
    for (const p of match.playerStats) {
      const entry = byPlayer.get(p.playerId) ?? { username: p.username, matches: 0, goals: [], assists: [], ratings: [] };
      entry.matches++;
      if (p.goals !== undefined) entry.goals.push(p.goals);
      if (p.assists !== undefined) entry.assists.push(p.assists);
      if (p.rating !== undefined) entry.ratings.push(p.rating);
      byPlayer.set(p.playerId, entry);
    }
  }
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  return [...byPlayer.values()].map(entry => ({
    username: entry.username,
    matches: entry.matches,
    // Totals are only reported when the stat was supplied for every one of those matches.
    goals: entry.goals.length === entry.matches ? sum(entry.goals) : undefined,
    assists: entry.assists.length === entry.matches ? sum(entry.assists) : undefined,
    averageRating: entry.ratings.length === entry.matches ? Math.round((sum(entry.ratings) / entry.ratings.length) * 10) / 10 : undefined
  }));
}

export function buildGenerationContext(input: ContextInput): GenerationContext {
  const { event } = input;
  const teamRecap = event.type === "SESSION_RECAP" || event.type === "WEEKLY_RECAP";
  const competitive = input.matches
    .filter(m => m.completed && m.competitionType !== "friendly")
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  const current = event.matchId ? input.matches.find(m => m.id === event.matchId) : undefined;
  // Only matches up to and including the current one count as "history"; later matches must not leak backwards.
  const history = current ? competitive.filter(m => m.completedAt <= current.completedAt) : competitive;
  const recent = history.slice(0, 5);
  const previous = history.filter(m => m.id !== current?.id).slice(0, 5);

  const context: GenerationContext = {
    club: { name: input.clubName, currentDivision: input.currentDivision },
    currentMatch: current ? summarize(current) : undefined,
    recentMatches: previous.map(summarize),
    form: recent.length > 0 ? recent.map(m => m.result === "win" ? "W" : m.result === "loss" ? "L" : "D").join(" ") : undefined,
    confirmedStreak: confirmedStreak(history),
    recentPlayerPerformances: teamRecap ? [] : playerForm(recent),
    facts: buildFactSheet({ event, clubName: input.clubName, matches: input.matches, currentDivision: input.currentDivision, timestampPolicy: input.timestampPolicy }),
    recentTweets: teamRecap ? [] : (input.recentTweets ?? []).slice(0, 8),
    otherTweetsThisMatch: teamRecap ? [] : input.otherTweetsThisMatch ?? [],
    style: chooseStyle(event, current)
  };
  if (context.facts.verified && input.historical) {
    const { members, names, snapshots, intervals, watchDistance } = input.historical;
    const background: NonNullable<FactSheet["historicalContext"]> = {};
    const playerId = typeof event.data.playerId === "string" ? event.data.playerId : undefined;
    if (playerId && names.get(playerId) === event.data.username) {
      const identity = members.identities.find(item => item.playerId === playerId && item.active);
      if (identity) {
        const { appearances, goals, assists } = identity.trusted;
        if (appearances !== undefined || goals !== undefined || assists !== undefined) {
          background.eaPlayer = { appearances, goals, assists, scope: "unverified" };
        }
        for (const metric of ["appearances", "goals", "assists"] as const) {
          const value = identity.trusted[metric];
          if (value === undefined) continue;
          const threshold = (Math.floor(value / intervals[metric]) + 1) * intervals[metric];
          if (threshold - value <= watchDistance) {
            background.upcoming = { metric, current: value, threshold };
            break;
          }
        }
      }
      const form = playerForm(recent).find(item => item.username === names.get(playerId));
      if (form) background.playerForm = { matches: form.matches, goals: form.goals, assists: form.assists, averageRating: form.averageRating };
    } else if (event.type.startsWith("MATCH_") || event.type.startsWith("CLUB_")) {
      const eligible = snapshots.filter(snapshot => !current || snapshot.at <= current.completedAt);
      const latest = eligible[0];
      if (latest) {
        const pick = (field: "gamesPlayed" | "wins" | "goalsFor") => latest.anomalies.includes(field) ? undefined : latest.snapshot[field];
        const club = { gamesPlayed: pick("gamesPlayed"), wins: pick("wins"), goalsFor: pick("goalsFor") };
        if (Object.values(club).some(value => value !== undefined)) background.club = club;
        const previous = eligible[1];
        if (previous) {
          const changes: NonNullable<FactSheet["historicalContext"]>["recentClubChanges"] = {};
          for (const field of ["promotions", "relegations"] as const) {
            const value = latest.snapshot[field];
            const old = previous.snapshot[field];
            if (!latest.anomalies.includes(field) && !previous.anomalies.includes(field) && value !== undefined && old !== undefined && value > old) changes[field] = value - old;
          }
          if (Object.keys(changes).length) background.recentClubChanges = changes;
        }
      }
    }
    if (Object.keys(background).length) context.facts.historicalContext = background;
  }
  return JSON.parse(JSON.stringify(context)) as GenerationContext;
}
