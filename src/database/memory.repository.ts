import { randomUUID } from "node:crypto";
import type { ClubSnapshot, DetectedEvent, GamingSession, Match } from "../types/index.js";
import type {
  BaselineResult,
  BotRepository,
  CareerStatsRow,
  ClaimOptions,
  ClaimResult,
  CompleteMatchInput,
  EventWithText,
  FailTweetInput,
  PersistedState,
  ProcessSnapshotInput,
  QueueItem,
  RecordRow,
  RecordUpdate,
  RunRecord,
  StatePatch,
  StoredSnapshot
} from "./repository.js";
import { BaselineRequiredError } from "./repository.js";
import { recordKey } from "../events/records.js";

export type { QueueItem } from "./repository.js";

type StoredMatch = { match: Match; status: "pending" | "processed" | "baseline" };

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
  readonly records = new Map<string, { value: number; matchId?: string }>();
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
      this.stored.set(match.id, { match: structuredClone(match), status: "baseline" });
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
      this.stored.set(match.id, { match: structuredClone(match), status });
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
    const saved = { ...structuredClone(session), recapQueued: session.recapQueued || Boolean(existing?.recapQueued) };
    this.sessions.set(session.id, saved);
    if (this.state) this.state = { ...this.state, session: saved };
  }

  /** Records the event; suppressed events keep their reason and never reach the queue. */
  private storeEvent(event: EventWithText, ttlMinutes?: number): { stored: boolean; queued: boolean } {
    if (this.events.has(event.id)) return { stored: false, queued: false };
    const { text, ...rest } = event;
    this.events.set(event.id, rest);
    const queued = !event.suppressedReason && Boolean(text) && this.pushQueueItem(event.id, text!, event.priority, ttlMinutes, event.dependsOnEventId);
    return { stored: true, queued };
  }

  private pushQueueItem(eventId: string, text: string, priority: number, ttlMinutes = 360, dependsOnEventId?: string) {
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
      expiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString()
    });
    return true;
  }

  async enqueueEvent(event: DetectedEvent, text: string, options: { sessionId?: string; ttlMinutes?: number } = {}) {
    let queued = false;
    if (!this.events.has(event.id)) {
      this.events.set(event.id, event);
      queued = this.pushQueueItem(event.id, text, event.priority, options.ttlMinutes);
    }
    const session = options.sessionId ? this.sessions.get(options.sessionId) : undefined;
    if (session) {
      session.recapQueued = true;
      if (this.state?.session?.id === session.id) this.state = { ...this.state, session: { ...session } };
    }
    return queued;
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
      if ((item.status === "pending" || item.status === "retrying") && item.expiresAt && new Date(item.expiresAt).getTime() < nowMs) {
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
    if (this.published.filter(p => new Date(p.publishedAt).getTime() >= dayStart).length >= options.maxPerDay) return { blocked: "daily_limit", recovered };
    const last = this.published.reduce((max, p) => Math.max(max, new Date(p.publishedAt).getTime()), 0);
    if (options.minSeconds > 0 && last > nowMs - options.minSeconds * 1000) return { blocked: "min_spacing", recovered };

    // A dependent item waits only while its dependency can still publish; a failed, expired or missing dependency releases it.
    const waiting = new Set(this.queue.filter(i => ["pending", "retrying", "processing"].includes(i.status)).map(i => i.eventId));
    const item = this.queue
      .filter(i => (i.status === "pending" || i.status === "retrying") && new Date(i.nextAttemptAt).getTime() <= nowMs)
      .filter(i => !i.dependsOnEventId || !waiting.has(i.dependsOnEventId))
      .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))[0];
    if (!item) return { recovered };
    item.status = "processing";
    item.claimedBy = options.workerId;
    item.leaseExpiresAt = new Date(nowMs + options.leaseSeconds * 1000).toISOString();
    item.publishStartedAt = undefined;
    return { item: { ...item }, recovered };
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

  async saveSnapshot(snapshot: ClubSnapshot, at = this.now().toISOString()) {
    await this.processSnapshot({ snapshot, at, events: [] });
  }

  async getSnapshots(limit = 5): Promise<StoredSnapshot[]> {
    return this.snapshots.slice(-limit).reverse().map(s => structuredClone({ id: s.id, at: s.at, baseline: s.baseline, anomalies: s.anomalies, snapshot: s.snapshot }));
  }

  async processSnapshot(input: ProcessSnapshotInput) {
    const latestId = this.snapshots[this.snapshots.length - 1]?.id ?? null;
    if (input.expectedPreviousId !== undefined && input.expectedPreviousId !== latestId) return { saved: false, stale: true, events: 0, queued: 0 };
    let events = 0;
    let queued = 0;
    for (const event of input.events) {
      const stored = this.storeEvent(event, input.ttlMinutes);
      if (!stored.stored) continue;
      events++;
      if (stored.queued) queued++;
    }
    this.snapshots.push({
      id: String(this.snapshots.length + 1),
      snapshot: structuredClone(input.snapshot),
      at: input.at ?? this.now().toISOString(),
      baseline: latestId === null,
      anomalies: [...(input.anomalies ?? [])]
    });
    return { saved: true, stale: false, events, queued };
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

  async getStatus() {
    const count = (values: string[]) => values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
    return {
      queue: count(this.queue.map(i => i.status)),
      matches: count([...this.stored.values()].map(e => e.status)),
      events: this.events.size,
      suppressedEvents: [...this.events.values()].filter(e => (e as { suppressedReason?: string }).suppressedReason).length,
      published: this.published.length
    };
  }
}
