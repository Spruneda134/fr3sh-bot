import type { ClubsProvider } from "../providers/provider.interface.js";
import type { BotRepository, EventWithText, PersistedState, StoredSnapshot } from "../database/repository.js";
import { performanceConfigFromEnv } from "../config/performance.js";
import { applyAnnouncementPolicy } from "../events/announcement-policy.js";
import { attributeClubChanges, summarizeSession } from "../services/session-recap.js";
import { BaselineRequiredError } from "../database/repository.js";
import type { Env } from "../config/env.js";
import { achievementConfigFromEnv, type AchievementConfig } from "../config/achievements.js";
import { EventEngine } from "../events/event-engine.js";
import { evaluateSnapshot, type PlayerTotals } from "../events/club-achievements.js";
import { mergeMatchAchievements } from "../events/match-achievements.js";
import { applyMatchToTotals, totalsBeforePending } from "../events/player-milestones.js";
import { evaluateRecords, recordKey, seedRecords, type RecordBook } from "../events/records.js";
import { AiGenerator, type ChatClient } from "../generation/ai.generator.js";
import { EaHttpError } from "../providers/ea.provider.js";
import { buildGenerationContext } from "../generation/context.js";
import type { ClubSnapshot, DetectedEvent, GamingSession, Match } from "../types/index.js";
import { SessionsService } from "../services/sessions.service.js";
import { determineMode, getPollingInterval } from "../scheduler/adaptive-scheduler.js";

export interface PollOutcome {
  retrieved: number;
  newMatches: number;
  events: number;
  queued: number;
  backoffUntil?: string;
  /** Set when the club snapshot step failed; match processing is unaffected. */
  snapshotError?: string;
}

/** Event types that are only announced when their claims verify against stored data. */
const VERIFIED_ONLY_TYPES = new Set([
  "CLUB_PROMOTION", "CLUB_RELEGATION", "CLUB_BEST_DIVISION", "CLUB_MILESTONE", "RECORD_BROKEN", "PLAYER_MILESTONE",
  "WINNING_STREAK", "LOSING_STREAK", "UNBEATEN_STREAK"
]);

const TRACKED_SNAPSHOT_FIELDS = ["division", "promotions", "relegations", "highestDivision", "gamesPlayed", "wins", "goalsFor", "cleanSheets"] as const;

const sameTracked = (a: ClubSnapshot, b: ClubSnapshot) => TRACKED_SNAPSHOT_FIELDS.every(field => a[field] === b[field]);

export interface PollJobOptions {
  /**
   * Isolated storage only: establish a baseline from the first retrieval instead of requiring an explicit
   * `init-baseline`. Production never sets this.
   */
  autoBaseline?: boolean;
  /** Tests only: an injected OpenAI-compatible client. */
  chatClient?: ChatClient;
}

const EMPTY: PollOutcome = { retrieved: 0, newMatches: 0, events: 0, queued: 0 };

export class PollMatchesJob {
  private running = false;
  private lastDetectedMatchAt?: string;
  private mode: PersistedState["mode"] = "INACTIVE";

  constructor(
    private readonly provider: ClubsProvider,
    private readonly repository: BotRepository,
    private readonly env: Env,
    private readonly options: PollJobOptions = {}
  ) {}

  get currentMode() {
    return this.mode;
  }

  async run(now = new Date()): Promise<PollOutcome> {
    if (this.running) return { ...EMPTY };
    this.running = true;
    let state: PersistedState | null = null;
    try {
      state = await this.repository.getState();
      if (!state) {
        if (!this.options.autoBaseline) throw new BaselineRequiredError();
        const initial = (await this.provider.getRecentMatches()).filter(m => m.completed);
        await this.repository.initializeBaseline({ matches: initial, now: now.toISOString() });
        await this.repository.recordRun({ outcome: "success", retrieved: initial.length, newMatches: 0, events: 0, queued: 0 });
        return { ...EMPTY, retrieved: initial.length };
      }
      this.lastDetectedMatchAt = state.lastDetectedMatchAt;
      this.mode = state.mode;
      if (state.backoffUntil && new Date(state.backoffUntil).getTime() > now.getTime()) {
        return { ...EMPTY, backoffUntil: state.backoffUntil };
      }

      const retrieved = await this.provider.getRecentMatches();
      const inserted = await this.repository.ingestMatches(retrieved.filter(m => m.completed));
      const pending = await this.repository.listPendingMatches();

      const performance = performanceConfigFromEnv(this.env);
      const engine = new EventEngine({ postFriendlyMatches: this.env.POST_FRIENDLY_MATCHES, clubName: this.env.CLUB_NAME, performance });
      const generator = new AiGenerator(this.env.OPENAI_API_KEY, this.env.OPENAI_MODEL, this.env.AI_GENERATION_ENABLED, this.options.chatClient);
      const sessions = new SessionsService(this.env.ACTIVE_SESSION_TIMEOUT_MINUTES);
      const achievements = achievementConfigFromEnv(this.env);
      const eligibility = { postFriendlyMatches: this.env.POST_FRIENDLY_MATCHES };
      const division = generator.isActive && (pending.length > 0 || achievements.enabled) ? await this.currentDivision() : undefined;
      let session: GamingSession | undefined = state.session;
      let lastDetected = state.lastDetectedMatchAt;
      let eventCount = 0;
      let queuedCount = 0;

      let recordBook: RecordBook = new Map();
      let totals = new Map<string, PlayerTotals>();
      if (achievements.enabled && pending.length > 0) {
        recordBook = await this.loadRecordBook(pending, eligibility);
        totals = totalsBeforePending(await this.repository.getCareerStats(), pending);
      }

      for (const match of pending) {
        const age = now.getTime() - new Date(match.completedAt).getTime();
        if (age >= 0 && age <= this.env.ACTIVE_SESSION_TIMEOUT_MINUTES * 60_000) {
          // A session that already timed out (e.g. after an outage) is closed and recapped before a new one starts.
          const closed = sessions.expire(session, now);
          if (closed && closed !== session) {
            session = closed;
            await this.repository.saveSession(session);
            queuedCount += await this.queueSessionRecap(session, performance, achievements, generator, division);
          }
          // Friendlies still show the account is being played, but only count toward session statistics when posted.
          if (match.competitionType !== "friendly" || this.env.POST_FRIENDLY_MATCHES) session = sessions.update(session, match, now);
          lastDetected = now.toISOString();
        }

        const known = await this.repository.getMatches();
        const recentTweets = await this.repository.recentTweets(8);
        // Only matches up to and including this one are used, so a later pending match never shapes this streak.
        let detected: DetectedEvent[] = [...engine.detect(match), ...engine.detectStreaks(match, known)];
        const recordUpdates: Array<{ scope: "club" | "player"; playerId?: string; key: string; value: number; matchId: string; achievedAt: string }> = [];
        if (achievements.enabled) {
          const evaluation = evaluateRecords({
            book: recordBook,
            match,
            history: known.filter(m => m.completedAt <= match.completedAt),
            config: achievements,
            options: eligibility
          });
          recordUpdates.push(...evaluation.updates.map(u => (u.scope === "club" ? { ...u, playerId: undefined } : u)));
          const announce = match.completed && (match.competitionType !== "friendly" || this.env.POST_FRIENDLY_MATCHES);
          const milestones = applyMatchToTotals(totals, match, achievements, announce);
          detected = mergeMatchAchievements({
            events: detected,
            match,
            clubName: this.env.CLUB_NAME,
            recordBreaks: evaluation.breaks,
            milestones
          });
        }
        const siblings: string[] = [];
        const events: EventWithText[] = [];
        for (const event of applyAnnouncementPolicy(detected, performance)) {
          if (event.suppressedReason) {
            // Still recorded (with its reason) so verified achievements are never lost, but never written or queued.
            events.push({ ...event, matchId: event.matchId ?? match.id });
            continue;
          }
          const context = buildGenerationContext({
            event,
            clubName: this.env.CLUB_NAME,
            matches: known,
            currentDivision: division,
            recentTweets,
            otherTweetsThisMatch: siblings
          });
          // An achievement that cannot be verified against stored data is never announced.
          if (VERIFIED_ONLY_TYPES.has(event.type) && !context.facts.verified) continue;
          const text = (await generator.generateDetailed(event, context)).text;
          siblings.push(text);
          events.push({ ...event, matchId: event.matchId ?? match.id, text });
        }
        const result = await this.repository.completeMatch({
          matchId: match.id,
          events,
          records: recordUpdates,
          session,
          lastDetectedMatchAt: lastDetected,
          ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES
        });
        eventCount += result.events;
        queuedCount += result.queued;
      }

      let snapshotError: string | undefined;
      if (achievements.enabled) {
        try {
          const snapshot = await this.processClubSnapshot(achievements, generator, division);
          eventCount += snapshot.events;
          queuedCount += snapshot.queued;
        } catch (error) {
          snapshotError = error instanceof Error ? error.message : "Club snapshot step failed";
        }
      }

      const expired = sessions.expire(session, now);
      if (expired && expired !== session) {
        session = expired;
        await this.repository.saveSession(session);
      }
      queuedCount += await this.queueSessionRecap(session, performance, achievements, generator, division);
      if (session?.active) lastDetected ??= now.toISOString();
      const mode = determineMode(now, this.pollingConfig(lastDetected));
      await this.repository.saveState({ mode, lastDetectedMatchAt: lastDetected, backoffUntil: null, consecutiveFailures: 0 });
      this.mode = mode;
      this.lastDetectedMatchAt = lastDetected;
      await this.repository.recordRun({ outcome: "success", retrieved: retrieved.length, newMatches: inserted.length, events: eventCount, queued: queuedCount });
      return { retrieved: retrieved.length, newMatches: inserted.length, events: eventCount, queued: queuedCount, ...(snapshotError ? { snapshotError } : {}) };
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
      } catch {
        // The database itself may be the failure; the original error is what matters.
      }
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** Queues the single recap for a finished session (the deterministic event id and `recapQueued` prevent repeats). */
  private async queueSessionRecap(
    session: GamingSession | undefined,
    performance: ReturnType<typeof performanceConfigFromEnv>,
    achievements: AchievementConfig,
    generator: AiGenerator,
    division: number | undefined
  ): Promise<number> {
    if (!session || session.active || !this.env.POST_SESSION_RECAPS || session.recapQueued || session.matchIds.length < this.env.MIN_MATCHES_FOR_SESSION_RECAP) return 0;
    const known = await this.repository.getMatches();
    const byId = new Map(known.map(m => [m.id, m]));
    const sessionMatches = session.matchIds.map(id => byId.get(id)).filter((m): m is Match => Boolean(m));
    const recap = summarizeSession(sessionMatches, performance);
    const clubChanges = achievements.enabled
      ? attributeClubChanges(session, (await this.repository.getSnapshots(20)).map(s => ({ at: s.at, baseline: s.baseline, anomalies: s.anomalies, promotions: s.snapshot.promotions, relegations: s.snapshot.relegations })))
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
        recap: { ...recap, ...clubChanges },
        clubChanges
      }
    };
    const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: known, currentDivision: division, recentTweets: await this.repository.recentTweets(8), otherTweetsThisMatch: [] });
    const text = context.facts.verified ? (await generator.generateDetailed(event, context)).text : await generator.generate(event);
    return (await this.repository.enqueueEvent(event, text, { sessionId: session.id, ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES })) ? 1 : 0;
  }

  /**
   * Records already persisted, plus any record kind that has no value yet, seeded silently from matches that are
   * not pending. Seeding never produces an announcement.
   */
  private async loadRecordBook(pending: Match[], options: { postFriendlyMatches: boolean }): Promise<RecordBook> {
    const book: RecordBook = new Map();
    for (const row of await this.repository.getRecords()) book.set(recordKey(row.scope, row.key, row.playerId), { value: row.value, matchId: row.matchId });
    const pendingIds = new Set(pending.map(m => m.id));
    const known = await this.repository.getMatches();
    const byId = new Map(known.map(m => [m.id, m]));
    const seeded = seedRecords(known.filter(m => !pendingIds.has(m.id)), options);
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
  private async processClubSnapshot(config: AchievementConfig, generator: AiGenerator, division: number | undefined) {
    let latest = await this.provider.getClub();
    const currentDivision = division ?? await this.currentDivision();
    if (currentDivision !== undefined) latest = { ...latest, division: currentDivision };
    const history: StoredSnapshot[] = await this.repository.getSnapshots(5);
    const evaluation = evaluateSnapshot({ history, latest, config, clubName: this.env.CLUB_NAME });
    const previous = history[0];
    if (previous && previous.anomalies.length === 0 && evaluation.anomalies.length === 0 && evaluation.events.length === 0 && sameTracked(previous.snapshot, latest)) {
      return { events: 0, queued: 0 };
    }

    const known = await this.repository.getMatches();
    const recentTweets = await this.repository.recentTweets(8);
    const siblings: string[] = [];
    const events: Array<DetectedEvent & { text: string }> = [];
    for (const event of evaluation.events) {
      const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: known, currentDivision: latest.division, recentTweets, otherTweetsThisMatch: siblings });
      if (!context.facts.verified) continue;
      const text = (await generator.generateDetailed(event, context)).text;
      siblings.push(text);
      events.push({ ...event, text });
    }
    const result = await this.repository.processSnapshot({
      snapshot: latest,
      anomalies: evaluation.anomalies,
      events,
      expectedPreviousId: previous?.id ?? null,
      ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES
    });
    return { events: result.events, queued: result.queued };
  }

  private async currentDivision(): Promise<number | undefined> {
    const provider = this.provider as Partial<{ getCurrentDivision(clubName: string): Promise<number | undefined> }>;
    try {
      return await provider.getCurrentDivision?.(this.env.CLUB_NAME);
    } catch {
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
    return getPollingInterval(now, this.pollingConfig(this.lastDetectedMatchAt));
  }
}
