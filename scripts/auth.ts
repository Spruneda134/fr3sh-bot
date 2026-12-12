import "dotenv/config";
import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { authorizeX } from "../src/twitter/authorize.js";
import { SupabaseOAuthTokenStore } from "../src/twitter/token-store.js";

async function main() {
  const env = loadEnv();
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY are required for persistent OAuth token storage.");
  }
  if (!env.X_TOKEN_ENCRYPTION_KEY) {
    throw new Error("X_TOKEN_ENCRYPTION_KEY is required. Generate one with: node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64'))\"");
  }
  const supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (!supabase) throw new Error("Could not initialize Supabase client.");
  const store = new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY);
  await authorizeX(
    { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
    store
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "X authorization failed.");
  process.exitCode = 1;
});
