import type { ClubSnapshot, DetectedEvent, GamingSession, Match } from "../types/index.js";
import type { MatchTimestampPolicy } from "../services/match-timestamp-policy.js";
import {
  BaselineRequiredError,
  RepositoryError,
  type BaselineResult,
  type BotRepository,
  type CareerStatsRow,
  type EaMemberPollInput,
  type EaMemberState,
  type ClaimOptions,
  type ClaimResult,
  type CompleteMatchInput,
  type DivisionDiagnostics,
  type DivisionObservation,
  type DivisionFinalization,
  type EventWithText,
  type FailTweetInput,
  type GraphicDecision,
  type PersistedState,
  type PendingDivisionTransition,
  type PlayerDebutEvidence,
  type ProcessSnapshotInput,
  type QueueItem,
  type QueuedEvent,
  type RecordRow,
  type RecordUpdate,
  type RunRecord,
  type StatePatch,
  type StoredSnapshot,
  type SyncState,
  type WeeklyReportRun
} from "./repository.js";
import type { ApiMetricBucket, NotificationOutboxItem, OperationalIncident, WorkerHealthRecord } from "../observability/types.js";
import type { ApiMetricUpdate } from "../observability/metrics.js";

const TELEMETRY_RPC_NAMES = new Set([
  "bot_record_api_metric", "bot_get_api_metrics", "bot_purge_api_metrics"
]);

export interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;
}

export interface ClubIdentity {
  id: string;
  externalClubId: string;
  name: string;
  platform: string;
}

type Json = Record<string, unknown>;

/**
 * Every operation is a single Postgres function call, so related writes are atomic. Failures are always
 * surfaced as RepositoryError; there is no fallback to in-memory storage.
 */
export class SupabaseRepository implements BotRepository {
  readonly kind = "supabase" as const;
  private metricObserver?: (metric: ApiMetricUpdate) => Promise<void> | void;

  constructor(private readonly client: RpcClient, private readonly club: ClubIdentity) {}

  setMetricObserver(observer: (metric: ApiMetricUpdate) => Promise<void> | void): void {
    this.metricObserver = observer;
  }

  private async call<T = Json>(operation: string, params: Json = {}): Promise<T> {
    const started = Date.now();
    let success = false;
    let timeout = false;
    let result;
    try {
      result = await this.client.rpc(operation, { p: { club_id: this.club.id, ...params } });
    } catch (error) {
      timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      this.observeOperation(operation, false, undefined, timeout, started);
      throw new RepositoryError(error instanceof Error ? error.message : "Database request failed", operation);
    }
    if (result.error) {
      this.observeOperation(operation, false, undefined, false, started);
      if (result.error.message.includes("BASELINE_REQUIRED")) throw new BaselineRequiredError();
      throw new RepositoryError(result.error.message, operation, result.error.code);
    }
    success = true;
    if (success) this.observeOperation(operation, true, undefined, false, started);
    return result.data as T;
  }

  private observeOperation(operation: string, success: boolean, status: number | undefined, timeout: boolean, startedAt: number): void {
    if (!this.metricObserver || TELEMETRY_RPC_NAMES.has(operation)) return;
    try {
      void Promise.resolve(this.metricObserver({
        service: "supabase",
        operation,
        success,
        status,
        timeout,
        latencyMs: Date.now() - startedAt,
        at: new Date().toISOString()
      })).catch(() => undefined);
    } catch {
      // Observability must not affect database operations.
    }
  }

  async ping() {
    await this.call("bot_ping");
  }

  async saveWorkerHealth(health: WorkerHealthRecord) {
    await this.call("bot_save_worker_health", { health });
  }

  async getWorkerHealth() {
    const data = await this.call<Json>("bot_get_worker_health");
    return data as unknown as WorkerHealthRecord[];
  }

  async recordApiMetric(metric: ApiMetricUpdate & { at?: string }) {
    await this.call("bot_record_api_metric", { metric });
  }

  async getApiMetrics(startAt: string, endAt: string) {
    const data = await this.call<Json>("bot_get_api_metrics", { start: startAt, end: endAt });
    return data as unknown as ApiMetricBucket[];
  }

  async purgeApiMetrics(before: string) {
    const data = await this.call<Json>("bot_purge_api_metrics", { before });
    return Number(data.purged ?? 0);
  }

  async upsertIncident(input: Omit<OperationalIncident, "id" | "firstOccurrenceAt" | "latestOccurrenceAt" | "occurrenceCount"> & { at?: string }) {
    const data = await this.call<Json>("bot_upsert_incident", { incident: input });
    const incidents = await this.getIncidents(true);
    return incidents.find(item => item.id === String(data.id)) ?? {
      ...input,
      id: String(data.id),
      firstOccurrenceAt: input.at ?? new Date().toISOString(),
      latestOccurrenceAt: input.at ?? new Date().toISOString(),
      occurrenceCount: 1
    };
  }

  async resolveIncident(fingerprint: string, at?: string) {
    const data = await this.call<Json>("bot_resolve_incident", { fingerprint, at });
    return Number(data.resolved ?? 0);
  }

  async getIncidents(includeResolved = false) {
    const data = await this.call<Json>("bot_get_incidents", { includeResolved });
    return data as unknown as OperationalIncident[];
  }

  async enqueueNotification(notification: NotificationOutboxItem) {
    const data = await this.call<Json>("bot_enqueue_notification", { notification });
    return Boolean(data.queued);
  }

  async claimNotification(workerId: string, leaseSeconds: number, maxPerDay: number, cooldownMinutes: number) {
    const data = await this.call<Json>("bot_claim_notification", {
      worker_id: workerId, lease_seconds: leaseSeconds, max_per_day: maxPerDay, cooldown_minutes: cooldownMinutes
    });
    return data.item ? data.item as unknown as NotificationOutboxItem : null;
  }

  async completeNotification(id: string, providerMessageId?: string) {
    const data = await this.call<Json>("bot_complete_notification", { id, providerMessageId });
    return Boolean(data.completed);
  }

  async failNotification(id: string, status: "retrying" | "failed" | "requires_review", nextAttemptAt: string | undefined, error: string) {
    const data = await this.call<Json>("bot_fail_notification", { id, status, nextAttemptAt, error });
    return Boolean(data.failed);
  }

  async getNotifications(startAt?: string) {
    const data = await this.call<Json>("bot_get_notifications", { start: startAt });
    return data as unknown as NotificationOutboxItem[];
  }

  async ensureClub() {
    await this.call("bot_ensure_club", { id: this.club.id, externalClubId: this.club.externalClubId, name: this.club.name, platform: this.club.platform });
  }

  async getState(): Promise<PersistedState | null> {
    const data = await this.call<Json>("bot_get_state");
    if (!data.exists) return null;
    const { exists, ...state } = data;
    return (exists ? state : null) as unknown as PersistedState | null;
  }

  async saveState(patch: StatePatch) {
    await this.call("bot_save_state", { patch });
  }

  async initializeBaseline(input: { matches: Match[]; snapshot?: ClubSnapshot; now?: string; force?: boolean }): Promise<BaselineResult> {
    const data = await this.call<Json>("bot_initialize_baseline", {
      matches: input.matches.map(serializeMatch),
      snapshot: input.snapshot ?? null,
      now: input.now,
      force: input.force ?? false
    });
    return {
      already: Boolean(data.already),
      matchesStored: Number(data.matchesStored ?? 0),
      baselineEstablishedAt: String(data.baselineEstablishedAt)
    };
  }

  async ingestMatches(matches: Match[]): Promise<string[]> {
    const data = await this.call<Json>("bot_ingest_matches", { matches: matches.map(serializeMatch) });
    return (data.inserted as string[]) ?? [];
  }

  async listPendingMatches(): Promise<Match[]> {
    return (await this.call<Json[]>("bot_list_pending_matches")).map(deserializeMatch);
  }

  async listUnreportedMatches(since: string, through: string): Promise<Match[]> {
    return (await this.call<Json[]>("bot_list_unreported_matches", { since, through })).map(deserializeMatch);
  }

  async getMatches(limit = 200): Promise<Match[]> {
    return (await this.call<Json[]>("bot_get_matches", { limit })).map(deserializeMatch);
  }

  async completeMatch(input: CompleteMatchInput) {
    const data = await this.call<Json>("bot_complete_match", {
      match_id: input.matchId,
      events: input.events,
      records: (input.records ?? []).map(r => ({ scope: r.scope, player_id: r.playerId, key: r.key, value: r.value, achieved_at: r.achievedAt })),
      session: input.session ?? null,
      ttl_minutes: input.ttlMinutes,
      ...(input.lastDetectedMatchAt ? { lastDetectedMatchAt: input.lastDetectedMatchAt } : {})
    });
    return { already: Boolean(data.already), events: Number(data.events ?? 0), queued: Number(data.queued ?? 0) };
  }

  async saveSession(session: GamingSession) {
    await this.call("bot_save_session", { session });
  }

  async enqueueEvent(event: DetectedEvent, text: string, options: { sessionId?: string; ttlMinutes?: number } = {}) {
    const data = await this.call<Json>("bot_enqueue_event", { event, text, session_id: options.sessionId, ttl_minutes: options.ttlMinutes });
    return Boolean(data.queued);
  }

  async enqueueEventPair(
    events: Array<{ event: EventWithText; text: string }>,
    options: { sessionId?: string; ttlMinutes?: number; weeklyReport?: WeeklyReportRun } = {}
  ): Promise<number> {
    if (events.length < 1 || events.length > 2
      || (events[1] && events[1].event.dependsOnEventId !== events[0]!.event.id)) {
      throw new Error("An event pair must contain a primary event and an optional dependent event.");
    }
    const data = await this.call<Json>("bot_enqueue_event_pair", {
      events: events.map(({ event, text }) => ({ ...event, text })),
      session_id: options.sessionId,
      ttl_minutes: options.ttlMinutes,
      weekly_report: options.weeklyReport
    });
    const queued = Number(data.queued);
    if (!Number.isSafeInteger(queued) || queued < 0 || queued > events.length) {
      throw new RepositoryError("Event pair enqueue returned an invalid queue count.", "bot_enqueue_event_pair");
    }
    return queued;
  }

  async getWeeklyReport(weekKey: string): Promise<WeeklyReportRun | null> {
    const data = await this.call<Json>("bot_get_weekly_report", { week_key: weekKey });
    if (data.exists === false) return null;
    if (data.exists !== true || !data.report || typeof data.report !== "object") {
      throw new RepositoryError("Weekly report lookup returned an invalid response.", "bot_get_weekly_report");
    }
    return data.report as unknown as WeeklyReportRun;
  }

  async saveWeeklyReport(report: WeeklyReportRun): Promise<void> {
    await this.call("bot_save_weekly_report", { report });
  }

  async hasEvent(eventId: string) {
    return Boolean((await this.call<{ exists: boolean }>("bot_has_event", { event_id: eventId })).exists);
  }

  async recentTweets(limit = 8) {
    return this.call<string[]>("bot_recent_tweets", { limit });
  }

  async claimTweet(options: ClaimOptions): Promise<ClaimResult> {
    const data = await this.call<Json>("bot_claim_tweet", {
      worker_id: options.workerId,
      day_start: options.dayStart,
      max_per_day: options.maxPerDay,
      min_seconds: options.minSeconds,
      lease_seconds: options.leaseSeconds,
      result_reserve: options.resultReserve ?? 0
    });
    return {
      item: data.item ? (data.item as unknown as QueueItem) : undefined,
      blocked: data.blocked as ClaimResult["blocked"],
      recovered: Number(data.recovered ?? 0)
    };
  }

  async getQueuedEvent(queueId: string, workerId: string): Promise<QueuedEvent | null> {
    return this.call<QueuedEvent | null>("bot_get_queued_event", { queue_id: queueId, worker_id: workerId });
  }

  async markPublishStarted(queueId: string, workerId: string) {
    return Boolean((await this.call<Json>("bot_mark_publish_started", { queue_id: queueId, worker_id: workerId })).ok);
  }

  async recordGraphicDecision(queueId: string, workerId: string, decision: GraphicDecision) {
    return Boolean((await this.call<Json>("bot_record_graphic_decision", { queue_id: queueId, worker_id: workerId, decision })).ok);
  }

  async completeTweet(queueId: string, workerId: string, tweetId: string) {
    return Boolean((await this.call<Json>("bot_complete_tweet", { queue_id: queueId, worker_id: workerId, tweet_id: tweetId })).ok);
  }

  async failTweet(queueId: string, workerId: string, input: FailTweetInput) {
    return Boolean((await this.call<Json>("bot_fail_tweet", {
      queue_id: queueId,
      worker_id: workerId,
      status: input.status,
      attempts: input.attempts,
      next_attempt_at: input.nextAttemptAt,
      error: input.error
    })).ok);
  }

  async acquireLock(name: string, holder: string, ttlSeconds: number) {
    return Boolean((await this.call<Json>("bot_acquire_lock", { name, holder, ttl_seconds: ttlSeconds })).acquired);
  }

  async releaseLock(name: string, holder: string) {
    await this.call("bot_release_lock", { name, holder });
  }

  async recordRun(run: RunRecord) {
    await this.call("bot_record_run", {
      outcome: run.outcome,
      retrieved: run.retrieved,
      new_matches: run.newMatches,
      events: run.events,
      queued: run.queued,
      error: run.error,
      backoff_until: run.backoffUntil
    });
  }

  async saveSnapshot(snapshot: ClubSnapshot, at?: string) {
    await this.processSnapshot({ snapshot, at, events: [] });
  }

  async getSnapshots(limit = 5): Promise<StoredSnapshot[]> {
    return this.call<StoredSnapshot[]>("bot_get_snapshots", { limit });
  }

  async processSnapshot(input: ProcessSnapshotInput) {
    const data = await this.call<Json>("bot_process_snapshot_v122", {
      snapshot: input.snapshot,
      snapshot_at: input.at,
      anomalies: input.anomalies ?? [],
      events: input.events,
      expected_previous_id: input.expectedPreviousId ?? null,
      check_previous: input.expectedPreviousId !== undefined,
      ttl_minutes: input.ttlMinutes,
      division_pending: input.divisionPending ?? [],
      division_resolutions: input.divisionResolutions ?? []
    });
    return { saved: Boolean(data.saved), stale: Boolean(data.stale), events: Number(data.events ?? 0), queued: Number(data.queued ?? 0) };
  }

  async getDivisionTransitions(): Promise<PendingDivisionTransition[]> {
    return this.call<PendingDivisionTransition[]>("bot_get_division_transitions");
  }

  async recordDivisionObservation(snapshot: ClubSnapshot): Promise<void> {
    await this.call("bot_record_division_observation", { snapshot });
  }

  async expireDivisionTransitions(now: string, disabledDirections: Array<"promotion" | "relegation"> = []): Promise<DivisionFinalization[]> {
    return this.call<DivisionFinalization[]>("bot_expire_division_transitions", { now, disabled_directions: disabledDirections });
  }

  async getDivisionDiagnostics(): Promise<DivisionDiagnostics> {
    return this.call<DivisionDiagnostics>("bot_division_diagnostics");
  }

  async getDivisionObservations(startAt: string, endAt: string): Promise<DivisionObservation[]> {
    return this.call<DivisionObservation[]>("bot_get_division_observations", { start_at: startAt, end_at: endAt });
  }

  async getRecords(): Promise<RecordRow[]> {
    return this.call<RecordRow[]>("bot_get_record_rows");
  }

  async upsertRecord(input: RecordUpdate) {
    const data = await this.call<Json>("bot_upsert_record", {
      scope: input.scope,
      player_id: input.playerId,
      key: input.key,
      value: input.value,
      match_id: input.matchId,
      achieved_at: input.achievedAt
    });
    return Boolean(data.updated);
  }

  async getCareerStats() {
    return this.call<CareerStatsRow[]>("bot_get_career_stats");
  }

  async getEaMemberState() {
    return this.call<EaMemberState>("bot_get_ea_member_state");
  }

  async processEaMemberPoll(input: EaMemberPollInput) {
    return this.call<{ saved: boolean; stale: boolean; events: number; queued: number }>("bot_process_ea_member_poll", {
      expected_revision: input.expectedRevision,
      at: input.at,
      member_stats: input.memberStats ?? null,
      career_stats: input.careerStats ?? null,
      errors: input.errors,
      identities: input.identities,
      events: input.events,
      ttl_minutes: input.ttlMinutes
    });
  }

  async getPlayerDebutEvidence(playerId: string, matchId: string, gamertag: string, characterName: string) {
    return this.call<PlayerDebutEvidence>("bot_get_player_debut_evidence", { player_id: playerId, match_id: matchId, gamertag, character_name: characterName });
  }

  async getSyncState() {
    return this.call<SyncState>("bot_get_sync_state");
  }

  async saveSyncState(state: SyncState) {
    return (await this.call<{ saved: boolean }>("bot_save_sync_state", { state })).saved;
  }

  async getMatchesBetween(start: string, end: string) {
    return (await this.call<Json[]>("bot_get_matches_between", { start, end })).map(deserializeMatch);
  }

  async getMatchesInInterval(startInclusive: string, endExclusive: string, offset: number, limit: number) {
    const data = await this.call<{ matches: Json[]; hasMore: boolean }>("bot_get_matches_interval", {
      start: startInclusive, end: endExclusive, offset, limit
    });
    if (!Array.isArray(data.matches) || typeof data.hasMore !== "boolean") {
      throw new RepositoryError("Match interval query returned an invalid response.", "bot_get_matches_interval");
    }
    return { matches: data.matches.map(deserializeMatch), hasMore: data.hasMore };
  }

  async hasUnverifiedCompetitiveMatchesObservedSince(start: string, policy?: MatchTimestampPolicy): Promise<boolean> {
    const data = await this.call<{ ambiguous: boolean }>("bot_has_unverified_matches_since", {
      start, ea_semantics: policy?.eaSemantics ?? "unverified", legacy_source: policy?.legacySource ?? "unknown"
    });
    if (typeof data.ambiguous !== "boolean") {
      throw new RepositoryError("Match observation query returned an invalid response.", "bot_has_unverified_matches_since");
    }
    return data.ambiguous;
  }

  async getStatus(options?: { dayStart: string; maxPerDay: number; resultReserve: number; now: string; maxAgeMinutes: number; publishingEnabled?: boolean }) {
    return this.call<Json>("bot_status", options ? {
      day_start: options.dayStart, max_per_day: options.maxPerDay, result_reserve: options.resultReserve,
      now: options.now, max_age_minutes: options.maxAgeMinutes, publishing_enabled: options.publishingEnabled
    } : {});
  }

  async acquireWorkerLockOrThrow(name: string, holder: string, ttlSeconds: number) {
    if (!(await this.acquireLock(name, holder, ttlSeconds))) {
      throw new RepositoryError("Another worker holds the lock; refusing to start a second worker.", "bot_acquire_lock");
    }
  }
}

function serializeMatch(match: Match): Json {
  // Undefined statistics are dropped by JSON serialisation, so they reach the database as NULL, never 0.
  const raw = match.raw && typeof match.raw === "object" && !Array.isArray(match.raw)
    ? Object.fromEntries(Object.entries(match.raw)) : {};
  const timestamp = match.matchSource === "ea" && (typeof raw.timestamp === "string" || typeof raw.timestamp === "number")
    ? raw.timestamp : undefined;
  return { ...match, raw: {
    completedAtVerified: match.completedAtVerified === true,
    ...(match.matchSource ? { matchSource: match.matchSource } : {}),
    ...(timestamp !== undefined ? { eaTimestamp: timestamp } : {})
  } };
}

function deserializeMatch(row: Json): Match {
  const match = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "status")) as unknown as Match;
  return { ...match, playerStats: match.playerStats ?? [], raw: null };
}
