import type { ClubSnapshot, DetectedEvent, GamingSession, Match } from "../types/index.js";

export type PollMode = "INACTIVE" | "PEAK" | "ACTIVE";
export type QueueStatus = "pending" | "processing" | "published" | "retrying" | "failed" | "skipped" | "requires_review" | "expired";

export interface QueueItem {
  id: string;
  eventId: string;
  text: string;
  dependsOnEventId?: string;
  priority: number;
  status: QueueStatus;
  attempts: number;
  nextAttemptAt: string;
  createdAt: string;
  expiresAt?: string;
  claimedBy?: string;
  leaseExpiresAt?: string;
  publishStartedAt?: string;
  lastError?: string;
  xTweetId?: string;
}

export interface PersistedState {
  activationAt: string;
  mode: PollMode;
  lastDetectedMatchAt?: string;
  lastProcessedMatchId?: string;
  lastProcessedMatchAt?: string;
  baselineEstablishedAt?: string;
  baselineMatchCount?: number;
  backoffUntil?: string;
  consecutiveFailures: number;
  session?: GamingSession;
}

export interface StatePatch {
  mode?: PollMode;
  lastDetectedMatchAt?: string;
  /** null clears the backoff. */
  backoffUntil?: string | null;
  consecutiveFailures?: number;
}

export interface EventWithText extends DetectedEvent {
  text?: string;
  /** The event is recorded but not queued; the reason is stored with it. */
  suppressedReason?: string;
  /** Event whose queue item must be settled (not pending/retrying/processing) before this one is claimed. */
  dependsOnEventId?: string;
}

export interface RecordRow {
  scope: "club" | "player";
  playerId?: string;
  key: string;
  value: number;
  matchId?: string;
}

export interface RecordUpdate extends RecordRow {
  achievedAt?: string;
}

export interface StoredSnapshot {
  id: string;
  at: string;
  baseline: boolean;
  /** Fields whose value contradicted the verified history when this snapshot was taken. */
  anomalies: string[];
  snapshot: ClubSnapshot;
}

export interface ProcessSnapshotInput {
  snapshot: ClubSnapshot;
  at?: string;
  anomalies?: string[];
  events: EventWithText[];
  /** Id of the newest snapshot the evaluation was based on; a mismatch means another writer got there first. */
  expectedPreviousId?: string | null;
  ttlMinutes?: number;
}

export interface CompleteMatchInput {
  matchId: string;
  events: EventWithText[];
  /** Records raised by this match; stored in the same transaction as its events. */
  records?: RecordUpdate[];
  session?: GamingSession;
  lastDetectedMatchAt?: string;
  ttlMinutes?: number;
}

export interface ClaimOptions {
  workerId: string;
  dayStart: string;
  maxPerDay: number;
  minSeconds: number;
  leaseSeconds: number;
}

export type ClaimBlock = "publishing_in_progress" | "daily_limit" | "min_spacing";

export interface ClaimResult {
  item?: QueueItem;
  blocked?: ClaimBlock;
  recovered: number;
}

export interface FailTweetInput {
  status: "retrying" | "failed" | "requires_review";
  attempts: number;
  nextAttemptAt?: string;
  error: string;
}

export interface RunRecord {
  outcome: "success" | "error";
  retrieved?: number;
  newMatches?: number;
  events?: number;
  queued?: number;
  error?: string;
  backoffUntil?: string;
}

export interface CareerStatsRow {
  playerId: string;
  source: "ea_reported" | "bot_tracked";
  matchesPlayed: number;
  /** Undefined until at least one match reported the statistic; never zero-filled. */
  goals?: number;
  goalsKnownMatches: number;
  assists?: number;
  assistsKnownMatches: number;
  ratingSum?: number;
  ratingKnownMatches: number;
  /** Goalkeeper clean sheets only. */
  cleanSheets?: number;
  cleanSheetsKnownMatches?: number;
}

export interface BaselineResult {
  already: boolean;
  matchesStored: number;
  baselineEstablishedAt: string;
}

export interface BotRepository {
  readonly kind: "memory" | "supabase";
  /** Throws if the backing store is unreachable. */
  ping(): Promise<void>;
  ensureClub(): Promise<void>;
  getState(): Promise<PersistedState | null>;
  saveState(patch: StatePatch): Promise<void>;
  /** Stores matches as baseline only, creating no events, queue items, or announcements. */
  initializeBaseline(input: { matches: Match[]; snapshot?: ClubSnapshot; now?: string; force?: boolean }): Promise<BaselineResult>;
  /** Idempotent; returns the ids of matches that were newly stored. */
  ingestMatches(matches: Match[]): Promise<string[]>;
  listPendingMatches(): Promise<Match[]>;
  getMatches(limit?: number): Promise<Match[]>;
  /** Atomically stores events + queue items + session + state and marks the match processed. */
  completeMatch(input: CompleteMatchInput): Promise<{ already: boolean; events: number; queued: number }>;
  saveSession(session: GamingSession): Promise<void>;
  enqueueEvent(event: DetectedEvent, text: string, options?: { sessionId?: string; ttlMinutes?: number }): Promise<boolean>;
  recentTweets(limit?: number): Promise<string[]>;
  claimTweet(options: ClaimOptions): Promise<ClaimResult>;
  markPublishStarted(queueId: string, workerId: string): Promise<boolean>;
  completeTweet(queueId: string, workerId: string, tweetId: string): Promise<boolean>;
  failTweet(queueId: string, workerId: string, input: FailTweetInput): Promise<boolean>;
  acquireLock(name: string, holder: string, ttlSeconds: number): Promise<boolean>;
  releaseLock(name: string, holder: string): Promise<void>;
  recordRun(run: RunRecord): Promise<void>;
  saveSnapshot(snapshot: ClubSnapshot, at?: string): Promise<void>;
  /** Newest first. */
  getSnapshots(limit?: number): Promise<StoredSnapshot[]>;
  /**
   * Atomically stores a verified club snapshot together with the events (and queued tweets) derived from it.
   * Returns stale=true, writing nothing, when a newer snapshot already exists than the one evaluated.
   */
  processSnapshot(input: ProcessSnapshotInput): Promise<{ saved: boolean; stale: boolean; events: number; queued: number }>;
  getRecords(): Promise<RecordRow[]>;
  upsertRecord(input: RecordUpdate): Promise<boolean>;
  getCareerStats(): Promise<CareerStatsRow[]>;
  getStatus(): Promise<Record<string, unknown>>;
}

export class RepositoryError extends Error {
  constructor(message: string, readonly operation: string, readonly code?: string) {
    super(message);
    this.name = "RepositoryError";
  }
}

export class BaselineRequiredError extends Error {
  constructor() {
    super("BASELINE_REQUIRED: no historical baseline exists. Run `npm run bot:init-baseline -- --confirm` once before starting the worker.");
    this.name = "BaselineRequiredError";
  }
}
