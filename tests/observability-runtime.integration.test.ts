import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { main } from "../src/index.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import {
  createObservabilityRuntime,
  boundedFetch,
  ExternalHeartbeatMonitor,
  instrumentSupabaseFetch,
  MetricDispatcher,
  NotificationProcessor
} from "../src/observability/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:runtime", externalClubId: "runtime", name: "Test", platform: "common-gen5" };
const logger = { warn: vi.fn() };

function config(overrides: Record<string, string> = {}) {
  return loadEnv({
    NODE_ENV: "production", LOG_LEVEL: "silent", CLUB_ID: CLUB.externalClubId, CLUB_PLATFORM: CLUB.platform,
    SUPABASE_URL: "https://project.invalid", SUPABASE_SECRET_KEY: "test-secret",
    FC_DATA_PROVIDER: "mock", DRY_RUN: "false", BOT_ENABLED: "false",
    NOTIFICATIONS_ENABLED: "true", RESEND_API_KEY: "test-key",
    NOTIFICATION_FROM_EMAIL: "bot@example.com", NOTIFICATION_TO_EMAILS: "admin@example.com",
    HEALTHCHECKS_ENABLED: "true", HEALTHCHECKS_PING_URL: "https://heartbeat.invalid/ping",
    ...overrides
  });
}

describe("production observability wiring", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let calls: string[];
  let fetcher: typeof fetch;

  beforeAll(async () => { ctx = await createTestDatabase(); }, 60_000);
  beforeEach(async () => {
    await ctx.reset();
    calls = [];
    logger.warn.mockClear();
    fetcher = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname === "heartbeat.invalid") {
        calls.push("heartbeat");
        return new Response(null, { status: 200 });
      }
      if (url.hostname !== "project.invalid") throw new Error("Unexpected external request in isolated test");
      const name = url.pathname.split("/").pop() ?? "";
      calls.push(name);
      if (!name.startsWith("bot_") || typeof init?.body !== "string") throw new Error("Unexpected database request");
      const result = await ctx.client.rpc(name, JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify(result.error ?? result.data), {
        status: result.error ? 400 : 200,
        headers: { "content-type": "application/json" }
      });
    };
    const seed = new SupabaseRepository(ctx.client, CLUB);
    await seed.ensureClub();
    await seed.initializeBaseline({ matches: [] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("bounds ordinary business requests and excludes every internal operational RPC from instrumentation", async () => {
    const runtime = createObservabilityRuntime(config(), { fetcher, logger });
    await Promise.all(Array.from({ length: 100 }, () => runtime.repository.ping()));
    await runtime.dispatcher?.flush();
    expect(calls.filter(name => name === "bot_ping")).toHaveLength(100);
    expect(calls.filter(name => name === "bot_record_api_metric")).toHaveLength(100);
    expect(calls.filter(name => name === "bot_get_incident")).toHaveLength(1);
    expect(calls.length).toBeLessThanOrEqual(201);

    calls.length = 0;
    await runtime.operationalRepository.getIncidents();
    await runtime.operationalRepository.getNotifications();
    await runtime.operationalRepository.getApiMetrics("2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z");
    await runtime.dispatcher?.flush();
    expect(calls).toEqual(["bot_get_incidents", "bot_get_notifications", "bot_get_api_metrics"]);
    await runtime.dispatcher?.stop();
  });

  it("does not instrument operational RPCs even if the business client calls them", async () => {
    const sink = vi.fn();
    const raw = vi.fn(async () => new Response(null, { status: 204 }));
    const instrumented = instrumentSupabaseFetch(raw, sink);
    const internal = [
      "bot_record_api_metric", "bot_get_api_metrics", "bot_purge_api_metrics",
      "bot_save_worker_health", "bot_get_worker_health", "bot_upsert_incident", "bot_resolve_incident",
      "bot_get_incidents", "bot_get_incident", "bot_resolve_incident_with_recovery", "bot_enqueue_notification", "bot_claim_notification",
      "bot_complete_notification", "bot_fail_notification", "bot_get_notifications"
    ];
    for (const name of internal) await instrumented(`https://project.invalid/rest/v1/rpc/${name}`);
    expect(raw).toHaveBeenCalledTimes(internal.length);
    expect(sink).not.toHaveBeenCalled();
    await instrumented("https://project.invalid/rest/v1/rpc/bot_ping");
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it("creates and resolves an incident and processes both notifications without recursive activity", async () => {
    const runtime = createObservabilityRuntime(config(), { fetcher, logger });
    const send = vi.fn(async () => ({ accepted: true, messageId: "test-message" }));
    const processor = new NotificationProcessor(runtime.operationalRepository, {
      workerId: "test-worker", maxAttempts: 3, maxPerDay: 20, cooldownMinutes: 0,
      provider: { send }, onMetric: runtime.metricSink
    });
    runtime.metricSink?.({ service: "x", operation: "oauth.refresh", success: false, status: 401, latencyMs: 1 });
    await runtime.dispatcher?.flush();
    expect((await processor.processOne())?.status).toBe("accepted");
    await runtime.dispatcher?.flush();
    await runtime.incidentManager?.signal("x_recovered");
    expect((await processor.processOne())?.status).toBe("accepted");
    await runtime.dispatcher?.flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect((await runtime.operationalRepository.getIncidents(true))[0]?.status).toBe("resolved");
    console.log("Incident and recovery workflow request counts:", Object.fromEntries([...new Set(calls)].sort().map(name => [name, calls.filter(call => call === name).length])));
    expect(calls.filter(name => name === "bot_get_incidents" || name === "bot_get_incident").length).toBeLessThanOrEqual(4);
    expect(calls.length).toBeLessThanOrEqual(20);
    await runtime.dispatcher?.stop();
  });

  it("coalesces concurrent recovery checks and caps pending metric work", async () => {
    const runtime = createObservabilityRuntime(config(), { fetcher, logger });
    await Promise.all(Array.from({ length: 100 }, () => runtime.incidentManager?.signal("database_recovered")));
    expect(calls.filter(name => name === "bot_get_incident")).toHaveLength(1);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const slow = { recordMetric: vi.fn(async () => { await blocked; }) };
    const dispatcher = new MetricDispatcher(slow, logger, 3);
    for (let i = 0; i < 100; i++) dispatcher.record({ service: "ea", operation: "test", success: true, latencyMs: 1 });
    expect(slow.recordMetric).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalled();
    release();
    await dispatcher.flush();
    expect(slow.recordMetric).toHaveBeenCalledTimes(4);
    await runtime.dispatcher?.stop();
  });

  it("does not perform operational database requests when observability is disabled", async () => {
    const runtime = createObservabilityRuntime(config({ OBSERVABILITY_ENABLED: "false" }), { fetcher, logger });
    await runtime.repository.ping();
    expect(runtime.incidentManager).toBeUndefined();
    expect(runtime.dispatcher).toBeUndefined();
    expect(calls).toEqual(["bot_ping"]);
  });

  it("bounds and isolates failed telemetry persistence", async () => {
    const isolatedFetch = fetcher;
    const failingMetrics: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_record_api_metric")) {
        calls.push("bot_record_api_metric");
        return new Response(JSON.stringify({ message: "simulated failure" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return isolatedFetch(input, init);
    };
    const runtime = createObservabilityRuntime(config(), { fetcher: failingMetrics, logger });
    await Promise.all(Array.from({ length: 10 }, () => runtime.repository.ping()));
    await runtime.dispatcher?.flush();
    expect(calls.filter(name => name === "bot_ping")).toHaveLength(10);
    expect(calls.filter(name => name === "bot_record_api_metric")).toHaveLength(10);
    expect(calls.filter(name => name === "bot_get_incident")).toHaveLength(1);
    expect(calls.length).toBe(21);
    expect(logger.warn).toHaveBeenCalled();
    await runtime.dispatcher?.stop();
  });

  it("does not recursively observe failed incident persistence", async () => {
    const isolatedFetch = fetcher;
    const failingIncidents: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_upsert_incident")) {
        calls.push("bot_upsert_incident");
        return new Response(JSON.stringify({ message: "simulated failure" }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return isolatedFetch(input, init);
    };
    const runtime = createObservabilityRuntime(config(), { fetcher: failingIncidents, logger });
    await Promise.all(Array.from({ length: 100 }, () => runtime.incidentManager?.signal("x_auth_required")));
    await runtime.dispatcher?.flush();
    expect(calls).toEqual(["bot_upsert_incident"]);
    expect(logger.warn).toHaveBeenCalled();
    await runtime.dispatcher?.stop();
  });

  it("aborts stalled internal fetches at the configured deadline", async () => {
    const stalled: typeof fetch = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    await expect(boundedFetch(stalled, 10)("https://project.invalid/rest/v1/rpc/bot_get_incidents")).rejects.toThrow("aborted");
  });

  it("keeps a prolonged idle production worker bounded while notification and heartbeat timers run", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config(), fetcher, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(calls.filter(name => name === "bot_get_incidents" || name === "bot_get_incident").length).toBeLessThanOrEqual(25);
      expect(calls.filter(name => name === "bot_claim_notification").length).toBeLessThanOrEqual(21);
      expect(calls.filter(name => name === "heartbeat").length).toBeGreaterThan(0);
      console.log("10-minute idle worker request counts:", Object.fromEntries([...new Set(calls)].sort().map(name => [name, calls.filter(call => call === name).length])));
      expect(calls.length).toBeLessThanOrEqual(300);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("bounds an active polling worker with an unresolved incident and delivers its alert once", async () => {
    const seed = new SupabaseRepository(ctx.client, CLUB);
    await seed.saveState({ mode: "ACTIVE", lastDetectedMatchAt: new Date().toISOString() });
    const runtime = createObservabilityRuntime(config({ BOT_ENABLED: "true" }), { fetcher, logger });
    await runtime.incidentManager?.signal("x_auth_required");
    await runtime.dispatcher?.stop();
    calls.length = 0;
    const send = vi.fn(async () => ({ accepted: true, messageId: "test-message" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config({ BOT_ENABLED: "true" }), fetcher, notificationProvider: { send }, installSignalHandlers: false });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      console.log("10-minute active worker request counts:", Object.fromEntries([...new Set(calls)].sort().map(name => [name, calls.filter(call => call === name).length])));
      expect(send).toHaveBeenCalledTimes(1);
      expect(calls.filter(name => name === "bot_get_incidents" || name === "bot_get_incident").length).toBeLessThanOrEqual(25);
      expect(calls.filter(name => name === "bot_claim_notification").length).toBeLessThanOrEqual(22);
      expect(calls.length).toBeLessThanOrEqual(450);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("does not resend an incident after the worker restarts with the same database", async () => {
    const operational = createObservabilityRuntime(config(), { fetcher, logger });
    await operational.incidentManager?.signal("x_auth_required");
    const sent: string[] = [];
    const provider = { send: async (item: {notificationType:string}) => {
      sent.push(item.notificationType);
      return {accepted:true, messageId:"mock"};
    } };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let first: Awaited<ReturnType<typeof main>> = undefined;
    let second: Awaited<ReturnType<typeof main>> = undefined;
    try {
      first = await main({env:config(), fetcher, notificationProvider:provider, installSignalHandlers:false});
      expect(first).toBeDefined();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toEqual(["incident"]);
      await first?.shutdown("TEST_RESTART");
      first = undefined;

      const restartedRuntime = createObservabilityRuntime(config(), { fetcher, logger });
      await restartedRuntime.incidentManager?.signal("x_auth_required");
      second = await main({env:config(), fetcher, notificationProvider:provider, installSignalHandlers:false});
      expect(second).toBeDefined();
      await vi.advanceTimersByTimeAsync(35_000);
      expect(sent).toEqual(["incident"]);
      await restartedRuntime.incidentManager?.signal("x_recovered");
      await vi.advanceTimersByTimeAsync(35_000);
      expect(sent).toEqual(["incident","recovery"]);
      expect((await restartedRuntime.operationalRepository.getNotifications()).filter(item => item.notificationType==="incident")).toHaveLength(1);
      await restartedRuntime.dispatcher?.stop();
    } finally {
      vi.useRealTimers();
      await first?.shutdown("TEST");
      await second?.shutdown("TEST");
      await operational.dispatcher?.stop();
    }
  }, 30_000);

  it("detects an EA outage and sends incident and recovery notifications through the worker lifecycle", async () => {
    let recovered = false;
    const isolatedFetch = fetcher;
    const withEa: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== "ea.invalid") return isolatedFetch(input, init);
      calls.push("ea");
      if (!recovered) return new Response("unavailable", { status: 503 });
      const body = url.pathname.includes("/matches") ? []
        : url.pathname.includes("/members/") ? { members: [] } : { gamesPlayed: 0 };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const sent: string[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({
      env: config({
        FC_DATA_PROVIDER: "ea", FC_API_BASE_URL: "https://ea.invalid/api/fc",
        INACTIVE_POLL_INTERVAL_MINUTES: "1", ACTIVE_POLL_INTERVAL_MINUTES: "1", PEAK_POLL_INTERVAL_MINUTES: "1"
      }),
      fetcher: withEa,
      notificationProvider: { send: async item => { sent.push(item.notificationType); return { accepted: true, messageId: "test-message" }; } },
      installSignalHandlers: false
    });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(sent).toEqual(["incident"]);
      console.log("First 4 minutes of EA outage:", calls.length, "requests;", calls.filter(name => name === "ea").length, "EA attempts");
      recovered = true;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      console.log("14-minute EA outage/recovery request counts:", Object.fromEntries([...new Set(calls)].sort().map(name => [name, calls.filter(call => call === name).length])));
      expect(sent).toEqual(["incident", "recovery"]);
      expect(calls.filter(name => name === "bot_get_incidents" || name === "bot_get_incident").length).toBeLessThanOrEqual(56);
      expect(calls.length).toBeLessThanOrEqual(1000);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("keeps operational loops inactive in the production lifecycle when observability is disabled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({
      env: config({ OBSERVABILITY_ENABLED: "false", HEALTHCHECKS_ENABLED: "false" }),
      fetcher, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false
    });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(calls.filter(name => name === "bot_get_incidents" || name === "bot_get_incident" || name === "bot_record_api_metric"
        || name === "bot_save_worker_health" || name === "bot_claim_notification" || name === "bot_status")).toEqual([]);
      expect(calls.filter(name => name === "bot_get_gaming_session_commands")).toHaveLength(2);
      expect(calls.filter(name => name === "bot_get_weekly_preview_requests")).toHaveLength(2);
      expect(calls.filter(name => name === "bot_get_weekly_report_approval_commands")).toHaveLength(2);
      expect(calls.length).toBeLessThanOrEqual(20);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("detects and applies a dashboard session command on the next runtime refresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({
      env: config({ OBSERVABILITY_ENABLED: "false", HEALTHCHECKS_ENABLED: "false" }),
      fetcher, installSignalHandlers: false
    });
    expect(worker).toBeDefined();
    try {
      const admin = "11111111-1111-1111-1111-111111111111";
      await ctx.db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2)", [admin, CLUB.id]);
      await ctx.db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
      await ctx.db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
        [CLUB.id, "start_session", "scheduler-start-key"]);
      await vi.advanceTimersByTimeAsync(60_000);
      const command = await ctx.db.query<{status:string}>("select status from gaming_session_commands where club_id=$1", [CLUB.id]);
      const state = await new SupabaseRepository(ctx.client, CLUB).getState();
      expect(command.rows[0]?.status).toBe("applied");
      expect(state?.session).toBeUndefined();
      expect(state?.pollBoostAt).toBeTruthy();
      expect(state?.mode).toBe("ACTIVE");
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("loads a persisted pause, rejects an invalid revision without resuming, then resumes after correction", async () => {
    await ctx.db.query("insert into runtime_configuration_revisions(club_id,revision) values($1,1)",[CLUB.id]);
    await ctx.db.query("insert into runtime_configuration_overrides(club_id,setting_key,value,updated_revision) values($1,'BOT_ENABLED','false'::jsonb,1)",[CLUB.id]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config({BOT_ENABLED:"true"}), fetcher, notificationProvider: {send:async()=>({accepted:true})}, installSignalHandlers:false });
    try {
      expect(worker).toBeDefined();
      expect((await ctx.db.query<{status:string}>("select status from runtime_configuration_applications where club_id=$1 and revision=1",[CLUB.id])).rows)
        .toEqual([{status:"applied"}]);
      calls.length=0;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls).not.toContain("bot_claim_tweet");
      await ctx.db.query("update runtime_configuration_revisions set revision=2 where club_id=$1",[CLUB.id]);
      await ctx.db.query("update runtime_configuration_overrides set value='true'::jsonb,updated_revision=2 where club_id=$1",[CLUB.id]);
      await ctx.db.query("insert into runtime_configuration_overrides(club_id,setting_key,value,updated_revision) values($1,'POST_SESSION_RECAPS','\"invalid\"'::jsonb,2)",[CLUB.id]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await ctx.db.query<{status:string}>("select status from runtime_configuration_applications where club_id=$1 and revision=2",[CLUB.id])).rows)
        .toEqual([{status:"rejected"}]);
      expect(calls).not.toContain("bot_claim_tweet");
      await ctx.db.query("update runtime_configuration_revisions set revision=3 where club_id=$1",[CLUB.id]);
      await ctx.db.query("delete from runtime_configuration_overrides where club_id=$1 and setting_key='POST_SESSION_RECAPS'",[CLUB.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toContain("bot_claim_tweet");
      expect((await ctx.db.query<{status:string}>("select status from runtime_configuration_applications where club_id=$1 and revision=3",[CLUB.id])).rows)
        .toEqual([{status:"applied"}]);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("keeps publishing paused if startup configuration is unavailable and bounds refresh failures", async () => {
    const isolatedFetch = fetcher;
    const failingConfig: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_get_runtime_configuration")) {
        calls.push("bot_get_runtime_configuration");
        return new Response(JSON.stringify({message:"unavailable"}), {status:400,headers:{"content-type":"application/json"}});
      }
      return isolatedFetch(input, init);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config({BOT_ENABLED:"true"}), fetcher:failingConfig, notificationProvider:{send:async()=>({accepted:true})}, installSignalHandlers:false });
    try {
      expect(worker).toBeDefined();
      calls.length=0;
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(calls.filter(name=>name==="bot_get_runtime_configuration")).toHaveLength(3);
      expect(calls).not.toContain("bot_claim_tweet");
      const health=await ctx.db.query<{publishing_enabled:boolean}>("select publishing_enabled from worker_health where club_id=$1",[CLUB.id]);
      expect(health.rows[0]?.publishing_enabled).toBe(false);
      const incident = await ctx.db.query<{count:number}>("select count(*)::int count from operational_incidents where category='database_connectivity'");
      expect(incident.rows[0]?.count).toBe(0);
    } finally {
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("stops the live worker heartbeat and persists lock loss without recursive activity", async () => {
    let loseLock = false;
    const isolatedFetch = fetcher;
    const withLockLoss: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (loseLock && url.hostname === "project.invalid" && url.pathname.endsWith("/bot_acquire_lock")) {
        calls.push("bot_acquire_lock");
        return new Response(JSON.stringify({ acquired: false }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return isolatedFetch(input, init);
    };
    const oldExitCode = process.exitCode;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config(), fetcher: withLockLoss, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      loseLock = true;
      await vi.advanceTimersByTimeAsync(30_000);
      await worker?.shutdown("TEST");
      const incidents = await new SupabaseRepository(ctx.client, CLUB).getIncidents();
      expect(incidents.map(item => item.category)).toContain("worker_lock_lost");
      expect(calls.filter(name => name === "heartbeat")).toHaveLength(0);
      expect(calls.filter(name => name === "bot_acquire_lock")).toHaveLength(1);
      expect(calls.length).toBeLessThan(30);
    } finally {
      process.exitCode = oldExitCode;
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("does not overlap worker lock renewal if a request stalls", async () => {
    let block = false;
    let release!: (response: Response) => void;
    const isolatedFetch = fetcher;
    const stallRenewal: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (block && url.hostname === "project.invalid" && url.pathname.endsWith("/bot_acquire_lock")) {
        calls.push("bot_acquire_lock");
        return new Promise<Response>(resolve => { release = resolve; });
      }
      return isolatedFetch(input, init);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const worker = await main({ env: config(), fetcher: stallRenewal, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
    expect(worker).toBeDefined();
    calls.length = 0;
    try {
      block = true;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls.filter(name => name === "bot_acquire_lock")).toHaveLength(1);
      expect(calls.filter(name => name === "heartbeat").length).toBeLessThanOrEqual(1);
    } finally {
      release(new Response(JSON.stringify({ acquired: true }), { status: 200, headers: { "content-type": "application/json" } }));
      vi.useRealTimers();
      await worker?.shutdown("TEST");
    }
  }, 30_000);

  it("drains in-flight publishing before handing the lock to a waiting worker", async () => {
    let finishPublication!: () => void;
    let publicationStarted!: () => void;
    const started = new Promise<void>(resolve => { publicationStarted = resolve; });
    const blocked = new Promise<void>(resolve => { finishPublication = resolve; });
    const publish = vi.spyOn(QueueWorker.prototype, "processOne").mockImplementation(async () => {
      publicationStarted();
      await blocked;
      return null;
    });
    let contentionObserved!: () => void;
    const contention = new Promise<void>(resolve => { contentionObserved = resolve; });
    const secondCalls: string[] = [];
    const secondFetch: typeof fetch = async (input, init) => {
      const name = new URL(input instanceof Request ? input.url : input.toString()).pathname.split("/").pop() ?? "";
      secondCalls.push(name);
      const response = await fetcher(input, init);
      if (name === "bot_acquire_lock" && !(await response.clone().json() as { acquired: boolean }).acquired) {
        contentionObserved();
      }
      return response;
    };
    let firstAcquisitions = 0;
    const firstFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_acquire_lock")) firstAcquisitions++;
      return fetcher(input, init);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const first = await main({ env: config(), fetcher: firstFetch, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
    let second: Awaited<ReturnType<typeof main>>;
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      await started;
      const stopping = first!.shutdown("SIGTERM");
      const starting = main({ env: config(), fetcher: secondFetch, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
      await contention;
      await vi.advanceTimersByTimeAsync(150_000);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(secondCalls).not.toContain("bot_get_state");
      expect(secondCalls).not.toContain("bot_get_gaming_session_commands");
      expect(secondCalls).not.toContain("bot_claim_notification");
      expect(secondCalls).not.toContain("bot_claim_tweet");
      expect(firstAcquisitions).toBeGreaterThanOrEqual(6);
      finishPublication();
      await stopping;
      await vi.advanceTimersByTimeAsync(10_000);
      second = await starting;
      expect(second).toBeDefined();
      expect(secondCalls).toContain("bot_get_state");
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      finishPublication();
      vi.useRealTimers();
      await first?.shutdown("TEST");
      await second?.shutdown("TEST");
      publish.mockRestore();
    }
  }, 30_000);

  it("times out on persistent contention without starting work or releasing the other worker's lock", async () => {
    const seed = new SupabaseRepository(ctx.client, CLUB);
    await seed.acquireLock("fr3sh-bot-worker", "old-worker", 120);
    await ctx.db.exec("update worker_locks set expires_at = now() + interval '1 day'");
    let attempted!: () => void;
    const attempt = new Promise<void>(resolve => { attempted = resolve; });
    const isolatedFetch = fetcher;
    const contenderFetch: typeof fetch = async (input, init) => {
      const response = await isolatedFetch(input, init);
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_acquire_lock")) attempted();
      return response;
    };
    const oldExitCode = process.exitCode;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const starting = main({ env: config(), fetcher: contenderFetch, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false });
      await attempt;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await starting).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect((await ctx.db.query<{ holder: string }>("select holder from worker_locks")).rows).toEqual([{ holder: "old-worker" }]);
      expect(calls).not.toContain("bot_get_state");
      expect(calls).not.toContain("bot_get_gaming_session_commands");
      expect(calls).not.toContain("bot_claim_notification");
      expect(calls).not.toContain("bot_claim_tweet");
    } finally {
      process.exitCode = oldExitCode;
      vi.useRealTimers();
    }
  }, 30_000);

  it("interrupts a waiting startup on SIGTERM without touching the old worker's lock", async () => {
    const seed = new SupabaseRepository(ctx.client, CLUB);
    await seed.acquireLock("fr3sh-bot-worker", "old-worker", 120);
    let attempted!: () => void;
    const attempt = new Promise<void>(resolve => { attempted = resolve; });
    const isolatedFetch = fetcher;
    const contenderFetch: typeof fetch = async (input, init) => {
      const response = await isolatedFetch(input, init);
      if (new URL(input instanceof Request ? input.url : input.toString()).pathname.endsWith("/bot_acquire_lock")) attempted();
      return response;
    };
    const starting = main({ env: config(), fetcher: contenderFetch, notificationProvider: { send: async () => ({ accepted: true }) } });
    await attempt;
    const handler = process.listeners("SIGTERM").at(-1);
    expect(handler).toBeDefined();
    handler!("SIGTERM");
    expect(await starting).toBeUndefined();
    expect((await ctx.db.query<{ holder: string }>("select holder from worker_locks")).rows).toEqual([{ holder: "old-worker" }]);
    expect(calls).not.toContain("bot_get_state");
  }, 30_000);

  it("releases an acquired lock if initialization fails", async () => {
    const isolatedFetch = fetcher;
    const failingState: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_get_state")) {
        return new Response(JSON.stringify({ message: "simulated initialization failure" }), {
          status: 400, headers: { "content-type": "application/json" }
        });
      }
      return isolatedFetch(input, init);
    };
    const oldExitCode = process.exitCode;
    try {
      expect(await main({ env: config(), fetcher: failingState, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false })).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect((await ctx.db.query("select * from worker_locks")).rows).toHaveLength(0);
    } finally {
      process.exitCode = oldExitCode;
    }
  }, 30_000);

  it("releases its own possible lock when an acquisition response is lost", async () => {
    const isolatedFetch = fetcher;
    const lostResponse: typeof fetch = async (input, init) => {
      const response = await isolatedFetch(input, init);
      if (new URL(input instanceof Request ? input.url : input.toString()).pathname.endsWith("/bot_acquire_lock")) {
        throw new Error("simulated lost lock response");
      }
      return response;
    };
    const oldExitCode = process.exitCode;
    try {
      expect(await main({ env: config(), fetcher: lostResponse, notificationProvider: { send: async () => ({ accepted: true }) }, installSignalHandlers: false })).toBeUndefined();
      expect(process.exitCode).toBe(1);
      expect((await ctx.db.query("select * from worker_locks")).rows).toHaveLength(0);
      expect(calls).not.toContain("bot_get_state");
    } finally {
      process.exitCode = oldExitCode;
    }
  }, 30_000);

  it("waits for an in-flight acquisition to settle on SIGTERM, then releases it without starting work", async () => {
    let unblock!: () => void;
    let acquired!: () => void;
    const acquiredSignal = new Promise<void>(resolve => { acquired = resolve; });
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    const isolatedFetch = fetcher;
    const delayedAcquire: typeof fetch = async (input, init) => {
      const response = await isolatedFetch(input, init);
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname.endsWith("/bot_acquire_lock")) {
        acquired();
        await blocked;
      }
      return response;
    };
    const starting = main({ env: config(), fetcher: delayedAcquire, notificationProvider: { send: async () => ({ accepted: true }) } });
    try {
      await acquiredSignal;
      const handler = process.listeners("SIGTERM").at(-1);
      expect(handler).toBeDefined();
      handler!("SIGTERM");
      unblock();
      expect(await starting).toBeUndefined();
      expect((await ctx.db.query("select * from worker_locks")).rows).toHaveLength(0);
      expect(calls).not.toContain("bot_get_state");
      expect(calls).not.toContain("bot_get_gaming_session_commands");
      expect(calls).not.toContain("bot_claim_notification");
      expect(calls).not.toContain("bot_claim_tweet");
    } finally {
      unblock();
    }
  }, 30_000);

  it("does not overlap heartbeat requests", async () => {
    let finish!: (response: Response) => void;
    const fetchPending = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    const now = Date.now();
    const monitor = new ExternalHeartbeatMonitor({
      enabled: true, production: true, dryRun: false, url: "https://heartbeat.invalid/ping",
      intervalSeconds: 1, queueIntervalSeconds: 15, fetcher: fetchPending
    });
    const progress = { lockOwned: true, lastLockConfirmedAt: now, lastQueueCycleAt: now, stopping: false };
    const first = monitor.tick(progress);
    expect(await monitor.tick(progress)).toBe(false);
    expect(fetchPending).toHaveBeenCalledTimes(1);
    finish(new Response(null, { status: 200 }));
    expect(await first).toBe(true);
    monitor.stop();
  });
});
