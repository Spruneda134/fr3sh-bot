import "dotenv/config";
import { z } from "zod";
import { achievementConfigFromEnv } from "./achievements.js";
import { performanceConfigFromEnv } from "./performance.js";

const schema = z.object({
  CLUB_NAME: z.string().min(1).default("Fr3sh FC"),
  CLUB_ID: z.string().optional().default(""),
  CLUB_PLATFORM: z.string().optional().default(""),
  FC_API_BASE_URL: z.string().url().default("https://proclubs.ea.com/api/fc"),
  FC_DATA_PROVIDER: z.enum(["mock", "json", "ea"]).default("mock"),
  FC_IMPORT_PATH: z.string().optional().default(""),
  SUPABASE_URL: z.string().optional().default(""),
  SUPABASE_SECRET_KEY: z.string().optional().default(""),
  X_CLIENT_ID: z.string().optional().default(""),
  X_CLIENT_SECRET: z.string().optional().default(""),
  X_REDIRECT_URI: z.string().url().default("http://127.0.0.1:8080/callback"),
  X_TOKEN_ENCRYPTION_KEY: z.string().optional().default(""),
  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  AI_GENERATION_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  TIMEZONE: z.string().default("America/Chicago"),
  INACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(30),
  PEAK_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(15),
  ACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(5),
  PEAK_HOURS_START: z.string().regex(/^\d{2}:\d{2}$/).default("19:00"),
  PEAK_HOURS_END: z.string().regex(/^\d{2}:\d{2}$/).default("01:00"),
  ACTIVE_SESSION_TIMEOUT_MINUTES: z.coerce.number().positive().default(60),
  MAX_TWEETS_PER_DAY: z.coerce.number().positive().default(25),
  MIN_SECONDS_BETWEEN_TWEETS: z.coerce.number().nonnegative().default(60),
  QUEUE_CHECK_INTERVAL_SECONDS: z.coerce.number().positive().default(15),
  MAX_PUBLISH_RETRIES: z.coerce.number().nonnegative().default(3),
  MAX_TWEET_AGE_MINUTES: z.coerce.number().positive().default(360),
  POST_FRIENDLY_MATCHES: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  POST_SESSION_RECAPS: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  MIN_MATCHES_FOR_SESSION_RECAP: z.coerce.number().positive().default(3),
  ACHIEVEMENTS_ENABLED: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  ACHIEVEMENT_THRESHOLDS: z.string().optional().default("").refine(value => {
    if (!value.trim()) return true;
    try {
      achievementConfigFromEnv({ ACHIEVEMENT_THRESHOLDS: value });
      return true;
    } catch {
      return false;
    }
  }, "ACHIEVEMENT_THRESHOLDS must be a JSON object that matches the documented threshold shape"),
  PERFORMANCE_THRESHOLDS: z.string().optional().default("").refine(value => {
    if (!value.trim()) return true;
    try {
      performanceConfigFromEnv({ PERFORMANCE_THRESHOLDS: value });
      return true;
    } catch {
      return false;
    }
  }, "PERFORMANCE_THRESHOLDS must be a JSON object that matches the documented threshold shape"),
  BOT_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  DRY_RUN: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development")
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return schema.parse(source);
}
