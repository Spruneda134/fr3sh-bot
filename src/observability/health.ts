import type { WorkerHealthState } from "./types.js";

export function classifyWorkerHealth(input: {
  state: "starting" | "running" | "stopped";
  lockOwned: boolean;
  lockHeartbeatFailed: boolean;
  databaseReachable: boolean;
  now: Date;
  lastHeartbeatAt?: string;
  heartbeatTtlMs: number;
  pollingFailures: number;
  pollingDegraded: boolean;
  publishingEnabled: boolean;
  publishingDegraded: boolean;
}): WorkerHealthState {
  if (input.state === "starting") return "starting";
  if (input.state === "stopped") return "stopped";
  if (!input.databaseReachable) return "unhealthy";
  if (!input.lockOwned || input.lockHeartbeatFailed) return "stale";
  if (input.lastHeartbeatAt) {
    const age = input.now.getTime() - Date.parse(input.lastHeartbeatAt);
    if (!Number.isFinite(age) || age > input.heartbeatTtlMs) return "stale";
  }
  if (input.pollingDegraded || (input.publishingEnabled && input.publishingDegraded)) return "degraded";
  if (input.pollingFailures > 0) return "degraded";
  return "healthy";
}
