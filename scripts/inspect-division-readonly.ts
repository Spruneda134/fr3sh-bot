import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { clubIdentityFromEnv, createProductionRepository } from "../src/database/factory.js";
import { normalizeDivision } from "../src/divisions/divisions.js";
import { EaProvider } from "../src/providers/ea.provider.js";

async function main(): Promise<void> {
  const env = loadEnv();
  const provider = new EaProvider({
    baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME
  });
  const repository = createProductionRepository(env);
  const client = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (!client) throw new Error("Supabase configuration is required.");
  const [verification, observation, stored, dashboard] = await Promise.all([
    provider.verifyClub(env.CLUB_NAME),
    provider.getDivisionObservation(env.CLUB_NAME),
    repository.getDivisionDiagnostics(),
    client.rpc("dashboard_get_overview", { p_club: clubIdentityFromEnv(env).id })
  ]);
  const raw = observation.valid && verification.verified ? observation.rawDivision : undefined;
  const current = stored.current;
  const storedObservation = current?.snapshot.divisionObservation;
  console.log(JSON.stringify({
    readOnly: true,
    ea: {
      clubVerified: verification.verified, source: observation.source, observedAt: observation.observedAt,
      rawDivision: observation.rawDivision ?? null, valid: observation.valid,
      normalized: normalizeDivision(raw)?.name ?? null
    },
    stored: {
      observedAt: current?.at ?? null,
      source: storedObservation?.source ?? current?.snapshot.divisionSource ?? null,
      rawDivision: storedObservation?.rawDivision ?? current?.snapshot.division ?? null,
      valid: storedObservation?.valid ?? null,
      normalized: current?.snapshot.divisionSource === "currentSeasonLeaderboard/search"
        ? normalizeDivision(current.snapshot.division)?.name ?? null : null
    },
    dashboard: dashboard.error
      ? { available: false, reason: dashboard.error.message }
      : dashboard.data == null
        ? { available: false, reason: "RPC returned no data; the service-role diagnostic has no authenticated administrator identity." }
        : { available: true, division: dashboard.data.division ?? null }
  }, null, 2));
}

main().catch(error => {
  console.error("Division diagnostic failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
