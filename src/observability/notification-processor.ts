import { randomUUID } from "node:crypto";
import type { BotRepository } from "../database/repository.js";
import type { ApiMetricUpdate } from "./metrics.js";
import { retryDelayMs } from "./notifications.js";
import type { NotificationOutboxItem } from "./types.js";

export interface NotificationProviderResult {
  accepted: boolean;
  messageId?: string;
  status?: number;
  uncertain?: boolean;
  error?: string;
}

export interface NotificationProvider {
  send(item: NotificationOutboxItem, signal?: AbortSignal): Promise<NotificationProviderResult>;
}

export interface NotificationProcessorOptions {
  workerId: string;
  maxAttempts: number;
  maxPerDay: number;
  cooldownMinutes: number;
  timeoutMs?: number;
  provider: NotificationProvider;
  onMetric?: (metric: ApiMetricUpdate) => Promise<void> | void;
  now?: () => Date;
}

export class NotificationProcessor {
  constructor(private readonly repository: BotRepository, private readonly options: NotificationProcessorOptions) {}

  async processOne(): Promise<NotificationOutboxItem | null> {
    if (!this.repository.claimNotification || !this.repository.completeNotification || !this.repository.failNotification) return null;
    const item = await this.repository.claimNotification(this.options.workerId, 120, this.options.maxPerDay, this.options.cooldownMinutes);
    if (!item) return null;
    const started = Date.now();
    let result: NotificationProviderResult;
    try {
      result = await this.sendBounded(item);
    } catch {
      result = { accepted: false, uncertain: true, error: "Resend request outcome is uncertain" };
    }
    void this.recordMetric({
      service: "resend", operation: "email.send", success: result.accepted, status: result.status,
      timeout: !result.accepted && result.uncertain && result.status === undefined,
      rateLimited: result.status === 429, latencyMs: Date.now() - started, at: this.now().toISOString()
    });
    if (result.accepted) {
      // If persistence fails after provider acceptance, leave the lease to expire into requires_review.
      // Retrying could duplicate a message once the provider's idempotency window expires.
      await this.repository.completeNotification(item.id, result.messageId);
      return { ...item, status: "accepted", providerMessageId: result.messageId, acceptedAt: this.now().toISOString() };
    }
    const age = this.now().getTime() - Date.parse(item.createdAt);
    const idempotencyWindowExpired = age >= 24 * 60 * 60_000;
    const permanent = result.status !== undefined && result.status >= 400 && result.status < 500 && result.status !== 429;
    const uncertain = result.uncertain || (result.status !== undefined && result.status >= 500) || result.status === undefined;
    const status = permanent || this.options.maxAttempts === 0 || item.attemptCount + 1 >= this.options.maxAttempts
      ? "failed"
      : uncertain && idempotencyWindowExpired ? "requires_review" : "retrying";
    const nextAttemptAt = status === "retrying"
      ? new Date(this.now().getTime() + (result.status === 429 ? 15 * 60_000 : retryDelayMs(item.attemptCount + 1))).toISOString()
      : undefined;
    await this.repository.failNotification(item.id, status, nextAttemptAt, result.error ?? "Resend rejected notification");
    return { ...item, status, attemptCount: item.attemptCount + 1, nextAttemptAt: nextAttemptAt ?? item.nextAttemptAt };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private async sendBounded(item: NotificationOutboxItem): Promise<NotificationProviderResult> {
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    try {
      return await Promise.race([
        this.options.provider.send(item, controller.signal),
        new Promise<NotificationProviderResult>(resolve => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ accepted: false, uncertain: true, error: "Resend request exceeded its bounded timeout" });
          }, this.options.timeoutMs ?? 15_000);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async recordMetric(metric: ApiMetricUpdate): Promise<void> {
    try {
      await this.options.onMetric?.(metric);
    } catch {
      // Telemetry failures do not affect notification delivery.
    }
  }
}

export function newNotificationOutboxId(): string {
  return randomUUID();
}

export class ResendNotificationProvider implements NotificationProvider {
  constructor(
    private readonly sendEmail: (payload: {
      from: string;
      to: string[];
      subject: string;
      html: string;
      text: string;
    }, options: { idempotencyKey: string; signal?: AbortSignal }) => Promise<{
      data?: { id?: string } | null;
      error?: { message?: string; statusCode?: number | null; name?: string } | null;
    }>
  ) {}

  async send(item: NotificationOutboxItem, signal?: AbortSignal): Promise<NotificationProviderResult> {
    try {
      const result = await this.sendEmail({
        from: item.fromEmail,
        to: item.toEmails,
        subject: item.subject,
        html: item.htmlBody,
        text: item.textBody
      }, { idempotencyKey: item.idempotencyKey, signal });
      if (result.error) {
        const status = typeof result.error.statusCode === "number" ? result.error.statusCode : undefined;
        return {
          accepted: false,
          status,
          uncertain: status === undefined || status >= 500,
          error: `Resend request failed${status ? ` (HTTP ${status})` : ""}`
        };
      }
      return { accepted: true, status: 200, messageId: result.data?.id };
    } catch {
      return { accepted: false, uncertain: true, error: "Resend request outcome is uncertain" };
    }
  }
}
