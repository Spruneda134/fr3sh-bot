import { MAX_TWEET_WEIGHT, weightedTweetLength } from "../generation/tweet-length.js";
import type { Match, PlayerMatchStats } from "../types/index.js";

export type StandoutCategory =
  | "goals"
  | "assists"
  | "rating"
  | "passes"
  | "passingAccuracy"
  | "interceptions"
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
  passes: number;
  passAttempts: number;
  interceptions: number;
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
  passes: "🎯 Passes",
  passingAccuracy: "📊 Pass accuracy",
  interceptions: "🛡️ Interceptions",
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
    passes: 0,
    passAttempts: 0,
    interceptions: 0,
    saves: 0,
    tackles: 0,
    cleanSheets: 0,
    playerOfTheMatch: 0,
    complete: {
      goals: true,
      assists: true,
      rating: true,
      passes: true,
      passingAccuracy: true,
      interceptions: true,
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
  if (category === "passes" || category === "passingAccuracy" || category === "interceptions") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value)) {
      tally.complete[category] = false;
      return;
    }
    if (category === "passes") tally.passes += value;
    if (category === "interceptions") tally.interceptions += value;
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
    case "passes": return tally.passes;
    case "passingAccuracy": return tally.passAttempts > 0
      ? Math.round((tally.passes / tally.passAttempts) * 1000) / 10
      : 0;
    case "interceptions": return tally.interceptions;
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
  minimumRatedAppearances: number,
  minimumPassAttempts: number
): PlayerStandoutLeader | undefined {
  if (tallies.length === 0 || tallies.some(tally => !tally.complete[category])) return undefined;
  const candidates = category === "rating"
    ? tallies.filter(tally => tally.ratingAppearances >= minimumRatedAppearances)
    : category === "passingAccuracy"
      ? tallies.filter(tally => tally.passAttempts >= minimumPassAttempts)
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
  minimumRatedAppearances: number,
  options: { minimumPassAttempts?: number } = {}
): PlayerStandoutLeader[] {
  if (!Number.isSafeInteger(minimumRatedAppearances) || minimumRatedAppearances < 1) {
    throw new Error("Minimum rated appearances must be a positive safe integer.");
  }
  const minimumPassAttempts = options.minimumPassAttempts ?? 20;
  if (!Number.isSafeInteger(minimumPassAttempts) || minimumPassAttempts < 0) {
    throw new Error("Minimum pass attempts must be a non-negative safe integer.");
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
      addKnown(tally, "passes", player.passes);
      addKnown(tally, "interceptions", player.interceptions);
      if (!Number.isSafeInteger(player.passAttempts) || player.passAttempts === undefined
        || player.passAttempts < 0 || !Number.isSafeInteger(player.passes)
        || player.passes === undefined || player.passes < 0 || player.passes > player.passAttempts) {
        tally.complete.passingAccuracy = false;
      } else {
        tally.passAttempts += player.passAttempts;
      }
      addKnown(tally, "saves", player.saves);
      addKnown(tally, "tackles", player.tackles);
      addKnown(tally, "cleanSheets", player.cleanSheet);
      addKnown(tally, "playerOfTheMatch", player.playerOfTheMatch);
      if (![tally.goals, tally.assists, tally.passes, tally.passAttempts, tally.interceptions,
        tally.saves, tally.tackles, tally.cleanSheets, tally.playerOfTheMatch]
        .every(Number.isSafeInteger) || !Number.isFinite(tally.ratingTotal)) {
        for (const category of Object.keys(tally.complete) as StandoutCategory[]) tally.complete[category] = false;
      }
      byPlayer.set(player.playerId, tally);
    }
  }
  const tallies = [...byPlayer.values()].filter(tally => tally.appearances > 0);
  const categories: StandoutCategory[] = [
    "goals", "assists", "rating", "passes", "passingAccuracy",
    "saves", "tackles", "cleanSheets", "playerOfTheMatch"
  ];
  return categories.map(category => rankedLeader(tallies, category, publicNames, minimumRatedAppearances, minimumPassAttempts))
    .filter((leader): leader is PlayerStandoutLeader => leader !== undefined);
}

export function formatPlayerStandouts(
  leaders: PlayerStandoutLeader[],
  period: "SESSION" | "WEEKLY",
  dateLabel: string,
  ranking?: PlayerPerformanceRanking[],
  coverageIncomplete = false
): string {
  const header = `${period} STANDOUTS\n${dateLabel}\n${coverageIncomplete ? "Incomplete coverage: archived matches only.\n" : ""}`;
  let text = header;
  if (!coverageIncomplete && ranking?.[0]) {
    const candidate = `${text}\n${formatPlayerOfPeriod(ranking, period)}`;
    if (weightedTweetLength(candidate) <= MAX_TWEET_WEIGHT) text = candidate;
  }
  for (const leader of leaders) {
    const people = leader.names.join(" & ");
    const value = leader.category === "rating" ? leader.value.toFixed(1)
      : leader.category === "passingAccuracy" ? `${leader.value}%` : String(leader.value);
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

export interface PlayerPerformanceComponents {
  averageRating: number;
  positionContribution: number;
  consistencyParticipation: number;
  manOfTheMatch: number;
  overall: number;
  dataCoverage: number;
  appearances: number;
  ratedAppearances: number;
  position: string | undefined;
}

export interface PlayerPerformanceRanking {
  playerId: string;
  name: string;
  rank: number;
  score: number;
  components: PlayerPerformanceComponents;
  statistics: Record<string, number | string | undefined>;
  modelVersion: "fr3sh-player-v2";
}

function clamp(value: number, low = 0, high = 100): number {
  return Math.max(low, Math.min(high, value));
}

function contribution(player: PlayerMatchStats): number | undefined {
  const count = (value: number | undefined): value is number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0;
  const role = player.matchPosition?.trim().toLowerCase();
  if (!count(player.passes) || !count(player.passAttempts) || player.passes > player.passAttempts) return undefined;
  const accuracy = player.passAttempts
    ? 100 * player.passes / player.passAttempts * Math.min(player.passAttempts / 10, 1) : 0;
  const volume = (value: number, target: number) => clamp(value / target * 100);
  if (role === "forward" || role === "striker" || role === "fwd") {
    if (!count(player.goals) || !count(player.assists) || !count(player.shots)
      || player.goals > player.shots || !count(player.tackles)) return undefined;
    return 0.35 * volume(player.goals, 1.5) + 0.25 * volume(player.assists, 1)
      + 0.15 * (player.shots ? 100 * player.goals / player.shots * Math.min(player.shots / 3, 1) : 0)
      + 0.10 * volume(player.passes, 40) + 0.10 * accuracy + 0.05 * volume(player.tackles, 4);
  }
  if (role === "midfielder" || role === "midfield" || role === "mid") {
    if (!count(player.goals) || !count(player.assists) || !count(player.tackles)) return undefined;
    return 0.15 * volume(player.goals, 1) + 0.25 * volume(player.assists, 1)
      + 0.25 * volume(player.passes, 50) + 0.15 * accuracy + 0.20 * volume(player.tackles, 5);
  }
  if (role === "defender" || role === "defence" || role === "defense" || role === "def") {
    if (!count(player.tackles) || typeof player.cleanSheet !== "boolean") return undefined;
    return 0.35 * volume(player.tackles, 5) + 0.20 * volume(player.passes, 40)
      + 0.20 * accuracy + 0.25 * (player.cleanSheet ? 100 : 0);
  }
  if (role === "goalkeeper" || role === "keeper" || role === "gk") {
    if (!count(player.saves) || typeof player.cleanSheet !== "boolean") return undefined;
    return 0.50 * volume(player.saves, 8) + 0.25 * (player.cleanSheet ? 100 : 0)
      + 0.15 * volume(player.passes, 40) + 0.10 * accuracy;
  }
  return undefined;
}

/** Deterministic, explainable position-aware overall performance ranking. */
export function aggregateOverallPlayerPerformance(
  matches: Match[],
  publicNames: Map<string, string>,
  minimumRatedAppearances: number
): PlayerPerformanceRanking[] {
  if (!Number.isSafeInteger(minimumRatedAppearances) || minimumRatedAppearances < 1) {
    throw new Error("Minimum rated appearances must be a positive safe integer.");
  }
  const seenMatches = new Set<string>();
  const seenPlayerMatch = new Set<string>();
  type OverallTally = {
    appearances: number; rated: number; ratingTotal: number; goals: number; assists: number;
    passes: number; passAttempts: number; tackles: number; saves: number; penaltySaves: number; cleanSheets: number;
    motm: number; ratedValues: number[]; positions: Map<string, number>;
    contributions: number[]; complete: boolean; known: Set<string>;
  };
  const players = new Map<string, OverallTally>();

  for (const match of matches) {
    if (!match.completed || match.competitionType === "friendly" || seenMatches.has(match.id)) continue;
    if (match.playerStats.length === 0) return [];
    seenMatches.add(match.id);
    const seenPlayers = new Set<string>();
    for (const player of match.playerStats) {
      const key = `${match.id}:${player.playerId}`;
      if (seenPlayers.has(player.playerId) || seenPlayerMatch.has(key)) {
        const duplicate = players.get(player.playerId);
        if (duplicate) duplicate.complete = false;
        continue;
      }
      if (player.secondsPlayed === 0) continue;
      seenPlayers.add(player.playerId);
      seenPlayerMatch.add(key);
      const record: OverallTally = players.get(player.playerId) ?? {
        appearances: 0, rated: 0, ratingTotal: 0, goals: 0, assists: 0, passes: 0,
        passAttempts: 0, tackles: 0, saves: 0,
        penaltySaves: 0, cleanSheets: 0, motm: 0, ratedValues: [], positions: new Map(),
        contributions: [], complete: true,
        known: new Set(["goals", "assists", "passes", "passAttempts", "tackles", "saves", "penaltySaves", "cleanSheet", "playerOfTheMatch"])
      };
      record.appearances++;
      if (player.secondsPlayed != null && (!Number.isSafeInteger(player.secondsPlayed) || player.secondsPlayed < 0)) {
        record.complete = false;
        players.set(player.playerId, record);
        continue;
      }
      if (typeof player.matchPosition === "string" && player.matchPosition.trim()) {
        record.positions.set(player.matchPosition, (record.positions.get(player.matchPosition) ?? 0) + 1);
      }
      const positionScore = contribution(player);
      if (positionScore === undefined || typeof player.playerOfTheMatch !== "boolean"
        || typeof player.rating !== "number" || !Number.isFinite(player.rating) || player.rating < 0 || player.rating > 10) {
        record.complete = false;
      } else record.contributions.push(positionScore);
      for (const field of record.known) {
        const value = player[field as keyof PlayerMatchStats];
        if (typeof value !== "boolean" && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
          record.known.delete(field);
        }
      }
      if (typeof player.rating === "number" && Number.isFinite(player.rating) && player.rating >= 0 && player.rating <= 10) {
        record.rated++; record.ratingTotal += player.rating; record.ratedValues.push(player.rating);
      }
      if (typeof player.goals === "number" && Number.isSafeInteger(player.goals) && player.goals >= 0) record.goals += player.goals;
      if (typeof player.assists === "number" && Number.isSafeInteger(player.assists) && player.assists >= 0) record.assists += player.assists;
      if (typeof player.passes === "number" && Number.isSafeInteger(player.passes) && player.passes >= 0) record.passes += player.passes;
      if (typeof player.passAttempts === "number" && Number.isSafeInteger(player.passAttempts) && player.passAttempts >= 0) record.passAttempts += player.passAttempts;
      if (typeof player.tackles === "number" && Number.isSafeInteger(player.tackles) && player.tackles >= 0) record.tackles += player.tackles;
      if (typeof player.saves === "number" && Number.isSafeInteger(player.saves) && player.saves >= 0) record.saves += player.saves;
      if (typeof player.penaltySaves === "number" && Number.isSafeInteger(player.penaltySaves) && player.penaltySaves >= 0) record.penaltySaves += player.penaltySaves;
      if (typeof player.cleanSheet === "boolean") {
        record.cleanSheets += player.cleanSheet ? 1 : 0;
      }
      if (typeof player.playerOfTheMatch === "boolean") {
        record.motm += player.playerOfTheMatch ? 1 : 0;
      }
      players.set(player.playerId, record);
    }
  }

  const eligible = [...players.entries()].filter(([, p]) => p.rated >= minimumRatedAppearances);
  if ([...players.entries()].some(([id, p]) => p.appearances >= minimumRatedAppearances
    && (!p.complete || p.rated !== p.appearances || !publicNames.get(id)))) return [];
  const maxAppearances = Math.max(1, seenMatches.size);
  const ranked = eligible.map(([playerId, p]) => {
    const averageRating = p.rated ? p.ratingTotal / p.rated : 0;
    const position = [...p.positions.keys()].sort().join(", ") || undefined;
    const positionContribution = p.contributions.reduce((sum, value) => sum + value, 0) / p.appearances;
    const mean = averageRating;
    const variance = p.ratedValues.length
      ? p.ratedValues.reduce((sum, value) => sum + (value - mean) ** 2, 0) / p.ratedValues.length
      : 0;
    const consistency = clamp(100 - Math.sqrt(variance) * 25);
    const participation = clamp(p.appearances / maxAppearances * 100);
    const consistencyParticipation = clamp(consistency * 0.7 + participation * 0.3);
    const motmComponent = clamp(p.motm / Math.max(1, p.appearances) * 100);
    const ratingComponent = clamp((averageRating / 10) * 100);
    const dataCoverage = 100;
    const overall = ratingComponent * 0.4 + positionContribution * 0.35
      + consistencyParticipation * 0.15 + motmComponent * 0.10;
    return {
      playerId, name: publicNames.get(playerId) ?? "", score: Math.round(overall * 10) / 10,
      components: {
        averageRating: Math.round(ratingComponent * 10) / 10,
        positionContribution: Math.round(positionContribution * 10) / 10,
        consistencyParticipation: Math.round(consistencyParticipation * 10) / 10,
        manOfTheMatch: Math.round(motmComponent * 10) / 10,
        overall: Math.round(overall * 10) / 10,
        dataCoverage: Math.round(dataCoverage * 10) / 10,
        appearances: p.appearances, ratedAppearances: p.rated,
        position
      },
      statistics: {
        goals: p.known.has("goals") ? p.goals : undefined, assists: p.known.has("assists") ? p.assists : undefined,
        passes: p.known.has("passes") ? p.passes : undefined, passAttempts: p.known.has("passAttempts") ? p.passAttempts : undefined,
        passingAccuracy: p.known.has("passes") && p.known.has("passAttempts") && p.passAttempts > 0
          ? Math.round(p.passes / p.passAttempts * 1000) / 10 : undefined,
        tackles: p.known.has("tackles") ? p.tackles : undefined, saves: p.known.has("saves") ? p.saves : undefined,
        penaltySaves: p.known.has("penaltySaves") ? p.penaltySaves : undefined,
        cleanSheets: p.known.has("cleanSheet") ? p.cleanSheets : undefined, motm: p.motm,
        averageRating: Math.round(averageRating * 10) / 10
      },
      modelVersion: "fr3sh-player-v2" as const,
      rank: 0
    };
  }).filter(player => player.name);

  const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  ranked.sort((a, b) => b.score - a.score || compareText(a.name, b.name) || compareText(a.playerId, b.playerId));
  ranked.forEach((player, index) => { player.rank = index + 1; });
  return ranked;
}

export function formatPlayerOfPeriod(
  ranking: PlayerPerformanceRanking[],
  period: "SESSION" | "WEEKLY"
): string {
  const winner = ranking[0];
  if (!winner) return "";
  return `🏅 Man of the ${period === "SESSION" ? "Session" : "Week"}: ${winner.name}`;
}

