import { loadEnv } from "../src/config/env.js";
import { performanceConfigFromEnv } from "../src/config/performance.js";
import { createSupabaseClient } from "../src/database/client.js";
import { createProductionRepository, clubIdentityFromEnv } from "../src/database/factory.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { TemplateGenerator } from "../src/generation/template.generator.js";
import { characterOverrides, publicPlayerNames } from "../src/services/ea-members.js";
import { aggregateOverallPlayerPerformance, aggregatePlayerStandouts, formatPlayerStandouts } from "../src/services/player-standouts.js";
import { formatRecapDateRange } from "../src/services/recap-dates.js";
import { summarizeSession } from "../src/services/session-recap.js";
import { latestWeeklyReportWindow } from "../src/services/weekly-calendar.js";
import type { Match } from "../src/types/index.js";

function render(period: "SESSION" | "WEEKLY", matches: Match[], label: string,
  names: Map<string, string>, minimum: number, allowOverall = true): void {
  const eligible = matches.filter(match => match.completed && match.competitionType !== "friendly");
  const players = eligible.flatMap(match => match.playerStats.filter(player => player.secondsPlayed !== 0));
  const reported = players.filter(player => typeof player.assists === "number"
    && Number.isSafeInteger(player.assists) && player.assists >= 0);
  const zero = reported.filter(player => player.assists === 0).length;
  const missing = players.filter(player => player.assists === undefined || player.assists === null).length;
  const invalid = players.length - reported.length - missing;
  const leaders = aggregatePlayerStandouts(eligible, names, minimum,
    { minimumPassAttempts: period === "WEEKLY" ? 50 : 20 });
  const ranking = allowOverall ? aggregateOverallPlayerPerformance(eligible, names, minimum) : [];
  const text = formatPlayerStandouts(leaders, period, label, ranking);
  const summary = summarizeSession(eligible);
  console.log(`\n${period} archive preview: ${eligible.length} competitive matches; `
    + `assists: ${reported.length} reported (${zero} zero), ${missing} missing, ${invalid} invalid; rating minimum ${minimum}.`);
  console.log(`Team: ${summary.matches} matches, ${summary.wins}-${summary.draws}-${summary.losses}, `
    + `${summary.goalsFor} scored, ${summary.goalsAgainst} conceded.`);
  const teamText = new TemplateGenerator().generate({
    id: `preview:${period}`, type: period === "SESSION" ? "SESSION_RECAP" : "WEEKLY_RECAP", priority: 5,
    data: { ...summary, recap: summary, recapDateLabel: label }
  });
  console.log(`Team template (${weightedTweetLength(teamText)} weighted characters):\n${teamText}`);
  for (const field of ["passes", "passAttempts", "interceptions"] as const) {
    const known = players.filter(player => Number.isSafeInteger(player[field]) && (player[field] ?? -1) >= 0).length;
    console.log(`${field}: ${known}/${players.length} player appearances have reported values.`);
  }
  console.log("Interceptions withheld: the provider's event ID is community-derived, not verified by EA.");
  console.log("Complete available category results:");
  for (const leader of leaders) console.log(`  ${leader.category}: ${leader.names.join(" & ")} (${leader.value}${leader.category === "passingAccuracy" ? "%" : ""})`);
  if (ranking.length) {
    console.log("Overall ranking (top five):");
    for (const player of ranking.slice(0, 5)) {
      console.log(`  ${player.rank}. ${player.name}: ${player.score}; ${JSON.stringify(player.components)}; ${JSON.stringify(player.statistics)}`);
    }
  } else console.log(allowOverall
    ? "Overall award withheld: eligible players lack complete match-level positions or required performance data."
    : "Overall award withheld: the reporting period has incomplete or unverified archive coverage.");
  if (text) console.log(`${weightedTweetLength(text)} weighted characters:\n${text}`);
  else console.log("No reproducible public standout lines are available for this period.");
}

async function main(): Promise<void> {
  const env = loadEnv();
  const repository = createProductionRepository(env);
  const client = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (!client) throw new Error("Supabase configuration is required for archive previews.");
  const sessionQuery = client.from("gaming_sessions").select("start_at,end_at,match_ids,active,coverage_incomplete")
    .eq("club_id", clubIdentityFromEnv(env).id).eq("active", false).order("start_at", { ascending: false }).limit(1).maybeSingle();
  const [members, sessionResult] = await Promise.all([
    repository.getEaMemberState(), sessionQuery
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
      console.log(`Stored session coverage flag: ${session.coverage_incomplete === true ? "incomplete" : "not marked incomplete"}; publication eligibility has not been independently checked.`);
      render("SESSION", selected, label, names, performanceConfigFromEnv(env).recap.minRatedAppearances, !session.coverage_incomplete);
    } else console.log("\nLatest archived session has no match IDs.");
  } else console.log("\nNo archived session is available.");

  const window = latestWeeklyReportWindow(new Date(), env.TIMEZONE, env.WEEKLY_RECAP_POST_TIME);
  const matches: Match[] = [];
  let offset = 0;
  while (true) {
    const page = await repository.getMatchesInInterval(window.startAt, window.endAt, offset, 500);
    matches.push(...page.matches);
    if (!page.hasMore) break;
    if (page.matches.length === 0) throw new Error("Weekly archive pagination is incomplete.");
    offset += page.matches.length;
  }
  const [report, state, sync] = await Promise.all([
    repository.getWeeklyReport(window.weekKey), repository.getState(), repository.getSyncState()
  ]);
  console.log(`\nLatest completed week (${window.weekKey}); stored report status: ${report?.status ?? "unavailable"}${report?.reason ? ` (${report.reason})` : ""}.`);
  const gaps = sync.gaps.filter(gap => Date.parse(gap.startAt) < Date.parse(window.endAt)
    && Date.parse(gap.endAt) > Date.parse(window.startAt)).length;
  console.log(`Archive baseline: ${state?.baselineEstablishedAt ?? "unavailable"}; latest full reconciliation: ${sync.lastFullAt ?? "unavailable"}; `
    + `overlapping recorded gaps: ${gaps}.`);
  const coverageComplete = Boolean(state?.baselineEstablishedAt
    && Date.parse(state.baselineEstablishedAt) <= Date.parse(window.startAt)
    && sync.lastFullAt && Date.parse(sync.lastFullAt) >= Date.parse(window.endAt) && gaps === 0);
  if (!coverageComplete) console.log("INCOMPLETE WEEK: baseline, reconciliation or gap coverage is insufficient. Results are illustrative and must not be published.");
  render("WEEKLY", matches, formatRecapDateRange(window.startAt, window.displayEndAt, env.TIMEZONE),
    names, env.WEEKLY_MIN_RATED_APPEARANCES, coverageComplete);
}

main().catch(error => {
  console.error("Archive preview failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
