import type { DetectedEvent } from "../types/index.js";
import { describeClaim, parseClaims } from "./achievements.js";
import { MAX_TWEET_WEIGHT, weightedTweetLength } from "./tweet-length.js";

const ACHIEVEMENT_HEADERS: Record<string, string> = {
  CLUB_PROMOTION: "PROMOTION",
  CLUB_RELEGATION: "RELEGATION",
  CLUB_BEST_DIVISION: "NEW HIGHEST DIVISION",
  CLUB_MILESTONE: "MILESTONE",
  RECORD_BROKEN: "RECORD",
  PLAYER_MILESTONE: "MILESTONE",
  MILESTONE_WATCH: "MILESTONE WATCH"
};

interface TextData {
  clubName?: unknown;
  opponentName?: unknown;
  clubScore?: unknown;
  opponentScore?: unknown;
  username?: unknown;
  goals?: unknown;
  assists?: unknown;
  rating?: unknown;
  saves?: unknown;
  achievements?: unknown;
  [key: string]: unknown;
}

export function validateTweet(text: string): boolean {
  if (!text.trim()) return false;
  return weightedTweetLength(text) <= MAX_TWEET_WEIGHT;
}

const PLAYER_HEADLINES: Record<string, string> = {
  EXTRAORDINARY_GOALSCORING: "EXTRAORDINARY GOALSCORING!",
  FIVE_GOAL_PERFORMANCE: "FIVE-STAR PERFORMANCE!",
  HAT_TRICK: "HAT-TRICK HERO!",
  EXCEPTIONAL_PLAYMAKING: "PLAYMAKER!",
  EXCEPTIONAL_ATTACK: "ATTACKING DISPLAY!",
  PERFECT_RATING: "PERFECT 10!",
  EXCEPTIONAL_RATING: "OUTSTANDING PERFORMANCE!",
  GOALKEEPING: "SAFE HANDS!",
  EXTRAORDINARY_GOALKEEPING: "WALL IN GOAL!",
  EXCEPTIONAL_PASSING: "PASSING CLINIC!"
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export class TemplateGenerator {
  private generatePlayer(event: DetectedEvent, data: TextData, club: string, opponent: string, score: string): string {
    const achievements = Array.isArray(data.achievements) ? data.achievements.map(String) : [event.type];
    const player = String(data.username ?? "Player");
    const parts: string[] = [];
    const goals = typeof data.goals === "number" ? data.goals : undefined;
    const assists = typeof data.assists === "number" ? data.assists : undefined;
    const rating = typeof data.rating === "number" ? data.rating : undefined;
    const saves = typeof data.saves === "number" ? data.saves : undefined;
    const attackingTypes = ["EXTRAORDINARY_GOALSCORING", "FIVE_GOAL_PERFORMANCE", "HAT_TRICK", "EXCEPTIONAL_PLAYMAKING", "EXCEPTIONAL_ATTACK"];
    const attacking = achievements.some(a => attackingTypes.includes(a));
    if (attacking) {
      if (goals !== undefined && goals > 0) parts.push(plural(goals, "goal"));
      if (assists !== undefined && assists > 0) parts.push(plural(assists, "assist"));
    }
    if (rating !== undefined && achievements.some(a => a.endsWith("RATING"))) parts.push(`a ${rating.toFixed(1)} rating`);
    if (saves !== undefined && (achievements.includes("GOALKEEPING") || achievements.includes("EXTRAORDINARY_GOALKEEPING"))) parts.push(plural(saves, "save"));
    const passing = data.passing as { accuracyPercent?: number; attempts?: number } | undefined;
    if (passing?.accuracyPercent !== undefined && passing.attempts !== undefined && achievements.includes("EXCEPTIONAL_PASSING")) {
      parts.push(`${passing.accuracyPercent}% passing from ${passing.attempts} attempts`);
    }
    const headline = PLAYER_HEADLINES[achievements[0]!] ?? "STANDOUT PERFORMANCE!";
    const detail = parts.length > 0 ? parts.join(", ").replace(/, ([^,]*)$/, " and $1") : "a standout display";
    return `${headline}\n${player}: ${detail} (${club} ${score} ${opponent}).`;
  }

  private generateRecap(data: TextData, club: string): string {
    const lines = [
      `${club.toUpperCase()} | SESSION RECAP`,
      `${String(data.matches)} matches | ${String(data.wins)}W ${String(data.draws)}D ${String(data.losses)}L`,
      data.goalsAgainst !== undefined ? `${String(data.goalsFor)} scored, ${String(data.goalsAgainst)} conceded.` : `${String(data.goalsFor)} goals scored.`
    ];
    const leader = (label: string, entry: unknown) => {
      const l = entry as { usernames?: string[]; value?: number } | undefined;
      return l?.usernames?.length && l.value !== undefined ? `${label}: ${l.usernames.join(", ")} (${l.value})` : undefined;
    };
    const recap = (data.recap ?? {}) as Record<string, unknown>;
    const extra = [leader("⚽ Top scorer", recap.topScorers), leader("🅰️ Most assists", recap.topAssisters), leader("⭐ Best average rating", recap.bestAverageRating)];
    const promotions = typeof recap.promotions === "number" ? `Promotions this session: ${recap.promotions}.` : undefined;
    const relegations = typeof recap.relegations === "number" ? `Relegations this session: ${recap.relegations}.` : undefined;
    let text = lines.join("\n");
    for (const line of [...extra, promotions, relegations]) {
      if (!line) continue;
      const next = `${text}\n${line}`;
      if (validateTweet(next)) text = next;
    }
    return text;
  }

  private generateBody(event: DetectedEvent): string {
    const data = event.data as TextData;
    const club = String(data.clubName ?? "Fr3sh FC");
    const opponent = String(data.opponentName ?? "the opposition");
    const score = `${String(data.clubScore)}-${String(data.opponentScore)}`;

    if (event.type === "PLAYER_DEBUT") {
      const title = data.debutKind === "confirmed" ? "DEBUT" : "FIRST RECORDED COMPETITIVE APPEARANCE";
      const passing = data.passing as { accuracyPercent?: number; attempts?: number } | undefined;
      const stats = [
        typeof data.goals === "number" && data.goals > 0 ? plural(data.goals, "goal") : undefined,
        typeof data.assists === "number" && data.assists > 0 ? plural(data.assists, "assist") : undefined,
        typeof data.saves === "number" && data.saves > 0 ? plural(data.saves, "save") : undefined,
        data.cleanSheet === true ? "clean sheet" : undefined,
        typeof data.rating === "number" ? `${data.rating.toFixed(1)} rating` : undefined,
        passing?.accuracyPercent !== undefined && passing.attempts !== undefined
          ? `${passing.accuracyPercent}% passing from ${passing.attempts} attempts` : undefined
      ].filter((value): value is string => value !== undefined);
      const titleLine = `${title} | ${String(data.username ?? "Player")}`;
      const scoreLine = `${club} ${score} ${opponent}`;
      let body = `${titleLine}\n${scoreLine}`;
      for (const stat of stats) {
        const next = `${body}\n${stat}`;
        if (validateTweet(`${String(data.competitionType ?? "").toUpperCase()} | ${next}`)) body = next;
      }
      if (!validateTweet(`${String(data.competitionType ?? "").toUpperCase()} | ${body}`)) body = `${titleLine}\n${club} ${score}`;
      return body;
    }
    if (event.type in PLAYER_HEADLINES) return this.generatePlayer(event, data, club, opponent, score);

    if (event.type === "MATCH_WIN" && data.competitionType === "playoff") {
      return `FULL TIME | ${club} ${score} ${opponent}\n\nA playoff win for ${club}.`;
    }
    if (event.type === "MATCH_WIN") {
      const templates = [
        `FULL TIME | ${club} ${score}\n\nThree points secured.`,
        `${club} beat ${opponent}, ${score}. Another one.`,
        `WIN. ${club} ${score} ${opponent}.`,
        `${club} take it, ${score} against ${opponent}.`,
        `Three points are staying with ${club}. ${score} at full time.`
      ];
      return templates[Math.abs(event.id.split("").reduce((n, c) => n + c.charCodeAt(0), 0)) % templates.length]!;
    }
    if (event.type === "MATCH_LOSS") {
      const templates = [
        `FULL TIME | ${club} ${score}\n\nWe go again.`,
        `The less said about ${club} ${score}, the better.`,
        `${club} ${score} ${opponent}. That one hurts.`,
        `${club} lose ${score} to ${opponent}. We'll see ourselves out.`,
        `${opponent} beat ${club}, ${score}.`
      ];
      return templates[Math.abs(event.id.split("").reduce((n, c) => n + c.charCodeAt(0), 0)) % templates.length]!;
    }
    if (event.type === "MATCH_DRAW") {
      return `FULL TIME | ${club} ${score}\n\nA draw against ${opponent}.`;
    }
    if (event.type === "WINNING_STREAK") {
      const unbeaten = typeof data.unbeaten === "number" ? ` Unbeaten in ${String(data.unbeaten)}.` : "";
      const scope = data.competitionType === "playoff" ? " overall" : "";
      return `${club} have now won ${String(data.wins)} in a row${scope}.${unbeaten}`;
    }
    if (event.type === "LOSING_STREAK") return `${club} have lost ${String(data.losses)} in a row${data.competitionType === "playoff" ? " overall" : ""}.`;
    if (event.type === "UNBEATEN_STREAK") return `${club} are unbeaten in their last ${String(data.unbeaten)} matches${data.competitionType === "playoff" ? " overall" : ""}.`;
    if (event.type === "SESSION_RECAP") return this.generateRecap(data, club);
    if (ACHIEVEMENT_HEADERS[event.type]) {
      const claims = parseClaims(event.data) ?? [];
      if (claims.length > 0) return `${ACHIEVEMENT_HEADERS[event.type]}\n\n${claims.map(c => describeClaim(c, club)).join("\n")}`;
    }
    return `${club} achievement confirmed: ${event.type.replaceAll("_", " ").toLowerCase()}`;
  }

  generate(event: DetectedEvent): string {
    const body = this.generateBody(event);
    if (!event.matchId) return body;
    const competition = event.data.competitionType;
    if (competition !== "league" && competition !== "playoff" && competition !== "friendly") return body;
    return `${competition.toUpperCase()} | ${body}`;
  }

  /** Template text, with verified achievement statements appended when they fit in one tweet. */
  generateWithClaims(event: DetectedEvent): string {
    const base = this.generate(event);
    if (ACHIEVEMENT_HEADERS[event.type]) return base;
    const claims = parseClaims(event.data) ?? [];
    if (claims.length === 0) return base;
    const club = String((event.data as TextData).clubName ?? "Fr3sh FC");
    let text = base;
    for (const claim of claims) {
      const next = `${text}\n\n${describeClaim(claim, club)}`;
      if (validateTweet(next)) text = next;
    }
    return text;
  }
}
