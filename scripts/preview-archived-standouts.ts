import { loadEnv } from "../src/config/env.js";
import { performanceConfigFromEnv } from "../src/config/performance.js";
import { createSupabaseClient } from "../src/database/client.js";
import { createProductionRepository, clubIdentityFromEnv } from "../src/database/factory.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { characterOverrides, publicPlayerNames } from "../src/services/ea-members.js";
import { aggregatePlayerStandouts, formatPlayerStandouts } from "../src/services/player-standouts.js";
import { formatRecapDateRange } from "../src/services/recap-dates.js";
import { weeklyReportWindowForWeek } from "../src/services/weekly-calendar.js";
import type { Match } from "../src/types/index.js";

function weekKey(timestamp: string, timezone: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) throw new Error("The latest archived match has an invalid timestamp.");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const local = new Date(Date.UTC(value("year"), value("month") - 1, value("day")));
  local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  return local.toISOString().slice(0, 10);
}

function render(period: "SESSION" | "WEEKLY", matches: Match[], label: string,
  names: Map<string, string>, minimum: number): void {
  const eligible = matches.filter(match => match.completed && match.competitionType !== "friendly");
  const players = eligible.flatMap(match => match.playerStats.filter(player => player.secondsPlayed !== 0));
  const reported = players.filter(player => typeof player.assists === "number"
    && Number.isSafeInteger(player.assists) && player.assists >= 0);
  const zero = reported.filter(player => player.assists === 0).length;
  const missing = players.filter(player => player.assists === undefined || player.assists === null).length;
  const invalid = players.length - reported.length - missing;
  const text = formatPlayerStandouts(aggregatePlayerStandouts(eligible, names, minimum), period, label);
  console.log(`\n${period} archive preview: ${eligible.length} competitive matches; `
    + `assists: ${reported.length} reported (${zero} zero), ${missing} missing, ${invalid} invalid; rating minimum ${minimum}.`);
  if (text) console.log(`${weightedTweetLength(text)} weighted characters:\n${text}`);
  else console.log("No reproducible public standout lines are available for this period.");
}

async function main(): Promise<void> {
  const env = loadEnv();
  const repository = createProductionRepository(env);
  const client = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (!client) throw new Error("Supabase configuration is required for archive previews.");
  const sessionQuery = client.from("gaming_sessions").select("start_at,end_at,match_ids,active")
    .eq("club_id", clubIdentityFromEnv(env).id).order("start_at", { ascending: false }).limit(1).maybeSingle();
  const [recent, members, sessionResult] = await Promise.all([
    repository.getMatches(1), repository.getEaMemberState(), sessionQuery
  ]);
  if (sessionResult.error) throw new Error(`Read-only session lookup failed: ${sessionResult.error.message}`);
  const names = publicPlayerNames(members, characterOverrides(env.CHARACTER_NAME_OVERRIDES));
  console.log("READ-ONLY ARCHIVE PREVIEW — no posts or database writes. "
    + "This is illustrative: archive coverage, timestamp semantics and publication eligibility are not verified.");
  const session = sessionResult.data;
  if (session) {
    if (typeof session.start_at !== "string" || typeof session.end_at !== "string"
      || !Array.isArray(session.match_ids) || !session.match_ids.every((id: unknown) => typeof id === "string")) {
      throw new Error("Latest archived session has invalid bounds or match IDs.");
    }
    const start = Date.parse(session.start_at);
    const end = Date.parse(session.end_at);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) throw new Error("Latest archived session has invalid bounds.");
    const matches = await repository.getMatchesBetween(new Date(start - 1).toISOString(), session.end_at);
    const ids = new Set<string>(session.match_ids);
    const selected = matches.filter(match => ids.has(match.id));
    if (selected.length !== ids.size) throw new Error("Some matches in the latest session could not be retrieved; refusing a partial session preview.");
    if (selected.length) {
      const timestamps = selected.map(match => match.completedAt).sort();
      const label = formatRecapDateRange(timestamps[0]!, timestamps[timestamps.length - 1]!, env.TIMEZONE);
      console.log(`Latest archived session is ${session.active ? "active" : "closed"}.`);
      render("SESSION", selected, label, names, performanceConfigFromEnv(env).recap.minRatedAppearances);
    } else console.log("\nLatest archived session has no match IDs.");
  } else console.log("\nNo archived session is available.");

  if (!recent[0]) {
    console.log("\nNo archived matches are available for a weekly preview.");
    return;
  }
  const window = weeklyReportWindowForWeek(weekKey(recent[0].completedAt, env.TIMEZONE), env.TIMEZONE);
  const candidates = await repository.getMatchesBetween(
    new Date(Date.parse(window.startAt) - 1).toISOString(), window.endAt
  );
  const matches = candidates.filter(match => Date.parse(match.completedAt) >= Date.parse(window.startAt)
    && Date.parse(match.completedAt) < Date.parse(window.endAt));
  console.log(`\nWeek containing the latest archived match (${window.weekKey}); it may be incomplete.`);
  render("WEEKLY", matches, formatRecapDateRange(window.startAt, window.displayEndAt, env.TIMEZONE),
    names, env.WEEKLY_MIN_RATED_APPEARANCES);
}

main().catch(error => {
  console.error("Archive preview failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
