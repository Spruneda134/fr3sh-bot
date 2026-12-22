import pino from "pino";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { loadEnv } from "./config/env.js";
import type { Env } from "./config/env.js";
import { MockProvider } from "./providers/mock.provider.js";
import { JsonProvider } from "./providers/json.provider.js";
import { EaProvider } from "./providers/ea.provider.js";
import { RepositoryError } from "./database/repository.js";
import { PollMatchesJob } from "./jobs/poll-matches.job.js";
import { SessionCommandsJob } from "./jobs/session-commands.job.js";
import { WeeklyRecapJob } from "./jobs/weekly-recap.job.js";
import { WeeklyApprovalJob } from "./jobs/weekly-approval.job.js";
import { TwitterPublisher } from "./twitter/publisher.js";
import { QueueWorker, startOfDayInTimezone } from "./queue/queue.worker.js";
import { createSupabaseClient } from "./database/client.js";
import { SupabaseOAuthTokenStore } from "./twitter/token-store.js";
import { OAuthTokenManager } from "./twitter/oauth.js";
import { characterOverrides } from "./services/ea-members.js";
import { GraphicsService } from "./graphics/graphics.service.js";
import { MatchGraphicAttachmentService } from "./graphics/attachment.service.js";
import { XMediaUploader } from "./twitter/media.js";
import { disabledDivisionDirections } from "./services/division-transitions.js";
import { AiGenerator } from "./generation/ai.generator.js";
import {
  instrumentFetch,
  createObservabilityRuntime,
  NotificationProcessor,
  ResendNotificationProvider,
  classifyWorkerHealth,
  ExternalHeartbeatMonitor
} from "./observability/index.js";
import type { NotificationProvider } from "./observability/notification-processor.js";
import { applyRuntimeOverrides } from "./config/runtime.js";
import { acquireWorkerLock, LOCK_NAME, LOCK_TTL_SECONDS } from "./worker-lock.js";

export async function main(options: {
  env?: Env;
  fetcher?: typeof fetch;
  notificationProvider?: NotificationProvider;
  installSignalHandlers?: boolean;
} = {}) {
  const env = options.env ?? loadEnv();
  const startupEnv = { ...env };
  const fetcher = options.fetcher ?? fetch;
  const logger = pino({ level: env.LOG_LEVEL });
  const { repository, operationalRepository, operationalEnv, incidentManager, dispatcher, metricSink, supabaseFetcher } =
    createObservabilityRuntime(env, { fetcher, logger: { warn: (fields, message) => logger.warn(fields, message) } });
  const workerId = `worker-${randomUUID()}`;
  const workerStartedAt = new Date().toISOString();
  const eaFetcher = instrumentFetch(fetcher, metricSink, "ea", input => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    return url.pathname.split("/").filter(Boolean).slice(-2).join(".");
  }, 10_000);
  const xFetcher = instrumentFetch(fetcher, metricSink, "x", "tweet.publish");
  const oauthFetcher = instrumentFetch(fetcher, metricSink, "x", "oauth.refresh");
  const mediaFetcher = instrumentFetch(fetcher, metricSink, "x_media", input => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname.endsWith("/media/metadata")) return "media.metadata";
    return url.searchParams.get("command") === "STATUS" ? "media.status" : "media.upload";
  });
  const aiFetcher = instrumentFetch(fetcher, metricSink, "openai", "chat.completions");
  const supabase = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, supabaseFetcher);
  const tokenStore = supabase && env.X_TOKEN_ENCRYPTION_KEY
    ? new SupabaseOAuthTokenStore(supabase, env.X_TOKEN_ENCRYPTION_KEY)
    : null;
  const oauthTokens = tokenStore
    ? new OAuthTokenManager(
      { clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, redirectUri: env.X_REDIRECT_URI },
      tokenStore,
      oauthFetcher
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
    provider = new EaProvider({
      baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM,
      clubName: env.CLUB_NAME, logger, fetcher: eaFetcher
    });
  } else {
    provider = new MockProvider();
  }

  const pollJob = new PollMatchesJob(provider, repository, env, {
    logger,
    aiFetcher,
    onAiUsage: usage => {
      if (!metricSink) return;
      void metricSink({
        service: "openai", operation: "chat.completions.usage", success: true, latencyMs: 0,
        usageOnly: true, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens
      });
    }
  });
  const sessionCommands = new SessionCommandsJob(operationalRepository, pollJob, workerId, logger);
  const weeklyRecapJob = new WeeklyRecapJob(repository, env, new AiGenerator(
    env.OPENAI_API_KEY, env.OPENAI_MODEL, env.AI_GENERATION_ENABLED, undefined, 3,
    {
      reasoningEffort: env.OPENAI_REASONING_EFFORT,
      maxCompletionTokens: env.OPENAI_MAX_COMPLETION_TOKENS,
      fetcher: aiFetcher,
      onUsage: usage => {
        if (!metricSink) return;
        void metricSink({
          service: "openai", operation: "chat.completions.usage", success: true, latencyMs: 0,
          usageOnly: true, promptTokens: usage.promptTokens, completionTokens: usage.completionTokens
        });
      }
    }
  ), logger);
  const weeklyApprovals = new WeeklyApprovalJob(operationalRepository, weeklyRecapJob, env, workerId);
  const publisher = new TwitterPublisher(oauthTokens, {
    clientId: env.X_CLIENT_ID,
    clientSecret: env.X_CLIENT_SECRET,
    dryRun: env.DRY_RUN,
    botEnabled: false
  }, xFetcher);
  const queueOptions = {
    maxPerDay: env.MAX_TWEETS_PER_DAY,
    resultReserve: env.MATCH_RESULT_DAILY_RESERVE,
    minSeconds: env.MIN_SECONDS_BETWEEN_TWEETS,
    timezone: env.TIMEZONE,
    maxRetries: env.MAX_PUBLISH_RETRIES,
    clubName: env.CLUB_NAME,
    timestampPolicy: { eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: env.LEGACY_MATCH_SOURCE },
    weeklyMinRatedAppearances: env.WEEKLY_MIN_RATED_APPEARANCES,
    weeklyReconciliationIntervalHours: env.RECONCILIATION_INTERVAL_HOURS,
    characterNameOverrides: characterOverrides(env.CHARACTER_NAME_OVERRIDES),
    workerId,
    logger,
    ...(incidentManager ? { onOperationalEvent: (event: "graphics_failure" | "graphics_success" | "publication_uncertain" | "x_auth_required", details?: string) => track(incidentManager.signal(event, details)) } : {}),
    graphicsFallbackToText: env.GRAPHICS_FALLBACK_TO_TEXT,
    ...(env.GRAPHICS_ENABLED ? {
      graphics: new MatchGraphicAttachmentService({
        repository,
        graphics: new GraphicsService({ clubName: env.CLUB_NAME, postFriendlyMatches: env.POST_FRIENDLY_MATCHES, timezone: env.TIMEZONE }),
        uploader: new XMediaUploader(mediaFetcher),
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
  };
  const queueWorker = new QueueWorker(repository,publisher,queueOptions);
  const notificationProcessor = incidentManager && operationalEnv.NOTIFICATIONS_ENABLED
    ? await (async () => {
      const provider = options.notificationProvider ?? await (async () => {
        const { Resend } = await import("resend");
        const resend = new Resend(env.RESEND_API_KEY);
        return new ResendNotificationProvider((payload, sendOptions) => resend.emails.send(payload, sendOptions));
      })();
      return new NotificationProcessor(operationalRepository, {
        workerId,
        maxAttempts: env.NOTIFICATION_RETRY_MAX_ATTEMPTS,
        maxPerDay: env.NOTIFICATION_MAX_EMAILS_PER_DAY,
        cooldownMinutes: env.NOTIFICATION_COOLDOWN_MINUTES,
        provider,
        onMetric: metricSink
      });
    })()
    : undefined;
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
  let notificationTimer: NodeJS.Timeout | undefined;
  let runtimeTimer: NodeJS.Timeout | undefined;
  let sessionCommandBusy = false;
  let weeklyApprovalBusy = false;
  let pollScheduleGeneration = 0;
  let pollSchedulerStarted = false;
  const heartbeat: { timer?: NodeJS.Timeout } = {};
  const healthchecksFetcher = instrumentFetch(fetcher, metricSink, "heartbeat", "healthchecks.ping", 10_000);
  const externalHeartbeat = new ExternalHeartbeatMonitor({
    url: env.HEALTHCHECKS_PING_URL,
    enabled: env.HEALTHCHECKS_ENABLED,
    production: env.NODE_ENV === "production",
    dryRun: env.DRY_RUN,
    intervalSeconds: env.HEALTHCHECKS_INTERVAL_SECONDS,
    queueIntervalSeconds: env.QUEUE_CHECK_INTERVAL_SECONDS,
    fetcher: healthchecksFetcher,
    logger: { warn: (fields, message) => logger.warn(fields, message) }
  });
  const loopProgress: {
    lockOwned: boolean;
    lastLockConfirmedAt: number;
    lastQueueCycleAt?: number;
    pollStartedAt?: number;
    queueStartedAt?: number;
    lastPollingAttemptAt?: string;
    lastSuccessfulEaPollAt?: string;
    lastSuccessfulQueueCycleAt?: string;
    lastSuccessfulReconciliationAt?: string;
    lastWeeklyEvaluationAt?: string;
    lastSuccessfulMatchIngestionAt?: string;
    lastSuccessfulXPublicationAt?: string;
    consecutivePollingFailures: number;
    backoffUntil?: string;
  } = {
    lockOwned: false,
    lastLockConfirmedAt: 0,
    consecutivePollingFailures: 0
  };
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    inFlight.add(task);
    void task.then(() => inFlight.delete(task), () => inFlight.delete(task));
    return task;
  };
  const scheduled = (task: () => Promise<void>) => () => {
    void track(task()).catch(error => logger.error({ err: error }, "Worker scheduled task failed"));
  };
  const startupAbort = new AbortController();
  let finishStartup!: () => void;
  const startupDone = new Promise<void>(resolve => { finishStartup = resolve; });
  let lockAttempted = false;

  const schedulePoll = () => {
    if (stopping) return;
    const intervalMinutes = pollJob.getInterval();
    const generation = pollScheduleGeneration;
    pollTimer = setTimeout(scheduled(async () => {
      if (stopping) return;
      if (sessionCommandBusy || weeklyApprovalBusy) {
        if (generation === pollScheduleGeneration) schedulePoll();
        return;
      }
      loopProgress.pollStartedAt = Date.now();
      loopProgress.lastPollingAttemptAt = new Date().toISOString();
      try {
        const result = await track(pollJob.run());
        if (!result.backoffUntil && !result.busy) {
          loopProgress.lastSuccessfulEaPollAt = new Date().toISOString();
          loopProgress.consecutivePollingFailures = 0;
        }
        loopProgress.backoffUntil = result.backoffUntil;
        loopProgress.pollStartedAt = undefined;
        if (result.newMatches > 0) loopProgress.lastSuccessfulMatchIngestionAt = new Date().toISOString();
        if (env.FC_DATA_PROVIDER === "ea" && !result.backoffUntil && !result.busy) await incidentManager?.signal("ea_recovered");
        if (incidentManager) try {
          const sync = await repository.getSyncState();
          if (sync.lastFullAt) loopProgress.lastSuccessfulReconciliationAt = sync.lastFullAt;
          await incidentManager.evaluateCoverageGaps(sync.gaps);
        } catch (error) {
          logger.warn({ err: error }, "Could not evaluate persisted match coverage");
        }
        logger.info({ ...result, mode: pollJob.currentMode, intervalMinutes: pollJob.getInterval() }, "Match polling completed");
      } catch (error) {
        loopProgress.pollStartedAt = undefined;
        loopProgress.consecutivePollingFailures++;
        const persisted = await repository.getState().catch(() => null);
        loopProgress.backoffUntil = persisted?.backoffUntil;
        logger.error({ err: error }, "Match polling failed");
      }
      await saveWorkerHealth("running");
      if (generation === pollScheduleGeneration) schedulePoll();
    }), intervalMinutes * 60_000);
  };

  const scheduleQueue = () => {
    if (stopping) return;
    queueTimer = setTimeout(scheduled(async () => {
      if (stopping) return;
      loopProgress.queueStartedAt = Date.now();
      try {
        const expired = await track(repository.expireDivisionTransitions(new Date().toISOString(), disabledDivisionDirections(env)));
        for (const transition of expired) logger.info({ ...transition },
          transition.state === "expired" ? "Division transition verification timed out" : "Division transition withheld");
      } catch (error) {
        logger.error({ errorType: error instanceof Error ? error.name : "unknown",
          ...(error instanceof RepositoryError ? { operation: error.operation, code: error.code } : {}) },
        "Could not finalize expired division transitions");
      }
      if (stopping) return;
      try {
        const item = await track(queueWorker.processOne());
        if (item) {
          logger.info({ queueId: item.id, status: item.status }, "Publishing queue processed");
          if (item.status === "published") loopProgress.lastSuccessfulXPublicationAt = new Date().toISOString();
          if (item.status === "published") await incidentManager?.signal("x_recovered");
        }
      } catch (error) {
        logger.error({ err: error }, "Publishing queue failed");
      }
      if (incidentManager) try {
        const now = new Date();
        const status = await repository.getStatus({
          dayStart: startOfDayInTimezone(now, env.TIMEZONE).toISOString(),
          maxPerDay: env.MAX_TWEETS_PER_DAY,
          resultReserve: env.MATCH_RESULT_DAILY_RESERVE,
          now: now.toISOString(),
          maxAgeMinutes: env.MAX_TWEET_AGE_MINUTES,
          publishingEnabled: publisher.canPublish
        });
        const counts = status.queue && typeof status.queue === "object" ? status.queue as Record<string, unknown> : {};
        const backlog = Number(counts.pending ?? 0) + Number(counts.retrying ?? 0);
        await incidentManager.evaluateQueueBacklog(backlog);
      } catch (error) {
        logger.warn({ err: error }, "Could not evaluate publishing queue backlog");
      }
      loopProgress.queueStartedAt = undefined;
      loopProgress.lastQueueCycleAt = Date.now();
      loopProgress.lastSuccessfulQueueCycleAt = new Date().toISOString();
      scheduleQueue();
    }), env.QUEUE_CHECK_INTERVAL_SECONDS * 1000);
  };

  const scheduleWeeklyRecap = () => {
    if (stopping) return;
    weeklyTimer = setTimeout(scheduled(async () => {
      if (stopping) return;
      try {
        const result = await track(weeklyRecapJob.run());
        loopProgress.lastWeeklyEvaluationAt = new Date().toISOString();
        if (result.weekKey) {
          await incidentManager?.evaluateWeeklyReport(result);
          const report = incidentManager ? await repository.getWeeklyReport(result.weekKey) : undefined;
          if (report) await incidentManager?.evaluateWeeklyDelay({
            scheduledAt: report.scheduledAt,
            weekKey: report.weekKey,
            status: report.status
          });
        }
        if (result.status !== "not_due" && result.status !== "disabled") {
          logger.info({ ...result }, "Weekly recap scheduler checked");
        }
      } catch (error) {
        logger.error({ err: error }, "Weekly recap scheduling failed");
      }
      scheduleWeeklyRecap();
    }), 5 * 60_000);
  };

  const scheduleNotifications = (delayMs = 5_000) => {
    if (stopping || !notificationProcessor) return;
    notificationTimer = setTimeout(scheduled(async () => {
      if (stopping) return;
      try {
        const item = await track(notificationProcessor.processOne());
        if (item) logger.info({ notificationId: item.id, status: item.status }, "Operational notification processed");
        scheduleNotifications(item ? 5_000 : 30_000);
      } catch (error) {
        logger.error({ err: error }, "Operational notification processing failed");
        scheduleNotifications(30_000);
      }
    }), delayMs);
  };

  let appliedRuntimeRevision = -1;
  const refreshRuntimeConfig = async () => {
      try {
        const runtime = await operationalRepository.getRuntimeConfiguration?.();
        if (runtime && runtime.revision !== appliedRuntimeRevision) {
          const applied = applyRuntimeOverrides(startupEnv, runtime);
          if (applied.rejected.length) {
            await operationalRepository.acknowledgeRuntimeConfiguration?.({
              revision: runtime.revision, workerId, status: "rejected",
              detail: `Rejected: ${applied.rejected.join(", ")}`
            });
            appliedRuntimeRevision = runtime.revision;
            logger.warn({ revision: runtime.revision, rejected: applied.rejected }, "Runtime configuration rejected; preserving the last snapshot");
            return;
          }
          Object.assign(env, applied.env);
          publisher.updateConfig({ dryRun: env.DRY_RUN, botEnabled: env.BOT_ENABLED });
          queueOptions.maxPerDay = env.MAX_TWEETS_PER_DAY;
          queueOptions.resultReserve = env.MATCH_RESULT_DAILY_RESERVE;
          queueOptions.minSeconds = env.MIN_SECONDS_BETWEEN_TWEETS;
          queueOptions.maxRetries = env.MAX_PUBLISH_RETRIES;
          queueOptions.graphicsFallbackToText = env.GRAPHICS_FALLBACK_TO_TEXT;
          queueOptions.timezone = env.TIMEZONE;
          queueOptions.weeklyMinRatedAppearances = env.WEEKLY_MIN_RATED_APPEARANCES;
          queueOptions.weeklyReconciliationIntervalHours = env.RECONCILIATION_INTERVAL_HOURS;
          if (env.GRAPHICS_ENABLED) {
            if (!queueOptions.graphics) {
              queueOptions.graphics = new MatchGraphicAttachmentService({
                repository,
                graphics: new GraphicsService({ clubName: env.CLUB_NAME, postFriendlyMatches: env.POST_FRIENDLY_MATCHES, timezone: env.TIMEZONE }),
                uploader: new XMediaUploader(mediaFetcher),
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
              });
            } else {
              queueOptions.graphics.updateConfig({
                enabled: env.GRAPHICS_ENABLED,
                matchResultEnabled: env.MATCH_RESULT_GRAPHICS_ENABLED,
                promotionEnabled: env.PROMOTION_GRAPHICS_ENABLED,
                relegationEnabled: env.RELEGATION_GRAPHICS_ENABLED,
                sessionRecapEnabled: env.SESSION_RECAP_GRAPHICS_ENABLED,
                weeklyRecapEnabled: env.WEEKLY_RECAP_GRAPHICS_ENABLED,
                postFriendlyMatches: env.POST_FRIENDLY_MATCHES,
                live: publisher.canPublish
              });
            }
          } else if (queueOptions.graphics) {
            queueOptions.graphics.updateConfig({ enabled:false, live:false });
          }
          const status = applied.restartRequired.length ? "restart_required"
            : "applied";
          await operationalRepository.acknowledgeRuntimeConfiguration?.({
            revision: runtime.revision,
            workerId,
            status,
            detail: applied.restartRequired.length
              ? `Not applied: ${applied.restartRequired.join(", ")}. Configure these in the worker environment; dashboard overrides are not applied after restart.`
                : "Applied to the in-memory worker snapshot"
          });
          appliedRuntimeRevision = runtime.revision;
          logger.info({ revision: runtime.revision, status, rejected: applied.rejected, restartRequired: applied.restartRequired }, "Runtime configuration refresh completed");
        }
      } catch (error) {
        logger.warn({ err: error }, "Runtime configuration refresh failed; preserving the last validated snapshot");
      }
  };
  const scheduleRuntimeConfig = () => {
    if (stopping) return;
    runtimeTimer = setTimeout(scheduled(async () => {
      if (stopping) return;
      await track(refreshRuntimeConfig());
      await track(processSessionCommands());
      await track(processWeeklyApprovals());
      scheduleRuntimeConfig();
    }), 60_000);
  };
  const processSessionCommands = async () => {
    if (stopping || sessionCommandBusy || !loopProgress.lockOwned) return;
    sessionCommandBusy = true;
    try {
      if (await sessionCommands.run() && pollSchedulerStarted && !stopping) {
        pollScheduleGeneration++;
        if (pollTimer) clearTimeout(pollTimer);
        schedulePoll();
      }
    } catch (error) {
      logger.error({ err: error }, "Session command processing failed; unfinished commands will be retried");
    } finally {
      sessionCommandBusy = false;
    }
  };
  const processWeeklyApprovals = async () => {
    if (stopping || weeklyApprovalBusy || !loopProgress.lockOwned) return;
    weeklyApprovalBusy = true;
    try {
      await pollJob.waitForIdle();
      if (!stopping && loopProgress.lockOwned) await weeklyApprovals.run();
    } catch (error) {
      logger.error({ err: error }, "Weekly approval processing failed; unfinished work will be retried");
    } finally {
      weeklyApprovalBusy = false;
    }
  };

  let shutdownTask: Promise<void> | undefined;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownTask) return shutdownTask;
    stopping = true;
    startupAbort.abort();
    if (pollTimer) clearTimeout(pollTimer);
    if (queueTimer) clearTimeout(queueTimer);
    if (weeklyTimer) clearTimeout(weeklyTimer);
    if (notificationTimer) clearTimeout(notificationTimer);
    if (runtimeTimer) clearTimeout(runtimeTimer);
    externalHeartbeat?.stop();
    shutdownTask = (async () => {
      try {
        await startupDone;
        while (inFlight.size) await Promise.allSettled([...inFlight]);
        if (heartbeat.timer) clearInterval(heartbeat.timer);
        if (dispatcher) await dispatcher.stop();
        if (loopProgress.lockOwned) {
          await saveWorkerHealth("stopped", { at: new Date().toISOString(), reason: signal });
        }
      } catch (error) {
        logger.error({ err: error }, "Worker shutdown cleanup failed");
        process.exitCode = 1;
      } finally {
        if (heartbeat.timer) clearInterval(heartbeat.timer);
        if (lockAttempted) {
          try {
            await operationalRepository.releaseLock(LOCK_NAME, workerId);
            loopProgress.lockOwned = false;
          } catch (error) {
            logger.error({ err: error }, "Failed to release worker lock; it must expire naturally");
            process.exitCode = 1;
          }
        }
      }
    })().finally(() => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      logger.info({ signal }, "Fr3sh FC bot shutting down");
    });
    return shutdownTask;
  };

  const onSigint = () => { void shutdown("SIGINT"); };
  const onSigterm = () => { void shutdown("SIGTERM"); };
  if (options.installSignalHandlers !== false) {
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
  }

  let lastHeartbeatAt = new Date().toISOString();
  const saveWorkerHealth = async (state: "starting" | "running" | "healthy" | "degraded" | "unhealthy" | "stopped" | "stale" | "disabled" | "unknown", shutdown?: { at: string; reason: string }) => {
    if (!env.OBSERVABILITY_ENABLED) return;
    try {
      const healthState = state === "running"
        ? classifyWorkerHealth({
          state: "running",
          lockOwned: loopProgress.lockOwned,
          lockHeartbeatFailed: !loopProgress.lockOwned,
          databaseReachable: true,
          now: new Date(),
          lastHeartbeatAt,
          heartbeatTtlMs: LOCK_TTL_SECONDS * 1000,
          pollingFailures: loopProgress.consecutivePollingFailures,
          pollingDegraded: loopProgress.consecutivePollingFailures > 0,
          publishingEnabled: publisher.canPublish,
          publishingDegraded: false
        })
        : state;
      await operationalRepository.saveWorkerHealth({
        clubId: env.CLUB_ID,
        workerId,
        appVersion: "1.3.0",
        environment: env.NODE_ENV,
        startedAt: workerStartedAt,
        lastHeartbeatAt,
        lastPollingAttemptAt: loopProgress.lastPollingAttemptAt,
        lastSuccessfulEaPollAt: loopProgress.lastSuccessfulEaPollAt,
        lastSuccessfulQueueCycleAt: loopProgress.lastSuccessfulQueueCycleAt,
        lastSuccessfulReconciliationAt: loopProgress.lastSuccessfulReconciliationAt,
        lastWeeklyEvaluationAt: loopProgress.lastWeeklyEvaluationAt,
        lastSuccessfulMatchIngestionAt: loopProgress.lastSuccessfulMatchIngestionAt,
        lastSuccessfulXPublicationAt: loopProgress.lastSuccessfulXPublicationAt,
        pollingMode: pollJob.currentMode,
        consecutivePollingFailures: loopProgress.consecutivePollingFailures,
        backoffUntil: loopProgress.backoffUntil,
        publishingEnabled: publisher.canPublish,
        dryRun: env.DRY_RUN,
        state: healthState,
        shutdownAt: shutdown?.at,
        shutdownReason: shutdown?.reason,
        subsystemHealth: {
          ea: loopProgress.consecutivePollingFailures ? "degraded" : loopProgress.lastSuccessfulEaPollAt ? "healthy" : "unknown",
          database: loopProgress.lockOwned ? "healthy" : "stale",
          publishing: publisher.canPublish ? "unknown" : "disabled",
          notifications: notificationProcessor ? "unknown" : "disabled"
        }
      });
    } catch (error) {
      logger.warn({ err: error }, "Could not persist worker health");
    }
  };
  let lockHeartbeatRunning = false;
  const startLockHeartbeat = () => {
    heartbeat.timer = setInterval(() => {
      if (!loopProgress.lockOwned || lockHeartbeatRunning) return;
      lockHeartbeatRunning = true;
      void track((async () => {
        try {
          if (!(await operationalRepository.acquireLock(LOCK_NAME, workerId, LOCK_TTL_SECONDS))) {
            loopProgress.lockOwned = false;
            logger.error("Worker lock lost; stopping to avoid overlapping workers.");
            if (incidentManager) void track(incidentManager.signal("lock_lost"));
            process.exitCode = 1;
            shutdown("LOCK_LOST");
          } else {
            loopProgress.lockOwned = true;
            loopProgress.lastLockConfirmedAt = Date.now();
            lastHeartbeatAt = new Date().toISOString();
            await saveWorkerHealth("running");
          }
        } catch (error) {
          loopProgress.lockOwned = false;
          logger.error({ err: error }, "Worker lock heartbeat failed");
          process.exitCode = 1;
          shutdown("LOCK_HEARTBEAT_FAILED");
        } finally {
          lockHeartbeatRunning = false;
        }
      })());
    }, 30_000);
  };

  const start = async () => {
    await repository.ping();
    await repository.ensureClub();
    if (stopping) return;
    lockAttempted = true;
    const lockResult = await acquireWorkerLock(operationalRepository, workerId, startupAbort.signal, logger);
    if (lockResult === "timeout") {
      process.exitCode = 1;
      void shutdown("LOCK_STARTUP_TIMEOUT");
      return;
    }
    if (lockResult !== "acquired") return;
    loopProgress.lockOwned = true;
    loopProgress.lastLockConfirmedAt = Date.now();
    startLockHeartbeat();
    if (stopping) return;
    if (!(await repository.getState())?.baselineEstablishedAt) {
      logger.error("No baseline exists. Run `npm run bot:init-baseline -- --confirm` once before starting the worker.");
      process.exitCode = 1;
      void shutdown("INITIALIZATION_FAILED");
      return;
    }
    if (stopping) return;
    await saveWorkerHealth("running");
    if (stopping) return;
    externalHeartbeat.start(() => ({
      lockOwned: loopProgress.lockOwned,
      lastLockConfirmedAt: loopProgress.lastLockConfirmedAt,
      lastQueueCycleAt: loopProgress.lastQueueCycleAt,
      queueStartedAt: loopProgress.queueStartedAt,
      pollStartedAt: loopProgress.pollStartedAt,
      stopping
    }));

    await track(refreshRuntimeConfig());
    await track(processSessionCommands());
    if (stopping) return;
    logger.info({ provider: provider.name, dryRun: env.DRY_RUN, botEnabled: publisher.canPublish }, "Fr3sh FC bot started");
    try {
      const providerCheck = await provider.check();
      logger.info({ ok: providerCheck.ok, detail: providerCheck.detail }, "Data provider check");
    } catch (error) {
      logger.error({ err: error }, "Data provider check failed");
    }

    if (stopping) return;
    loopProgress.pollStartedAt = Date.now();
    loopProgress.lastPollingAttemptAt = new Date().toISOString();
    try {
      const initial = await track(pollJob.run());
      loopProgress.pollStartedAt = undefined;
      if (!initial.backoffUntil) {
        loopProgress.lastSuccessfulEaPollAt = new Date().toISOString();
        loopProgress.consecutivePollingFailures = 0;
        if (env.FC_DATA_PROVIDER === "ea") await incidentManager?.signal("ea_recovered");
      } else {
        loopProgress.backoffUntil = initial.backoffUntil;
      }
      if (initial.newMatches > 0) loopProgress.lastSuccessfulMatchIngestionAt = new Date().toISOString();
      if (incidentManager) try {
        const sync = await repository.getSyncState();
        if (sync.lastFullAt) loopProgress.lastSuccessfulReconciliationAt = sync.lastFullAt;
        await incidentManager.evaluateCoverageGaps(sync.gaps);
      } catch (error) {
        logger.warn({ err: error }, "Could not evaluate persisted match coverage");
      }
      logger.info({ ...initial, mode: pollJob.currentMode, intervalMinutes: pollJob.getInterval() }, "Initial polling cycle completed");
    } catch (error) {
      loopProgress.pollStartedAt = undefined;
      loopProgress.consecutivePollingFailures++;
      loopProgress.backoffUntil = (await repository.getState().catch(() => null))?.backoffUntil;
      logger.error({ err: error }, "Initial polling cycle failed");
    }
    if (stopping) return;
    try {
      const weekly = await track(weeklyRecapJob.run());
      loopProgress.lastWeeklyEvaluationAt = new Date().toISOString();
      if (weekly.weekKey) {
        await incidentManager?.evaluateWeeklyReport(weekly);
        const report = incidentManager ? await repository.getWeeklyReport(weekly.weekKey) : undefined;
        if (report) await incidentManager?.evaluateWeeklyDelay({
          scheduledAt: report.scheduledAt,
          weekKey: report.weekKey,
          status: report.status
        });
      }
      if (weekly.status !== "not_due" && weekly.status !== "disabled") logger.info({ ...weekly }, "Initial weekly recap check completed");
    } catch (error) {
      logger.error({ err: error }, "Initial weekly recap check failed");
    }
    if (!stopping) await track(processWeeklyApprovals());
    pollSchedulerStarted = true;
    schedulePoll();
    scheduleQueue();
    scheduleWeeklyRecap();
    scheduleNotifications();
    scheduleRuntimeConfig();
    return { shutdown };
  };
  let worker: Awaited<ReturnType<typeof start>>;
  try {
    worker = await start();
  } catch (error) {
    logger.error({ err: error }, "Worker initialization failed");
    process.exitCode = 1;
    void shutdown("INITIALIZATION_FAILED");
  } finally {
    finishStartup();
  }
  if (shutdownTask) await shutdownTask;
  return worker;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
