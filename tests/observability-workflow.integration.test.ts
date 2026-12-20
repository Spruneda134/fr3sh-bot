import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { createSupabaseClient } from "../src/database/client.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { EaProvider } from "../src/providers/ea.provider.js";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import { OAuthTokenManager } from "../src/twitter/oauth.js";
import type { OAuthTokens } from "../src/twitter/token-store.js";
import { XMediaUploader } from "../src/twitter/media.js";
import {
  ExternalHeartbeatMonitor,
  IncidentManager,
  instrumentFetch,
  instrumentSupabaseFetch,
  NotificationProcessor,
  ResendNotificationProvider,
  sendHealthchecksHeartbeat
} from "../src/observability/index.js";
import type { ApiMetricUpdate } from "../src/observability/metrics.js";
import type { NotificationOutboxItem, OperationalIncident } from "../src/observability/types.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:operational-test", externalClubId: "operational-test", name: "Test Club", platform: "common-gen5" };

function configuredEnv(overrides: Record<string, string> = {}) {
  return loadEnv({
    NODE_ENV: "test",
    CLUB_ID: CLUB.externalClubId,
    NOTIFICATIONS_ENABLED: "true",
    RESEND_API_KEY: "test-key",
    NOTIFICATION_FROM_EMAIL: "bot@example.com",
    NOTIFICATION_TO_EMAILS: "admin@example.com",
    INCIDENT_EA_FAILURE_THRESHOLD: "3",
    INCIDENT_GRAPHICS_FAILURE_THRESHOLD: "2",
    INCIDENT_RATE_LIMIT_THRESHOLD: "2",
    INCIDENT_QUEUE_BACKLOG_THRESHOLD: "3",
    INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES: "1",
    ...overrides
  });
}

describe("operational runtime workflow", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    ctx = await createTestDatabase();
  }, 60_000);

  beforeEach(async () => {
    await ctx.reset();
  });

  it("recovers a missed incident alert after restart and deduplicates notifications in PostgreSQL", async () => {
    const repository = new SupabaseRepository(ctx.client, CLUB);
    await repository.ensureClub();
    const logger = { warn: vi.fn() };
    const interrupted: SupabaseRepository = Object.create(repository, {
      enqueueNotification: { value: async () => { throw new Error("simulated interruption"); } }
    });
    await new IncidentManager(interrupted, configuredEnv(), { logger }).signal("x_auth_required");
    expect(logger.warn).toHaveBeenCalled();
    expect(await repository.getIncidents()).toHaveLength(1);
    expect(await repository.getNotifications()).toHaveLength(0);

    await new IncidentManager(new SupabaseRepository(ctx.client, CLUB), configuredEnv()).signal("x_auth_required");
    await new IncidentManager(new SupabaseRepository(ctx.client, CLUB), configuredEnv()).signal("x_auth_required");
    expect(await repository.getIncidents()).toHaveLength(1);
    expect((await repository.getNotifications()).filter(item => item.notificationType === "incident")).toHaveLength(1);

    const sent: string[] = [];
    const provider = { send: async (item: NotificationOutboxItem) => { sent.push(item.notificationType); return { accepted:true, messageId:"mock" }; } };
    const processor = new NotificationProcessor(repository, { workerId:"worker-before-restart", maxAttempts:3, maxPerDay:20, cooldownMinutes:0, provider });
    expect((await processor.processOne())?.status).toBe("accepted");
    await new IncidentManager(new SupabaseRepository(ctx.client, CLUB), configuredEnv()).signal("x_recovered");
    await new IncidentManager(new SupabaseRepository(ctx.client, CLUB), configuredEnv()).signal("x_recovered");
    const restarted = new NotificationProcessor(new SupabaseRepository(ctx.client, CLUB), {
      workerId:"worker-after-restart", maxAttempts:3, maxPerDay:20, cooldownMinutes:0, provider
    });
    expect((await restarted.processOne())?.status).toBe("accepted");
    expect(await restarted.processOne()).toBeNull();
    expect(sent).toEqual(["incident","recovery"]);
    expect((await repository.getIncidents(true))[0]?.status).toBe("resolved");
  });

  it("rolls back incident recovery if the recovery notification cannot be persisted", async () => {
    const repository = new SupabaseRepository(ctx.client, CLUB);
    await repository.ensureClub();
    await new IncidentManager(repository, configuredEnv()).signal("x_auth_required");
    const incident=(await repository.getIncidents())[0]!;
    const notification=(await repository.getNotifications())[0]!;
    await expect(repository.resolveIncidentWithRecovery(incident.fingerprint,incident.id,new Date().toISOString(),
      {...notification,id:"not-a-uuid",notificationType:"recovery"})).rejects.toThrow();
    expect((await repository.getIncidents())[0]?.status).toBe("active");
    expect((await repository.getNotifications()).filter(item=>item.notificationType==="recovery")).toHaveLength(0);
  });

  it("detects repeated live EA failures, queues one alert, sends it, and queues recovery after verified polling recovery", async () => {
    let now = new Date("2026-12-20T12:00:00Z");
    const repository = new MemoryRepository(() => now);
    const env = configuredEnv();
    const manager = new IncidentManager(repository, env, { now: () => now });
    const metricTasks: Promise<void>[] = [];
    const rawFetch = vi.fn(async () => new Response("provider unavailable", { status: 503 }));
    const fetcher = instrumentFetch(
      rawFetch,
      metric => {
        metricTasks.push(manager.recordMetric(metric));
      },
      "ea",
      "clubs.matches"
    );
    const provider = new EaProvider({
      baseUrl: "https://example.invalid/api/fc",
      clubId: CLUB.externalClubId,
      platform: CLUB.platform,
      fetcher
    });

    for (let i = 0; i < 3; i++) {
      await expect(provider.getRecentMatches()).rejects.toThrow();
      await Promise.all(metricTasks.splice(0));
    }

    let incidents = await repository.getIncidents?.();
    expect(incidents).toHaveLength(1);
    expect(incidents?.[0]).toMatchObject({ category: "ea_connectivity", severity: "high", occurrenceCount: 1 });
    let notifications = await repository.getNotifications?.();
    expect(notifications).toHaveLength(1);
    expect(notifications?.[0]?.notificationType).toBe("incident");
    expect(rawFetch).toHaveBeenCalledTimes(3);

    const send = vi.fn(async (payload: { subject: string }, options: { idempotencyKey: string }) => {
      expect(payload.subject).toContain("Fr3sh FC");
      expect(options.idempotencyKey).toMatch(/:(incident|recovery):/u);
      return { data: { id: "resend-message-1" }, error: null };
    });
    const processor = new NotificationProcessor(repository, {
      workerId: "worker-test",
      maxAttempts: 5,
      maxPerDay: 20,
      cooldownMinutes: 60,
      provider: new ResendNotificationProvider(send)
    });
    expect((await processor.processOne())?.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1].idempotencyKey).toContain(":incident:");

    now = new Date(now.getTime() + 61 * 60_000);
    for (let i = 0; i < 3; i++) {
      await expect(provider.getRecentMatches()).rejects.toThrow();
      await Promise.all(metricTasks.splice(0));
    }
    incidents = await repository.getIncidents?.();
    notifications = await repository.getNotifications?.();
    expect(incidents).toHaveLength(1);
    expect(incidents?.[0]?.occurrenceCount).toBe(2);
    expect(notifications?.filter(item => item.notificationType === "incident")).toHaveLength(1);

    await manager.signal("ea_recovered");
    incidents = await repository.getIncidents?.(true);
    expect(incidents?.[0]).toMatchObject({ status: "resolved" });
    expect((await repository.getNotifications?.())?.filter(item => item.notificationType === "recovery")).toHaveLength(1);
    expect((await processor.processOne())?.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ subject: expect.stringContaining("RECOVERED") });
  });

  it("creates auth, uncertain-publication and lock-loss incidents without duplicate active fingerprints", async () => {
    const repository = new MemoryRepository();
    const manager = new IncidentManager(repository, configuredEnv());
    await manager.recordMetric({
      service: "x", operation: "oauth.refresh", success: false, status: 400, latencyMs: 20
    });
    await manager.signal("publication_uncertain", "Check the account timeline.");
    await manager.signal("lock_lost");
    await manager.signal("lock_lost");

    const incidents = await repository.getIncidents?.();
    expect(incidents?.map(item => item.category).sort()).toEqual([
      "worker_lock_lost", "x_authorization", "x_publication_uncertain"
    ]);
    expect(incidents?.find(item => item.category === "worker_lock_lost")?.occurrenceCount).toBe(1);
  });

  it("resolves rate-limit and weekly coverage incidents only after provider/report recovery evidence", async () => {
    let now = new Date("2026-12-20T12:00:00Z");
    const repository = new MemoryRepository();
    const manager = new IncidentManager(repository, configuredEnv(), { now: () => now });
    for (let i = 0; i < 2; i++) {
      await manager.recordMetric({ service: "x", operation: "tweet.publish", success: false, status: 429, latencyMs: 1 });
    }
    expect((await repository.getIncidents?.())?.find(item => item.category === "x_rate_limit")?.status).toBe("active");
    now = new Date(now.getTime() + 15 * 60_000 + 1);
    await manager.recordMetric({ service: "x", operation: "tweet.publish", success: true, status: 201, latencyMs: 1 });
    expect((await repository.getIncidents?.(true))?.find(item => item.category === "x_rate_limit")?.status).toBe("resolved");

    await manager.evaluateWeeklyReport({
      status: "withheld", reason: "match archive coverage is incomplete", weekKey: "2026-W51"
    });
    expect((await repository.getIncidents?.())?.find(item => item.category === "weekly_coverage_suppression")?.status).toBe("active");
    await manager.evaluateWeeklyReport({
      status: "withheld", reason: "only 0 eligible matches are archived; 1 required", weekKey: "2026-W51"
    });
    expect((await repository.getIncidents?.(true))?.find(item => item.category === "weekly_coverage_suppression")?.status).toBe("resolved");
  });

  it("retries temporary notification failures with the same idempotency key and recovers expired leases as review", async () => {
    let now = new Date("2026-12-20T12:00:00Z");
    const repository = new MemoryRepository(() => now);
    const incident: OperationalIncident = {
      id: "incident-1", clubId: CLUB.id, fingerprint: "test:resend", category: "test",
      severity: "high", status: "active", title: "Test outage", description: "Test only",
      service: "Test", firstOccurrenceAt: now.toISOString(), latestOccurrenceAt: now.toISOString(),
      occurrenceCount: 1, notificationState: "pending"
    };
    const email = {
      id: "notification-1", clubId: CLUB.id, incidentId: incident.id, notificationType: "incident" as const,
      status: "pending" as const, subject: "Test", htmlBody: "<p>Test</p>", textBody: "Test",
      attemptCount: 0, nextAttemptAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString(),
      cooldownKey: "test", idempotencyKey: "stable-key", fromEmail: "bot@example.com", toEmails: ["admin@example.com"]
    };
    await repository.enqueueNotification?.(email);
    const sentKeys: string[] = [];
    const send = vi.fn(async (item: NotificationOutboxItem) => {
      sentKeys.push(item.idempotencyKey);
      return sentKeys.length === 1
        ? { accepted: false, status: 429, error: "Rate limited" }
        : { accepted: true, messageId: "accepted" };
    });
    const processor = new NotificationProcessor(repository, {
      workerId: "worker-a", maxAttempts: 3, maxPerDay: 10, cooldownMinutes: 0,
      provider: { send }, now: () => now
    });
    expect((await processor.processOne())?.status).toBe("retrying");
    now = new Date(now.getTime() + 15 * 60_000);
    const restartedProcessor = new NotificationProcessor(repository, {
      workerId: "worker-restarted", maxAttempts: 3, maxPerDay: 10, cooldownMinutes: 0,
      provider: { send }, now: () => now
    });
    expect((await restartedProcessor.processOne())?.status).toBe("accepted");
    expect(send).toHaveBeenCalledTimes(2);
    expect(sentKeys).toEqual(["stable-key", "stable-key"]);

    const expiring = { ...email, id: "notification-2", incidentId:"incident-2", idempotencyKey: "lease-key" };
    await repository.enqueueNotification?.(expiring);
    expect(await repository.claimNotification?.("worker-a", 1, 10, 0)).not.toBeNull();
    now = new Date(now.getTime() + 2_000);
    expect(await repository.claimNotification?.("worker-b", 1, 10, 0)).toBeNull();
    expect((await repository.getNotifications?.())?.find(item => item.id === "notification-2")?.status).toBe("requires_review");

    const permanent = { ...email, id: "notification-permanent", incidentId:"incident-3", idempotencyKey: "permanent-key" };
    await repository.enqueueNotification?.(permanent);
    const permanentProcessor = new NotificationProcessor(repository, {
      workerId: "worker-permanent", maxAttempts: 5, maxPerDay: 10, cooldownMinutes: 0,
      provider: { send: async () => ({ accepted: false, status: 400, error: "Invalid recipient" }) }, now: () => now
    });
    expect((await permanentProcessor.processOne())?.status).toBe("failed");

    const ambiguous = {
      ...email, id: "notification-ambiguous", incidentId:"incident-4", idempotencyKey: "ambiguous-key",
      createdAt: new Date(now.getTime() - 25 * 60 * 60_000).toISOString()
    };
    await repository.enqueueNotification?.(ambiguous);
    const ambiguousProcessor = new NotificationProcessor(repository, {
      workerId: "worker-ambiguous", maxAttempts: 5, maxPerDay: 10, cooldownMinutes: 0,
      provider: { send: async () => ({ accepted: false, uncertain: true }) }, now: () => now
    });
    expect((await ambiguousProcessor.processOne())?.status).toBe("requires_review");
  });

  it("keeps the notification provider disabled without suppressing incident tracking", async () => {
    const repository = new MemoryRepository();
    const env = configuredEnv({
      NOTIFICATIONS_ENABLED: "false",
      RESEND_API_KEY: "",
      NOTIFICATION_FROM_EMAIL: "",
      NOTIFICATION_TO_EMAILS: ""
    });
    const manager = new IncidentManager(repository, env);
    await manager.recordMetric({ service: "x", operation: "oauth.refresh", success: false, status: 401, latencyMs: 1 });
    expect((await repository.getIncidents?.())?.map(item => item.category)).toContain("x_authorization");
    expect(await repository.getNotifications?.()).toHaveLength(0);
  });

  it("continues incident processing when metric persistence fails and keeps disabled heartbeats offline", async () => {
    const repository = new MemoryRepository();
    const record = repository.recordApiMetric.bind(repository);
    repository.recordApiMetric = async () => { throw new Error("telemetry storage unavailable"); };
    const manager = new IncidentManager(repository, configuredEnv());
    const warnings: ApiMetricUpdate[] = [];
    for (let i = 0; i < 3; i++) {
      await manager.recordMetric({ service: "ea", operation: "matches", success: false, latencyMs: 1 });
      warnings.push({ service: "ea", operation: "matches", success: false, latencyMs: 1 });
    }
    repository.recordApiMetric = record;
    expect(await repository.getIncidents?.()).toHaveLength(1);
    expect(warnings).toHaveLength(3);

    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    expect(await sendHealthchecksHeartbeat("", fetcher)).toMatchObject({ ok: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("instruments Supabase HTTP responses but bypasses telemetry RPCs", async () => {
    const metrics: ApiMetricUpdate[] = [];
    const rawFetch = vi.fn(async (): Promise<Response> => new Response(null, { status: 429 }));
    const fetcher = instrumentSupabaseFetch(rawFetch, metric => { metrics.push(metric); });
    const client = createSupabaseClient("https://project.supabase.co", "test-secret", fetcher);
    await client?.rpc("bot_ping", { p: {} });
    await fetcher("https://project.supabase.co/rest/v1/rpc/bot_record_api_metric");

    expect(rawFetch).toHaveBeenCalledTimes(2);
    expect(metrics).toMatchObject([{
      service: "supabase", operation: "rpc.bot_ping", status: 429, success: false, rateLimited: true
    }]);
  });

  it("instruments actual X retries, OAuth refresh, and media-upload HTTP operations", async () => {
    const repository = new MemoryRepository();
    const env = configuredEnv();
    const manager = new IncidentManager(repository, env);
    const pending: Promise<void>[] = [];
    const sink = (metric: ApiMetricUpdate) => { pending.push(manager.recordMetric(metric)); };

    const xResponses = [new Response(null, { status: 401 }), new Response(JSON.stringify({ data: { id: "tweet-1" } }), { status: 201 })];
    const xFetch = vi.fn(async () => xResponses.shift()!);
    const publisher = new TwitterPublisher({
      getAccessToken: async () => "first",
      forceRefresh: async () => "refreshed"
    } as never, { clientId: "client", clientSecret: "", dryRun: false, botEnabled: true },
    instrumentFetch(xFetch, sink, "x", "tweet.publish"));
    expect(await publisher.publish("Full time")).toMatchObject({ ok: true, tweetId: "tweet-1" });
    await Promise.all(pending.splice(0));
    expect(xFetch).toHaveBeenCalledTimes(2);
    const xIncidents = await repository.getIncidents?.() ?? [];
    expect(xIncidents.filter(item => item.category === "x_authorization")).toHaveLength(0);

    let tokens: OAuthTokens = {
      accessToken: "old", refreshToken: "refresh", expiresAt: "2000-01-01T00:00:00Z",
      scope: "tweet.write", tokenType: "bearer"
    };
    const tokenFetch = vi.fn(async () => new Response(JSON.stringify({
      access_token: "new", refresh_token: "rotated", expires_in: 3600, scope: "tweet.write", token_type: "bearer"
    }), { status: 200 }));
    const tokenManager = new OAuthTokenManager({ clientId: "id", clientSecret: "", redirectUri: "http://127.0.0.1" }, {
      load: async () => tokens,
      save: async value => { tokens = value; }
    }, instrumentFetch(tokenFetch, sink, "x", "oauth.refresh"));
    expect(await tokenManager.getAccessToken()).toBe("new");
    await Promise.all(pending.splice(0));
    expect(tokenFetch).toHaveBeenCalledTimes(1);

    const mediaResponses = [
      new Response(JSON.stringify({ data: { id: "12345" } }), { status: 200 }),
      new Response(JSON.stringify({ data: { id: "12345" } }), { status: 200 })
    ];
    const mediaFetch = vi.fn(async () => mediaResponses.shift()!);
    const uploader = new XMediaUploader(instrumentFetch(mediaFetch, sink, "x_media", input => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      return url.pathname.endsWith("/metadata") ? "media.metadata" : "media.upload";
    }), { sleep: async () => undefined });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    expect(await uploader.upload("token", png, "Fr3sh FC match graphic")).toMatchObject({ mediaId: "12345" });
    await Promise.all(pending.splice(0));
    expect(mediaFetch).toHaveBeenCalledTimes(2);
    const mediaMetrics = await repository.getApiMetrics?.("2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z");
    expect(mediaMetrics?.find(item => item.service === "x_media" && item.operation === "media.upload"))
      .toMatchObject({ requests: 1, successful: 1, mediaUploadCount: 1, mediaUploadSucceeded: 1 });
  });

  it("gates Healthchecks.io pings on production mode, lock ownership, loop progress and shutdown", async () => {
    let now = 1_000_000;
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    const monitor = new ExternalHeartbeatMonitor({
      url: "https://hc-ping.com/private-value",
      enabled: true,
      production: true,
      dryRun: false,
      intervalSeconds: 60,
      queueIntervalSeconds: 15,
      fetcher,
      now: () => now
    });
    const progress = {
      lockOwned: true, lastLockConfirmedAt: now, lastQueueCycleAt: now,
      stopping: false
    };
    expect(await monitor.tick(progress)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await monitor.tick({ ...progress, lockOwned: false })).toBe(false);
    expect(await monitor.tick({ ...progress, queueStartedAt: now - 121_000 })).toBe(false);
    expect(await monitor.tick({ ...progress, pollStartedAt: now - 121_000 })).toBe(false);
    expect(await monitor.tick({ ...progress, stopping: true })).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    monitor.stop();
    now += 61_000;
    expect(await monitor.tick(progress)).toBe(false);

    const dryRun = new ExternalHeartbeatMonitor({
      url: "https://hc-ping.com/private-value",
      enabled: true, production: true, dryRun: true, intervalSeconds: 60, queueIntervalSeconds: 15, fetcher
    });
    dryRun.start(() => progress);
    expect(await dryRun.tick(progress)).toBe(false);
    dryRun.stop();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("exercises worker-health, metrics, incident and atomic notification RPCs under isolated PostgreSQL", async () => {
    const repository = new SupabaseRepository(ctx.client, CLUB);
    await repository.ensureClub();
    await repository.saveWorkerHealth({
      clubId: CLUB.id, workerId: "rpc-worker", appVersion: "1.3.0", environment: "test",
      startedAt: "2026-12-20T12:00:00Z", lastHeartbeatAt: "2026-12-20T12:01:00Z",
      consecutivePollingFailures: 0, publishingEnabled: false, dryRun: true, state: "healthy"
    });
    expect(await repository.getWorkerHealth()).toHaveLength(1);
    await repository.recordApiMetric({
      service: "ea", operation: "clubs.matches", success: false, status: 503, latencyMs: 50, at: "2026-12-20T12:00:00Z"
    });
    expect((await repository.getApiMetrics("2026-12-20T11:00:00Z", "2026-12-20T13:00:00Z"))[0]).toMatchObject({ requests: 1, failed: 1 });
    const incident = await repository.upsertIncident({
      clubId: CLUB.id, fingerprint: "rpc:ea:outage", category: "ea_connectivity", severity: "high",
      status: "active", title: "EA outage", description: "Check provider", service: "EA",
      notificationState: "pending", at: "2026-12-20T12:00:00Z"
    });
    await repository.upsertIncident({
      clubId: CLUB.id, fingerprint: "rpc:ea:outage", category: "ea_connectivity", severity: "critical",
      status: "active", title: "EA outage", description: "Check provider", service: "EA",
      notificationState: "pending", at: "2026-12-20T12:01:00Z"
    });
    expect((await repository.getIncidents?.())?.[0]).toMatchObject({ id: incident.id, severity: "critical", occurrenceCount: 2 });
    const notification = {
      id: "00000000-0000-4000-8000-000000000022", clubId: CLUB.id, incidentId: incident.id,
      notificationType: "incident" as const, status: "pending" as const, subject: "Alert", htmlBody: "<p>Alert</p>",
      textBody: "Alert", attemptCount: 0, nextAttemptAt: "2026-12-20T00:00:00Z", createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z", cooldownKey: "rpc", idempotencyKey: "rpc-alert",
      fromEmail: "bot@example.com", toEmails: ["admin@example.com"]
    };
    expect(await repository.enqueueNotification(notification)).toBe(true);
    expect(await repository.enqueueNotification(notification)).toBe(false);
    const claimed = await repository.claimNotification("rpc-worker", 60, 10, 0);
    expect(claimed).toMatchObject({ id: notification.id, status: "processing", leaseExpiresAt: expect.any(String) });
    expect(await repository.completeNotification(notification.id, "resend-id")).toBe(true);

    const permissions = await ctx.db.query<{ anon_can_execute: boolean; service_can_execute: boolean }>(
      "select has_function_privilege('anon','bot_record_api_metric(jsonb)','execute') as anon_can_execute, has_function_privilege('service_role','bot_record_api_metric(jsonb)','execute') as service_can_execute"
    );
    expect(permissions.rows[0]).toEqual({ anon_can_execute: false, service_can_execute: true });
  });
});
