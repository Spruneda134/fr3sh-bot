import type { DetectedEvent } from "../types/index.js";
import type { GenerationContext } from "./context.js";
import { allowedNumbers, knownNames, type FactSheet } from "./facts.js";
import { MAX_TWEET_WEIGHT, weightedTweetLength } from "./tweet-length.js";
import { hasAutomationReference } from "../services/ea-members.js";

const BANNED = new RegExp([
  "let'?s go", "buckle up", "roller ?coaster", "testament", "game[- ]?changer", "stay tuned", "in the world of", "delve", "unleash",
  "never give up", "keep (pushing|grinding|shining|it (rolling|going|up)|this momentum|up the)", "onwards and upwards", "embrace the",
  "regroup", "come back stronger", "onto the next", "masterclass", "shout-?out", "unstoppable", "well done", "impressive",
  "incredible", "momentum", "learn and move forward", "move forward", "exceptional playmaking", "showed? up when it mattered",
  "day at the office", "scoreboard tells", "great work", "what a (show|statement|performance)", "next level", "on fire",
  "raising the bar", "lead the charge", "day to remember", "on full display", "stellar", "stunning", "brilliant performance",
  "jaw-dropping", "nothing short of", "proving once again", "vision is"
].join("|"), "i");

const TIME_REFERENCES = /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(january|february|march|april|june|july|august|september|october|november|december)\b|\b(yesterday|tonight|today|this (week|weekend|month|season|morning|evening|afternoon)|last (night|week|weekend|month|season)|all season)\b/i;

const UNSUPPORTED_CIRCUMSTANCES = /\b(comeback|come back from|came from behind|late winner|last[- ]minute|stoppage|injury time|extra time|penalt(y|ies)|shootout|high[- ]stakes|must[- ]win|title|trophy|champions?|cup|derby|rivals?|revenge|rematch|promot\w*|relegat\w*|clinch\w*|record|milestone|first half|second half|half[- ]?time|late|early|opener)\b/i;

const STREAK_WORDS = /in a row|straight (win|wins|defeat|defeats|loss|losses|victor\w+)|on the bounce|\bunbeaten\b|\bundefeated\b|\bwinless\b|winning streak|losing streak|\bconsecutive\b|back[- ]to[- ]back|run of/i;
const REPEAT_WORDS = /\b(again|once more|yet again|once again|as usual|per usual)\b/i;
const HISTORY_WORDS = /\b(earlier|last (time|match|game|out)|previous(ly)?|before that|last outing|recent(ly)?)\b/i;

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", twenty: "20", hundred: "100", twice: "2", thrice: "3"
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w.length > 2));
}

function similarity(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared);
}

function opening(text: string): string {
  return text.toLowerCase().replace(/^full time/, "").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean).slice(0, 3).join(" ");
}

function checkEmojis(text: string): string | null {
  const emojis = text.match(/\p{Extended_Pictographic}/gu) ?? [];
  if (emojis.length <= 1) return null;
  if (emojis.length > 4) return "too many emojis";
  const everyLineLeading = text.split("\n").every(line => {
    const count = (line.match(/\p{Extended_Pictographic}/gu) ?? []).length;
    return count === 0 || (count === 1 && /^\s*\p{Extended_Pictographic}/u.test(line));
  });
  return everyLineLeading ? null : "more than one emoji outside a stat list";
}

/** Distinctive lines from the tone examples in the system prompt; they are calibration only and must not be reused. */
const REUSED_EXAMPLE_JOKES = [
  /defensive philosophy/i,
  /enough football for one match/i,
  /entire attacking department/i,
  /reconsider their defensive setup/i,
  /the beautiful game/i,
  /scored nine earlier/i,
  /lost twice since/i
];

const COMBINED_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15 };

/** "Eleven goals" is only fine as a match total; it must never be credited to Fr3sh FC when the club scored fewer. */
function misattributedCombinedGoals(text: string, match: NonNullable<FactSheet["match"]>): string | null {
  if (match.combinedGoals === match.clubGoals) return null;
  const pattern = /\b(?:we|fr3sh fc|us|our|the club)\b[^.\n]{0,30}?\b(\d+|[a-z]+)\s+goals?\b/gi;
  for (const m of text.matchAll(pattern)) {
    const value = /^\d+$/.test(m[1]!) ? Number(m[1]) : COMBINED_WORDS[m[1]!.toLowerCase()];
    if (value === match.combinedGoals) return `credits ${value} goals to the club, but ${value} is the combined total of both teams`;
  }
  return null;
}

/** Verifies scorelines against the right match and every other number against the right subject. */
function groundNumbers(text: string, facts: FactSheet): string | null {
  const allowed = allowedNumbers(facts);
  const nameRegex = new RegExp(knownNames(facts).map(escape).join("|"), "gi");
  const club = facts.club.toLowerCase();

  const scorelines: Array<{ opponent: string; pair: [number, number] }> = [];
  if (facts.match) scorelines.push({ opponent: facts.match.opponent, pair: [facts.match.clubScore, facts.match.opponentScore] });
  for (const r of facts.recentResults) {
    const [a, b] = r.scoreline.split("–").map(Number);
    scorelines.push({ opponent: r.opponent, pair: [a!, b!] });
  }
  if (facts.callback) {
    const [a, b] = facts.callback.bigWin.scoreline.split("–").map(Number);
    scorelines.push({ opponent: facts.callback.bigWin.opponent, pair: [a!, b!] });
  }
  if (facts.recap) {
    // Aggregates are not tied to an opponent name, so they use a sentinel that never appears in text.
    scorelines.push({ opponent: "\u0000recap", pair: [facts.recap.goalsFor, facts.recap.goalsAgainst] });
    for (const e of facts.recap.exceptionalPerformances) {
      const [a, b] = e.scoreline.split("–").map(Number);
      scorelines.push({ opponent: "\u0000recap", pair: [a!, b!] });
    }
  }

  let subject: string[] = [];
  const segments = text.split(/\n+|(?<=[.!?])\s+/).filter(s => s.trim());
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    const mentioned = [...allowed.players.keys()].filter(u => lower.includes(u));
    if (mentioned.length > 0) subject = mentioned;
    else if (lower.includes(club) || scorelines.some(s => lower.includes(s.opponent.toLowerCase()))) subject = [];

    for (const m of segment.matchAll(/(\d+)\s*[-–—]\s*(\d+)/g)) {
      const pair: [number, number] = [Number(m[1]), Number(m[2])];
      const targets = scorelines.filter(s => lower.includes(s.opponent.toLowerCase()));
      const candidates = targets.length > 0 ? targets : scorelines;
      const clubIndex = lower.indexOf(club);
      const ok = candidates.some(s => {
        const opponentIndex = lower.indexOf(s.opponent.toLowerCase());
        const reversed = targets.length > 0 && clubIndex >= 0 && opponentIndex >= 0 && opponentIndex < clubIndex;
        const expected = reversed ? [s.pair[1], s.pair[0]] : s.pair;
        return pair[0] === expected[0] && pair[1] === expected[1];
      });
      if (!ok) return `scoreline ${pair[0]}–${pair[1]} does not match the verified score${targets.length > 0 ? ` against ${targets[0]!.opponent}` : "s"}`;
    }

    const stripped = segment.replace(nameRegex, " ").replace(/\d+\s*[-–—]\s*\d+/g, " ");
    const pool = new Set(allowed.shared);
    const owners = subject.length > 0 ? subject : [...allowed.players.keys()];
    for (const owner of owners) for (const n of allowed.players.get(owner) ?? []) pool.add(n);
    if (/\bsince\b/i.test(segment)) {
      // Counts "since" an earlier result must come from the verified callback, not from any matching number.
      if (!facts.callback) return "refers to results \"since\" an earlier match that is not verified";
      pool.clear();
      const c = facts.callback;
      for (const n of [c.bigWin.matchesAgo, c.since.matches, c.since.wins, c.since.draws, c.since.losses]) pool.add(String(n));
    }

    const bad = (stripped.match(/\d+(?:\.\d+)?/g) ?? []).map(n => String(Number(n))).filter(n => !pool.has(n));
    if (bad.length > 0) {
      const who = subject.length > 0 ? ` for ${subject.join("/")}` : "";
      return `number ${[...new Set(bad)].join(", ")} is not a verified fact${who}`;
    }
    const spelled = (stripped.toLowerCase().match(/\b[a-z]+\b/g) ?? []).filter(w => w in NUMBER_WORDS && !pool.has(NUMBER_WORDS[w]!));
    if (spelled.length > 0) return `spelled-out number "${spelled[0]}" is not a verified fact`;
  }
  return null;
}

function groundPlayerMatchStats(text: string, facts: FactSheet): string | null {
  const player = facts.player;
  if (!facts.match || !player) return null;
  const countWords: Record<string, number> = { ...COMBINED_WORDS, zero: 0, one: 1 };
  for (const match of text.matchAll(/\b(\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen)\s+(goals?(?!\s+contributions?)|assists?|saves?|appearances?)\b/gi)) {
    const value = /^\d+$/.test(match[1]!) ? Number(match[1]) : countWords[match[1]!.toLowerCase()];
    const metric = match[2]!.toLowerCase();
    const expected = metric.startsWith("goal") ? player.goals : metric.startsWith("assist") ? player.assists : metric.startsWith("save") ? player.saves : undefined;
    if (value !== expected) return `the ${metric} count is not verified for this player in this match`;
  }
  return null;
}

const ACHIEVEMENT_WORDS: Record<string, (kinds: string[]) => boolean> = {
  record: kinds => kinds.includes("record") || kinds.includes("club_player_record"),
  milestone: kinds => kinds.includes("club_milestone") || kinds.includes("player_milestone") || kinds.includes("milestone_watch"),
  promoted: kinds => kinds.includes("promotion"),
  promotion: kinds => kinds.includes("promotion"),
  promotions: kinds => kinds.includes("promotion"),
  promote: kinds => kinds.includes("promotion"),
  relegated: kinds => kinds.includes("relegation"),
  relegation: kinds => kinds.includes("relegation"),
  relegations: kinds => kinds.includes("relegation")
};

const SCOPE_OVERREACH = /\b(all[- ]time|of all time|career|ever|in (the )?club history|club legend|history books?)\b/i;

/** Circumstance words are only allowed when the fact sheet carries a verified claim of the matching kind. */
function unsupportedCircumstance(text: string, facts: FactSheet): string | null {
  const kinds = facts.achievement?.kinds ?? [];
  for (const m of text.matchAll(new RegExp(UNSUPPORTED_CIRCUMSTANCES.source, "gi"))) {
    const word = m[0].toLowerCase();
    if (ACHIEVEMENT_WORDS[word]?.(kinds)) continue;
    return m[0];
  }
  return null;
}

function checkAchievement(text: string, facts: FactSheet): string | null {
  const a = facts.achievement;
  if (SCOPE_OVERREACH.test(text)) return "describes an achievement as all-time or career, which is not verified";
  if (!a) return null;
  const lower = text.toLowerCase();
  if (a.requiresTrackedLabel && /\b(records?|milestones?)\b/.test(lower) && !/\btracked\b/.test(lower)) {
    return "a tracked record or milestone must be labelled as tracked";
  }
  if (a.kinds.includes("personal_best") && !a.kinds.includes("record") && !a.kinds.includes("club_player_record") && /\b(club|team|all[- ]time)\s+records?\b|\brecords?\b/.test(lower)) {
    return "a personal best must not be described as a record";
  }
  const standalone = ["CLUB_PROMOTION", "CLUB_RELEGATION", "CLUB_BEST_DIVISION", "CLUB_MILESTONE", "RECORD_BROKEN", "PLAYER_MILESTONE", "MILESTONE_WATCH"].includes(facts.eventType);
  if (!standalone) return null;
  if (facts.eventType === "CLUB_PROMOTION" && !/promot/.test(lower)) return "a promotion announcement must say promotion";
  if (facts.eventType === "CLUB_RELEGATION" && !/relegat/.test(lower)) return "a relegation announcement must say relegation";
  if (facts.eventType === "RECORD_BROKEN" && !/\brecord/.test(lower)) return "a record announcement must say record";
  if (a.thresholds.length > 0 && !a.thresholds.some(t => new RegExp(`(^|[^\\d.,])${String(t).replace(/(\d)(?=(\d{3})+$)/g, "$1,?")}(?![\\d])`).test(text))) {
    return "a milestone announcement must state the milestone number";
  }
  if (facts.eventType === "PLAYER_MILESTONE" && a.requiresTrackedLabel && !/\btracked\b/.test(lower)) return "a player milestone must be labelled as tracked";
  if (["PLAYER_MILESTONE", "MILESTONE_WATCH"].includes(facts.eventType) && Object.keys(a.playerNumbers).length > 0
    && !Object.keys(a.playerNumbers).some(name => lower.includes(name))) return "does not name the milestone player";
  return null;
}

/** Returns a rejection reason, or null when the tweet is acceptable and every claim is supported. */
export function validateGeneratedTweet(text: string, event: DetectedEvent, context: GenerationContext): string | null {
  const facts = context.facts;
  if (!text) return "empty output";
  if (!facts.verified) return `facts unavailable: ${facts.unverifiedReason ?? "unverified"}`;
  const weight = weightedTweetLength(text);
  if (weight > MAX_TWEET_WEIGHT) return `too long (${weight}/${MAX_TWEET_WEIGHT} weighted characters)`;
  if ((text.match(/#\w+/g) ?? []).length > 1) return "more than one hashtag";
  const emojiProblem = checkEmojis(text);
  if (emojiProblem) return emojiProblem;
  if (/@\w/.test(text)) return "contains an @mention";
  if ((text.match(/!/g) ?? []).length > 1) return "more than one exclamation mark";
  const banned = text.match(BANNED);
  if (banned) return `uses a banned generic phrase ("${banned[0]}")`;
  if (hasAutomationReference(text)) return "refers to automation";
  if (event.matchId && event.data.competitionType !== undefined) {
    const competition = event.data.competitionType;
    if (competition === "league" && !/\bleague\b/i.test(text)) return "does not identify the league match";
    if (competition === "playoff" && !/\bplayoffs?\b/i.test(text)) return "does not identify the playoff match";
    if (competition === "friendly" && !/\bfriendly\b/i.test(text)) return "does not identify the friendly match";
  }
  const time = text.match(TIME_REFERENCES);
  if (time) return `references time/date that is not verified ("${time[0]}")`;
  const circumstance = unsupportedCircumstance(text, facts);
  if (circumstance) return `describes match circumstances without evidence ("${circumstance}")`;
  const achievementProblem = checkAchievement(text, facts);
  if (achievementProblem) return achievementProblem;
  if (facts.match?.competition === "playoff" && (STREAK_WORDS.test(text) || REPEAT_WORDS.test(text) || /\banother\b/i.test(text)
    || /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:straight|consecutive)\b/i.test(text)
    || /\b(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th))\b/i.test(text)
    || /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:playoff\s+)?(?:wins|victories|losses|defeats)\b/i.test(text))) {
    return "playoff-specific streak or repeat is not verified";
  }
  if (STREAK_WORDS.test(text) && !facts.streak) return "claims a streak that is not confirmed by the known history";
  if (REPEAT_WORDS.test(text) && !facts.repeatPerformance) return "implies a repeat performance that is not verified";
  if (HISTORY_WORDS.test(text) && facts.recentResults.length === 0) return "references earlier matches but none are known";

  if (/hat[- ]?trick/i.test(text) && (facts.player?.goals ?? 0) < 3) return "claims a hat-trick without 3+ verified goals";
  if (/clean sheet|shut-?out/i.test(text) && facts.match?.opponentScore !== 0) return "claims a clean sheet that did not happen";
  if (/hat[- ]?trick/i.test(text) && /\b(\d+|three|four|five|six|seven|eight|nine|ten)\s+goals?\b/i.test(text)) {
    return "redundant: hat-trick stated together with the goal count";
  }

  const numberProblem = groundNumbers(text, facts);
  if (numberProblem) return numberProblem;
  const statProblem = groundPlayerMatchStats(text, facts);
  if (statProblem) return statProblem;

  const reused = REUSED_EXAMPLE_JOKES.find(p => p.test(text));
  if (reused) return "reuses a joke from the personality examples";
  const combined = facts.match ? misattributedCombinedGoals(text, facts.match) : null;
  if (combined) return combined;
  const duplicated = (facts.separatelyAnnounced ?? []).find(name => text.toLowerCase().includes(name.toLowerCase()));
  if (duplicated) return `names ${duplicated}, who has a separate announcement for this match`;

  const username = facts.player?.username;
  if (username && !text.toLowerCase().includes(username.toLowerCase())) return `does not mention the player ${username}`;
  if (facts.player) {
    const other = (context.facts.topPerformers ?? []).find(p => p.username !== username && text.toLowerCase().includes(p.username.toLowerCase()));
    if (other) return `names ${other.username}, who is not the featured player`;
  }

  for (const other of [...context.recentTweets, ...context.otherTweetsThisMatch]) {
    if (similarity(text, other) >= 0.55) return "too similar to a recent or sibling tweet";
  }
  if (context.recentTweets.slice(0, 5).some(t => opening(t) === opening(text))) return "opens the same way as a recent tweet";
  return null;
}
