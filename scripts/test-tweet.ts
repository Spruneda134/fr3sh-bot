import pino from "pino";
import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { weightedTweetLength } from "../src/generation/tweet-length.js";
import { OAuthTokenManager } from "../src/twitter/oauth.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import { SupabaseOAuthTokenStore } from "../src/twitter/token-store.js";

// One-off live test tweet. Never starts the worker, never touches the queue or match data.
async function main() {
  const env = loadEnv();
  const logger = pino({ level: env.LOG_LEVEL });
  const textFlag = process.argv.findIndex(arg => arg === "--text");
  const text = textFlag > -1 && process.argv[textFlag + 1]
    ? process.argv[textFlag + 1]!
    : `${env.CLUB_NAME} bot connection test (${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC). Please ignore.`;

  const problems: string[] = [];
  if (env.DRY_RUN) problems.push("DRY_RUN must be false.");
  if (!env.BOT_ENABLED) problems.push("BOT_ENABLED must be true.");
  if (weightedTweetLength(text) > 280) problems.push("Tweet text exceeds 280 weighted characters.");
  const supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  if (!supabase || !env.X_TOKEN_ENCRYPTION_KEY || !env.X_CLIENT_ID) problems.push("X OAuth and Supabase configuration are required.");
  if (problems.length > 0) {
    console.error(`Refusing to publish:\n- ${problems.join("\n- ")}`);
    process.exitCode = 1;
    return;
  }
  if (!process.argv.includes("--confirm")) {
    console.log(`Dry check passed. This would publish ONE tweet to X:\n\n${text}\n\nRe-run with --confirm to publish it.`);
    return;
  }

  const tokens = new OAuthTokenManager(
    { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
    new SupabaseOAuthTokenStore(supabase!, env.X_TOKEN_ENCRYPTION_KEY)
  );
  const publisher = new TwitterPublisher(tokens, { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, dryRun: env.DRY_RUN, botEnabled: env.BOT_ENABLED });
  if (!publisher.canPublish) {
    console.error("Publishing safeguards are active; nothing was sent.");
    process.exitCode = 1;
    return;
  }
  // A single attempt: an uncertain outcome is reported, never retried.
  const result = await publisher.publish(text);
  if (result.ok) console.log(`Published. Tweet ID: ${result.tweetId}`);
  else {
    logger.error({ errorCode: result.errorCode, ambiguous: result.ambiguous }, result.detail ?? "Publish failed");
    console.error(result.ambiguous ? "Outcome uncertain: check the X account before trying again." : `Publish failed: ${result.detail}`);
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
