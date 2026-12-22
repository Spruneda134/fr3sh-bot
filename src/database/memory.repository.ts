import { randomUUID } from "node:crypto";
import type { ClubSnapshot, GamingSession, Match } from "../types/index.js";
import type {
  BaselineResult,
  BotRepository,
  CareerStatsRow,
  EaMemberPollInput,
  EaMemberState,
  ClaimOptions,
  ClaimResult,
  CompleteMatchInput,
  DivisionDiagnostics,
  DivisionFinalization,
  EventWithText,
  FailTweetInput,
  GraphicDecision,
  PersistedState,
  PendingDivisionTransition,
  ProcessSnapshotInput,
  QueueItem,
  RecordRow,
  RecordUpdate,
  RunRecord,
  StatePatch,
  StoredSnapshot,
  SyncState,
  WeeklyReportRun
} from "./repository.js";
import { BaselineRequiredError } from "./repository.js";
import { recordKey } from "../events/records.js";
import { intersectsGap } from "../services/reconciliation.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "../services/match-timestamp-policy.js";
import type { ApiMetricBucket, NotificationOutboxItem, OperationalIncident, WorkerHealthRecord } from "../observability/types.js";
import type { ApiMetricUpdate } from "../observability/metrics.js";

export type { QueueItem } from "./repository.js";

type StoredMatch = { match: Match; status: "pending" | "processed" | "baseline"; observedAt: string };

/**
 * Non-persistent repository for tests, simulations, and read-only previews. It mirrors the semantics of the
 * Supabase repository but must never be used by the production worker.
 */
export class MemoryRepository implements BotRepository {
  readonly kind = "memory" as const;
  readonly stored = new Map<string, StoredMatch>();
  readonly queue: QueueItem[] = [];
  readonly events = new Map<string, Omit<EventWithText, "text">>();
  readonly published: Array<{ id: string; queueId: string; text: string; publishedAt: string }> = [];
  readonly botRuns: Array<Record<string, unknown>> = [];
  readonly sessions = new Map<string, GamingSession>();
  readonly locks = new Map<string, { holder: string; expiresAt: number }>();
  readonly snapshots: Array<{ id: string; snapshot: ClubSnapshot; at: string; baseline: boolean; anomalies: string[] }> = [];
  readonly divisionTransitions = new Map<string, PendingDivisionTransition>();
  readonly divisionObservations: Array<{ at: string; snapshot: ClubSnapshot }> = [];
  readonly graphicDecisions = new Map<string, GraphicDecision>();
  readonly records = new Map<string, { value: number; matchId?: string }>();
  readonly weeklyReports = new Map<string, WeeklyReportRun>();
  readonly workerHealth = new Map<string, WorkerHealthRecord>();
  readonly apiMetrics: ApiMetricBucket[] = [];
  readonly incidents = new Map<string, OperationalIncident>();
  readonly notifications = new Map<string, NotificationOutboxItem>();
  private eaPolls: Array<{ at: string; input: EaMemberPollInput }> = [];
  private eaIdentities: EaMemberState["identities"] = [];
  private syncState: SyncState = { revision: 0, consecutiveFailures: 0, discrepancies: [], gaps: [] };
  private state: PersistedState | null = null;

  constructor(private readonly clock: () => Date = () => new Date()) {}

  get matches(): Map<string, Match> {
    return new Map([...this.stored].map(([id, entry]) => [id, entry.match]));
  }

  get mode() { return this.state?.mode ?? "INACTIVE"; }
  get session() { return this.state?.session; }
  get lastDetectedMatchAt() { return this.state?.lastDetectedMatchAt; }
  get activationAt() { return this.state?.activationAt; }

  private now() { return this.clock(); }

  async ping() {}
  async getRuntimeConfiguration(){ return { revision:0, overrides:{} }; }
  async acknowledgeRuntimeConfiguration(){ }
  async ensureClub() {}

  async getState() {
    return this.state ? structuredClone(this.state) : null;
  }

  async saveState(patch: StatePatch) {
    if (!this.state) throw new BaselineRequiredError();
    const { backoffUntil, ...rest } = patch;
    this.state = { ...this.state, ...rest };
    if ("backoffUntil" in patch) this.state.backoffUntil = backoffUntil ?? undefined;
  }

  async initializeBaseline(input: { matches: Match[]; snapshot?: ClubSnapshot; now?: string; force?: boolean }): Promise<BaselineResult> {
    if (this.state?.baselineEstablishedAt && !input.force) {
      return { already: true, matchesStored: 0, baselineEstablishedAt: this.state.baselineEstablishedAt };
    }
    const at = input.now ?? this.now().toISOString();
    let stored = 0;
    for (const match of input.matches) {
      if (this.stored.has(match.id)) continue;
      this.stored.set(match.id, { match: structuredClone(match), status: "baseline", observedAt: this.now().toISOString() });
      stored++;
    }
    if (input.snapshot) this.snapshots.push({ id: String(this.snapshots.length + 1), snapshot: structuredClone(input.snapshot), at, baseline: true, anomalies: [] });
    this.state = {
      ...(this.state ?? { mode: "INACTIVE" as const, consecutiveFailures: 0 }),
      activationAt: at,
      baselineEstablishedAt: at,
      baselineMatchCount: input.matches.length
    };
    return { already: false, matchesStored: stored, baselineEstablishedAt: at };
  }

  async ingestMatches(matches: Match[]) {
    if (!this.state) throw new BaselineRequiredError();
    const activation = new Date(this.state.activationAt).getTime();
    const inserted: string[] = [];
    for (const match of matches) {
      if (this.stored.has(match.id)) continue;
      const status = new Date(match.completedAt).getTime() < activation ? "baseline" : "pending";
      this.stored.set(match.id, { match: structuredClone(match), status, observedAt: this.now().toISOString() });
      inserted.push(match.id);
    }
    return inserted;
  }

  async listPendingMatches() {
    return [...this.stored.values()]
      .filter(entry => entry.status === "pending")
      .map(entry => structuredClone(entry.match))
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.id.localeCompare(b.id));
  }

  async listUnreportedMatches(since: string, through: string) {
    return [...this.stored.values()]
      .filter(({ match, status }) => status === "processed" && match.completed && match.competitionType !== "friendly"
        && Date.parse(match.completedAt) > Date.parse(since) && Date.parse(match.completedAt) <= Date.parse(through)
        && !this.events.has(`match-result:${match.id}`) && !this.queue.some(q => q.eventId === `match-result:${match.id}`))
      .map(({ match }) => structuredClone(match));
  }

  async getMatches(limit = 200) {
    return [...this.stored.values()]
      .map(entry => structuredClone(entry.match))
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
      .slice(0, limit);
  }

  async completeMatch(input: CompleteMatchInput) {
    const entry = this.stored.get(input.matchId);
    if (!entry) throw new Error(`MATCH_NOT_FOUND: ${input.matchId}`);
    if (entry.status !== "pending") return { already: true, events: 0, queued: 0 };
    let events = 0;
    let queued = 0;
    for (const event of input.events) {
      const stored = this.storeEvent(event, input.ttlMinutes);
      if (!stored.stored) continue;
      events++;
      if (stored.queued) queued++;
    }
    if (input.session) await this.saveSession(input.session);
    for (const record of input.records ?? []) await this.upsertRecord({ ...record, matchId: record.matchId ?? input.matchId });
    if (this.state) {
      this.state = {
        ...this.state,
        lastProcessedMatchId: entry.match.id,
        lastProcessedMatchAt: entry.match.completedAt,
        lastDetectedMatchAt: input.lastDetectedMatchAt ?? this.state.lastDetectedMatchAt
      };
    }
    entry.status = "processed";
    return { already: false, events, queued };
  }

  async saveSession(session: GamingSession) {
    const existing = this.sessions.get(session.id);
    const saved = { ...structuredClone(session), recapQueued: session.recapQueued || Boolean(existing?.recapQueued),
      coverageIncomplete: Boolean(session.coverageIncomplete)
        || intersectsGap(session.startAt, session.endAt ?? this.now().toISOString(), this.syncState.gaps) };
    this.sessions.set(session.id, saved);
    if (this.state) this.state = { ...this.state, session: saved };
  }

  /** Records the event; suppressed events keep their reason and never reach the queue. */
  private storeEvent(event: EventWithText, ttlMinutes?: number): { stored: boolean; queued: boolean } {
    if (this.events.has(event.id)) return { stored: false, queued: false };
    const { text, ...rest } = event;
    this.events.set(event.id, rest);
    const queued = !event.suppressedReason && Boolean(text) && this.pushQueueItem(event.id, text!, event.priority, ttlMinutes, event.dependsOnEventId, event.expiresAt);
    return { stored: true, queued };
  }

  private pushQueueItem(eventId: string, text: string, priority: number, ttlMinutes = 360, dependsOnEventId?: string, expiresAt?: string) {
    if (this.queue.some(item => item.eventId === eventId)) return false;
    const now = this.now();
    this.queue.push({
      id: randomUUID(),
      eventId,
      text,
      dependsOnEventId,
      priority,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now.toISOString(),
      createdAt: now.toISOString(),
      expiresAt: expiresAt ?? new Date(now.getTime() + ttlMinutes * 60_000).toISOString()
    });
    return true;
  }

  async enqueueEvent(event: EventWithText, text: string, options: { sessionId?: string; ttlMinutes?: number } = {}) {
    const queued = this.storeEvent({ ...event, text }, options.ttlMinutes).queued;
    const session = options.sessionId ? this.sessions.get(options.sessionId) : undefined;
    if (session) {
      session.recapQueued = true;
      if (this.state?.session?.id === session.id) this.state = { ...this.state, session: { ...session } };
    }
    return queued;
  }

  async enqueueEventPair(
    events: Array<{ event: EventWithText; text: string }>,
    options: { sessionId?: string; ttlMinutes?: number; weeklyReport?: WeeklyReportRun } = {}
  ): Promise<number> {
    if (events.length < 1 || events.length > 2
      || (events[1] && events[1].event.dependsOnEventId !== events[0]!.event.id)) {
      throw new Error("An event pair must contain a primary event and an optional dependent event.");
    }
    let queued = 0;
    for (const entry of events) {
      if (this.storeEvent({ ...entry.event, text: entry.text }, options.ttlMinutes).queued) queued++;
    }
    const session = options.sessionId ? this.sessions.get(options.sessionId) : undefined;
    if (session) {
      session.recapQueued = true;
      if (this.state?.session?.id === session.id) this.state = { ...this.state, session: { ...session } };
    }
    if (options.weeklyReport) this.weeklyReports.set(options.weeklyReport.weekKey, structuredClone(options.weeklyReport));
    return queued;
  }

  async getWeeklyReport(weekKey: string): Promise<WeeklyReportRun | null> {
    const report = this.weeklyReports.get(weekKey);
    return report ? structuredClone(report) : null;
  }

  async getNextWithheldWeeklyReport(now: string): Promise<WeeklyReportRun | null> {
    const report = [...this.weeklyReports.values()]
      .filter(item => item.status === "withheld" && Date.parse(item.scheduledAt) <= Date.parse(now))
      .sort((a, b) => Date.parse(a.lastCheckedAt) - Date.parse(b.lastCheckedAt) || a.weekKey.localeCompare(b.weekKey))[0];
    return report ? structuredClone(report) : null;
  }

  async saveWeeklyReport(report: WeeklyReportRun): Promise<void> {
    const existing = this.weeklyReports.get(report.weekKey);
    if (existing?.status === "queued" || existing?.status === "skipped") return;
    this.weeklyReports.set(report.weekKey, structuredClone(report));
  }

  async hasEvent(eventId: string) {
    return this.events.has(eventId);
  }

  async recentTweets(limit = 8) {
    const rows = [
      ...this.published.map(p => ({ text: p.text, at: p.publishedAt })),
      ...this.queue.filter(i => ["pending", "retrying", "processing"].includes(i.status)).map(i => ({ text: i.text, at: i.createdAt }))
    ];
    return rows.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map(r => r.text);
  }

  async claimTweet(options: ClaimOptions): Promise<ClaimResult> {
    const nowMs = this.now().getTime();
    for (const item of this.queue) {
      if ((item.status === "pending" || item.status === "retrying") && item.expiresAt && new Date(item.expiresAt).getTime() <= nowMs) {
        item.status = "expired";
        item.lastError = "expired before publication";
      }
    }
    let recovered = 0;
    for (const item of this.queue) {
      if (item.status === "processing" && item.leaseExpiresAt && new Date(item.leaseExpiresAt).getTime() < nowMs) {
        item.status = item.publishStartedAt ? "requires_review" : "pending";
        item.lastError = item.publishStartedAt
          ? "publication outcome unknown after an interrupted worker; verify on X before requeueing"
          : "recovered: worker stopped before publishing started";
        item.claimedBy = undefined;
        item.leaseExpiresAt = undefined;
        recovered++;
      }
    }
    if (this.queue.some(item => item.status === "processing")) return { blocked: "publishing_in_progress", recovered };
    const dayStart = new Date(options.dayStart).getTime();
    const publishedToday = this.published.filter(p => new Date(p.publishedAt).getTime() >= dayStart).length;
    if (publishedToday >= options.maxPerDay) return { blocked: "daily_limit", recovered };
    const last = this.published.reduce((max, p) => Math.max(max, new Date(p.publishedAt).getTime()), 0);
    if (options.minSeconds > 0 && last > nowMs - options.minSeconds * 1000) return { blocked: "min_spacing", recovered };

    // A dependent item waits only while its dependency can still publish; a failed, expired or missing dependency releases it.
    const waiting = new Set(this.queue.filter(i => ["pending", "retrying", "processing"].includes(i.status)).map(i => i.eventId));
    const eligible = this.queue
      .filter(i => (i.status === "pending" || i.status === "retrying") && new Date(i.nextAttemptAt).getTime() <= nowMs)
      .filter(i => !i.dependsOnEventId || !waiting.has(i.dependsOnEventId));
    const reserved = publishedToday >= options.maxPerDay - Math.min(options.maxPerDay, options.resultReserve ?? 0);
    const isResult = (i: QueueItem) => i.eventId.startsWith("match-result:");
    const item = this.queue
      .filter(i => eligible.includes(i) && (!reserved || isResult(i)))
      .sort((a, b) => Number(isResult(b)) - Number(isResult(a)) || a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))[0];
    if (!item) return { ...(reserved && eligible.length ? { blocked: "result_reserve" as const } : {}), recovered };
    item.status = "processing";
    item.claimedBy = options.workerId;
    item.leaseExpiresAt = new Date(nowMs + options.leaseSeconds * 1000).toISOString();
    item.publishStartedAt = undefined;
    return { item: { ...item }, recovered };
  }

  async getQueuedEvent(queueId: string, workerId: string) {
    const item = this.owned(queueId, workerId);
    const event = item && this.events.get(item.eventId);
    return event ? { event: structuredClone(event), publicCopyVersion: 2 } : null;
  }

  private owned(queueId: string, workerId: string) {
    return this.queue.find(i => i.id === queueId && i.status === "processing" && i.claimedBy === workerId);
  }

  async markPublishStarted(queueId: string, workerId: string) {
    const item = this.owned(queueId, workerId);
    if (!item || item.publishStartedAt) return false;
    const now = this.now();
    item.publishStartedAt = now.toISOString();
    item.leaseExpiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
    return true;
  }

  async recordGraphicDecision(queueId: string, workerId: string, decision: GraphicDecision) {
    if (!this.owned(queueId, workerId)) return false;
    this.graphicDecisions.set(queueId, structuredClone(decision));
    return true;
  }

  async completeTweet(queueId: string, workerId: string, tweetId: string) {
    const item = this.owned(queueId, workerId);
    if (!item) return false;
    item.status = "published";
    item.xTweetId = tweetId;
    item.attempts++;
    item.claimedBy = undefined;
    item.leaseExpiresAt = undefined;
    this.published.push({ id: tweetId, queueId, text: item.text, publishedAt: this.now().toISOString() });
    return true;
  }

  async failTweet(queueId: string, workerId: string, input: FailTweetInput) {
    const item = this.owned(queueId, workerId);
    if (!item) return false;
    item.status = input.status;
    item.attempts = input.attempts;
    if (input.nextAttemptAt) item.nextAttemptAt = input.nextAttemptAt;
    item.lastError = input.error.slice(0, 500);
    item.claimedBy = undefined;
    item.leaseExpiresAt = undefined;
    if (input.status !== "requires_review") item.publishStartedAt = undefined;
    return true;
  }

  async acquireLock(name: string, holder: string, ttlSeconds: number) {
    const nowMs = this.now().getTime();
    const existing = this.locks.get(name);
    if (existing && existing.holder !== holder && existing.expiresAt >= nowMs) return false;
    this.locks.set(name, { holder, expiresAt: nowMs + ttlSeconds * 1000 });
    return true;
  }

  async releaseLock(name: string, holder: string) {
    if (this.locks.get(name)?.holder === holder) this.locks.delete(name);
  }

  async recordRun(run: RunRecord) {
    this.botRuns.push({ ...run, recordedAt: this.now().toISOString() });
  }

  async saveWorkerHealth(health: WorkerHealthRecord) {
    this.workerHealth.set(health.workerId, structuredClone(health));
  }

  async getWorkerHealth() {
    return [...this.workerHealth.values()].map(value => structuredClone(value));
  }

  async recordApiMetric(metric: ApiMetricUpdate & { at?: string }) {
    const at = metric.at ?? this.now().toISOString();
    const bucketStart = new Date(at);
    bucketStart.setUTCMinutes(0, 0, 0);
    const bucketStartAt = bucketStart.toISOString();
    const existing = this.apiMetrics.find(row => row.clubId === "memory" && row.bucketStartAt === bucketStartAt
      && row.service === metric.service && row.operation === metric.operation);
    if (!existing) {
      this.apiMetrics.push({
        clubId: "memory",
        bucketStartAt,
        service: metric.service,
        operation: metric.operation,
        requests: metric.usageOnly ? 0 : 1,
        successful: metric.usageOnly ? 0 : metric.success ? 1 : 0,
        failed: metric.usageOnly ? 0 : metric.success ? 0 : 1,
        rateLimited: metric.usageOnly ? 0 : metric.rateLimited ? 1 : 0,
        timeouts: metric.usageOnly ? 0 : metric.timeout ? 1 : 0,
        latencyCount: metric.usageOnly ? 0 : 1,
        latencyTotalMs: metric.usageOnly ? 0 : metric.latencyMs,
        status2xx: !metric.usageOnly && metric.status !== undefined && metric.status >= 200 && metric.status < 300 ? 1 : 0,
        status4xx: !metric.usageOnly && metric.status !== undefined && metric.status >= 400 && metric.status < 500 ? 1 : 0,
        status5xx: !metric.usageOnly && metric.status !== undefined && metric.status >= 500 && metric.status < 600 ? 1 : 0,
        lastSuccessAt: !metric.usageOnly && metric.success ? at : undefined,
        lastFailureAt: !metric.usageOnly && !metric.success ? at : undefined,
        promptTokens: metric.promptTokens,
        completionTokens: metric.completionTokens,
        mediaUploadCount: metric.mediaUploadCount,
        mediaUploadSucceeded: metric.mediaUploadSucceeded,
        mediaUploadFailed: metric.mediaUploadFailed
      });
    } else {
      existing.requests += metric.usageOnly ? 0 : 1;
      existing.successful += metric.usageOnly ? 0 : metric.success ? 1 : 0;
      existing.failed += metric.usageOnly ? 0 : metric.success ? 0 : 1;
      existing.rateLimited += metric.usageOnly ? 0 : metric.rateLimited ? 1 : 0;
      existing.timeouts += metric.usageOnly ? 0 : metric.timeout ? 1 : 0;
      existing.latencyCount += metric.usageOnly ? 0 : 1;
      existing.latencyTotalMs += metric.usageOnly ? 0 : metric.latencyMs;
      if (!metric.usageOnly && metric.status && metric.status >= 200 && metric.status < 300) existing.status2xx++;
      if (!metric.usageOnly && metric.status && metric.status >= 400 && metric.status < 500) existing.status4xx++;
      if (!metric.usageOnly && metric.status && metric.status >= 500 && metric.status < 600) existing.status5xx++;
      if (!metric.usageOnly && metric.success) existing.lastSuccessAt = at;
      else if (!metric.usageOnly) existing.lastFailureAt = at;
      existing.promptTokens = (existing.promptTokens ?? 0) + (metric.promptTokens ?? 0);
      existing.completionTokens = (existing.completionTokens ?? 0) + (metric.completionTokens ?? 0);
    }
  }

  async getApiMetrics(startAt: string, endAt: string) {
    const start = Date.parse(startAt);
    const end = Date.parse(endAt);
    return this.apiMetrics.filter(row => {
      const at = Date.parse(row.bucketStartAt);
      return at >= start && at <= end;
    }).map(row => structuredClone(row));
  }

  async purgeApiMetrics(before: string) {
    const cutoff = Date.parse(before);
    const purged = this.apiMetrics.filter(row => Date.parse(row.bucketStartAt) < cutoff).length;
    for (let i = this.apiMetrics.length - 1; i >= 0; i--) {
      const row = this.apiMetrics[i];
      if (row && Date.parse(row.bucketStartAt) < cutoff) this.apiMetrics.splice(i, 1);
    }
    return purged;
  }

  async upsertIncident(input: Omit<OperationalIncident, "id" | "firstOccurrenceAt" | "latestOccurrenceAt" | "occurrenceCount"> & { at?: string }) {
    const existing = this.incidents.get(input.fingerprint);
    const at = input.at ?? this.now().toISOString();
    if (existing?.status === "active") {
      const ranks = { informational: 0, warning: 1, high: 2, critical: 3 };
      const severity = ranks[input.severity] > ranks[existing.severity] ? input.severity : existing.severity;
      const updated = { ...structuredClone(existing), ...input, severity, latestOccurrenceAt: at, occurrenceCount: existing.occurrenceCount + 1, status: "active" as const, resolutionAt: undefined };
      delete (updated as Partial<typeof updated>).at;
      this.incidents.set(existing.fingerprint, updated);
      return structuredClone(updated);
    }
    const incident: OperationalIncident = {
      ...input,
      id: randomUUID(),
      firstOccurrenceAt: at,
      latestOccurrenceAt: at,
      occurrenceCount: 1,
      status: "active"
    };
    delete (incident as Partial<typeof incident> & { at?: string }).at;
    this.incidents.set(incident.fingerprint, incident);
    return structuredClone(incident);
  }

  async resolveIncident(fingerprint: string, at = this.now().toISOString()) {
    const incident = this.incidents.get(fingerprint);
    if (!incident || incident.status === "resolved") return 0;
    incident.status = "resolved";
    incident.resolutionAt = at;
    return 1;
  }

  async resolveIncidentWithRecovery(fingerprint: string, incidentId: string, at: string, notification?: NotificationOutboxItem) {
    const incident = this.incidents.get(fingerprint);
    if (!incident || incident.status !== "active" || incident.id !== incidentId) return 0;
    if (notification && [...this.notifications.values()].some(item =>
      item.incidentId === incidentId && item.notificationType === "incident"
      && item.status !== "failed" && item.status !== "requires_review")) {
      await this.enqueueNotification(notification);
    }
    return this.resolveIncident(fingerprint, at);
  }

  async getIncidents(includeResolved = false) {
    return [...this.incidents.values()].filter(incident => includeResolved || incident.status === "active").map(incident => structuredClone(incident));
  }

  async getActiveIncident(fingerprint: string) {
    const incident = [...this.incidents.values()].find(item => item.status === "active" && item.fingerprint === fingerprint);
    return incident ? structuredClone(incident) : undefined;
  }

  async enqueueNotification(notification: NotificationOutboxItem) {
    if (notification.incidentId && notification.notificationType !== "test" && [...this.notifications.values()].some(item =>
      item.incidentId === notification.incidentId && item.notificationType === notification.notificationType)) return false;
    if (this.notifications.has(notification.idempotencyKey)) return false;
    this.notifications.set(notification.idempotencyKey, structuredClone(notification));
    return true;
  }

  async claimNotification(workerId: string, leaseSeconds: number, maxPerDay: number, cooldownMinutes: number) {
    for (const item of this.notifications.values()) {
      if (item.status === "processing" && item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) < this.now().getTime()) {
        item.status = "requires_review";
        item.lastError = "processing lease expired before provider result";
        item.leaseExpiresAt = undefined;
        item.claimedBy = undefined;
      }
    }
    const now = this.now().getTime();
    const attemptedToday = [...this.notifications.values()].filter(candidate =>
      (candidate.attemptCount > 0 || candidate.status === "processing")
      && now - Date.parse(candidate.updatedAt) < 24 * 60 * 60_000).length;
    if (attemptedToday >= maxPerDay) return null;
    const item = [...this.notifications.values()].find(candidate =>
      (candidate.status === "pending" || candidate.status === "retrying")
      && Date.parse(candidate.nextAttemptAt) <= now
      && ![...this.notifications.values()].some(previous => previous.cooldownKey === candidate.cooldownKey
        && previous.status === "accepted" && previous.acceptedAt
        && now - Date.parse(previous.acceptedAt) < cooldownMinutes * 60_000)
      && (candidate.notificationType !== "recovery" || [...this.notifications.values()].some(previous =>
        previous.incidentId === candidate.incidentId && previous.notificationType === "incident" && previous.status === "accepted")));
    if (!item) return null;
    item.status = "processing";
    item.claimedBy = workerId;
    item.leaseExpiresAt = new Date(this.now().getTime() + leaseSeconds * 1000).toISOString();
    item.updatedAt = this.now().toISOString();
    return structuredClone(item);
  }

  async completeNotification(id: string, providerMessageId?: string) {
    const item = [...this.notifications.values()].find(candidate => candidate.id === id && candidate.status === "processing");
    if (!item) return false;
    item.status = "accepted";
    item.acceptedAt = this.now().toISOString();
    item.providerMessageId = providerMessageId;
    item.attemptCount++;
    item.leaseExpiresAt = undefined;
    item.claimedBy = undefined;
    item.updatedAt = this.now().toISOString();
    return true;
  }

  async failNotification(id: string, status: "retrying" | "failed" | "requires_review", nextAttemptAt: string | undefined, error: string) {
    const item = [...this.notifications.values()].find(candidate => candidate.id === id && candidate.status === "processing");
    if (!item) return false;
    item.status = status;
    item.nextAttemptAt = nextAttemptAt ?? this.now().toISOString();
    item.lastError = error.slice(0, 2000);
    item.attemptCount++;
    item.leaseExpiresAt = undefined;
    item.claimedBy = undefined;
    item.updatedAt = this.now().toISOString();
    return true;
  }

  async getNotifications(startAt?: string) {
    const cutoff = startAt ? Date.parse(startAt) : 0;
    return [...this.notifications.values()].filter(item => Date.parse(item.createdAt) >= cutoff).map(item => structuredClone(item));
  }

  async saveSnapshot(snapshot: ClubSnapshot, at = this.now().toISOString()) {
    await this.processSnapshot({ snapshot, at, events: [] });
  }

  async getSnapshots(limit = 5): Promise<StoredSnapshot[]> {
    return this.snapshots.slice(-limit).reverse().map(s => structuredClone({ id: s.id, at: s.at, baseline: s.baseline, anomalies: s.anomalies, snapshot: s.snapshot }));
  }

  async processSnapshot(input: ProcessSnapshotInput) {
    const latestId = this.snapshots[this.snapshots.length - 1]?.id ?? null;
    if (input.expectedPreviousId !== undefined && input.expectedPreviousId !== latestId) return { saved: false, stale: true, events: 0, queued: 0 };
    for (const resolution of input.divisionResolutions ?? []) {
      const current = this.divisionTransitions.get(resolution.eventId);
      if (!current || current.state !== "pending" || (resolution.state === "verified" && resolution.at >= current.deadlineAt)) {
        return { saved: false, stale: true, events: 0, queued: 0 };
      }
      if (resolution.event.id !== resolution.eventId) throw new Error("Division event identity mismatch.");
    }
    for (const pending of input.divisionPending ?? []) {
      if (this.divisionTransitions.has(pending.eventId)) throw new Error("Division transition already exists.");
    }
    let events = 0;
    let queued = 0;
    for (const event of input.events) {
      const stored = this.storeEvent(event, input.ttlMinutes);
      if (!stored.stored) continue;
      events++;
      if (stored.queued) queued++;
    }
    for (const pending of input.divisionPending ?? []) {
      if (!this.events.has(pending.eventId)) this.divisionTransitions.set(pending.eventId, structuredClone(pending));
    }
    for (const resolution of input.divisionResolutions ?? []) {
      const pending = this.divisionTransitions.get(resolution.eventId)!;
      const stored = this.storeEvent(resolution.event, input.ttlMinutes);
      if (stored.stored) events++;
      if (stored.queued) queued++;
      this.divisionTransitions.set(resolution.eventId, { ...pending, state: resolution.state, resolvedAt: resolution.at, reason: resolution.reason });
    }
    this.snapshots.push({
      id: String(this.snapshots.length + 1),
      snapshot: structuredClone(input.snapshot),
      at: input.at ?? this.now().toISOString(),
      baseline: latestId === null,
      anomalies: [...(input.anomalies ?? [])]
    });
    await this.recordDivisionObservation(input.snapshot);
    return { saved: true, stale: false, events, queued };
  }

  async recordDivisionObservation(snapshot: ClubSnapshot): Promise<void> {
    const observation = snapshot.divisionObservation;
    if (!observation) return;
    if (this.divisionObservations.some(item => item.at === observation.observedAt
      && item.snapshot.divisionObservation?.source === observation.source)) return;
    this.divisionObservations.push({ at: observation.observedAt, snapshot: structuredClone(snapshot) });
  }

  async getDivisionTransitions(): Promise<PendingDivisionTransition[]> {
    return structuredClone([...this.divisionTransitions.values()]);
  }

  async expireDivisionTransitions(now: string, disabledDirections: Array<"promotion" | "relegation"> = []): Promise<DivisionFinalization[]> {
    const expired: DivisionFinalization[] = [];
    for (const [id, pending] of this.divisionTransitions) {
      if (pending.state !== "pending" || (pending.deadlineAt > now && !disabledDirections.includes(pending.direction))) continue;
      this.storeEvent(pending.event);
      const timedOut = pending.deadlineAt <= now;
      this.divisionTransitions.set(id, { ...pending, state: timedOut ? "expired" : "ambiguous", resolvedAt: now,
        reason: timedOut ? "verification_timeout" : "graphics_disabled" });
      expired.push({ eventId: id, state: timedOut ? "expired" : "ambiguous",
        reason: timedOut ? "verification_timeout" : "graphics_disabled" });
    }
    return expired;
  }

  async getDivisionDiagnostics(): Promise<DivisionDiagnostics> {
    const observations = [...this.divisionObservations].sort((a, b) => b.at.localeCompare(a.at));
    const current = observations[0] ?? this.snapshots.at(-1);
    const last = observations.find(s => s.snapshot.divisionObservation?.valid
      && s.snapshot.divisionObservation.source === "currentSeasonLeaderboard/search")
      ?? [...this.snapshots].reverse().find(s => s.snapshot.divisionSource === "currentSeasonLeaderboard/search"
      && typeof s.snapshot.division === "number" && Number.isInteger(s.snapshot.division) && s.snapshot.division >= 1 && s.snapshot.division <= 6);
    return {
      current: current ? { snapshot: current.snapshot, at: current.at } : null,
      lastValid: last ? { snapshot: last.snapshot, at: last.at } : null,
      graphics: {
        publishedWithGraphic: this.published.filter(p => this.graphicDecisions.get(p.queueId)?.outcome === "ready").length,
        publishedFallback: this.published.filter(p => this.graphicDecisions.get(p.queueId)?.outcome === "fallback").length,
        publishedTextOnly: this.published.filter(p => ["fallback", "not_applicable"].includes(this.graphicDecisions.get(p.queueId)?.outcome ?? "")).length,
        unrecordedPublished: this.published.filter(p => !this.graphicDecisions.has(p.queueId)).length,
        recentFallbackReasons: this.published.map(p => this.graphicDecisions.get(p.queueId)).filter(d => d?.outcome === "fallback").map(d => d?.reason ?? null).slice(-20)
      }
    };
  }

  async getDivisionObservations(startAt: string, endAt: string) {
    const start = Date.parse(startAt);
    const end = Date.parse(endAt);
    return this.divisionObservations.flatMap(item => {
      const observation = item.snapshot.divisionObservation;
      const at = Date.parse(item.at);
      if (!observation || !Number.isFinite(at) || at < start || at > end) return [];
      return [{
        observedAt: observation.observedAt,
        source: observation.source,
        rawDivision: observation.rawDivision,
        valid: observation.valid
      }];
    }).sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
  }

  async getRecords(): Promise<RecordRow[]> {
    return [...this.records].map(([key, entry]) => {
      const [scope, playerId, ...rest] = key.split(":");
      return { scope: scope as "club" | "player", playerId: playerId || undefined, key: rest.join(":"), value: entry.value, matchId: entry.matchId };
    });
  }

  async upsertRecord(input: RecordUpdate) {
    const key = recordKey(input.scope, input.key, input.playerId);
    const existing = this.records.get(key);
    if (existing && existing.value >= input.value) return false;
    this.records.set(key, { value: input.value, matchId: input.matchId });
    return true;
  }

  async getCareerStats(): Promise<CareerStatsRow[]> {
    const rows = new Map<string, CareerStatsRow>();
    for (const { match } of this.stored.values()) {
      for (const stat of match.playerStats) {
        const row = rows.get(stat.playerId) ?? {
          playerId: stat.playerId, source: "bot_tracked" as const, matchesPlayed: 0,
          goalsKnownMatches: 0, assistsKnownMatches: 0, ratingKnownMatches: 0
        };
        row.matchesPlayed++;
        if (stat.goals !== undefined) { row.goals = (row.goals ?? 0) + stat.goals; row.goalsKnownMatches++; }
        if (stat.assists !== undefined) { row.assists = (row.assists ?? 0) + stat.assists; row.assistsKnownMatches++; }
        if (stat.rating !== undefined) { row.ratingSum = (row.ratingSum ?? 0) + stat.rating; row.ratingKnownMatches++; }
        if (stat.position?.toLowerCase() === "goalkeeper" && stat.cleanSheet !== undefined) {
          row.cleanSheets = (row.cleanSheets ?? 0) + (stat.cleanSheet ? 1 : 0);
          row.cleanSheetsKnownMatches = (row.cleanSheetsKnownMatches ?? 0) + 1;
        }
        rows.set(stat.playerId, row);
      }
    }
    return [...rows.values()];
  }

  async getEaMemberState(): Promise<EaMemberState> {
    const candidates = new Map<string, string>();
    const matches = [...this.stored.values()].map(entry => entry.match).sort((a, b) => a.completedAt.localeCompare(b.completedAt));
    for (const match of matches) for (const player of match.playerStats) candidates.set(player.playerId, player.username);
    return {
      revision: this.eaPolls.length ? String(this.eaPolls.length) : null,
      lastPollAt: this.eaPolls[this.eaPolls.length - 1]?.at,
      candidates: [...candidates].map(([playerId, gamertag]) => ({ playerId, gamertag })),
      identities: structuredClone(this.eaIdentities)
    };
  }

  async processEaMemberPoll(input: EaMemberPollInput) {
    const current = this.eaPolls.length ? String(this.eaPolls.length) : null;
    if (input.expectedRevision !== current) return { saved: false, stale: true, events: 0, queued: 0 };
    let events = 0;
    let queued = 0;
    for (const event of input.events) {
      const stored = this.storeEvent(event, input.ttlMinutes);
      if (stored.stored) events++;
      if (stored.queued) queued++;
    }
    this.eaIdentities = structuredClone(input.identities);
    this.eaPolls.push({ at: input.at, input: structuredClone(input) });
    return { saved: true, stale: false, events, queued };
  }

  async getPlayerDebutEvidence(playerId: string, matchId: string, gamertag: string, characterName: string) {
    const polls = this.eaPolls.filter(({ input }) => {
      if (!input.memberStats || !input.careerStats || input.errors.length) return false;
      const members = input.memberStats.map(member => member.gamertag);
      const career = input.careerStats.map(member => member.gamertag);
      return members.length === career.length && new Set(members).size === members.length
        && members.every(name => name && career.filter(other => other === name).length === 1);
    });
    const baseline = polls.findIndex(poll => poll.input.memberStats!.length > 0);
    const first = polls.findIndex(poll => poll.input.memberStats!.some(member => member.gamertag === gamertag));
    const latest = polls.at(-1);
    const target = this.stored.get(matchId)?.match;
    const verified = Boolean(target?.completed && target.competitionType !== "friendly"
      && target.playerStats.some(player => player.playerId === playerId));
    const previouslyPlayed = verified && [...this.stored.values()].some(({ match }) =>
      match.id !== matchId && Date.parse(match.completedAt) <= Date.parse(target!.completedAt)
      && match.playerStats.some(player => player.playerId === playerId));
    const appearances = polls.flatMap(({ input }) => {
      const member = input.memberStats!.find(item => item.gamertag === gamertag);
      const career = input.careerStats!.find(item => item.gamertag === gamertag);
      return member?.appearances !== undefined && member.appearances === career?.appearances ? [member.appearances] : [];
    });
    return {
      baselineAt: baseline < 0 ? undefined : polls[baseline]?.at, firstSeenAt: first < 0 ? undefined : polls[first]?.at, latestAt: latest?.at,
      newMember: baseline >= 0 && first > baseline,
      highestAppearances: appearances.length ? Math.max(...appearances) : undefined,
      nameCollision: polls.some(({ input }) => input.memberStats!.some(member => member.gamertag !== gamertag
        && member.characterName?.toLowerCase() === characterName.toLowerCase())),
      present: Boolean(latest?.input.memberStats?.some(member => member.gamertag === gamertag)),
      returned: first >= 0 && polls.slice(first + 1).some(poll => !poll.input.memberStats!.some(member => member.gamertag === gamertag)),
      matchVerified: verified,
      performanceQueued: this.queue.some(item => item.eventId === `player-performance:${matchId}:${playerId}`),
      previouslyPlayed
    };
  }

  async getSyncState(): Promise<SyncState> {
    return structuredClone(this.syncState);
  }

  async saveSyncState(state: SyncState): Promise<boolean> {
    if (state.revision !== this.syncState.revision) return false;
    this.syncState = structuredClone({ ...state, revision: state.revision + 1 });
    for (const [id, session] of this.sessions) {
      const updated = { ...session, coverageIncomplete: intersectsGap(session.startAt, session.endAt ?? this.now().toISOString(), state.gaps) };
      this.sessions.set(id, updated);
      if (this.state?.session?.id === id) this.state.session = updated;
    }
    return true;
  }

  async getMatchesBetween(start: string, end: string): Promise<Match[]> {
    const from = Date.parse(start);
    const through = Date.parse(end);
    return [...this.stored.values()].map(item => item.match)
      .filter(match => Date.parse(match.completedAt) > from && Date.parse(match.completedAt) <= through)
      .sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt) || a.id.localeCompare(b.id))
      .map(match => structuredClone(match));
  }

  async getMatchesInInterval(startInclusive: string, endExclusive: string, offset: number, limit: number) {
    const from = Date.parse(startInclusive);
    const through = Date.parse(endExclusive);
    if (!Number.isFinite(from) || !Number.isFinite(through) || from >= through
      || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Match interval query bounds are invalid.");
    }

    const page = [...this.stored.values()].map(item => item.match)
      .filter(match => Date.parse(match.completedAt) >= from && Date.parse(match.completedAt) < through)
      .sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt) || a.id.localeCompare(b.id))
      .slice(offset, offset + limit + 1);
    return {
      matches: page.slice(0, limit).map(match => structuredClone(match)),
      hasMore: page.length > limit
    };
  }

  async hasUnverifiedCompetitiveMatchesObservedSince(start: string, policy: MatchTimestampPolicy = { eaSemantics: "unverified", legacySource: "unknown" }): Promise<boolean> {
    const at = Date.parse(start);
    if (!Number.isFinite(at)) throw new Error("Observation boundary is invalid.");
    return [...this.stored.values()].some(entry => entry.match.competitionType !== "friendly"
      && (!entry.match.completed || (Date.parse(entry.observedAt) >= at
        && completionTimestampEvidence(entry.match, policy) === "unverified")));
  }

  async getStatus(options?: { dayStart: string; maxPerDay: number; resultReserve: number; now: string; maxAgeMinutes: number; publishingEnabled?: boolean }) {
    const count = (values: string[]) => values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
    const eligible = [...this.stored.values()].filter(({ match, status }) =>
      status !== "baseline" && match.completed && match.competitionType !== "friendly");
    const publishedToday = options ? this.published.filter(p => Date.parse(p.publishedAt) >= Date.parse(options.dayStart)).length : 0;
    const unpublished = eligible.flatMap(({ match, status }) => {
      const eventId = `match-result:${match.id}`;
      const event = this.events.get(eventId);
      const queue = this.queue.find(item => item.eventId === eventId);
      if (this.published.some(item => item.queueId === queue?.id)) return [];
      const tooOld = options && Date.parse(match.completedAt) <= Date.parse(options.now) - options.maxAgeMinutes * 60_000;
      let reason: string;
      if (queue) {
        const waiting = queue.status === "pending" || queue.status === "retrying";
        reason = waiting && options && queue.expiresAt && Date.parse(queue.expiresAt) <= Date.parse(options.now) ? "expired before publication"
          : waiting && options?.publishingEnabled === false ? "publishing disabled or dry-run"
            : waiting && options && publishedToday >= options.maxPerDay ? "daily publication limit reached"
              : queue.lastError ?? (queue.status === "published" ? "published status has no publication record; review required" : queue.status);
      } else {
        reason = event?.suppressedReason ?? (event ? "event has no queue item"
          : status === "pending" ? "match processing pending" : tooOld ? "match announcement is too old" : "result event missing");
      }
      return [{ matchId: match.id, completedAt: match.completedAt, queueStatus: queue?.status,
        attempts: queue?.attempts, nextAttemptAt: queue?.nextAttemptAt, reason }];
    });
    const unpublishedAnnouncements = [...this.events.values()].reverse().flatMap(event => {
      const queue = this.queue.find(item => item.eventId === event.id);
      if (this.published.some(item => item.queueId === queue?.id)) return [];
      return [{ eventId: event.id, status: queue?.status ?? (event.suppressedReason ? "suppressed" : "queued"),
        reason: queue?.lastError ?? event.suppressedReason ?? (queue ? queue.status : "event has no queue item") }];
    }).slice(0, 100);
    return {
      queue: count(this.queue.map(i => i.status)),
      matches: count([...this.stored.values()].map(e => e.status)),
      events: this.events.size,
      suppressedEvents: [...this.events.values()].filter(e => (e as { suppressedReason?: string }).suppressedReason).length,
      published: this.published.length,
      reporting: { eligible: eligible.length, published: eligible.length - unpublished.length, unpublishedCount: unpublished.length,
        resultEventMissing: eligible.filter(({ match }) => !this.events.has(`match-result:${match.id}`)).length, unpublished },
      unpublishedAnnouncements,
      ...(options ? { publicationCapacity: { limit: options.maxPerDay, publishedToday,
        remaining: Math.max(0, options.maxPerDay - publishedToday), resultReserve: Math.min(options.resultReserve, options.maxPerDay) } } : {})
    };
  }
}
