import type { ClubSnapshot, DetectedEvent, EaMemberStats, GamingSession, Match } from "../types/index.js";
import type { MatchTimestampPolicy } from "../services/match-timestamp-policy.js";
import type { ApiMetricBucket, NotificationOutboxItem, OperationalIncident, WorkerHealthRecord } from "../observability/types.js";
import type { ApiMetricUpdate } from "../observability/metrics.js";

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

export interface GraphicDecision {
  outcome: "ready" | "not_applicable" | "fallback" | "required";
  reason?: string;
}

export interface QueuedEvent {
  event: DetectedEvent;
  publicCopyVersion: number;
}

export interface PersistedState {
  activationAt: string;
  mode: PollMode;
  lastDetectedMatchAt?: string;
  pollBoostAt?: string;
  lastProcessedMatchId?: string;
  lastProcessedMatchAt?: string;
  baselineEstablishedAt?: string;
  baselineMatchCount?: number;
  backoffUntil?: string;
  consecutiveFailures: number;
  session?: GamingSession;
}

export interface GamingSessionCommand {
  id: string;
  commandType: "start_session" | "end_session_recap" | "return_to_automatic";
  idempotencyKey: string;
  status: string;
  sessionId?: string;
  wasManual?: boolean;
  sessionBoundaryAt?: string;
  requestedAt: string;
  detail?: string;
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
  expiresAt?: string;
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
  divisionPending?: PendingDivisionTransition[];
  divisionResolutions?: DivisionTransitionResolution[];
}

export interface PendingDivisionTransition {
  eventId: string;
  clubId: string;
  direction: "promotion" | "relegation";
  previousDivision: number;
  previousObservedAt: string;
  previousSnapshotId: string;
  source: string;
  promotionsBefore: number;
  promotionsAfter: number;
  relegationsBefore: number;
  relegationsAfter: number;
  detectedAt: string;
  deadlineAt: string;
  coverageGap: boolean;
  seasonBoundary: boolean;
  seasonCalendarConfigured: boolean;
  seasonCalendar: string;
  event: EventWithText;
  state: "pending" | "verified" | "expired" | "ambiguous";
  resolvedAt?: string;
  reason?: string;
}

export interface DivisionTransitionResolution {
  eventId: string;
  state: "verified" | "ambiguous";
  at: string;
  reason?: string;
  event: EventWithText;
}

export interface DivisionFinalization {
  eventId: string;
  state: "expired" | "ambiguous";
  reason: "verification_timeout" | "graphics_disabled";
}

export interface DivisionDiagnostics {
  current: { at: string; snapshot: Pick<ClubSnapshot, "division" | "divisionSource" | "divisionObservation"> } | null;
  lastValid: { at: string; snapshot: Pick<ClubSnapshot, "division" | "divisionSource"> } | null;
  graphics: {
    publishedWithGraphic: number;
    publishedFallback: number;
    publishedTextOnly: number;
    unrecordedPublished: number;
    recentFallbackReasons: Array<string | null>;
  };
}

export interface DivisionObservation {
  observedAt: string;
  source: string;
  rawDivision?: unknown;
  valid: boolean;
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
  resultReserve?: number;
}

export type ClaimBlock = "publishing_in_progress" | "daily_limit" | "min_spacing" | "result_reserve";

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

export interface EaPlayerIdentity {
  playerId: string;
  gamertag: string;
  characterName?: string;
  active: boolean;
  trusted: Partial<EaMemberStats>;
  milestoneBasis: Partial<Record<"appearances" | "goals" | "assists", number>>;
  watchTargets: Partial<Record<"appearances" | "goals" | "assists", number>>;
}

export interface EaMemberState {
  revision: string | null;
  lastPollAt?: string;
  candidates: Array<{ playerId: string; gamertag: string }>;
  identities: EaPlayerIdentity[];
}

export interface EaMemberPollInput {
  at: string;
  expectedRevision: string | null;
  memberStats?: EaMemberStats[];
  careerStats?: EaMemberStats[];
  errors: string[];
  identities: EaPlayerIdentity[];
  events: EventWithText[];
  ttlMinutes: number;
}

export interface PlayerDebutEvidence {
  baselineAt?: string;
  firstSeenAt?: string;
  latestAt?: string;
  highestAppearances?: number;
  newMember: boolean;
  nameCollision: boolean;
  present: boolean;
  returned: boolean;
  matchVerified: boolean;
  performanceQueued: boolean;
  previouslyPlayed: boolean;
}

export interface CoverageGap {
  id: string;
  startAt: string;
  endAt: string;
  status: "pending" | "confirmed";
  missingMatches?: number;
  evidence?: "window" | "counter";
}

export interface SyncDiscrepancy {
  subject: string;
  metric: string;
  eaDelta: number;
  archivedDelta: number;
  scope: "club" | "player";
}

export interface SyncState {
  revision: number;
  lastMatchAt?: string;
  lastClubAt?: string;
  lastMemberAt?: string;
  lastFullAt?: string;
  consecutiveFailures: number;
  clubAnchor?: { at: string; snapshot: ClubSnapshot; settled?: boolean };
  memberAnchor?: { at: string; identities: EaPlayerIdentity[] };
  candidate?: { startAt: string; firstSeenAt: string; signature: string; deficit: number };
  verifiedCoverage?: { startAt: string; endAt: string; timestampPolicy: MatchTimestampPolicy };
  discrepancies: SyncDiscrepancy[];
  gaps: CoverageGap[];
  clubGames?: number;
  latestClub?: ClubSnapshot;
  warnings?: string[];
  clubWarnings?: string[];
  memberUnavailable?: boolean;
  matchError?: string;
  clubError?: string;
  pollError?: string;
}

export interface WeeklyReportRun {
  weekKey: string;
  intervalStartAt: string;
  intervalEndAt: string;
  scheduledAt: string;
  status: "withheld" | "queued" | "skipped";
  reason?: string;
  matchCount: number;
  matchIds: string[];
  lastCheckedAt: string;
}

export interface WeeklyApprovalReview {
  weekKey: string;
  graphicDigest: string;
  timestampPolicy: MatchTimestampPolicy;
  intervalStartAt: string;
  intervalEndAt: string;
  gaps: CoverageGap[];
  discrepancies: SyncDiscrepancy[];
  matches: Array<{
    id: string;
    completedAt: string;
    opponentName: string;
    clubScore: number;
    opponentScore: number;
    result: Match["result"];
  }>;
  matchIds: string[];
  teamStats: unknown;
  ranking: unknown;
  standings: unknown;
  teamPost: string;
  standoutPost: string;
  generatedEvents: Array<{ event: EventWithText; text: string }>;
}

export interface WeeklyApprovalCommand {
  id: string;
  weekKey: string;
  status: "pending" | "processing";
  previewId: string;
  evidence: string;
  review: WeeklyApprovalReview;
}

export interface BotRepository {
  readonly kind: "memory" | "supabase";
  getRuntimeConfiguration?(): Promise<{ revision:number; overrides:Record<string,unknown> }>;
  acknowledgeRuntimeConfiguration?(input:{revision:number;workerId:string;status:"applied"|"rejected"|"restart_required"|"worker_unavailable";detail?:string}): Promise<void>;
  getGamingSessionCommands?(): Promise<GamingSessionCommand[]>;
  acknowledgeGamingSessionCommand?(input:{
    commandId:string;workerId:string;status:"processing"|"applied"|"failed"|"rejected";
    commandType:"start_session"|"end_session_recap"|"return_to_automatic";
    sessionId?:string;wasManual?:boolean;sessionBoundaryAt?:string;manualStartedAt?:string;detail?:string
  }): Promise<boolean>;
  getGamingSession?(sessionId: string): Promise<GamingSession | undefined>;
  getWeeklyPreviewRequests?(workerId: string): Promise<Array<{ id: string; weekKey: string }>>;
  getWeeklyApprovalEvidence?(workerId: string, weekKey: string, policy: MatchTimestampPolicy): Promise<string>;
  finishWeeklyPreview?(input: {
    workerId: string; previewId: string; status: "ready" | "rejected";
    evidence?: string; review?: WeeklyApprovalReview; graphic?: string; detail?: string;
  }): Promise<void>;
  getWeeklyApprovalCommands?(workerId: string): Promise<WeeklyApprovalCommand[]>;
  acknowledgeWeeklyApproval?(input: {
    workerId: string; commandId: string; status: "processing" | "failed" | "rejected"; detail?: string;
  }): Promise<void>;
  enqueueApprovedWeeklyReport?(input: {
    workerId: string; commandId: string; evidence: string; review: WeeklyApprovalReview;
    events: Array<{ event: EventWithText; text: string }>; report: WeeklyReportRun; ttlMinutes: number;
  }): Promise<void>;
  validateWeeklyApprovalPublication?(workerId: string, weekKey: string, eventId: string,
    reconciliationHours: number, policy: MatchTimestampPolicy):
    Promise<{ valid: boolean; reason?: string }>;
  saveManualSession?(session: GamingSession, workerId: string): Promise<void>;
  closeGamingSession?(sessionId: string, workerId: string, endedAt: string): Promise<GamingSession>;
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
  listUnreportedMatches(since: string, through: string): Promise<Match[]>;
  getMatches(limit?: number): Promise<Match[]>;
  /** Atomically stores events + queue items + session + state and marks the match processed. */
  completeMatch(input: CompleteMatchInput): Promise<{ already: boolean; events: number; queued: number }>;
  saveSession(session: GamingSession): Promise<void>;
  enqueueEvent(event: EventWithText, text: string, options?: { sessionId?: string; ttlMinutes?: number }): Promise<boolean>;
  enqueueEventPair(
    events: Array<{ event: EventWithText; text: string }>,
    options?: { sessionId?: string; ttlMinutes?: number; weeklyReport?: WeeklyReportRun }
  ): Promise<number>;
  getWeeklyReport(weekKey: string): Promise<WeeklyReportRun | null>;
  getNextWithheldWeeklyReport(now: string): Promise<WeeklyReportRun | null>;
  saveWeeklyReport(report: WeeklyReportRun): Promise<void>;
  hasEvent(eventId: string): Promise<boolean>;
  recentTweets(limit?: number): Promise<string[]>;
  claimTweet(options: ClaimOptions): Promise<ClaimResult>;
  getQueuedEvent(queueId: string, workerId: string): Promise<QueuedEvent | null>;
  markPublishStarted(queueId: string, workerId: string): Promise<boolean>;
  recordGraphicDecision(queueId: string, workerId: string, decision: GraphicDecision): Promise<boolean>;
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
  recordDivisionObservation(snapshot: ClubSnapshot): Promise<void>;
  getDivisionTransitions(): Promise<PendingDivisionTransition[]>;
  expireDivisionTransitions(now: string, disabledDirections?: Array<"promotion" | "relegation">): Promise<DivisionFinalization[]>;
  getDivisionDiagnostics(): Promise<DivisionDiagnostics>;
  getDivisionObservations(startAt: string, endAt: string): Promise<DivisionObservation[]>;
  getRecords(): Promise<RecordRow[]>;
  upsertRecord(input: RecordUpdate): Promise<boolean>;
  getCareerStats(): Promise<CareerStatsRow[]>;
  getEaMemberState(): Promise<EaMemberState>;
  processEaMemberPoll(input: EaMemberPollInput): Promise<{ saved: boolean; stale: boolean; events: number; queued: number }>;
  getPlayerDebutEvidence(playerId: string, matchId: string, gamertag: string, characterName: string): Promise<PlayerDebutEvidence>;
  getSyncState(): Promise<SyncState>;
  saveSyncState(state: SyncState): Promise<boolean>;
  getMatchesBetween(start: string, end: string): Promise<Match[]>;
  getMatchesInInterval(startInclusive: string, endExclusive: string, offset: number, limit: number): Promise<{ matches: Match[]; hasMore: boolean }>;
  hasUnverifiedCompetitiveMatchesObservedSince(start: string, policy?: MatchTimestampPolicy): Promise<boolean>;
  getStatus(options?: { dayStart: string; maxPerDay: number; resultReserve: number; now: string; maxAgeMinutes: number; publishingEnabled?: boolean }): Promise<Record<string, unknown>>;
  saveWorkerHealth?(health: WorkerHealthRecord): Promise<void>;
  getWorkerHealth?(): Promise<WorkerHealthRecord[]>;
  recordApiMetric?(metric: ApiMetricUpdate & { at?: string }): Promise<void>;
  getApiMetrics?(startAt: string, endAt: string): Promise<ApiMetricBucket[]>;
  purgeApiMetrics?(before: string): Promise<number>;
  upsertIncident?(incident: Omit<OperationalIncident, "id" | "firstOccurrenceAt" | "latestOccurrenceAt" | "occurrenceCount"> & { at?: string }): Promise<OperationalIncident>;
  resolveIncident?(fingerprint: string, at?: string): Promise<number>;
  resolveIncidentWithRecovery?(fingerprint: string, incidentId: string, at: string, notification?: NotificationOutboxItem): Promise<number>;
  getIncidents?(includeResolved?: boolean): Promise<OperationalIncident[]>;
  getActiveIncident?(fingerprint: string): Promise<OperationalIncident | undefined>;
  enqueueNotification?(notification: NotificationOutboxItem): Promise<boolean>;
  claimNotification?(workerId: string, leaseSeconds: number, maxPerDay: number, cooldownMinutes: number): Promise<NotificationOutboxItem | null>;
  completeNotification?(id: string, providerMessageId?: string): Promise<boolean>;
  failNotification?(id: string, status: "retrying" | "failed" | "requires_review", nextAttemptAt: string | undefined, error: string): Promise<boolean>;
  getNotifications?(startAt?: string): Promise<NotificationOutboxItem[]>;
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
