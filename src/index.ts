import pino from "pino";
import { randomUUID } from "node:crypto";
import { loadEnv } from "./config/env.js";
import { MockProvider } from "./providers/mock.provider.js";
import { JsonProvider } from "./providers/json.provider.js";
import { EaProvider } from "./providers/ea.provider.js";
import { createProductionRepository } from "./database/factory.js";
import { RepositoryError } from "./database/repository.js";
import { PollMatchesJob } from "./jobs/poll-matches.job.js";
import { WeeklyRecapJob } from "./jobs/weekly-recap.job.js";
import { TwitterPublisher } from "./twitter/publisher.js";
import { QueueWorker } from "./queue/queue.worker.js";
import { createSupabaseClient } from "./database/client.js";
import { SupabaseOAuthTokenStore } from "./twitter/token-store.js";
import { OAuthTokenManager } from "./twitter/oauth.js";
import { characterOverrides } from "./services/ea-members.js";
import { GraphicsService } from "./graphics/graphics.service.js";
import { MatchGraphicAttachmentService } from "./graphics/attachment.service.js";
import { XMediaUploader } from "./twitter/media.js";
import { disabledDivisionDirections } from "./services/division-transitions.js";
import { AiGenerator } from "./generation/ai.generator.js";

async function main() {
  const env = loadEnv();
  const logger = pino({ level: env.LOG_LEVEL });
  // Production storage is always Supabase; failure to configure it is fatal, never a silent memory fallback.
  const repository = createProductionRepository(env);
  const workerId = `worker-${randomUUID()}`;
  const supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  const tokenStore = supabase && env.X_TOKEN_ENCRYPTION_KEY
    ? new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY)
    : null;
  const oauthTokens = tokenStore
    ? new OAuthTokenManager(
      { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
      tokenStore
    )
    : null;

  let provider;
  if (env.FC_DATA_PROVIDER === "json") {
    provider = new JsonProvider(env.FC_IMPORT_PATH || "fixtures/matches.json");
  } else if (env.FC_DATA_PROVIDER === "ea") {
    if (!env.CLUB_ID || !env.CLUB_PLATFORM) {
      logger.error("EA provider requires CLUB_ID and CLUB_PLATFORM.");
      process.exitCode = 1;
      return;
    }
    provider = new EaProvider({ baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME, logger });
  } else {
    provider = new MockProvider();
  }

  const pollJob = new PollMatchesJob(provider, repository, env, { logger });
  const weeklyRecapJob = new WeeklyRecapJob(repository, env, new AiGenerator(
    env.OPENAI_API_KEY, env.OPENAI_MODEL, env.AI_GENERATION_ENABLED, undefined, 3,
    { reasoningEffort: env.OPENAI_REASONING_EFFORT, maxCompletionTokens: env.OPENAI_MAX_COMPLETION_TOKENS }
  ), logger);
  const publisher = new TwitterPublisher(oauthTokens, {
    clientId: env.X_CLIENT_ID,
    clientSecret: env.X_CLIENT_SECRET,
    dryRun: env.DRY_RUN,
    botEnabled: env.BOT_ENABLED
  });
  const queueWorker = new QueueWorker(repository, publisher, {
    maxPerDay: env.MAX_TWEETS_PER_DAY,
    resultReserve: env.MATCH_RESULT_DAILY_RESERVE,
    minSeconds: env.MIN_SECONDS_BETWEEN_TWEETS,
    timezone: env.TIMEZONE,
    maxRetries: env.MAX_PUBLISH_RETRIES,
    clubName: env.CLUB_NAME,
    timestampPolicy: { eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: env.LEGACY_MATCH_SOURCE },
    weeklyMinRatedAppearances: env.WEEKLY_MIN_RATED_APPEARANCES,
    characterNameOverrides: characterOverrides(env.CHARACTER_NAME_OVERRIDES),
    workerId,
    logger,
    graphicsFallbackToText: env.GRAPHICS_FALLBACK_TO_TEXT,
    ...(env.GRAPHICS_ENABLED ? {
      graphics: new MatchGraphicAttachmentService({
        repository,
        graphics: new GraphicsService({ clubName: env.CLUB_NAME, postFriendlyMatches: env.POST_FRIENDLY_MATCHES, timezone: env.TIMEZONE }),
        uploader: new XMediaUploader(),
        tokens: oauthTokens,
        config: {
          enabled: env.GRAPHICS_ENABLED,
          matchResultEnabled: env.MATCH_RESULT_GRAPHICS_ENABLED,
          promotionEnabled: env.PROMOTION_GRAPHICS_ENABLED,
          relegationEnabled: env.RELEGATION_GRAPHICS_ENABLED,
          sessionRecapEnabled: env.SESSION_RECAP_GRAPHICS_ENABLED,
          weeklyRecapEnabled: env.WEEKLY_RECAP_GRAPHICS_ENABLED,
          timezone: env.TIMEZONE,
          clubName: env.CLUB_NAME,
          postFriendlyMatches: env.POST_FRIENDLY_MATCHES,
          live: publisher.canPublish
        },
        logger
      })
    } : {})
  });
  logger.info({
    graphicsEnabled: env.GRAPHICS_ENABLED,
    matchResultGraphicsEnabled: env.MATCH_RESULT_GRAPHICS_ENABLED,
    promotionGraphicsEnabled: env.PROMOTION_GRAPHICS_ENABLED,
    relegationGraphicsEnabled: env.RELEGATION_GRAPHICS_ENABLED,
    sessionRecapGraphicsEnabled: env.SESSION_RECAP_GRAPHICS_ENABLED,
    weeklyRecapGraphicsEnabled: env.WEEKLY_RECAP_GRAPHICS_ENABLED,
    graphicsFallbackToText: env.GRAPHICS_FALLBACK_TO_TEXT
  }, "Graphics configuration");

  let stopping = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let queueTimer: NodeJS.Timeout | undefined;
  let weeklyTimer: NodeJS.Timeout | undefined;
  const heartbeat: { timer?: NodeJS.Timeout } = {};
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    inFlight.add(task);
    void task.then(() => inFlight.delete(task), () => inFlight.delete(task));
    return task;
  };
  const LOCK_NAME = "fr3sh-bot-worker";
  const LOCK_TTL_SECONDS = 120;

  const schedulePoll = () => {
    if (stopping) return;
    const intervalMinutes = pollJob.getInterval();
    pollTimer = setTimeout(async () => {
      try {
        const result = await track(pollJob.run());
        logger.info({ ...result, mode: pollJob.currentMode, intervalMinutes: pollJob.getInterval() }, "Match polling completed");
      } catch (error) {
        logger.error({ err: error }, "Match polling failed");
      }
      schedulePoll();
    }, intervalMinutes * 60_000);
  };

  const scheduleQueue = () => {
    if (stopping) return;
    queueTimer = setTimeout(async () => {
      try {
        const expired = await track(repository.expireDivisionTransitions(new Date().toISOString(), disabledDivisionDirections(env)));
        for (const transition of expired) logger.info({ ...transition },
          transition.state === "expired" ? "Division transition verification timed out" : "Division transition withheld");
      } catch (error) {
        logger.error({ errorType: error instanceof Error ? error.name : "unknown",
          ...(error instanceof RepositoryError ? { operation: error.operation, code: error.code } : {}) },
        "Could not finalize expired division transitions");
      }
      try {
        const item = await track(queueWorker.processOne());
        if (item) logger.info({ queueId: item.id, status: item.status }, "Publishing queue processed");
      } catch (error) {
        logger.error({ err: error }, "Publishing queue failed");
      }
      scheduleQueue();
    }, env.QUEUE_CHECK_INTERVAL_SECONDS * 1000);
  };

  const scheduleWeeklyRecap = () => {
    if (stopping) return;
    weeklyTimer = setTimeout(async () => {
      try {
        const result = await track(weeklyRecapJob.run());
        if (result.status !== "not_due" && result.status !== "disabled") {
          logger.info({ ...result }, "Weekly recap scheduler checked");
        }
      } catch (error) {
        logger.error({ err: error }, "Weekly recap scheduling failed");
      }
      scheduleWeeklyRecap();
    }, 5 * 60_000);
  };

  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (queueTimer) clearTimeout(queueTimer);
    if (weeklyTimer) clearTimeout(weeklyTimer);
    if (heartbeat.timer) clearInterval(heartbeat.timer);
    Promise.allSettled([...inFlight])
      .then(() => repository.releaseLock(LOCK_NAME, workerId))
      .catch(error => logger.error({ err: error }, "Failed to release worker lock"))
      .finally(() => logger.info({ signal }, "Fr3sh FC bot shutting down"));
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  // Fail fast: the worker needs reachable storage, an exclusive lock, and an established baseline.
  try {
    await repository.ping();
    await repository.ensureClub();
    if (stopping) return;
    if (!(await repository.acquireLock(LOCK_NAME, workerId, LOCK_TTL_SECONDS))) {
      logger.error("Another worker holds the lock; refusing to start a second worker.");
      process.exitCode = 1;
      return;
    }
    if (stopping) {
      await repository.releaseLock(LOCK_NAME, workerId);
      return;
    }
    if (!(await repository.getState())?.baselineEstablishedAt) {
      await repository.releaseLock(LOCK_NAME, workerId);
      logger.error("No baseline exists. Run `npm run bot:init-baseline -- --confirm` once before starting the worker.");
      process.exitCode = 1;
      return;
    }
    if (stopping) {
      await repository.releaseLock(LOCK_NAME, workerId);
      return;
    }
  } catch (error) {
    logger.error({ err: error }, "Persistent storage is unavailable; refusing to start without it");
    process.exitCode = 1;
    return;
  }
  heartbeat.timer = setInterval(() => {
    if (stopping) return;
    void track((async () => {
      try {
        if (!(await repository.acquireLock(LOCK_NAME, workerId, LOCK_TTL_SECONDS))) {
          logger.error("Worker lock lost; stopping to avoid overlapping workers.");
          process.exitCode = 1;
          shutdown("LOCK_LOST");
        }
      } catch (error) {
        logger.error({ err: error }, "Worker lock heartbeat failed");
        process.exitCode = 1;
        shutdown("LOCK_HEARTBEAT_FAILED");
      }
    })());
  }, 30_000);

  logger.info({ provider: provider.name, dryRun: env.DRY_RUN, botEnabled: env.BOT_ENABLED }, "Fr3sh FC bot started");
  try {
    const providerCheck = await provider.check();
    logger.info({ ok: providerCheck.ok, detail: providerCheck.detail }, "Data provider check");
  } catch (error) {
    logger.error({ err: error }, "Data provider check failed");
  }

  if (stopping) return;
  try {
    const initial = await track(pollJob.run());
    logger.info({ ...initial, mode: pollJob.currentMode, intervalMinutes: pollJob.getInterval() }, "Initial polling cycle completed");
  } catch (error) {
    logger.error({ err: error }, "Initial polling cycle failed");
  }
  try {
    const weekly = await track(weeklyRecapJob.run());
    if (weekly.status !== "not_due" && weekly.status !== "disabled") logger.info({ ...weekly }, "Initial weekly recap check completed");
  } catch (error) {
    logger.error({ err: error }, "Initial weekly recap check failed");
  }
  schedulePoll();
  scheduleQueue();
  scheduleWeeklyRecap();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
