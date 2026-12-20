import "dotenv/config";
import { z } from "zod";
import { achievementConfigFromEnv } from "./achievements.js";
import { performanceConfigFromEnv } from "./performance.js";
import { parseSeasonCalendar } from "../services/season-calendar.js";

const schema = z.object({
  CLUB_NAME: z.string().min(1).default("Fr3sh FC"),
  CLUB_ID: z.string().optional().default(""),
  CLUB_PLATFORM: z.string().optional().default(""),
  FC_API_BASE_URL: z.string().url().default("https://proclubs.ea.com/api/fc"),
  FC_DATA_PROVIDER: z.enum(["mock", "json", "ea"]).default("mock"),
  EA_MATCH_TIMESTAMP_SEMANTICS: z.enum(["unverified", "completion"]).default("unverified"),
  LEGACY_MATCH_SOURCE: z.enum(["unknown", "ea"]).default("unknown"),
  FC_IMPORT_PATH: z.string().optional().default(""),
  SEASON_CALENDAR: z.string().default("").refine(value => {
    try {
      parseSeasonCalendar(value);
      return true;
    } catch {
      return false;
    }
  }, "SEASON_CALENDAR must contain valid, non-overlapping verified season intervals"),
  CHARACTER_NAME_OVERRIDES: z.string().default("").refine(value => {
    if (!value.trim()) return true;
    try {
      return z.record(z.string().trim().min(1).max(64).refine(name =>
        !name.includes("@") && [...name].every(char => char.charCodeAt(0) >= 32)
      )).parse(JSON.parse(value)) !== undefined;
    } catch {
      return false;
    }
  }, "CHARACTER_NAME_OVERRIDES must be a JSON object mapping player IDs to character names"),
  EA_MEMBER_POLL_INTERVAL_MINUTES: z.coerce.number().positive().optional(),
  EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().optional(),
  EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().optional(),
  RECONCILIATION_INTERVAL_HOURS: z.coerce.number().positive().default(6),
  DIVISION_TRANSITION_VERIFICATION_MINUTES: z.coerce.number().int().positive().max(1440).default(30),
  EA_GOAL_MILESTONE_INTERVAL: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(100),
  EA_ASSIST_MILESTONE_INTERVAL: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(100),
  EA_APPEARANCE_MILESTONE_INTERVAL: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(100),
  MILESTONE_WATCH_ENABLED: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  MILESTONE_WATCH_DISTANCE: z.coerce.number().int().positive().default(10),
  PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  PLAYER_DEBUT_CONFIRMATIONS: z.string().default("").refine(value => {
    if (!value.trim()) return true;
    try {
      return z.record(z.string().trim().min(1)).parse(JSON.parse(value)) !== undefined;
    } catch {
      return false;
    }
  }, "PLAYER_DEBUT_CONFIRMATIONS must map match-player IDs to verified debut match IDs"),
  SUPABASE_URL: z.string().optional().default(""),
  SUPABASE_SECRET_KEY: z.string().optional().default(""),
  X_CLIENT_ID: z.string().optional().default(""),
  X_CLIENT_SECRET: z.string().optional().default(""),
  X_REDIRECT_URI: z.string().url().default("http://127.0.0.1:8080/callback"),
  X_TOKEN_ENCRYPTION_KEY: z.string().optional().default(""),
  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
  OPENAI_REASONING_EFFORT: z.enum(["", "none", "low", "medium", "high", "xhigh"]).default(""),
  OPENAI_MAX_COMPLETION_TOKENS: z.coerce.number().int().positive().default(200),
  AI_GENERATION_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  TIMEZONE: z.string().default("America/Chicago"),
  INACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(30),
  PEAK_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(15),
  ACTIVE_POLL_INTERVAL_MINUTES: z.coerce.number().positive().default(5),
  PEAK_HOURS_START: z.string().regex(/^\d{2}:\d{2}$/).default("19:00"),
  PEAK_HOURS_END: z.string().regex(/^\d{2}:\d{2}$/).default("01:00"),
  ACTIVE_SESSION_TIMEOUT_MINUTES: z.coerce.number().positive().default(60),
  MAX_TWEETS_PER_DAY: z.coerce.number().positive().default(25),
  MATCH_RESULT_DAILY_RESERVE: z.coerce.number().int().nonnegative().default(15),
  MIN_SECONDS_BETWEEN_TWEETS: z.coerce.number().nonnegative().default(60),
  QUEUE_CHECK_INTERVAL_SECONDS: z.coerce.number().positive().default(15),
  MAX_PUBLISH_RETRIES: z.coerce.number().nonnegative().default(3),
  MAX_TWEET_AGE_MINUTES: z.coerce.number().positive().default(360),
  POST_FRIENDLY_MATCHES: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  GRAPHICS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  MATCH_RESULT_GRAPHICS_ENABLED: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  PROMOTION_GRAPHICS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  RELEGATION_GRAPHICS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  SESSION_RECAP_GRAPHICS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  GRAPHICS_FALLBACK_TO_TEXT: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  POST_SESSION_RECAPS: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  POST_SESSION_STANDOUTS: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  MIN_MATCHES_FOR_SESSION_RECAP: z.coerce.number().positive().default(3),
  POST_WEEKLY_RECAPS: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  POST_WEEKLY_STANDOUTS: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  WEEKLY_RECAP_GRAPHICS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  WEEKLY_RECAP_POST_TIME: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("12:00"),
  MIN_MATCHES_FOR_WEEKLY_RECAP: z.coerce.number().int().positive().default(1),
  WEEKLY_MIN_RATED_APPEARANCES: z.coerce.number().int().positive().default(5),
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
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  OBSERVABILITY_ENABLED: z.enum(["true", "false"]).default("true").transform(v => v === "true"),
  NOTIFICATIONS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  NOTIFICATION_PROVIDER: z.enum(["resend"]).default("resend"),
  RESEND_API_KEY: z.string().optional().default(""),
  NOTIFICATION_FROM_EMAIL: z.string().optional().default(""),
  NOTIFICATION_TO_EMAILS: z.string().optional().default(""),
  NOTIFICATION_MIN_SEVERITY: z.enum(["informational", "warning", "high", "critical"]).default("warning"),
  NOTIFICATION_COOLDOWN_MINUTES: z.coerce.number().int().nonnegative().default(60),
  NOTIFICATION_MAX_EMAILS_PER_DAY: z.coerce.number().int().positive().default(20),
  NOTIFICATION_RETRY_MAX_ATTEMPTS: z.coerce.number().int().nonnegative().default(5),
  INCIDENT_EA_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(3),
  INCIDENT_GRAPHICS_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(3),
  INCIDENT_RATE_LIMIT_THRESHOLD: z.coerce.number().int().positive().default(3),
  INCIDENT_QUEUE_BACKLOG_THRESHOLD: z.coerce.number().int().positive().default(20),
  INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES: z.coerce.number().int().positive().default(15),
  INCIDENT_WEEKLY_REPORT_DELAY_MINUTES: z.coerce.number().int().positive().default(180),
  HEALTHCHECKS_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
  HEALTHCHECKS_PING_URL: z.string().optional().default(""),
  HEALTHCHECKS_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  METRICS_RETENTION_DAYS: z.coerce.number().int().positive().default(30)
}).superRefine((value, ctx) => {
  if (value.NOTIFICATIONS_ENABLED) {
    if (!value.RESEND_API_KEY) ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "RESEND_API_KEY is required when NOTIFICATIONS_ENABLED=true" });
    if (!value.NOTIFICATION_FROM_EMAIL) ctx.addIssue({ code: "custom", path: ["NOTIFICATION_FROM_EMAIL"], message: "NOTIFICATION_FROM_EMAIL is required when NOTIFICATIONS_ENABLED=true" });
    if (!value.NOTIFICATION_TO_EMAILS) ctx.addIssue({ code: "custom", path: ["NOTIFICATION_TO_EMAILS"], message: "NOTIFICATION_TO_EMAILS is required when NOTIFICATIONS_ENABLED=true" });
  }
  if (value.HEALTHCHECKS_ENABLED && !value.HEALTHCHECKS_PING_URL) {
    ctx.addIssue({ code: "custom", path: ["HEALTHCHECKS_PING_URL"], message: "HEALTHCHECKS_PING_URL is required when HEALTHCHECKS_ENABLED=true" });
  }
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.parse(source);
  return {
    ...parsed,
    EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES: parsed.EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES ?? parsed.EA_MEMBER_POLL_INTERVAL_MINUTES ?? 15,
    EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES: parsed.EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES ?? parsed.EA_MEMBER_POLL_INTERVAL_MINUTES ?? 60
  };
}
