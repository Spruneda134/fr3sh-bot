import { randomUUID } from "node:crypto";
import type { BotRepository } from "../database/repository.js";
import type { Env } from "../config/env.js";
import type { ApiMetricUpdate } from "./metrics.js";
import { incidentFingerprint } from "./incidents.js";
import { renderIncidentEmail, severityRank } from "./notifications.js";
import type { IncidentSeverity, OperationalIncident, NotificationOutboxItem } from "./types.js";

type IncidentSignal = {
  category: string;
  severity: IncidentSeverity;
  title: string;
  description: string;
  service: string;
  fingerprint: string;
};

const WINDOW_MS = 15 * 60_000;

export class IncidentManager {
  private readonly failures = new Map<string, number[]>();
  private readonly lastReportedAt = new Map<string, number>();
  private readonly lastRecoveryCheckAt = new Map<string, number>();
  private readonly evaluations = new Map<string, Promise<void>>();
  private queueBacklogSince?: number;
  private lastPrunedAt = 0;

  constructor(
    private readonly repository: BotRepository,
    private readonly env: Env,
    private readonly options: {
      now?: () => Date;
      logger?: { warn(fields: Record<string, unknown>, message: string): void };
    } = {}
  ) {}

  async recordMetric(metric: ApiMetricUpdate): Promise<void> {
    try {
      await this.repository.recordApiMetric?.(metric);
    } catch (error) {
      this.options.logger?.warn({ errorType: error instanceof Error ? error.name : "unknown" }, "API metric persistence failed");
    }

    const serviceKey = `${metric.service}:all`;
    if (!metric.success) {
      const recent = (this.failures.get(serviceKey) ?? []).filter(at => this.now().getTime() - at <= WINDOW_MS);
      recent.push(this.now().getTime());
      this.failures.set(serviceKey, recent.slice(-this.env.INCIDENT_EA_FAILURE_THRESHOLD));
    }
    const failures = this.failures.get(serviceKey)?.length ?? 0;
    if (metric.service === "ea" && !metric.success && failures >= this.env.INCIDENT_EA_FAILURE_THRESHOLD) {
      await this.report({
        category: "ea_connectivity", severity: "high", title: "EA API outage detected", service: "EA Clubs API",
        description: `${failures} EA requests failed in the last 15 minutes. Check EA endpoint availability and retry after connectivity is restored.`,
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "ea_connectivity", "ea-api-outage")
      });
    }
    if (metric.service === "supabase" && !metric.success && failures >= this.env.INCIDENT_EA_FAILURE_THRESHOLD) {
      await this.report({
        category: "database_connectivity", severity: "critical", title: "Database connectivity degraded", service: "Supabase",
        description: `${failures} database operations failed in the last 15 minutes. Restore Supabase connectivity; operational state cannot be persisted during the outage.`,
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "database_connectivity", "supabase-connectivity")
      });
    }
    if (metric.service === "x" && metric.operation === "oauth.refresh" && !metric.success
      && (metric.status ?? 0) >= 400 && (metric.status ?? 0) < 500) {
      await this.report({
        category: "x_authorization", severity: "critical", title: "X authorization requires attention", service: "X API",
        description: "X rejected an authorization request. Reauthorize with `npm run bot:auth` and verify the required account permissions.",
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_authorization", "authorization-required")
      });
    }
    if (metric.service === "x" && metric.operation === "tweet.publish" && !metric.success
      && (metric.timeout || (metric.status ?? 0) >= 500)) {
      await this.report({
        category: "x_publication_uncertain", severity: "high", title: "X publication outcome requires review", service: "X publishing API",
        description: "The X request timed out or returned a server error after submission. Verify the account timeline before retrying this item.",
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_publication_uncertain", "publication-outcome-uncertain")
      });
    }
    if ((metric.service === "x" || metric.service === "x_media") && metric.status === 429) {
      const limited = this.failures.get(`${metric.service}:rate_limited`) ?? [];
      limited.push(this.now().getTime());
      this.failures.set(`${metric.service}:rate_limited`, limited.filter(at => this.now().getTime() - at <= WINDOW_MS)
        .slice(-this.env.INCIDENT_RATE_LIMIT_THRESHOLD));
      if ((this.failures.get(`${metric.service}:rate_limited`)?.length ?? 0) >= this.env.INCIDENT_RATE_LIMIT_THRESHOLD) {
        await this.report({
          category: "x_rate_limit", severity: "warning", title: "X API rate limiting sustained", service: "X API",
          description: "Repeated X rate limits occurred in the last 15 minutes. Allow the provider reset window to elapse before increasing publishing activity.",
          fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_rate_limit", "sustained-rate-limit")
        });
      }
    }
    if (metric.success && (metric.service === "x" || metric.service === "x_media")) {
      const now = this.now().getTime();
      const xRecent = (this.failures.get("x:rate_limited") ?? []).filter(at => now - at <= WINDOW_MS);
      const mediaRecent = (this.failures.get("x_media:rate_limited") ?? []).filter(at => now - at <= WINDOW_MS);
      this.failures.set("x:rate_limited", xRecent);
      this.failures.set("x_media:rate_limited", mediaRecent);
      if (xRecent.length + mediaRecent.length < this.env.INCIDENT_RATE_LIMIT_THRESHOLD) {
        await this.resolve("x_rate_limit", "sustained-rate-limit", "No sustained X rate limiting has been observed in the recovery window.");
      }
    }

    if (metric.success && metric.service === "supabase") {
      await this.resolve("database_connectivity", "supabase-connectivity", "A database operation succeeded; connectivity recovered.");
    }
  }

  async signal(kind: "graphics_failure" | "graphics_success" | "publication_uncertain" | "lock_lost" | "ea_recovered" | "database_recovered" | "x_recovered" | "x_auth_required", details?: string): Promise<void> {
    if (kind === "x_auth_required") {
      await this.report({
        category: "x_authorization", severity: "critical", title: "X authorization requires attention",
        service: "X API",
        description: details ?? "X rejected the access token after refresh. Reauthorize with `npm run bot:auth` and verify account permissions.",
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_authorization", "authorization-required")
      });
    } else if (kind === "graphics_failure") {
      const key = "graphics:failure";
      const recent = (this.failures.get(key) ?? []).filter(at => this.now().getTime() - at <= WINDOW_MS);
      recent.push(this.now().getTime());
      this.failures.set(key, recent.slice(-this.env.INCIDENT_GRAPHICS_FAILURE_THRESHOLD));
      if (recent.length >= this.env.INCIDENT_GRAPHICS_FAILURE_THRESHOLD) {
        await this.report({
          category: "graphics_failure", severity: "warning", title: "Repeated graphic preparation failures",
          service: "Graphics and X media", description: `${recent.length} graphic preparation failures occurred in 15 minutes. Review the latest failure reason and rendering/media configuration.`,
          fingerprint: incidentFingerprint(this.env.CLUB_ID, "graphics_failure", "repeated-graphics-failure")
        });
      }
      if (details === "upload:auth") {
        await this.report({
          category: "x_authorization", severity: "critical", title: "X authorization requires attention",
          service: "X media API",
          description: "The media upload remained unauthorized after a token refresh. Reauthorize with `npm run bot:auth` and verify media permissions.",
          fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_authorization", "authorization-required")
        });
      }
    } else if (kind === "graphics_success") {
      this.failures.delete("graphics:failure");
      await this.resolve("graphics_failure", "repeated-graphics-failure", "Graphic preparation succeeded; the subsystem recovered.");
    } else if (kind === "publication_uncertain") {
      await this.report({
        category: "x_publication_uncertain", severity: "high", title: "X publication outcome requires review",
        service: "X publishing API", description: details ?? "Verify the account timeline before retrying this item.",
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "x_publication_uncertain", "publication-outcome-uncertain")
      });
    } else if (kind === "lock_lost") {
      await this.report({
        category: "worker_lock_lost", severity: "critical", title: "Worker lock was lost",
        service: "Worker coordination", description: "The worker no longer owns its database lock and has stopped scheduling work. Check for database connectivity or another active worker.",
        fingerprint: incidentFingerprint(this.env.CLUB_ID, "worker_lock_lost", "worker-lock-lost")
      });
    } else if (kind === "ea_recovered") {
      for (const key of this.failures.keys()) if (key.startsWith("ea:")) this.failures.delete(key);
      await this.resolve("ea_connectivity", "ea-api-outage", "An EA polling cycle completed successfully; provider connectivity recovered.");
    } else if (kind === "database_recovered") {
      for (const key of this.failures.keys()) if (key.startsWith("supabase:")) this.failures.delete(key);
      await this.resolve("database_connectivity", "supabase-connectivity", "A database health check succeeded; connectivity recovered.");
    } else if (kind === "x_recovered") {
      await this.resolve("x_authorization", "authorization-required", "A live X operation succeeded; authorization recovered.");
    }
  }

  async evaluateQueueBacklog(count: number): Promise<void> {
    const fingerprint = incidentFingerprint(this.env.CLUB_ID, "queue_backlog", "publishing-queue-backlog");
    if (count >= this.env.INCIDENT_QUEUE_BACKLOG_THRESHOLD) {
      this.queueBacklogSince ??= this.now().getTime();
      if (this.now().getTime() - this.queueBacklogSince < this.env.INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES * 60_000) return;
      await this.report({
        category: "queue_backlog", severity: "warning", title: "Publishing queue backlog",
        service: "Publishing queue",
        description: `${count} queue items are pending or retrying, above the configured threshold of ${this.env.INCIDENT_QUEUE_BACKLOG_THRESHOLD}. Check publishing eligibility, rate limits and authorization.`,
        fingerprint
      });
    } else {
      this.queueBacklogSince = undefined;
      await this.resolve("queue_backlog", "publishing-queue-backlog", "The pending publishing queue is below its configured backlog threshold.");
    }
  }

  async evaluateCoverageGaps(gaps: Array<{ startAt: string; endAt?: string }>): Promise<void> {
    const fingerprint = incidentFingerprint(this.env.CLUB_ID, "match_coverage_gap", "unresolved-match-coverage-gap");
    if (gaps.length > 0) {
      await this.report({
        category: "match_coverage_gap", severity: "high", title: "Match coverage gap detected",
        service: "EA reconciliation",
        description: `${gaps.length} unresolved competitive match coverage gap(s) are recorded. Review reconciliation diagnostics before relying on streaks or weekly reports.`,
        fingerprint,
        diagnostics: { gapCount: gaps.length, oldestGapStartAt: gaps[0]?.startAt }
      });
    } else {
      await this.resolve("match_coverage_gap", "unresolved-match-coverage-gap", "Reconciliation reports no unresolved competitive match coverage gaps.");
    }
  }

  async evaluateWeeklyReport(outcome: { status: string; reason?: string; matchCount?: number; weekKey?: string }): Promise<void> {
    const weekKey = outcome.weekKey ?? "weekly-report";
    if (outcome.status === "queued" || outcome.status === "skipped"
      || (outcome.status === "withheld" && outcome.reason && /only \d+ eligible matches are archived/u.test(outcome.reason))) {
      await this.resolve("weekly_coverage_suppression", weekKey, "Weekly reporting completed or was legitimately withheld because there were not enough eligible matches.");
      return;
    }
    if (outcome.status !== "withheld" || !outcome.reason) return;
    const fingerprint = incidentFingerprint(this.env.CLUB_ID, "weekly_coverage_suppression", weekKey);
    await this.report({
      category: "weekly_coverage_suppression", severity: "warning", title: "Weekly recap withheld for incomplete coverage",
      service: "Weekly reporting",
      description: `The ${outcome.weekKey ?? "current"} weekly recap was withheld: ${outcome.reason}. Resolve the coverage issue and allow the next reporting evaluation.`,
      fingerprint
    });
  }

  async evaluateWeeklyDelay(input: { scheduledAt: string; weekKey: string; status: string }): Promise<void> {
    if (input.status === "queued" || input.status === "skipped") {
      await this.resolve("weekly_report_delay", input.weekKey, "The weekly report was generated and queued.");
      return;
    }
    if (this.now().getTime() - Date.parse(input.scheduledAt) < this.env.INCIDENT_WEEKLY_REPORT_DELAY_MINUTES * 60_000) return;
    await this.report({
      category: "weekly_report_delay", severity: "warning", title: "Weekly report is delayed",
      service: "Weekly reporting",
      description: `The ${input.weekKey} report has not completed within ${this.env.INCIDENT_WEEKLY_REPORT_DELAY_MINUTES} minutes of its scheduled time. Check worker scheduling and the latest coverage diagnostics.`,
      fingerprint: incidentFingerprint(this.env.CLUB_ID, "weekly_report_delay", input.weekKey)
    });
  }

  private async report(signal: IncidentSignal & { diagnostics?: Record<string, unknown> }): Promise<void> {
    if (!this.repository.upsertIncident) return;
    this.pruneTimestamps();
    const active = this.evaluations.get(signal.fingerprint);
    if (active) {
      await active;
      return this.report(signal);
    }
    const at = this.now().toISOString();
    const last = this.lastReportedAt.get(signal.fingerprint) ?? 0;
    if (this.now().getTime() - last < 60_000) return;
    this.lastReportedAt.set(signal.fingerprint, this.now().getTime());
    const evaluation = this.persistReport(signal, at);
    this.evaluations.set(signal.fingerprint, evaluation);
    try {
      await evaluation;
    } finally {
      this.evaluations.delete(signal.fingerprint);
    }
  }

  private async persistReport(signal: IncidentSignal & { diagnostics?: Record<string, unknown> }, at: string): Promise<void> {
    try {
      const incident = await this.repository.upsertIncident!({
        clubId: this.env.CLUB_ID,
        fingerprint: signal.fingerprint,
        category: signal.category,
        severity: signal.severity,
        status: "active",
        title: signal.title,
        description: signal.description,
        service: signal.service,
        notificationState: this.env.NOTIFICATIONS_ENABLED && severityRank(signal.severity) >= severityRank(this.env.NOTIFICATION_MIN_SEVERITY) ? "pending" : "suppressed",
        diagnostics: signal.diagnostics,
        at
      });
      this.lastRecoveryCheckAt.delete(signal.fingerprint);
      if (this.env.NOTIFICATIONS_ENABLED
        && severityRank(signal.severity) >= severityRank(this.env.NOTIFICATION_MIN_SEVERITY)) {
        await this.repository.enqueueNotification?.(this.notification(incident, "incident"));
      }
    } catch (error) {
      this.options.logger?.warn({ errorType: error instanceof Error ? error.name : "unknown" }, "Incident persistence failed");
    }
  }

  private async resolve(category: string, fingerprintSuffix: string, description: string): Promise<void> {
    const fingerprint = incidentFingerprint(this.env.CLUB_ID, category, fingerprintSuffix);
    if (!this.repository.getActiveIncident || !this.repository.resolveIncidentWithRecovery) return;
    this.pruneTimestamps();
    const active = this.evaluations.get(fingerprint);
    if (active) {
      await active;
      return this.resolve(category, fingerprintSuffix, description);
    }
    const last = this.lastRecoveryCheckAt.get(fingerprint);
    if (last !== undefined && this.now().getTime() - last < 60_000) return;
    this.lastRecoveryCheckAt.set(fingerprint, this.now().getTime());
    const evaluation = this.persistResolution(fingerprint, description);
    this.evaluations.set(fingerprint, evaluation);
    try {
      await evaluation;
    } finally {
      this.evaluations.delete(fingerprint);
    }
  }

  private async persistResolution(fingerprint: string, description: string): Promise<void> {
    try {
      const existing = await this.repository.getActiveIncident!(fingerprint);
      if (!existing) return;
      const at = this.now().toISOString();
      const resolved: OperationalIncident = { ...existing, status: "resolved", resolutionAt: at,
        latestOccurrenceAt: at, description, notificationState: "pending" };
      await this.repository.resolveIncidentWithRecovery!(fingerprint, existing.id, at,
        this.env.NOTIFICATIONS_ENABLED ? this.notification(resolved, "recovery") : undefined);
      this.lastReportedAt.delete(fingerprint);
    } catch (error) {
      this.options.logger?.warn({ errorType: error instanceof Error ? error.name : "unknown" }, "Incident recovery could not be persisted");
    }
  }

  private notification(incident: OperationalIncident, type: "incident" | "recovery"): NotificationOutboxItem {
    const email = renderIncidentEmail(incident, this.env.TIMEZONE);
    return {
      id: randomUUID(),
      clubId: this.env.CLUB_ID,
      incidentId: incident.id,
      notificationType: type,
      status: "pending",
      subject: email.subject,
      htmlBody: email.html,
      textBody: email.text,
      attemptCount: 0,
      nextAttemptAt: this.now().toISOString(),
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
      cooldownKey: `${incident.fingerprint}:${type}`,
      idempotencyKey: `${incident.id}:${type}:${incident.severity}`,
      fromEmail: this.env.NOTIFICATION_FROM_EMAIL,
      toEmails: this.env.NOTIFICATION_TO_EMAILS.split(",").map(value => value.trim()).filter(Boolean)
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private pruneTimestamps(): void {
    const now = this.now().getTime();
    if (now - this.lastPrunedAt < WINDOW_MS) return;
    this.lastPrunedAt = now;
    for (const timestamps of [this.lastReportedAt, this.lastRecoveryCheckAt]) {
      for (const [key, at] of timestamps) if (now - at >= WINDOW_MS) timestamps.delete(key);
    }
  }
}
