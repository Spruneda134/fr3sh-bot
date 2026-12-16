import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { runGraphicTest } from "../src/diagnostics/test-graphic.js";
import { OAuthTokenManager } from "../src/twitter/oauth.js";
import { SupabaseOAuthTokenStore } from "../src/twitter/token-store.js";

// Local preview by default. `--confirm` publishes exactly one labelled test post; the worker is never started.
async function main() {
  const env = loadEnv();
  const confirm = process.argv.includes("--confirm");
  const supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  const tokens = supabase && env.X_TOKEN_ENCRYPTION_KEY && env.X_CLIENT_ID
    ? new OAuthTokenManager(
      { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
      new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY)
    )
    : null;
  const report = await runGraphicTest(env, { confirm }, { tokens });
  console.log(report.lines.join("\n"));
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
