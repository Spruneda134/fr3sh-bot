import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { inspectMatchTimestamps, type ArchivedMatchTiming } from "../src/diagnostics/inspect-match-timestamps.js";
import { EaProvider } from "../src/providers/ea.provider.js";

async function main(): Promise<void> {
  const env = loadEnv();
  if (!env.CLUB_ID || !env.CLUB_PLATFORM) throw new Error("CLUB_ID and CLUB_PLATFORM are required for EA match inspection.");
  if (Boolean(env.SUPABASE_URL) !== Boolean(env.SUPABASE_SECRET_KEY)) {
    throw new Error("Configure both SUPABASE_URL and SUPABASE_SECRET_KEY, or neither.");
  }
  const provider = new EaProvider({
    baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME
  });
  const matches = (await provider.getRecentMatches()).sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, 10);
  let archived: ArchivedMatchTiming[] = [];
  const client = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (client && matches.length) {
    const { data, error } = await client.from("matches")
      .select("id,completed_at,created_at,raw")
      .eq("club_id", `${env.CLUB_PLATFORM}:${env.CLUB_ID}`)
      .in("id", matches.map(match => match.id));
    if (error) throw new Error(`Read-only archive lookup failed: ${error.message}`);
    archived = data;
  }
  console.log(JSON.stringify({
    note: "Read-only. Operator acceptance is not independent verification; other EA timing fields remain unverified. Null archive fields mean unavailable. Other weekly coverage safeguards still apply.",
    timestampPolicy: {
      eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS,
      legacySource: env.LEGACY_MATCH_SOURCE,
      permitsEaWeeklyTimestamps: env.EA_MATCH_TIMESTAMP_SEMANTICS === "completion"
    },
    archiveLookup: client ? "enabled" : "not configured",
    matches: inspectMatchTimestamps(matches, archived,
      { eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: env.LEGACY_MATCH_SOURCE })
  }, null, 2));
}

main().catch(error => {
  console.error("Timestamp inspection failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
