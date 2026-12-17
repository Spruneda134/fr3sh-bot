import { TemplateGenerator } from "../src/generation/template.generator.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { aggregatePlayerStandouts, formatPlayerStandouts } from "../src/services/player-standouts.js";
import { summarizeSession } from "../src/services/session-recap.js";
import { formatRecapDateRange } from "../src/services/recap-dates.js";
import { loadEnv } from "../src/config/env.js";
import { performanceConfigFromEnv } from "../src/config/performance.js";
import type { Match, PlayerMatchStats } from "../src/types/index.js";

const player = (playerId: string, goals: number, assists: number | undefined): PlayerMatchStats => ({
  playerId, username: `fixture-${playerId}`, goals, assists, rating: 8, saves: 0, tackles: 1,
  cleanSheet: false, playerOfTheMatch: false, secondsPlayed: 5400
});
const matches: Match[] = [
  {
    id: "fixture-1", completedAt: "2026-12-15T18:00:00Z", completedAtVerified: true, opponentName: "Example FC",
    clubScore: 2, opponentScore: 1, result: "win", competitionType: "league", completed: true, raw: null,
    playerStats: [player("p1", 1, undefined), player("p2", 1, 0)]
  },
  {
    id: "fixture-2", completedAt: "2026-12-16T18:00:00Z", completedAtVerified: true, opponentName: "Example FC",
    clubScore: 2, opponentScore: 2, result: "draw", competitionType: "league", completed: true, raw: null,
    playerStats: [player("p1", 1, 1), player("p2", 1, 1)]
  }
];
const generator = new TemplateGenerator();
const env = loadEnv({});
for (const period of ["SESSION", "WEEKLY"] as const) {
  const periodMatches = period === "SESSION" ? matches : [
    ...matches,
    ...Array.from({ length: 3 }, (_, index) => ({
      ...matches[1]!, id: `fixture-${index + 3}`,
      completedAt: `2026-12-${17 + index}T18:00:00Z`
    }))
  ];
  const recap = summarizeSession(periodMatches);
  const minimum = period === "WEEKLY" ? env.WEEKLY_MIN_RATED_APPEARANCES : performanceConfigFromEnv(env).recap.minRatedAppearances;
  const leaders = aggregatePlayerStandouts(periodMatches, new Map([["p1", "Ace"], ["p2", "Bo"]]), minimum);
  const recapDateLabel = period === "SESSION"
    ? formatRecapDateRange(matches[0]!.completedAt, matches[1]!.completedAt, env.TIMEZONE)
    : formatRecapDateRange("2026-12-14T06:00:00Z", "2026-12-21T05:59:59Z", env.TIMEZONE);
  const event = { id: `fixture-${period}`, type: `${period}_RECAP`, priority: 5 as const, data: { ...recap, recap, recapDateLabel } };
  for (const [type, text] of [
    [`${period}_RECAP`, generator.generate(event)],
    [`${period}_STANDOUTS`, formatPlayerStandouts(leaders, period, recapDateLabel)]
  ]) {
    console.log(`\n${type} (${weightedTweetLength(text!)} weighted characters)\n${text}`);
  }
}
const shortWeek = formatPlayerStandouts(
  aggregatePlayerStandouts(matches, new Map([["p1", "Ace"], ["p2", "Bo"]]), env.WEEKLY_MIN_RATED_APPEARANCES),
  "WEEKLY", formatRecapDateRange("2026-12-14T06:00:00Z", "2026-12-21T05:59:59Z", env.TIMEZONE)
);
console.log(`\nWEEKLY_STANDOUTS (two-match threshold example; ${weightedTweetLength(shortWeek)} weighted characters)\n${shortWeek}`);
console.log(`\nFixture note: tied goal leaders; assists are unavailable and omitted. Weekly ratings require ${env.WEEKLY_MIN_RATED_APPEARANCES} appearances.`);

const completeNames = new Map([["p1", "Ace"], ["p2", "Bo"], ["p3", "Arzt"], ["p4", "Dark"]]);
const completeMatches: Match[] = [
  "2026-12-17T05:30:00Z", "2026-12-17T06:00:00Z", "2026-12-17T06:30:00Z",
  "2026-12-18T02:00:00Z", "2026-12-19T02:00:00Z"
].map((completedAt, index) => ({
  ...matches[0]!, id: `complete-${index + 1}`, completedAt,
  playerStats: [
    { ...player("p1", 1, 0), rating: 8.7, tackles: 1, playerOfTheMatch: index < 2 },
    { ...player("p2", 0, 1), rating: 8.2, tackles: 1 },
    { ...player("p3", 0, 0), rating: 7.8, saves: 4, tackles: 0 },
    { ...player("p4", 0, 0), rating: 8.0, tackles: 3 }
  ]
}));
for (const period of ["SESSION", "WEEKLY"] as const) {
  const selected = period === "SESSION" ? completeMatches.slice(0, 3) : completeMatches;
  const label = period === "SESSION"
    ? formatRecapDateRange(selected[0]!.completedAt, selected[selected.length - 1]!.completedAt, env.TIMEZONE)
    : formatRecapDateRange("2026-12-14T06:00:00Z", "2026-12-21T05:59:59Z", env.TIMEZONE);
  const minimum = period === "SESSION" ? performanceConfigFromEnv(env).recap.minRatedAppearances : env.WEEKLY_MIN_RATED_APPEARANCES;
  const text = formatPlayerStandouts(aggregatePlayerStandouts(selected, completeNames, minimum), period, label);
  console.log(`\n${period}_STANDOUTS (complete statistics; ${weightedTweetLength(text)} weighted characters)\n${text}`);
}
