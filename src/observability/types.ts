export type WorkerHealthState = "healthy" | "degraded" | "unhealthy" | "starting" | "stopped" | "stale" | "disabled" | "unknown";
export type IncidentSeverity = "informational" | "warning" | "high" | "critical";
export type IncidentStatus = "active" | "resolved";
export type NotificationStatus = "pending" | "processing" | "retrying" | "accepted" | "failed" | "requires_review";

export interface WorkerHealthRecord {
  clubId: string;
  workerId: string;
  appVersion: string;
  environment: string;
  startedAt: string;
  lastHeartbeatAt: string;
  lastPollingAttemptAt?: string;
  lastSuccessfulEaPollAt?: string;
  lastSuccessfulQueueCycleAt?: string;
  lastSuccessfulReconciliationAt?: string;
  lastWeeklyEvaluationAt?: string;
  lastSuccessfulMatchIngestionAt?: string;
  lastSuccessfulXPublicationAt?: string;
  pollingMode?: "INACTIVE" | "PEAK" | "ACTIVE";
  consecutivePollingFailures: number;
  backoffUntil?: string;
  publishingEnabled: boolean;
  dryRun: boolean;
  state: WorkerHealthState;
  shutdownAt?: string;
  shutdownReason?: string;
  subsystemHealth?: Record<string, WorkerHealthState>;
}

export interface ApiMetricBucket {
  clubId: string;
  bucketStartAt: string;
  service: "ea" | "supabase" | "x" | "x_media" | "openai" | "resend" | "heartbeat";
  operation: string;
  requests: number;
  successful: number;
  failed: number;
  rateLimited: number;
  timeouts: number;
  latencyCount: number;
  latencyTotalMs: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  promptTokens?: number;
  completionTokens?: number;
  mediaUploadCount?: number;
  mediaUploadSucceeded?: number;
  mediaUploadFailed?: number;
}

export interface OperationalIncident {
  id: string;
  clubId: string;
  fingerprint: string;
  category: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  title: string;
  description: string;
  service: string;
  firstOccurrenceAt: string;
  latestOccurrenceAt: string;
  resolutionAt?: string;
  occurrenceCount: number;
  notificationState: "none" | "pending" | "sent" | "suppressed";
  diagnostics?: Record<string, unknown>;
}

export interface NotificationOutboxItem {
  id: string;
  clubId: string;
  incidentId?: string;
  notificationType: "incident" | "recovery" | "test";
  status: NotificationStatus;
  subject: string;
  htmlBody: string;
  textBody: string;
  attemptCount: number;
  nextAttemptAt: string;
  leaseExpiresAt?: string;
  claimedBy?: string;
  acceptedAt?: string;
  providerMessageId?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  cooldownKey: string;
  idempotencyKey: string;
  fromEmail: string;
  toEmails: string[];
}
