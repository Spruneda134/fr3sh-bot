import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { classifyWorkerHealth } from "../src/observability/health.js";
import { escalateSeverity, incidentFingerprint } from "../src/observability/incidents.js";
import { retryDelayMs, shouldNotify } from "../src/observability/notifications.js";
import type { OperationalIncident } from "../src/observability/types.js";

describe("V1.3 observability", () => {
  it("validates notification credentials only when enabled", () => {
    expect(loadEnv({}).NOTIFICATIONS_ENABLED).toBe(false);
    expect(() => loadEnv({ NOTIFICATIONS_ENABLED: "true" })).toThrow();
    expect(loadEnv({
      NOTIFICATIONS_ENABLED: "true",
      RESEND_API_KEY: "test",
      NOTIFICATION_FROM_EMAIL: "bot@example.com",
      NOTIFICATION_TO_EMAILS: "admin@example.com"
    }).NOTIFICATIONS_ENABLED).toBe(true);
  });

  it("classifies worker liveness and stale heartbeat separately", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    expect(classifyWorkerHealth({
      state: "running", lockOwned: true, lockHeartbeatFailed: false, databaseReachable: true,
      now, lastHeartbeatAt: "2026-12-20T11:59:30Z", heartbeatTtlMs: 120_000,
      pollingFailures: 0, pollingDegraded: false, publishingEnabled: true, publishingDegraded: false
    })).toBe("healthy");
    expect(classifyWorkerHealth({
      state: "running", lockOwned: false, lockHeartbeatFailed: false, databaseReachable: true,
      now, heartbeatTtlMs: 120_000, pollingFailures: 0, pollingDegraded: false,
      publishingEnabled: true, publishingDegraded: false
    })).toBe("stale");
  });

  it("deduplicates incidents and escalates severity", () => {
    const existing = {
      id: "1", clubId: "club", fingerprint: "club:ea:outage", category: "ea",
      severity: "warning" as const, status: "active" as const, title: "EA outage",
      description: "Polling failed", service: "EA", firstOccurrenceAt: "2026-01-01T00:00:00Z",
      latestOccurrenceAt: "2026-01-01T00:00:00Z", occurrenceCount: 1,
      notificationState: "none" as const
    };
    expect(escalateSeverity(existing.severity, "critical")).toBe("critical");
    expect(incidentFingerprint("club", "EA", "API outage")).toBe("club:ea:api-outage");
  });

  it("honors notification cooldown and bounded retry delays", () => {
    const incident: OperationalIncident = {
      id: "1", clubId: "club", fingerprint: "club:test", category: "test",
      severity: "high", status: "active", title: "Test", description: "Test", service: "Test",
      firstOccurrenceAt: "2026-01-01T00:00:00Z", latestOccurrenceAt: "2026-01-01T00:00:00Z",
      occurrenceCount: 1, notificationState: "none"
    };
    expect(shouldNotify(incident, "warning", 60)).toBe(true);
    expect(shouldNotify(incident, "warning", 60, "2026-12-20T11:30:00Z", new Date("2026-12-20T12:00:00Z"))).toBe(false);
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(20)).toBeLessThanOrEqual(60 * 60_000);
  });

  it("aggregates and purges memory metrics", async () => {
    const repository = new MemoryRepository();
    await repository.recordApiMetric?.({ service: "ea", operation: "matches", success: true, latencyMs: 100, at: "2026-12-20T12:15:00Z" });
    await repository.recordApiMetric?.({ service: "ea", operation: "matches", success: false, latencyMs: 300, rateLimited: true, at: "2026-12-20T12:30:00Z" });
    const metrics = await repository.getApiMetrics?.("2026-12-20T12:00:00Z", "2026-12-20T13:00:00Z");
    expect(metrics).toHaveLength(1);
    expect(metrics![0]).toMatchObject({ requests: 2, successful: 1, failed: 1, rateLimited: 1, latencyTotalMs: 400 });
  });
});
