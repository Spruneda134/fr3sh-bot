import type { ClubsProvider } from "../providers/provider.interface.js";
import type { BotRepository, CoverageGap, EaMemberState, EventWithText, PersistedState, StoredSnapshot, SyncState } from "../database/repository.js";
import { performanceConfigFromEnv } from "../config/performance.js";
import { applyAnnouncementPolicy } from "../events/announcement-policy.js";
import { attributeClubChanges, sessionEndingDivisionObservation, summarizeSession } from "../services/session-recap.js";
import { aggregateOverallPlayerPerformance, aggregatePlayerStandouts, formatPlayerStandouts } from "../services/player-standouts.js";
import { formatRecapDateRange } from "../services/recap-dates.js";
import { BaselineRequiredError } from "../database/repository.js";
import type { Env } from "../config/env.js";
import { achievementConfigFromEnv, type AchievementConfig } from "../config/achievements.js";
import { EventEngine } from "../events/event-engine.js";
import { evaluateSnapshot } from "../events/club-achievements.js";
import { clubMilestoneWatches } from "../events/milestone-watch.js";
import { evaluateRecords, recordKey, seedRecords, type RecordBook } from "../events/records.js";
import { AiGenerator, type ChatClient } from "../generation/ai.generator.js";
import { CURRENT_DIVISION_ENDPOINT, EaHttpError, type EaProvider } from "../providers/ea.provider.js";
import { buildGenerationContext, type ContextInput } from "../generation/context.js";
import { characterOverrides, evaluateMembers, publicCopyProblem, publicMatches, publicPlayerNames, safeRecentTweets } from "../services/ea-members.js";
import type { ClubSnapshot, DetectedEvent, GamingSession, Match } from "../types/index.js";
import { SessionsService } from "../services/sessions.service.js";
import { determineMode, getPollingInterval } from "../scheduler/adaptive-scheduler.js";
import { parseSeasonCalendar } from "../services/season-calendar.js";
import { comparableClubDeltas, comparablePlayerDeltas, historyAfterGaps, intersectsGap, possibleGap, reconcileClub, updateVerifiedCoverage } from "../services/reconciliation.js";
import { debutConfirmations, eligibleDebut, makeDebutEvent } from "../services/player-debut.js";
import { TemplateGenerator, validateTweet } from "../generation/template.generator.js";
import { disabledDivisionDirections, planDivisionTransitions } from "../services/division-transitions.js";
import { normalizeDivision } from "../divisions/divisions.js";
import type { PlayerMatchStats } from "../types/index.js";

export interface PollOutcome {
  retrieved: number;
  newMatches: number;
  events: number;
  queued: number;
  busy?: boolean;
  backoffUntil?: string;
  /** Set when the club snapshot step failed; match processing is unaffected. */
  snapshotError?: string;
  memberSyncFailed?: boolean;
  memberWarnings?: string[];
  publicWarnings?: string[];
}

/** Event types that are only announced when their claims verify against stored data. */
const VERIFIED_ONLY_TYPES = new Set([
  "CLUB_PROMOTION", "CLUB_RELEGATION", "CLUB_BEST_DIVISION", "CLUB_MILESTONE", "RECORD_BROKEN", "PLAYER_MILESTONE",
  "WINNING_STREAK", "LOSING_STREAK", "UNBEATEN_STREAK", "PLAYER_DEBUT"
]);

const TRACKED_SNAPSHOT_FIELDS = ["division", "divisionSource", "divisionCalendar", "promotions", "relegations", "highestDivision", "gamesPlayed", "leagueMatches", "playoffMatches", "wins", "draws", "losses", "goalsFor", "goalsAgainst", "cleanSheets"] as const;

const sameTracked = (a: ClubSnapshot, b: ClubSnapshot) => TRACKED_SNAPSHOT_FIELDS.every(field => a[field] === b[field]);

export interface PollJobOptions {
  /**
   * Isolated storage only: establish a baseline from the first retrieval instead of requiring an explicit
   * `init-baseline`. Production never sets this.
   */
  autoBaseline?: boolean;
  /** Tests only: an injected OpenAI-compatible client. */
  chatClient?: ChatClient;
  logger?: { info: (fields: Record<string, unknown>, message: string) => void; warn: (fields: Record<string, unknown>, message: string) => void };
  aiFetcher?: typeof fetch;
  onAiUsage?: (usage: { promptTokens?: number; completionTokens?: number }) => void;
}

const EMPTY: PollOutcome = { retrieved: 0, newMatches: 0, events: 0, queued: 0 };

export class PollMatchesJob {
  private running = false;
  private readonly idleWaiters: Array<() => void> = [];
  private pollBoostAt?: string;
  private startupReconciliation = true;
  private lastDetectedMatchAt?: string;
  private mode: PersistedState["mode"] = "INACTIVE";
  private divisionAttempted = false;
  private divisionValue?: number;
  private divisionObservation?: NonNullable<ClubSnapshot["divisionObservation"]>;

  constructor(
    private readonly provider: ClubsProvider,
    private readonly repository: BotRepository,
    private readonly env: Env,
    private readonly options: PollJobOptions = {}
  ) {}

  get currentMode() {
    return this.mode;
  }

  async waitForIdle(): Promise<void> {
    if (!this.running) return;
    await new Promise<void>(resolve => this.idleWaiters.push(resolve));
  }

  setPollingState(lastDetectedMatchAt?: string, pollBoostAt?: string, now = new Date()): void {
    this.pollBoostAt = pollBoostAt;
    this.lastDetectedMatchAt = lastDetectedMatchAt;
    this.mode = determineMode(now, this.pollingConfig(this.latestActivity()));
  }

  private latestActivity(): string | undefined {
    return [this.lastDetectedMatchAt, this.pollBoostAt]
      .filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!)))
      .sort().at(-1);
  }

  private release(): void {
    this.running = false;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  async run(now = new Date(), options: { preserveSessionId?: string } = {}): Promise<PollOutcome> {
    if (this.running) return { ...EMPTY, busy: true };
    this.running = true;
    this.divisionAttempted = false;
    this.divisionValue = undefined;
    this.divisionObservation = undefined;
    let state: PersistedState | null = null;
    let matchSynced = false;
    try {
      state = await this.repository.getState();
      if (!state) {
        if (!this.options.autoBaseline) throw new BaselineRequiredError();
        const initial = (await this.provider.getRecentMatches()).filter(m => m.completed);
        await this.repository.initializeBaseline({ matches: initial, now: now.toISOString() });
        await this.repository.recordRun({ outcome: "success", retrieved: initial.length, newMatches: 0, events: 0, queued: 0 });
        return { ...EMPTY, retrieved: initial.length };
      }
      const expiredTransitions = await this.repository.expireDivisionTransitions(now.toISOString(), disabledDivisionDirections(this.env));
      for (const transition of expiredTransitions) this.options.logger?.info({ ...transition },
        transition.state === "expired" ? "Division transition verification timed out" : "Division transition withheld");
      this.lastDetectedMatchAt = state.lastDetectedMatchAt;
      this.pollBoostAt = state.pollBoostAt;
      this.mode = determineMode(now, this.pollingConfig(this.latestActivity()));
      if (state.backoffUntil && new Date(state.backoffUntil).getTime() > now.getTime()) {
        return { ...EMPTY, backoffUntil: state.backoffUntil };
      }

      const syncBefore = await this.repository.getSyncState();
      const previouslyArchived = await this.repository.getMatches(200);
      const retrieved = await this.provider.getRecentMatches();
      const inserted = await this.repository.ingestMatches(retrieved.filter(m => m.completed));
      matchSynced = true;
      const pending = await this.repository.listPendingMatches();

      const performance = performanceConfigFromEnv(this.env);
      const engine = new EventEngine({ postFriendlyMatches: this.env.POST_FRIENDLY_MATCHES, clubName: this.env.CLUB_NAME, performance });
      const generator = new AiGenerator(this.env.OPENAI_API_KEY, this.env.OPENAI_MODEL, this.env.AI_GENERATION_ENABLED, this.options.chatClient, 3, {
        reasoningEffort: this.env.OPENAI_REASONING_EFFORT,
        maxCompletionTokens: this.env.OPENAI_MAX_COMPLETION_TOKENS,
        fetcher: this.options.aiFetcher,
        onUsage: this.options.onAiUsage
      });
      const sessions = new SessionsService(this.env.ACTIVE_SESSION_TIMEOUT_MINUTES);
      const achievements = achievementConfigFromEnv(this.env);
      const eligibility = { postFriendlyMatches: this.env.POST_FRIENDLY_MATCHES };
      const division = generator.isActive && (pending.length > 0 || achievements.enabled) ? await this.currentDivision() : undefined;
      const activeWindowMs = this.env.ACTIVE_SESSION_TIMEOUT_MINUTES * 60_000;
      const active = pending.some(match => {
        const age = now.getTime() - Date.parse(match.completedAt);
        return age >= 0 && age <= activeWindowMs;
      }) || Boolean(state.session?.active && state.lastDetectedMatchAt
        && now.getTime() - Date.parse(state.lastDetectedMatchAt) <= activeWindowMs);
      const beforeMembers = this.env.PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED && pending.length > 0
        ? await this.repository.getEaMemberState() : undefined;
      const needsIdentity = beforeMembers && pending.some(match => inserted.includes(match.id)
        && match.competitionType !== "friendly" && now.getTime() >= Date.parse(match.completedAt)
        && now.getTime() - Date.parse(match.completedAt) < this.env.MAX_TWEET_AGE_MINUTES * 60_000
        && match.playerStats.some(player => !beforeMembers.identities.some(identity => identity.playerId === player.playerId)));
      let memberResult: Awaited<ReturnType<PollMatchesJob["processEaMembers"]>>;
      try {
        memberResult = await this.processEaMembers(now, achievements, generator, division, active,
          (!syncBefore.lastMemberAt && !syncBefore.memberUnavailable) || Boolean(needsIdentity && !syncBefore.memberUnavailable));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown member synchronization error";
        memberResult = { state: await this.repository.getEaMemberState(), events: 0, queued: 0,
          warnings: [`Member synchronization failed: ${message}`], success: false, failed: true, attempted: true, supported: true };
      }
      const memberState = memberResult.state;
      const names = publicPlayerNames(memberState, characterOverrides(this.env.CHARACTER_NAME_OVERRIDES));
      const historicalSnapshots = await this.repository.getSnapshots(20);
      const publicWarnings: string[] = [];
      const confirmations = debutConfirmations(this.env.PLAYER_DEBUT_CONFIRMATIONS);
      let session: GamingSession | undefined = state.session;
      let lastDetected = state.lastDetectedMatchAt;
      let eventCount = memberResult.events;
      let queuedCount = memberResult.queued;

      let snapshotError: string | undefined;
      let clubResult: Awaited<ReturnType<PollMatchesJob["processClubSnapshot"]>> | undefined;
      try {
        const outage = state.consecutiveFailures > 0 || syncBefore.consecutiveFailures > 0 || Boolean(syncBefore.matchError) || Boolean(syncBefore.candidate)
          || Boolean(possibleGap({ state: syncBefore, activationAt: state.activationAt, now: now.toISOString(), retrieved, previouslyArchived }));
        clubResult = await this.processClubSnapshot(achievements, generator, division, memberState, names, now, { outage, gaps: syncBefore.gaps });
        eventCount += clubResult.events;
        queuedCount += clubResult.queued;
      } catch (error) {
        snapshotError = error instanceof Error ? error.message : "Club snapshot step failed";
      }
      const sync = await this.reconcile({
        previous: syncBefore, now, activationAt: state.activationAt, retrieved, previouslyArchived,
        club: clubResult?.latest, clubAnomalies: clubResult?.anomalies ?? [], members: memberState,
        memberSuccess: memberResult.success, memberAttempted: memberResult.attempted, memberFailed: memberResult.failed,
        clubError: snapshotError,
        memberWarnings: memberResult.warnings, memberSupported: memberResult.supported,
        previousSnapshot: historicalSnapshots[0], recovered: state.consecutiveFailures > 0
      });
      if (session) {
        const coverageIncomplete = intersectsGap(session.startAt, session.endAt ?? now.toISOString(), sync.gaps);
        if (Boolean(session.coverageIncomplete) !== coverageIncomplete) {
          session = { ...session, coverageIncomplete };
          await this.repository.saveSession(session);
        }
      }

      let recordBook: RecordBook = new Map();
      if (achievements.enabled && pending.length > 0) {
        recordBook = await this.loadRecordBook(pending, eligibility, sync.gaps);
      }

      for (const match of pending) {
        const age = now.getTime() - new Date(match.completedAt).getTime();
        const pinned = Boolean(session?.active && session.id === options.preserveSessionId);
        const afterSessionStart = !session?.active || Date.parse(match.completedAt) >= Date.parse(session.startAt);
        const preserve = pinned && afterSessionStart;
        if (afterSessionStart && age >= 0 && (age <= this.env.ACTIVE_SESSION_TIMEOUT_MINUTES * 60_000 || preserve)) {
          // A session that already timed out (e.g. after an outage) is closed and recapped before a new one starts.
          const closed = session?.id === options.preserveSessionId ? session : sessions.expire(session, now);
          if (closed && closed !== session) {
            session = closed;
            await this.repository.saveSession(session);
            queuedCount += await this.queueSessionRecap(session, performance, achievements, generator, division, memberState, names, publicWarnings, sync.gaps, now);
          }
          // Friendlies still show the account is being played, but only count toward session statistics when posted.
          if (match.competitionType !== "friendly" || this.env.POST_FRIENDLY_MATCHES) session = sessions.update(session, match, now, preserve);
          if (session) session = { ...session, coverageIncomplete: intersectsGap(session.startAt, session.endAt ?? now.toISOString(), sync.gaps) };
          lastDetected = now.toISOString();
        }

        const known = await this.repository.getMatches();
        const contiguous = historyAfterGaps(known, match.completedAt, sync.gaps);
        const publicKnown = publicMatches(contiguous, names);
        const recentTweets = safeRecentTweets(await this.repository.recentTweets(8), memberState, names);
        // Only matches up to and including this one are used, so a later pending match never shapes this streak.
        const detected: DetectedEvent[] = [...engine.detect(match), ...engine.detectStreaks(match, contiguous)];
        if (this.env.PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED && age >= 0 && age < this.env.MAX_TWEET_AGE_MINUTES * 60_000) {
          for (const player of match.playerStats) {
            const performanceEvent = detected.find(event => event.data.playerId === player.playerId);
            const debut = await this.createDebutEvent(player, match, memberState, names, sync.gaps, confirmations, performanceEvent);
            if (!debut) continue;
            if (performanceEvent) detected.splice(detected.indexOf(performanceEvent), 1);
            detected.push(debut);
          }
        }
        const recordUpdates: Array<{ scope: "club" | "player"; playerId?: string; key: string; value: number; matchId: string; achievedAt: string }> = [];
        if (achievements.enabled) {
          const evaluation = evaluateRecords({
            book: recordBook,
            match,
            history: contiguous.filter(m => m.completedAt <= match.completedAt),
            config: achievements,
            options: eligibility
          });
          recordUpdates.push(...evaluation.updates.map(u => (u.scope === "club" ? { ...u, playerId: undefined } : u)));
        }
        const publicEvents = detected.map(event => {
          if (event.data.playerId === undefined) return event;
          const name = names.get(String(event.data.playerId));
          return {
            ...event,
            data: { ...event.data, username: name ?? "Unavailable player" },
            ...(!name ? { suppressedReason: "character name unavailable or identity ambiguous" } : {})
          };
        });
        const siblings: string[] = [];
        const events: EventWithText[] = [];
        const expired = age >= this.env.MAX_TWEET_AGE_MINUTES * 60_000;
        for (const original of applyAnnouncementPolicy(publicEvents, performance)) {
          const event = { ...original, expiresAt: new Date(Date.parse(match.completedAt) + this.env.MAX_TWEET_AGE_MINUTES * 60_000).toISOString(),
            data: { ...original.data, competitionType: match.competitionType } };
          if (expired) {
            events.push({ ...event, matchId: event.matchId ?? match.id, suppressedReason: "match announcement is too old" });
            continue;
          }
          if (event.suppressedReason) {
            // Still recorded (with its reason) so verified achievements are never lost, but never written or queued.
            events.push({ ...event, matchId: event.matchId ?? match.id });
            continue;
          }
          const context = buildGenerationContext({
            event,
            clubName: this.env.CLUB_NAME,
            matches: publicKnown,
            currentDivision: division,
            recentTweets,
            otherTweetsThisMatch: siblings,
            historical: this.historicalContext(memberState, names, historicalSnapshots)
          });
          // An achievement that cannot be verified against stored data is never announced.
          if (VERIFIED_ONLY_TYPES.has(event.type) && !context.facts.verified) continue;
          const text = (await generator.generateDetailed(event, context)).text;
          const problem = publicCopyProblem(text, memberState, names)
            ?? (event.type === "PLAYER_DEBUT" && !validateTweet(text) ? "debut announcement exceeds the publication limit" : undefined);
          if (problem) {
            publicWarnings.push(problem);
            events.push({ ...event, matchId: event.matchId ?? match.id, suppressedReason: problem });
            continue;
          }
          siblings.push(text);
          events.push({ ...event, matchId: event.matchId ?? match.id, text });
        }
        const result = await this.repository.completeMatch({
          matchId: match.id,
          events,
          records: recordUpdates,
          session,
          lastDetectedMatchAt: lastDetected,
          ttlMinutes: Math.max(0, Math.floor(this.env.MAX_TWEET_AGE_MINUTES - Math.max(0, age) / 60_000))
        });
        eventCount += result.events;
        queuedCount += result.queued;
      }

      const recentUnreported = await this.repository.listUnreportedMatches(
        new Date(now.getTime() - this.env.MAX_TWEET_AGE_MINUTES * 60_000).toISOString(), now.toISOString());
      for (const match of recentUnreported) {
        const result = engine.detect(match).find(event => event.id === `match-result:${match.id}`);
        if (!result) continue;
        const event = { ...result, expiresAt: new Date(Date.parse(match.completedAt) + this.env.MAX_TWEET_AGE_MINUTES * 60_000).toISOString(),
          data: { ...result.data, competitionType: match.competitionType } };
        const known = publicMatches(await this.repository.getMatches(), names);
        const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: known,
          currentDivision: division, historical: this.historicalContext(memberState, names, historicalSnapshots) });
        const text = (await generator.generateDetailed(event, context)).text;
        const problem = publicCopyProblem(text, memberState, names);
        if (problem) {
          publicWarnings.push(problem);
          await this.repository.enqueueEvent({ ...event, suppressedReason: problem }, text);
          continue;
        }
        const age = now.getTime() - Date.parse(match.completedAt);
        if (await this.repository.enqueueEvent(event, text, { ttlMinutes: Math.floor(this.env.MAX_TWEET_AGE_MINUTES - age / 60_000) })) {
          eventCount++;
          queuedCount++;
        }
      }

      if (this.env.PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED && (memberResult.success || Object.keys(confirmations).length > 0)) {
        const known = await this.repository.getMatches(200);
        const pendingIds = new Set(pending.map(match => match.id));
        for (const match of known) {
          if (pendingIds.has(match.id)) continue;
          const age = now.getTime() - Date.parse(match.completedAt);
          if (age < 0 || age >= this.env.MAX_TWEET_AGE_MINUTES * 60_000) continue;
          for (const player of match.playerStats) {
            if (!memberResult.success && confirmations[player.playerId] !== match.id) continue;
            const performanceEvent = engine.detect(match).find(event => event.data.playerId === player.playerId);
            const event = await this.createDebutEvent(player, match, memberState, names, sync.gaps, confirmations, performanceEvent, true);
            if (!event) continue;
            const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: publicMatches(known, names),
              historical: this.historicalContext(memberState, names, historicalSnapshots) });
            if (!context.facts.verified) continue;
            const text = (await generator.generateDetailed(event, context)).text;
            const problem = publicCopyProblem(text, memberState, names) ?? (!validateTweet(text) ? "debut announcement exceeds the publication limit" : undefined);
            if (problem) { publicWarnings.push(problem); continue; }
            const queued = await this.repository.enqueueEvent({ ...event, dependsOnEventId: `match-result:${match.id}` }, text,
              { ttlMinutes: Math.floor(this.env.MAX_TWEET_AGE_MINUTES - age / 60_000) });
            if (queued) { eventCount++; queuedCount++; }
          }
        }
      }

      const expired = session?.id === options.preserveSessionId ? session : sessions.expire(session, now);
      if (expired && expired !== session) {
        session = expired;
        await this.repository.saveSession(session);
      }
      queuedCount += await this.queueSessionRecap(session, performance, achievements, generator, division, memberState, names, publicWarnings, sync.gaps, now);
      if (session?.active) lastDetected ??= now.toISOString();
      this.lastDetectedMatchAt = lastDetected;
      const mode = determineMode(now, this.pollingConfig(this.latestActivity()));
      await this.repository.saveState({ mode, lastDetectedMatchAt: lastDetected, backoffUntil: null, consecutiveFailures: 0 });
      this.mode = mode;
      this.lastDetectedMatchAt = lastDetected;
      await this.repository.recordRun({ outcome: "success", retrieved: retrieved.length, newMatches: inserted.length, events: eventCount, queued: queuedCount });
      return {
        retrieved: retrieved.length, newMatches: inserted.length, events: eventCount, queued: queuedCount,
        ...(snapshotError ? { snapshotError } : {}),
        ...(memberResult.failed ? { memberSyncFailed: true } : {}),
        ...(memberResult.warnings.length ? { memberWarnings: memberResult.warnings } : {}),
        ...(publicWarnings.length ? { publicWarnings } : {})
      };
    } catch (error) {
      if (error instanceof BaselineRequiredError) throw error;
      const message = error instanceof Error ? error.message : "Unknown polling error";
      // Rate limits back off longer than ordinary failures, and repeated failures back off exponentially (capped).
      const rateLimited = error instanceof EaHttpError && error.status === 429;
      const failures = state?.consecutiveFailures ?? 0;
      const backoffMinutes = Math.min(30, (rateLimited ? 10 : 2) * 2 ** Math.min(failures, 4));
      const backoffUntil = new Date(now.getTime() + backoffMinutes * 60_000).toISOString();
      try {
        await this.repository.saveState({ backoffUntil, consecutiveFailures: (state?.consecutiveFailures ?? 0) + 1 });
        await this.repository.recordRun({ outcome: "error", error: message, backoffUntil });
        const sync = await this.repository.getSyncState();
        sync.consecutiveFailures++;
        if (matchSynced) {
          sync.lastMatchAt = now.toISOString();
          sync.matchError = undefined;
          sync.pollError = message;
        } else {
          sync.matchError = message;
        }
        if (!(await this.repository.saveSyncState(sync))) throw new Error("Synchronization state changed concurrently.");
      } catch {
        // The database itself may be the failure; the original error is what matters.
      }
      throw error;
    } finally {
      this.release();
    }
  }

  async finalizeSession(sessionId: string, workerId: string, now = new Date()): Promise<number> {
    if (this.running) throw new Error("Cannot finalize a session while polling is in progress.");
    if (!this.repository.closeGamingSession) throw new Error("Session finalization is unavailable.");
    this.running = true;
    try {
      const session = await this.repository.closeGamingSession(sessionId, workerId, now.toISOString());
      const members = await this.repository.getEaMemberState();
      const names = publicPlayerNames(members, characterOverrides(this.env.CHARACTER_NAME_OVERRIDES));
      const sync = await this.repository.getSyncState();
      const generator = new AiGenerator(this.env.OPENAI_API_KEY, this.env.OPENAI_MODEL, this.env.AI_GENERATION_ENABLED, this.options.chatClient, 3, {
        reasoningEffort: this.env.OPENAI_REASONING_EFFORT,
        maxCompletionTokens: this.env.OPENAI_MAX_COMPLETION_TOKENS,
        fetcher: this.options.aiFetcher,
        onUsage: this.options.onAiUsage
      });
      const warnings: string[] = [];
      const queued = await this.queueSessionRecap(session, performanceConfigFromEnv(this.env),
        achievementConfigFromEnv(this.env), generator, undefined, members, names, warnings, sync.gaps, now);
      for (const warning of warnings) this.options.logger?.warn({ warning, sessionId }, "Session recap withheld");
      return queued;
    } finally {
      this.release();
    }
  }

  private async createDebutEvent(
    player: PlayerMatchStats, match: Match, members: EaMemberState, names: Map<string, string>, gaps: CoverageGap[],
    confirmations: Record<string, string>, performance?: DetectedEvent, afterMatch = false
  ): Promise<DetectedEvent | undefined> {
    const name = names.get(player.playerId);
    if (!name || !match.completed || match.competitionType === "friendly") return undefined;
    const eventId = `player-debut:${this.env.CLUB_PLATFORM}:${this.env.CLUB_ID}:${player.playerId}`;
    if (await this.repository.hasEvent(eventId)) return undefined;
    const evidence = await this.repository.getPlayerDebutEvidence(player.playerId, match.id, player.username, name);
    const confirmed = confirmations[player.playerId] === match.id;
    if ((afterMatch && evidence.performanceQueued)
      || !eligibleDebut({ player, match, name, members, evidence, gaps, confirmed })) return undefined;
    return makeDebutEvent({ player, match, clubName: this.env.CLUB_NAME, clubId: `${this.env.CLUB_PLATFORM}:${this.env.CLUB_ID}`, name, confirmed, performance });
  }

  /** Queues the single recap for a finished session (the deterministic event id and `recapQueued` prevent repeats). */
  private async queueSessionRecap(
    session: GamingSession | undefined,
    performance: ReturnType<typeof performanceConfigFromEnv>,
    achievements: AchievementConfig,
    generator: AiGenerator,
    division: number | undefined,
    memberState: EaMemberState,
    names: Map<string, string>,
    publicWarnings: string[],
    gaps: CoverageGap[],
    now: Date
  ): Promise<number> {
    if (!session || session.active || !this.env.POST_SESSION_RECAPS || session.recapQueued || session.matchIds.length < this.env.MIN_MATCHES_FOR_SESSION_RECAP) return 0;
    if (session.coverageIncomplete || intersectsGap(session.startAt, session.endAt ?? session.startAt, gaps)) return 0;
    const raw = await this.repository.getMatches();
    const byId = new Map(raw.map(m => [m.id, m]));
    const sessionMatches = session.matchIds.map(id => byId.get(id)).filter((m): m is Match => Boolean(m));
    if (sessionMatches.length !== session.matchIds.length) return 0;
    const latestMatchAt = Math.max(...sessionMatches.map(match => Date.parse(match.completedAt)));
    const remaining = this.env.MAX_TWEET_AGE_MINUTES - Math.max(0, now.getTime() - latestMatchAt) / 60_000;
    if (remaining <= 0) return 0;
    const recap = summarizeSession(sessionMatches);
    const ranking = aggregateOverallPlayerPerformance(sessionMatches, names, performance.recap.minRatedAppearances);
    const leaders = aggregatePlayerStandouts(sessionMatches, names, performance.recap.minRatedAppearances);
    const timestamps = sessionMatches.map(match => Date.parse(match.completedAt)).sort((a, b) => a - b);
    const sessionStartAt = new Date(timestamps[0]!).toISOString();
    const sessionEndAt = new Date(timestamps[timestamps.length - 1]!).toISOString();
    const recapDateLabel = formatRecapDateRange(sessionStartAt, sessionEndAt, this.env.TIMEZONE);
    const observationBoundaryAt = session.endAt;
    const observationBoundary = observationBoundaryAt ? Date.parse(observationBoundaryAt) : NaN;
    const validObservationBoundaryAt = observationBoundaryAt && Number.isFinite(observationBoundary)
      && observationBoundary >= timestamps[timestamps.length - 1]! ? observationBoundaryAt : undefined;
    const readDivisionEvidence = this.env.GRAPHICS_ENABLED && this.env.SESSION_RECAP_GRAPHICS_ENABLED
      && Boolean(validObservationBoundaryAt);
    const [snapshots, divisionObservations, divisionTransitions] = await Promise.all([
      this.repository.getSnapshots(20),
      readDivisionEvidence && validObservationBoundaryAt
        ? this.repository.getDivisionObservations(sessionStartAt, validObservationBoundaryAt)
        : Promise.resolve([]),
      readDivisionEvidence ? this.repository.getDivisionTransitions() : Promise.resolve([])
    ]);
    const endingDivisionObservation = sessionEndingDivisionObservation(
      sessionMatches, divisionObservations, validObservationBoundaryAt,
      divisionTransitions.map(({ state, detectedAt }) => ({ state, detectedAt }))
    );
    const clubChanges = achievements.enabled
      ? attributeClubChanges(session, snapshots.map(s => ({ at: s.at, baseline: s.baseline, anomalies: s.anomalies, promotions: s.snapshot.promotions, relegations: s.snapshot.relegations })))
      : {};
    const event: DetectedEvent = {
      id: `session-recap:${session.id}`,
      type: "SESSION_RECAP",
      priority: 5,
      data: {
        matchIds: session.matchIds,
        matches: recap.matches,
        wins: recap.wins,
        draws: recap.draws,
        losses: recap.losses,
        goalsFor: recap.goalsFor,
        goalsAgainst: recap.goalsAgainst,
        recap: { ...recap, goalDifference: recap.goalsFor - recap.goalsAgainst, ...clubChanges },
        clubChanges,
        sessionStartAt,
        sessionEndAt,
        performanceModel: "fr3sh-player-v2",
        performance: ranking,
        standings: leaders,
        recapDateLabel,
        ...(validObservationBoundaryAt ? { sessionObservationAt: validObservationBoundaryAt } : {}),
        ...(endingDivisionObservation ? { endingDivisionObservation } : {})
      }
    };
    const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: sessionMatches, currentDivision: division,
      recentTweets: [], otherTweetsThisMatch: [],
      historical: this.historicalContext(memberState, names, snapshots) });
    if (!context.facts.verified) return 0;
    const text = (await generator.generateDetailed(event, context)).text;
    const problem = publicCopyProblem(text, memberState, names);
    if (problem) {
      publicWarnings.push(problem);
      return 0;
    }
    const pair: Array<{ event: EventWithText; text: string }> = [{ event, text }];
    if (this.env.POST_SESSION_STANDOUTS) {
      if (leaders.length > 0) {
        const standoutEvent: EventWithText = {
          id: `session-standouts:${session.id}`,
          type: "SESSION_STANDOUTS",
          priority: 5,
          dependsOnEventId: event.id,
          data: {
            matchIds: session.matchIds,
            sessionStartAt,
            sessionEndAt,
            postFriendlyMatches: this.env.POST_FRIENDLY_MATCHES,
            minimumRatedAppearances: performance.recap.minRatedAppearances,
            performanceModel: "fr3sh-player-v2",
            leaders
          }
        };
        const standoutText = formatPlayerStandouts(leaders, "SESSION", recapDateLabel, ranking);
        if (validateTweet(standoutText)) pair.push({ event: standoutEvent, text: standoutText });
        else publicWarnings.push("Session standouts could not fit a complete category within the post limit.");
      }
    }
    return this.repository.enqueueEventPair(pair, { sessionId: session.id, ttlMinutes: Math.floor(remaining) });
  }

  /**
   * Records already persisted, plus any record kind that has no value yet, seeded silently from matches that are
   * not pending. Seeding never produces an announcement.
   */
  private async loadRecordBook(pending: Match[], options: { postFriendlyMatches: boolean }, gaps: CoverageGap[]): Promise<RecordBook> {
    const book: RecordBook = new Map();
    for (const row of await this.repository.getRecords()) book.set(recordKey(row.scope, row.key, row.playerId), { value: row.value, matchId: row.matchId });
    const pendingIds = new Set(pending.map(m => m.id));
    const known = await this.repository.getMatches();
    const byId = new Map(known.map(m => [m.id, m]));
    const newest = known.reduce((at, match) => match.completedAt > at ? match.completedAt : at, "");
    const seeded = seedRecords(historyAfterGaps(known.filter(m => !pendingIds.has(m.id)), newest, gaps), options);
    for (const [key, entry] of seeded) {
      if (book.has(key)) continue;
      const [scope, playerId, name] = key.split(":") as ["club" | "player", string, string];
      await this.repository.upsertRecord({
        scope,
        playerId: playerId || undefined,
        key: name,
        value: entry.value,
        matchId: entry.matchId,
        achievedAt: entry.matchId ? byId.get(entry.matchId)?.completedAt : undefined
      });
      book.set(key, entry);
    }
    return book;
  }

  /**
   * Compares the latest EA club statistics with the persisted history and stores the snapshot together with any
   * resulting events in one transaction. The first snapshot is a baseline and announces nothing.
   */
  private async processClubSnapshot(config: AchievementConfig, generator: AiGenerator, division: number | undefined, memberState: EaMemberState, names: Map<string, string>, now: Date, health: { outage: boolean; gaps: CoverageGap[] }) {
    let latest = await this.provider.getClub();
    const currentDivision = division ?? (config.enabled ? await this.currentDivision() : undefined);
    if (this.divisionObservation) {
      latest = { ...latest, divisionObservedAt: now.toISOString(),
        divisionObservation: { ...this.divisionObservation, observedAt: now.toISOString() } };
    }
    if (currentDivision !== undefined) latest = { ...latest, division: currentDivision,
      ...(this.provider.name === "ea" ? { divisionSource: CURRENT_DIVISION_ENDPOINT, divisionObservedAt: now.toISOString(),
        divisionCalendar: this.env.SEASON_CALENDAR } : {}) };
    const history: StoredSnapshot[] = await this.repository.getSnapshots(50);
    const sinceIso = history[0]?.at;
    const seasonBoundary = sinceIso !== undefined && (parseSeasonCalendar(this.env.SEASON_CALENDAR).some(season =>
      [season.start, season.end].some(edge => Date.parse(edge) > Date.parse(sinceIso) && Date.parse(edge) <= now.getTime()))
      || (this.provider.name === "ea" && (history[0]?.snapshot.divisionCalendar ?? "") !== this.env.SEASON_CALENDAR));
    const outage = health.outage || (sinceIso !== undefined && intersectsGap(sinceIso, now.toISOString(), health.gaps));
    const evaluation = evaluateSnapshot({ history, latest, config, clubName: this.env.CLUB_NAME,
      transitionContext: { outage, seasonBoundary, now: now.toISOString(),
        ...(this.provider.name === "ea" ? { requiredDivisionSource: CURRENT_DIVISION_ENDPOINT } : {}) } });
    if (!config.enabled) evaluation.events = [];
    if (config.enabled && this.env.MILESTONE_WATCH_ENABLED) {
      const watches = clubMilestoneWatches({
        history, latest, anomalies: evaluation.anomalies, config, clubId: `${this.env.CLUB_PLATFORM}:${this.env.CLUB_ID}`,
        clubName: this.env.CLUB_NAME, distance: this.env.MILESTONE_WATCH_DISTANCE
      });
      const already = await Promise.all(watches.map(event => this.repository.hasEvent(event.id)));
      evaluation.events.push(...watches.filter((_, index) => !already[index]));
    }
    const transitions = await this.repository.getDivisionTransitions();
    const transitionPlan = planDivisionTransitions({
      events: evaluation.events, latest, history, pending: transitions, now: now.toISOString(),
      windowMinutes: this.env.DIVISION_TRANSITION_VERIFICATION_MINUTES,
      enabled: {
        promotion: config.enabled && this.env.GRAPHICS_ENABLED && this.env.PROMOTION_GRAPHICS_ENABLED && this.env.BOT_ENABLED && !this.env.DRY_RUN,
        relegation: config.enabled && this.env.GRAPHICS_ENABLED && this.env.RELEGATION_GRAPHICS_ENABLED && this.env.BOT_ENABLED && !this.env.DRY_RUN
      },
      requireEaSource: this.provider.name === "ea", outage, gaps: health.gaps, calendar: this.env.SEASON_CALENDAR,
      anomalies: evaluation.anomalies
    });
    const previous = history[0];
    if (previous && previous.anomalies.length === 0 && evaluation.anomalies.length === 0 && transitionPlan.events.length === 0
      && transitionPlan.pending.length === 0 && transitionPlan.resolutions.length === 0 && sameTracked(previous.snapshot, latest)) {
      if (latest.divisionObservation) await this.repository.recordDivisionObservation(latest);
      return { events: 0, queued: 0, latest, anomalies: evaluation.anomalies };
    }

    const known = publicMatches(await this.repository.getMatches(), names);
    const recentTweets = safeRecentTweets(await this.repository.recentTweets(8), memberState, names);
    const siblings: string[] = [];
    const events: Array<DetectedEvent & { text: string }> = [];
    const generateEvent = async (event: DetectedEvent, includeDivision: boolean) => {
      const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: known, currentDivision: includeDivision ? latest.division : undefined, recentTweets,
        otherTweetsThisMatch: siblings, historical: this.historicalContext(memberState, names, history) });
      if (!context.facts.verified) throw new Error("Club achievement facts could not be verified.");
      const text = (await generator.generateDetailed(event, context)).text;
      const problem = publicCopyProblem(text, memberState, names);
      if (problem) throw new Error(problem);
      siblings.push(text);
      return { ...event, text };
    };
    for (const event of transitionPlan.events) {
      events.push(await generateEvent(event, true));
    }
    for (const pending of transitionPlan.pending) {
      const text = new TemplateGenerator().generateWithClaims(pending.event);
      const problem = publicCopyProblem(text, memberState, names);
      if (problem || !validateTweet(text)) throw new Error(problem ?? "Pending division announcement is invalid.");
      pending.event = { ...pending.event, text,
        expiresAt: new Date(now.getTime() + this.env.MAX_TWEET_AGE_MINUTES * 60_000).toISOString() };
    }
    for (const resolution of transitionPlan.resolutions) {
      if (resolution.state === "verified") {
        resolution.event = { ...await generateEvent(resolution.event, true), expiresAt: resolution.event.expiresAt };
      }
    }
    const result = await this.repository.processSnapshot({
      snapshot: latest,
      at: now.toISOString(),
      anomalies: evaluation.anomalies,
      events,
      divisionPending: transitionPlan.pending,
      divisionResolutions: transitionPlan.resolutions,
      expectedPreviousId: previous?.id ?? null,
      ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES
    });
    if (result.stale) throw new Error("Club snapshot changed concurrently.");
    if (this.provider.name === "ea" && (previous?.snapshot.division !== latest.division
      || previous?.snapshot.divisionSource !== latest.divisionSource
      || previous?.snapshot.promotions !== latest.promotions || previous?.snapshot.relegations !== latest.relegations)) {
      this.options.logger?.info({
        source: CURRENT_DIVISION_ENDPOINT, rawDivision: latest.divisionObservation?.rawDivision ?? latest.division ?? null,
        normalizedDivision: normalizeDivision(latest.division)?.name ?? null,
        valid: Boolean(normalizeDivision(latest.division)), previousDivision: previous?.snapshot.division ?? null,
        promotionsBefore: previous?.snapshot.promotions ?? null, promotionsAfter: latest.promotions ?? null,
        relegationsBefore: previous?.snapshot.relegations ?? null, relegationsAfter: latest.relegations ?? null
      }, "Division observation changed");
    }
    if (this.provider.name === "ea" && latest.divisionSource === CURRENT_DIVISION_ENDPOINT
      && previous?.snapshot.divisionSource !== CURRENT_DIVISION_ENDPOINT) {
      this.options.logger?.info({ source: CURRENT_DIVISION_ENDPOINT, rawDivision: latest.division }, "Silent division baseline established");
    }
    for (const pending of transitionPlan.pending) {
      this.options.logger?.info({ eventId: pending.eventId, previousDivision: pending.previousDivision, deadline: pending.deadlineAt }, "Division transition pending; verification deferred");
    }
    for (const resolution of transitionPlan.resolutions) {
      this.options.logger?.info({ eventId: resolution.eventId, reason: resolution.reason, state: resolution.state },
        resolution.state === "verified" ? "Division transition verified" : "Division transition withheld");
    }
    return { events: result.events, queued: result.queued, latest, anomalies: evaluation.anomalies };
  }

  private async processEaMembers(now: Date, achievements: AchievementConfig, generator: AiGenerator, division: number | undefined, active: boolean, force: boolean) {
    let state = await this.repository.getEaMemberState();
    const provider = this.provider as Partial<Pick<EaProvider, "getMemberStats" | "getMemberCareerStats">>;
    if (!provider.getMemberStats || !provider.getMemberCareerStats) return { state, events: 0, queued: 0, warnings: [] as string[], success: false, failed: false, attempted: false, supported: false };
    const interval = active ? this.env.EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES ?? 15 : this.env.EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES ?? 60;
    if (!force && state.lastPollAt && now.getTime() - Date.parse(state.lastPollAt) < interval * 60_000) {
      return { state, events: 0, queued: 0, warnings: [] as string[], success: false, failed: false, attempted: false, supported: true };
    }
    const results = await Promise.allSettled([provider.getMemberStats(), provider.getMemberCareerStats()]);
    const errors: string[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        const detail = result.reason instanceof Error
          ? result.reason.message.replace(/https?:\/\/\S+/gi, "[url]").replace(/(token|secret|key|authorization)["':=\s]+[^\s,}]+/gi, "$1=[redacted]").slice(0, 300)
          : "unknown error";
        const status = result.reason instanceof EaHttpError ? `HTTP ${result.reason.status}` : `request or response validation failed: ${detail}`;
        errors.push(`${index === 0 ? "members/stats" : "members/career/stats"}: ${status}`);
      }
    }
    const memberStats = results[0]?.status === "fulfilled" ? results[0].value : undefined;
    const careerStats = results[1]?.status === "fulfilled" ? results[1].value : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const evaluated = evaluateMembers({
        state, memberStats, careerStats, overrides: characterOverrides(this.env.CHARACTER_NAME_OVERRIDES),
        clubId: `${this.env.CLUB_PLATFORM}:${this.env.CLUB_ID}`, clubName: this.env.CLUB_NAME,
        intervals: { goals: this.env.EA_GOAL_MILESTONE_INTERVAL, assists: this.env.EA_ASSIST_MILESTONE_INTERVAL, appearances: this.env.EA_APPEARANCE_MILESTONE_INTERVAL },
        watchDistance: this.env.MILESTONE_WATCH_DISTANCE, watchEnabled: this.env.MILESTONE_WATCH_ENABLED,
        announcementsEnabled: achievements.enabled
      });
      const nextState = { ...state, identities: evaluated.identities };
      const names = publicPlayerNames(nextState, characterOverrides(this.env.CHARACTER_NAME_OVERRIDES));
      const known = publicMatches(await this.repository.getMatches(), names);
      const recentTweets = safeRecentTweets(await this.repository.recentTweets(8), nextState, names);
      const snapshots = await this.repository.getSnapshots(20);
      const events: EventWithText[] = [];
      for (const event of evaluated.events) {
        const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: known, currentDivision: division, recentTweets,
          historical: this.historicalContext(nextState, names, snapshots) });
        if (!context.facts.verified) throw new Error("EA milestone failed factual verification.");
        const text = (await generator.generateDetailed(event, context)).text;
        const problem = publicCopyProblem(text, nextState, names);
        if (problem) throw new Error(problem);
        events.push({ ...event, text });
      }
      const saved = await this.repository.processEaMemberPoll({
        at: now.toISOString(), expectedRevision: state.revision, memberStats, careerStats,
        errors: [...errors, ...evaluated.warnings], identities: evaluated.identities, events, ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES
      });
      state = await this.repository.getEaMemberState();
      if (saved.stale && state.lastPollAt && Date.parse(state.lastPollAt) >= now.getTime()) {
        return { state, events: saved.events, queued: saved.queued,
          warnings: [...errors, ...evaluated.warnings, "EA member poll was superseded by a newer or simultaneous observation."],
          success: false, failed: true, attempted: true, supported: true };
      }
      if (!saved.stale || attempt === 1) {
        return { state, events: saved.events, queued: saved.queued, warnings: [...errors, ...evaluated.warnings, ...(saved.stale ? ["EA member snapshot changed concurrently; this poll was not stored after retry."] : [])],
          success: errors.length === 0 && !saved.stale, failed: errors.length > 0 || saved.stale, attempted: true, supported: true };
      }
    }
    throw new Error("Member synchronization retry exhausted.");
  }

  private async reconcile(input: {
    previous: SyncState; now: Date; activationAt: string; retrieved: Match[]; previouslyArchived: Match[];
    club?: ClubSnapshot; clubAnomalies: string[]; members: EaMemberState;
    memberSuccess: boolean; memberAttempted: boolean; memberFailed: boolean; memberWarnings: string[]; memberSupported: boolean; clubError?: string;
    previousSnapshot?: StoredSnapshot; recovered: boolean;
  }): Promise<SyncState> {
    let sync = structuredClone(input.previous);
    const now = input.now.toISOString();
    const gap = possibleGap({ state: sync, activationAt: input.activationAt, now, retrieved: input.retrieved, previouslyArchived: input.previouslyArchived });
    if (gap) sync.gaps.push(gap);
    sync.lastMatchAt = now;
    sync.matchError = undefined;
    sync.pollError = undefined;
    sync.clubError = input.clubError;
    if (!sync.clubAnchor && input.previousSnapshot && input.previousSnapshot.anomalies.length === 0
      && comparableClubDeltas(input.previousSnapshot.snapshot, input.previousSnapshot.snapshot, []).consistent
      && Date.parse(input.previousSnapshot.at) >= Date.parse(input.activationAt) && Date.parse(input.previousSnapshot.at) <= input.now.getTime()) {
      sync.clubAnchor = { at: input.previousSnapshot.at, snapshot: input.previousSnapshot.snapshot };
    }
    if (input.club) {
      sync.lastClubAt = now;
      sync.latestClub = input.club;
      const usable = comparableClubDeltas(input.club, input.club, []).consistent;
      sync.clubWarnings = [...input.clubAnomalies, ...(!usable ? ["Club counters are incomplete or have inconsistent competition scopes."] : [])];
      if (sync.clubWarnings.length === 0) {
        sync.clubGames = input.club.gamesPlayed;
        const matches = sync.clubAnchor ? await this.repository.getMatchesBetween(sync.clubAnchor.at, now) : [];
        if (sync.clubAnchor) {
          const comparison = comparableClubDeltas(sync.clubAnchor.snapshot, input.club, matches);
          if (!comparison.reset && (comparison.deficit ?? 0) > 0
            && !intersectsGap(sync.clubAnchor.at, now, sync.gaps)) {
            sync.gaps.push({ id: `gap:counter:${sync.clubAnchor.at}`, startAt: sync.clubAnchor.at, endAt: now, status: "pending", evidence: "counter" });
          }
        }
        sync = reconcileClub({ state: sync, now, latest: input.club, matches });
      }
    }
    if (input.memberAttempted) {
      sync.memberUnavailable = input.memberFailed;
      sync.warnings = input.memberWarnings;
    }
    if (input.memberSuccess) {
      sync.lastMemberAt = now;
      if (sync.memberAnchor && input.memberWarnings.length === 0) {
        const matches = await this.repository.getMatchesBetween(sync.memberAnchor.at, now);
        const discrepancies = comparablePlayerDeltas(sync.memberAnchor.identities, input.members.identities, matches);
        sync.discrepancies = [...sync.discrepancies.filter(item => item.scope !== "player"), ...discrepancies];
        if (discrepancies.length === 0) sync.memberAnchor = { at: now, identities: input.members.identities };
      } else if (!sync.memberAnchor && input.memberWarnings.length === 0) {
        sync.memberAnchor = { at: now, identities: input.members.identities };
      }
    }
    const failed = Boolean(input.clubError) || Boolean(sync.memberUnavailable);
    const due = !sync.lastFullAt || input.now.getTime() - Date.parse(sync.lastFullAt) >= this.env.RECONCILIATION_INTERVAL_HOURS * 3_600_000;
    if (input.club && !sync.clubWarnings?.length && sync.clubAnchor && !failed && (!input.memberSupported || (sync.lastMemberAt && sync.memberAnchor))
      && (this.startupReconciliation || input.recovered || sync.consecutiveFailures > 0 || due)) {
      sync.lastFullAt = now;
      this.startupReconciliation = false;
    }
    sync.consecutiveFailures = failed ? sync.consecutiveFailures + 1 : 0;
    if (input.previous.lastMatchAt && input.club
      && (sync.gaps.length > 0 || sync.discrepancies.length > 0 || input.previous.verifiedCoverage)) {
      const start = input.previous.lastMatchAt;
      const policy = { eaSemantics: this.env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: this.env.LEGACY_MATCH_SOURCE };
      const [matches, ambiguous] = await Promise.all([
        this.repository.getMatchesBetween(start, now),
        this.repository.hasUnverifiedCompetitiveMatchesObservedSince(start, policy)
      ]);
      sync.verifiedCoverage = updateVerifiedCoverage({ previous: input.previous, current: sync, now, matches, ambiguous, policy });
    } else {
      sync.verifiedCoverage = undefined;
    }
    if (!(await this.repository.saveSyncState(sync))) throw new Error("Synchronization state changed concurrently.");
    return { ...sync, revision: sync.revision + 1 };
  }

  private historicalContext(members: EaMemberState, names: Map<string, string>, snapshots: StoredSnapshot[]): ContextInput["historical"] {
    return {
      members, names, snapshots,
      intervals: { appearances: this.env.EA_APPEARANCE_MILESTONE_INTERVAL, goals: this.env.EA_GOAL_MILESTONE_INTERVAL, assists: this.env.EA_ASSIST_MILESTONE_INTERVAL },
      watchDistance: this.env.MILESTONE_WATCH_DISTANCE
    };
  }

  private async currentDivision(): Promise<number | undefined> {
    if (this.divisionAttempted) return this.divisionValue;
    this.divisionAttempted = true;
    const provider = this.provider as Partial<Pick<EaProvider, "getCurrentDivision" | "getDivisionObservation">>;
    try {
      if (this.provider.name === "ea" && provider.getDivisionObservation) {
        const observation = await provider.getDivisionObservation(this.env.CLUB_NAME);
        this.divisionObservation = observation;
        if (!observation.valid) {
          this.options.logger?.warn({ source: observation.source, rawDivision: observation.rawDivision ?? null }, "Current division observation is invalid");
          return undefined;
        }
        this.divisionValue = observation.rawDivision;
      } else {
        const rawDivision = await provider.getCurrentDivision?.(this.env.CLUB_NAME);
        this.divisionValue = normalizeDivision(rawDivision)?.rawValue;
        if (this.provider.name === "ea") this.divisionObservation = { source: CURRENT_DIVISION_ENDPOINT,
          observedAt: new Date().toISOString(), rawDivision, valid: this.divisionValue !== undefined };
      }
      return this.divisionValue;
    } catch {
      if (this.provider.name === "ea") this.divisionObservation = { source: CURRENT_DIVISION_ENDPOINT,
        observedAt: new Date().toISOString(), valid: false, error: "lookup_failed" };
      this.options.logger?.warn({ source: CURRENT_DIVISION_ENDPOINT }, "Current division lookup failed");
      return undefined;
    }
  }

  private pollingConfig(lastNewMatchAt?: string) {
    return {
      timezone: this.env.TIMEZONE,
      inactiveMinutes: this.env.INACTIVE_POLL_INTERVAL_MINUTES,
      peakMinutes: this.env.PEAK_POLL_INTERVAL_MINUTES,
      activeMinutes: this.env.ACTIVE_POLL_INTERVAL_MINUTES,
      peakStart: this.env.PEAK_HOURS_START,
      peakEnd: this.env.PEAK_HOURS_END,
      activeTimeoutMinutes: this.env.ACTIVE_SESSION_TIMEOUT_MINUTES,
      lastNewMatchAt
    };
  }

  getInterval(now = new Date()) {
    return getPollingInterval(now, this.pollingConfig(this.latestActivity()));
  }
}
