import { randomUUID } from "node:crypto";
import type { BotRepository, GraphicDecision, QueueItem } from "../database/repository.js";
import type { TwitterPublisher } from "../twitter/publisher.js";
import { publicCopyProblem, publicPlayerNames } from "../services/ea-members.js";
import {
  aggregatePlayerStandouts,
  aggregateOverallPlayerPerformance,
  formatPlayerStandouts,
  validateStandoutLeader,
  type PlayerStandoutLeader,
  type StandoutCategory
} from "../services/player-standouts.js";
import { buildGenerationContext } from "../generation/context.js";
import { TemplateGenerator } from "../generation/template.generator.js";
import { formatRecapDateRange } from "../services/recap-dates.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "../services/match-timestamp-policy.js";
import { hasIndependentWeeklyCoverage, isHistoricalCoverageCandidate } from "../services/reconciliation.js";
import type { GraphicAttachmentProvider, GraphicLogger, GraphicPreparation } from "../graphics/attachment.service.js";
import type { DetectedEvent, Match } from "../types/index.js";

export interface QueueWorkerOptions {
  maxPerDay: number;
  resultReserve?: number;
  minSeconds: number;
  timezone?: string;
  maxRetries?: number;
  leaseSeconds?: number;
  workerId?: string;
  clubName?: string;
  timestampPolicy?: MatchTimestampPolicy;
  weeklyMinRatedAppearances?: number;
  weeklyReconciliationIntervalHours?: number;
  characterNameOverrides?: Record<string, string>;
  /** Attaches generated match graphics to supported announcements; absent means text-only publishing. */
  graphics?: GraphicAttachmentProvider;
  /** When a graphic cannot be attached, publish the original text instead of holding the announcement. */
  graphicsFallbackToText?: boolean;
  logger?: GraphicLogger;
  onOperationalEvent?: (event: "graphics_failure" | "graphics_success" | "publication_uncertain" | "x_auth_required", details?: string) => Promise<void> | void;
}

/** UTC instant of local midnight for `now` in the given IANA timezone. */
export function startOfDayInTimezone(now: Date, timezone: string): Date {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const localTime = (date: Date) => {
    const parts = formatter.formatToParts(date);
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  };
  const parts = formatter.formatToParts(now);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const midnight = Date.UTC(get("year"), get("month") - 1, get("day"));
  let candidate = midnight - (localTime(now) - Math.floor(now.getTime() / 1000) * 1000);
  for (let i = 0; i < 4; i++) {
    const adjustment = midnight - localTime(new Date(candidate));
    if (adjustment === 0) break;
    candidate += adjustment;
  }
  return new Date(candidate);
}

const AUTH_PAUSE_MS = 30 * 60_000;
const STANDOUT_CATEGORIES = new Set<StandoutCategory>([
  "goals", "assists", "rating", "passes", "passingAccuracy", "interceptions", "saves", "tackles", "cleanSheets", "playerOfTheMatch"
]);

function parseStandoutLeaders(value: unknown): PlayerStandoutLeader[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const leaders: PlayerStandoutLeader[] = [];
  for (const valueEntry of value) {
    if (!valueEntry || typeof valueEntry !== "object" || Array.isArray(valueEntry)) return undefined;
    const entry = valueEntry as Record<string, unknown>;
    if (typeof entry.category !== "string" || !STANDOUT_CATEGORIES.has(entry.category as StandoutCategory)
      || !Array.isArray(entry.playerIds) || !entry.playerIds.every(id => typeof id === "string")
      || !Array.isArray(entry.names) || !entry.names.every(name => typeof name === "string" && name.length > 0)
      || entry.playerIds.length === 0 || entry.playerIds.length !== entry.names.length
      || typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value <= 0) return undefined;
    leaders.push({
      category: entry.category as StandoutCategory,
      playerIds: entry.playerIds,
      names: entry.names,
      value: entry.value
    });
  }
  return leaders;
}

function sameStandoutLeaders(left: PlayerStandoutLeader[], right: PlayerStandoutLeader[]): boolean {
  return left.length === right.length && left.every((leader, index) => {
    const expected = right[index];
    return expected !== undefined && leader.category === expected.category && leader.value === expected.value
      && leader.playerIds.length === expected.playerIds.length && leader.playerIds.every((id, i) => id === expected.playerIds[i])
      && leader.names.length === expected.names.length && leader.names.every((name, i) => name === expected.names[i]);
  });
}

export class QueueWorker {
  readonly workerId: string;
  private pausedUntil = 0;

  get authPausedUntil(): Date | undefined {
    return this.pausedUntil > this.clock().getTime() ? new Date(this.pausedUntil) : undefined;
  }

  constructor(
    private readonly repository: BotRepository,
    private readonly publisher: TwitterPublisher,
    private readonly options: QueueWorkerOptions,
    private readonly clock: () => Date = () => new Date()
  ) {
    this.workerId = options.workerId ?? `worker-${randomUUID()}`;
  }

  private observe(event: "graphics_failure" | "graphics_success" | "publication_uncertain" | "x_auth_required", details?: string): void {
    try {
      void Promise.resolve(this.options.onOperationalEvent?.(event, details)).catch(() => undefined);
    } catch {
      // Incident reporting is best-effort and must not affect publication.
    }
  }

  async processOne(): Promise<QueueItem | null> {
    // Dry-run and disabled modes leave queued tweets untouched instead of consuming them.
    if (!this.publisher.canPublish) return null;
    const now = this.clock();
    // After a permanent authentication/permission failure publishing pauses instead of failing every queued tweet.
    if (now.getTime() < this.pausedUntil) return null;
    const claim = await this.repository.claimTweet({
      workerId: this.workerId,
      dayStart: startOfDayInTimezone(now, this.options.timezone ?? "UTC").toISOString(),
      maxPerDay: this.options.maxPerDay,
      resultReserve: this.options.resultReserve ?? 0,
      minSeconds: this.options.minSeconds,
      leaseSeconds: this.options.leaseSeconds ?? 300
    });
    const item = claim.item;
    if (!item) return null;

    const queued = await this.repository.getQueuedEvent(item.id, this.workerId);
    if (!queued) throw new Error("Claimed queue item or its event is unavailable for publication validation.");
    const members = await this.repository.getEaMemberState();
    const names = publicPlayerNames(members, this.options.characterNameOverrides ?? {});
    const event = queued.event;
    const claims = Array.isArray(event.data.claims) ? event.data.claims : [];
    const unsafeMilestone = claims.some(claim => !claim || typeof claim !== "object"
      || (claim.kind === "player_milestone" && claim.scope !== "ea_reported"));
    const playerId = typeof event.data.playerId === "string" ? event.data.playerId : undefined;
    const name = playerId ? names.get(playerId) : undefined;
    const standoutProblem = event.type === "SESSION_STANDOUTS" || event.type === "WEEKLY_STANDOUTS"
      ? await this.validateStandouts(event, item.text, names)
      : undefined;
    const recapProblem = event.type === "WEEKLY_RECAP" ? await this.validateWeeklyRecap(event, item.text) : undefined;
    let approvalProblem: string | undefined;
    if ((event.type === "WEEKLY_RECAP" || event.type === "WEEKLY_STANDOUTS") && event.data.coverageIncomplete === true) {
      if (!item.text.includes("Based on recorded matches.")) {
        approvalProblem = "Historical report copy requires a new preview and approval.";
      } else if (typeof event.data.weekKey !== "string" || !this.repository.validateWeeklyApprovalPublication
        || !this.options.weeklyReconciliationIntervalHours || !this.options.timestampPolicy
        || (event.type === "WEEKLY_RECAP" && event.data.graphicRequired !== true)) {
        approvalProblem = "Historical approval evidence is unavailable.";
      } else {
        const approval = await this.repository.validateWeeklyApprovalPublication(
          this.workerId, event.data.weekKey, event.id, this.options.weeklyReconciliationIntervalHours, this.options.timestampPolicy);
        if (!approval.valid) approvalProblem = approval.reason ?? "Historical approval requires review.";
      }
    }
    if ((event.type === "WEEKLY_RECAP" || event.type === "WEEKLY_STANDOUTS") && event.data.verifiedCoverageRequired === true) {
      const { intervalStartAt, intervalEndAt } = event.data;
      const hours = this.options.weeklyReconciliationIntervalHours;
      const sync = await this.repository.getSyncState();
      const full = sync.lastFullAt ? Date.parse(sync.lastFullAt) : NaN;
      const lastMatch = sync.lastMatchAt ? Date.parse(sync.lastMatchAt) : NaN;
      if (typeof intervalStartAt !== "string" || typeof intervalEndAt !== "string"
        || !hours || !Number.isFinite(hours) || hours <= 0 || !this.options.timestampPolicy
        || !Number.isFinite(full) || full > now.getTime() || now.getTime() - full > hours * 3_600_000
        || !Number.isFinite(lastMatch) || lastMatch > now.getTime() || sync.lastMatchAt !== sync.lastClubAt
        || lastMatch < Date.parse(intervalEndAt)
        || sync.consecutiveFailures > 0 || sync.matchError || sync.clubError || sync.pollError || sync.memberUnavailable
        || sync.warnings?.length || sync.clubWarnings?.length
        || (sync.candidate && !isHistoricalCoverageCandidate(sync, intervalStartAt))
        || !hasIndependentWeeklyCoverage(sync, intervalStartAt, intervalEndAt, this.options.timestampPolicy, now)) {
        approvalProblem = "Independent weekly coverage or current synchronization requires review.";
      }
    }
    const problem = queued.publicCopyVersion !== 2 ? "public copy version requires review"
      : unsafeMilestone || (event.type === "PLAYER_MILESTONE"
        && !claims.some(claim => claim && typeof claim === "object" && claim.kind === "player_milestone" && claim.scope === "ea_reported"))
        ? "local or unverified player milestone requires review"
        : approvalProblem
          ? approvalProblem
        : standoutProblem
          ? standoutProblem
        : recapProblem
          ? recapProblem
        : playerId && (!name || event.data.username !== name || !item.text.toLowerCase().includes(name.toLowerCase()))
          ? "player identity or character name requires review"
          : publicCopyProblem(item.text, members, names);
    if (problem) {
      if (!(await this.repository.failTweet(item.id, this.workerId, { status: "requires_review", attempts: item.attempts, error: problem }))) {
        throw new Error("Could not hold the claimed queue item for review.");
      }
      return { ...item, status: "requires_review", lastError: problem };
    }

    // Rendering and uploading happen before the publish intent is recorded: they create no post, so a crash
    // here only leaves an unused media identifier and the item is safely claimed again.
    let mediaIds: string[] | undefined;
    let decision: GraphicDecision = { outcome: "not_applicable", reason: "graphics_disabled" };
    if (this.options.graphics) {
      let prepared: GraphicPreparation;
      try {
        prepared = await this.options.graphics.prepare({ queueId: item.id, event });
      } catch {
        this.options.logger?.warn({ queueId: item.id, eventId: event.id }, "Graphic preparation failed unexpectedly");
        prepared = { status: "failed", stage: "render", reason: "Graphic preparation failed unexpectedly.", permanent: false };
      }
      if (prepared.status === "ready") {
        this.observe("graphics_success");
        mediaIds = [prepared.mediaId];
        decision = { outcome: "ready" };
      } else if (prepared.status === "failed") {
        this.observe("graphics_failure", `${prepared.stage}:${prepared.kind ?? "unavailable"}`);
        if (event.data.graphicRequired !== true && (this.options.graphicsFallbackToText ?? true)) {
          decision = { outcome: "fallback", reason: `${prepared.stage}:${prepared.kind ?? "unavailable"}` };
          this.options.logger?.warn({ queueId: item.id, eventId: event.id, stage: prepared.stage, kind: prepared.kind, reason: decision.reason }, "Publishing text-only: graphic unavailable");
        } else {
          if (!(await this.repository.recordGraphicDecision(item.id, this.workerId,
            { outcome: "required", reason: `${prepared.stage}:${prepared.kind ?? "unavailable"}` }))) throw new Error("Could not record graphic decision.");
          return this.holdForGraphic(item, prepared);
        }
      } else {
        if (event.data.graphicRequired === true) {
          if (!(await this.repository.recordGraphicDecision(item.id, this.workerId,
            { outcome: "required", reason: prepared.reason }))) throw new Error("Could not record graphic decision.");
          return this.holdForGraphic(item, { status: "failed", stage: "render", reason: prepared.reason, permanent: false });
        }
        decision = { outcome: "not_applicable", reason: prepared.reason };
        this.options.logger?.info({ queueId: item.id, eventId: event.id, reason: prepared.reason }, "Graphic not applicable");
      }
    } else {
      if (event.data.graphicRequired === true) {
        if (!(await this.repository.recordGraphicDecision(item.id, this.workerId,
          { outcome: "required", reason: "graphics_disabled" }))) throw new Error("Could not record graphic decision.");
        return this.holdForGraphic(item, { status: "failed", stage: "render", reason: "graphics_disabled", permanent: false });
      }
      this.options.logger?.info({ queueId: item.id, eventId: event.id, reason: "graphics_disabled" }, "Graphic not applicable");
    }

    if (!(await this.repository.recordGraphicDecision(item.id, this.workerId, decision))) throw new Error("Could not record graphic decision.");
    // Recorded before the network call: if the process dies after this point the tweet is never resent blindly.
    if (!(await this.repository.markPublishStarted(item.id, this.workerId))) return null;

    const result = await this.publisher.publish(item.text, mediaIds ? { mediaIds } : undefined);
    if (result.paused) {
      if (!(await this.repository.failTweet(item.id, this.workerId, {
        status: "retrying", attempts: item.attempts, error: "Live publishing is paused."
      }))) throw new Error("Could not release the paused queue item.");
      return { ...item, status: "retrying", lastError: "Live publishing is paused." };
    }
    if (result.ok && result.tweetId) {
      this.options.graphics?.release(item.id);
      await this.persistPublished(item.id, result.tweetId);
      this.options.logger?.info({ queueId: item.id, eventId: event.id, tweetId: result.tweetId },
        mediaIds ? "Published announcement with graphic" : "Published text-only announcement");
      return { ...item, status: "published", xTweetId: result.tweetId };
    }
    // A definite rejection created no post; a retry uploads fresh media rather than trusting a rejected identifier.
    if (mediaIds && !result.ambiguous) this.options.graphics?.invalidate(item.id);

    const attempts = item.attempts + 1;
    const error = result.detail ?? `Publish failed${result.errorCode ? ` (HTTP ${result.errorCode})` : ""}`;
    if (result.permanent) {
      if (result.errorCode === 401) {
        this.observe("x_auth_required", "X rejected the access token after refresh. Reauthorize with `npm run bot:auth`.");
      }
      await this.repository.failTweet(item.id, this.workerId, { status: "failed", attempts, error: `auth_required: ${error}` });
      this.pausedUntil = this.clock().getTime() + AUTH_PAUSE_MS;
      return { ...item, status: "failed", attempts, lastError: `auth_required: ${error}` };
    }
    if (result.ambiguous) {
      this.observe("publication_uncertain", "The X API returned an ambiguous publish result. Verify the account timeline before retrying.");
      await this.repository.failTweet(item.id, this.workerId, { status: "requires_review", attempts, error });
      return { ...item, status: "requires_review", attempts, lastError: error };
    }
    if (attempts >= (this.options.maxRetries ?? 3)) {
      await this.repository.failTweet(item.id, this.workerId, { status: "failed", attempts, error });
      return { ...item, status: "failed", attempts, lastError: error };
    }
    const delaySeconds = result.retryAfterSeconds ?? Math.min(3600, 60 * (2 ** attempts));
    const nextAttemptAt = new Date(this.clock().getTime() + delaySeconds * 1000).toISOString();
    await this.repository.failTweet(item.id, this.workerId, { status: "retrying", attempts, nextAttemptAt, error });
    return { ...item, status: "retrying", attempts, nextAttemptAt, lastError: error };
  }

  private async validateStandouts(
    event: DetectedEvent,
    text: string,
    names: Map<string, string>
  ): Promise<string | undefined> {
    const leaders = parseStandoutLeaders(event.data.leaders);
    if (!leaders || leaders.length === 0 || leaders.some(leader => !validateStandoutLeader(leader, names))) {
      return "standout leaders or current verified player identities require review";
    }
    const rawIds = event.data.matchIds;
    if (!Array.isArray(rawIds) || !rawIds.every((id): id is string => typeof id === "string")) {
      return "standout match evidence is malformed";
    }
    const matchIds = rawIds;
    if (matchIds.length === 0 || new Set(matchIds).size !== matchIds.length) return "standout match evidence is malformed";
    const weekly = event.type === "WEEKLY_STANDOUTS";
    const startAt = weekly ? event.data.intervalStartAt : event.data.sessionStartAt;
    const endAt = weekly ? event.data.intervalEndAt : event.data.sessionEndAt;
    if (typeof startAt !== "string" || typeof endAt !== "string") return "standout evidence interval is missing";
    const end = Date.parse(endAt);
    const exclusiveEnd = weekly ? end : end + 1;
    if (!Number.isFinite(Date.parse(startAt)) || !Number.isFinite(exclusiveEnd) || exclusiveEnd <= Date.parse(startAt)) {
      return "standout evidence interval is invalid";
    }
    const policy = this.options.timestampPolicy ?? { eaSemantics: "unverified", legacySource: "unknown" };
    if (weekly && await this.repository.hasUnverifiedCompetitiveMatchesObservedSince(startAt, policy)) {
      return "weekly standout archive contains matches with ambiguous reporting-week membership";
    }
    const minimum = event.data.minimumRatedAppearances;
    if (typeof minimum !== "number" || !Number.isSafeInteger(minimum) || minimum < 1) {
      return "standout rating threshold is missing";
    }
    if (weekly && minimum !== (this.options.weeklyMinRatedAppearances ?? 5)) {
      return "weekly standout rating threshold has changed";
    }
    const matches: Match[] = [];
    let offset = 0;
    while (true) {
      const page = await this.repository.getMatchesInInterval(startAt, new Date(exclusiveEnd).toISOString(), offset, 500);
      matches.push(...page.matches);
      if (!page.hasMore) break;
      if (page.matches.length === 0) return "standout match evidence pagination is incomplete";
      offset += page.matches.length;
    }
    const includeFriendly = !weekly && event.data.postFriendlyMatches === true;
    if (!weekly && typeof event.data.postFriendlyMatches !== "boolean") {
      return "session standout friendly-match policy is missing";
    }
    const eligible = matches.filter(match => match.completed
      && (includeFriendly || match.competitionType !== "friendly"));
    if (eligible.length !== matchIds.length || eligible.some(match => !matchIds.includes(match.id))
      || matchIds.some(id => !eligible.some(match => match.id === id))) {
      return "standout claims do not match the complete archived match interval";
    }
    if (weekly && eligible.some(match => completionTimestampEvidence(match, policy) === "unverified")) {
      return "weekly standout completion timestamps are not verified";
    }
    const minimumPassAttempts = event.data.minimumPassAttempts ?? 20;
    if (typeof minimumPassAttempts !== "number" || !Number.isSafeInteger(minimumPassAttempts) || minimumPassAttempts < 0) {
      return "standout passing threshold is invalid";
    }
    const computed = aggregatePlayerStandouts(eligible, names, minimum, { minimumPassAttempts });
    if (event.data.performanceModel !== undefined && event.data.performanceModel !== "fr3sh-player-v2") {
      return "standout performance model requires review";
    }
    const ranking = event.data.performanceModel === "fr3sh-player-v2"
      ? aggregateOverallPlayerPerformance(eligible, names, minimum) : undefined;
    const dateLabel = formatRecapDateRange(startAt, new Date(weekly ? end - 1 : end).toISOString(),
      this.options.timezone ?? "America/Chicago");
    if (!sameStandoutLeaders(leaders, computed)
      || formatPlayerStandouts(computed, weekly ? "WEEKLY" : "SESSION", dateLabel, ranking,
        weekly && event.data.coverageIncomplete === true) !== text) {
      return "standout copy is not reproducible from archived match evidence";
    }
    return undefined;
  }

  private async validateWeeklyRecap(event: DetectedEvent, text: string): Promise<string | undefined> {
    const start = event.data.intervalStartAt;
    const end = event.data.intervalEndAt;
    const rawIds = event.data.matchIds;
    if (typeof start !== "string" || typeof end !== "string" || !Array.isArray(rawIds)
      || !rawIds.every((id): id is string => typeof id === "string")) {
      return "weekly recap evidence is malformed";
    }
    const startAt = Date.parse(start);
    const endAt = Date.parse(end);
    if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || startAt >= endAt
      || rawIds.length === 0 || new Set(rawIds).size !== rawIds.length) {
      return "weekly recap interval or match evidence is invalid";
    }
    const policy = this.options.timestampPolicy ?? { eaSemantics: "unverified", legacySource: "unknown" };
    if (await this.repository.hasUnverifiedCompetitiveMatchesObservedSince(start, policy)) {
      return "weekly recap archive contains matches with ambiguous reporting-week membership";
    }
    const matches: Match[] = [];
    let offset = 0;
    while (true) {
      const page = await this.repository.getMatchesInInterval(start, end, offset, 500);
      matches.push(...page.matches);
      if (!page.hasMore) break;
      if (page.matches.length === 0) return "weekly recap archive pagination is incomplete";
      offset += page.matches.length;
    }
    if (matches.some(match => !match.completed && match.competitionType !== "friendly")) {
      return "weekly recap archive contains an incomplete competitive match";
    }
    const eligible = matches.filter(match => match.completed && match.competitionType !== "friendly");
    const eligibleIds = new Set(eligible.map(match => match.id));
    if (eligible.length !== rawIds.length || rawIds.some(id => !eligibleIds.has(id))) {
      return "weekly recap does not match the complete competitive archive interval";
    }
    if (eligible.some(match => completionTimestampEvidence(match, policy) === "unverified")) {
      return "weekly recap completion timestamps are not verified";
    }
    const pending = await this.repository.listPendingMatches();
    if (pending.some(match => {
      const at = Date.parse(match.completedAt);
      return Number.isFinite(at) && at >= startAt && at < endAt;
    })) {
      return "weekly recap archive contains a match still pending processing";
    }
    const context = buildGenerationContext({
      event,
      clubName: this.options.clubName ?? "Fr3sh FC",
      matches: eligible,
      timestampPolicy: policy
    });
    if (!context.facts.verified) return context.facts.unverifiedReason ?? "weekly recap facts are unverified";
    const dateLabel = formatRecapDateRange(start, new Date(endAt - 1).toISOString(), this.options.timezone ?? "America/Chicago");
    if (event.data.recapDateLabel !== dateLabel
      || text !== new TemplateGenerator().generateWithClaims(event)) return "weekly recap copy or dates are not reproducible";
    return undefined;
  }

  /** The graphic is required (text fallback disabled): nothing is published, the item is retried or failed. */
  private async holdForGraphic(item: QueueItem, prepared: Extract<GraphicPreparation, { status: "failed" }>): Promise<QueueItem> {
    const attempts = item.attempts + 1;
    const error = `graphic_required: ${prepared.reason}`;
    if (attempts >= (this.options.maxRetries ?? 3)) {
      if (!(await this.repository.failTweet(item.id, this.workerId, { status: "failed", attempts, error }))) {
        throw new Error("Could not hold the claimed queue item after graphic failure.");
      }
      return { ...item, status: "failed", attempts, lastError: error };
    }
    const delaySeconds = prepared.retryAfterSeconds ?? (prepared.permanent ? AUTH_PAUSE_MS / 1000 : Math.min(3600, 60 * (2 ** attempts)));
    const nextAttemptAt = new Date(this.clock().getTime() + delaySeconds * 1000).toISOString();
    if (!(await this.repository.failTweet(item.id, this.workerId, { status: "retrying", attempts, nextAttemptAt, error }))) {
      throw new Error("Could not retry the claimed queue item after graphic failure.");
    }
    return { ...item, status: "retrying", attempts, nextAttemptAt, lastError: error };
  }

  private async persistPublished(queueId: string, tweetId: string) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (await this.repository.completeTweet(queueId, this.workerId, tweetId)) return;
        lastError = new Error("Queue item no longer owned by this worker");
        break;
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    // The tweet exists on X. The item stays 'processing' with publish intent set, so recovery marks it
    // requires_review and it is never republished.
    throw new Error(`Tweet ${tweetId} was published but could not be recorded: ${lastError instanceof Error ? lastError.message : "unknown error"}`);
  }
}
