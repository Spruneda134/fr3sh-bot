import { MAX_TWEET_WEIGHT, weightedTweetLength } from "../generation/tweet-length.js";
import type { Match } from "../types/index.js";

export type StandoutCategory =
  | "goals"
  | "assists"
  | "rating"
  | "saves"
  | "tackles"
  | "cleanSheets"
  | "playerOfTheMatch";

export interface PlayerStandoutLeader {
  category: StandoutCategory;
  playerIds: string[];
  names: string[];
  value: number;
}

interface PlayerTally {
  playerId: string;
  appearances: number;
  goals: number;
  assists: number;
  ratingTotal: number;
  ratingAppearances: number;
  saves: number;
  tackles: number;
  cleanSheets: number;
  playerOfTheMatch: number;
  complete: Record<StandoutCategory, boolean>;
}

const CATEGORY_LABELS: Record<StandoutCategory, string> = {
  goals: "⚽ Goals",
  assists: "🅰️ Assists",
  rating: "⭐ Avg. rating",
  saves: "🧤 Saves",
  tackles: "🛡️ Tackles",
  cleanSheets: "🧤 Clean sheets",
  playerOfTheMatch: "🏆 MOTM"
};

function tallyFor(playerId: string): PlayerTally {
  return {
    playerId,
    appearances: 0,
    goals: 0,
    assists: 0,
    ratingTotal: 0,
    ratingAppearances: 0,
    saves: 0,
    tackles: 0,
    cleanSheets: 0,
    playerOfTheMatch: 0,
    complete: {
      goals: true,
      assists: true,
      rating: true,
      saves: true,
      tackles: true,
      cleanSheets: true,
      playerOfTheMatch: true
    }
  };
}

function addKnown(
  tally: PlayerTally,
  category: StandoutCategory,
  value: number | boolean | undefined
): void {
  if (category === "cleanSheets" || category === "playerOfTheMatch") {
    if (typeof value !== "boolean") {
      tally.complete[category] = false;
      return;
    }
    if (category === "cleanSheets") tally.cleanSheets += value ? 1 : 0;
    else tally.playerOfTheMatch += value ? 1 : 0;
    return;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0
    || (category === "rating" ? value > 10 : !Number.isSafeInteger(value))) {
    tally.complete[category] = false;
    return;
  }
  switch (category) {
    case "goals": tally.goals += value; break;
    case "assists": tally.assists += value; break;
    case "rating":
      tally.ratingTotal += value;
      tally.ratingAppearances++;
      break;
    case "saves": tally.saves += value; break;
    case "tackles": tally.tackles += value; break;
  }
}

const categoryValue = (tally: PlayerTally, category: StandoutCategory): number => {
  switch (category) {
    case "goals": return tally.goals;
    case "assists": return tally.assists;
    case "rating": return tally.ratingAppearances ? Math.round((tally.ratingTotal / tally.ratingAppearances) * 10) / 10 : 0;
    case "saves": return tally.saves;
    case "tackles": return tally.tackles;
    case "cleanSheets": return tally.cleanSheets;
    case "playerOfTheMatch": return tally.playerOfTheMatch;
  }
};

function rankedLeader(
  tallies: PlayerTally[],
  category: StandoutCategory,
  publicNames: Map<string, string>,
  minimumRatedAppearances: number
): PlayerStandoutLeader | undefined {
  if (tallies.length === 0 || tallies.some(tally => !tally.complete[category])) return undefined;
  const candidates = category === "rating"
    ? tallies.filter(tally => tally.ratingAppearances >= minimumRatedAppearances)
    : tallies;
  if (candidates.length === 0) return undefined;
  const best = Math.max(...candidates.map(tally => categoryValue(tally, category)));
  if (!(best > 0)) return undefined;
  const leaders = candidates.filter(tally => categoryValue(tally, category) === best)
    .sort((a, b) => a.playerId.localeCompare(b.playerId));
  const names = leaders.map(tally => publicNames.get(tally.playerId));
  if (names.some(name => !name)) return undefined;
  return {
    category,
    playerIds: leaders.map(tally => tally.playerId),
    names: names as string[],
    value: best
  };
}

/** Builds category leaders from stored match rows; missing values never become zero. */
export function aggregatePlayerStandouts(
  matches: Match[],
  publicNames: Map<string, string>,
  minimumRatedAppearances: number
): PlayerStandoutLeader[] {
  if (!Number.isSafeInteger(minimumRatedAppearances) || minimumRatedAppearances < 1) {
    throw new Error("Minimum rated appearances must be a positive safe integer.");
  }
  const byPlayer = new Map<string, PlayerTally>();
  const matchIds = new Set<string>();
  for (const match of matches) {
    if (!match.completed || match.competitionType === "friendly" || matchIds.has(match.id)) continue;
    matchIds.add(match.id);
    const seenPlayers = new Set<string>();
    for (const player of match.playerStats) {
      if (seenPlayers.has(player.playerId)) {
        const tally = byPlayer.get(player.playerId);
        if (tally) for (const category of Object.keys(tally.complete) as StandoutCategory[]) tally.complete[category] = false;
        continue;
      }
      seenPlayers.add(player.playerId);
      if (player.secondsPlayed === 0) continue;
      const tally = byPlayer.get(player.playerId) ?? tallyFor(player.playerId);
      tally.appearances++;
      if (player.secondsPlayed !== undefined
        && (!Number.isSafeInteger(player.secondsPlayed) || player.secondsPlayed < 0)) {
        for (const category of Object.keys(tally.complete) as StandoutCategory[]) tally.complete[category] = false;
        byPlayer.set(player.playerId, tally);
        continue;
      }
      addKnown(tally, "goals", player.goals);
      addKnown(tally, "assists", player.assists);
      addKnown(tally, "rating", player.rating);
      addKnown(tally, "saves", player.saves);
      addKnown(tally, "tackles", player.tackles);
      addKnown(tally, "cleanSheets", player.cleanSheet);
      addKnown(tally, "playerOfTheMatch", player.playerOfTheMatch);
      if (![tally.goals, tally.assists, tally.saves, tally.tackles, tally.cleanSheets, tally.playerOfTheMatch]
        .every(Number.isSafeInteger) || !Number.isFinite(tally.ratingTotal)) {
        for (const category of Object.keys(tally.complete) as StandoutCategory[]) tally.complete[category] = false;
      }
      byPlayer.set(player.playerId, tally);
    }
  }
  const tallies = [...byPlayer.values()].filter(tally => tally.appearances > 0);
  const categories: StandoutCategory[] = [
    "goals", "assists", "rating", "saves", "tackles", "cleanSheets", "playerOfTheMatch"
  ];
  return categories.map(category => rankedLeader(tallies, category, publicNames, minimumRatedAppearances))
    .filter((leader): leader is PlayerStandoutLeader => leader !== undefined);
}

export function formatPlayerStandouts(
  leaders: PlayerStandoutLeader[],
  period: "SESSION" | "WEEKLY",
  dateLabel: string
): string {
  const header = `${period} STANDOUTS\n${dateLabel}\n`;
  let text = header;
  for (const leader of leaders) {
    const people = leader.names.join(" & ");
    const value = leader.category === "rating" ? leader.value.toFixed(1) : String(leader.value);
    const line = `${CATEGORY_LABELS[leader.category]}: ${people} (${value})`;
    const candidate = `${text}\n${line}`;
    if (weightedTweetLength(candidate) <= MAX_TWEET_WEIGHT) text = candidate;
    else break;
  }
  return text === header ? "" : text;
}

export function validateStandoutLeader(
  leader: PlayerStandoutLeader,
  names: Map<string, string>
): boolean {
  return leader.playerIds.length > 0
    && leader.playerIds.length === leader.names.length
    && leader.playerIds.every((id, index) => names.get(id) === leader.names[index]);
}

