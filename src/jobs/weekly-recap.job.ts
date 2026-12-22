import type { BotRepository, CoverageGap, EventWithText, SyncDiscrepancy, SyncState, WeeklyReportRun } from "../database/repository.js";
import type { Env } from "../config/env.js";
import { AiGenerator } from "../generation/ai.generator.js";
import { buildGenerationContext } from "../generation/context.js";
import { summarizeSession } from "../services/session-recap.js";
import { aggregateOverallPlayerPerformance, aggregatePlayerStandouts, formatPlayerStandouts } from "../services/player-standouts.js";
import {
  intervalsOverlapHalfOpen,
  latestWeeklyReportWindow,
  weeklyReportWindowForNow,
  weeklyReportWindowForWeek,
  type WeeklyReportWindow
} from "../services/weekly-calendar.js";
import { characterOverrides, publicCopyProblem, publicPlayerNames } from "../services/ea-members.js";
import { validateTweet } from "../generation/template.generator.js";
import { formatRecapDateRange } from "../services/recap-dates.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "../services/match-timestamp-policy.js";
import { hasIndependentWeeklyCoverage, isHistoricalCoverageCandidate, safeHistoricalDiscrepancy } from "../services/reconciliation.js";
import type { Match, PlayerMatchStats } from "../types/index.js";

export interface WeeklyRecapOutcome {
  status: "disabled" | "not_due" | "already_processed" | "withheld" | "queued" | "overlapping" | "preview";
  weekKey?: string;
  reason?: string;
  matchCount?: number;
  preview?: WeeklyApprovalPreview;
}

export interface WeeklyApprovalPreview {
  report: WeeklyReportRun;
  gaps: CoverageGap[];
  discrepancies: SyncDiscrepancy[];
  matches: Match[];
  events: Array<{ event: EventWithText; text: string }>;
}

export interface WeeklyRecapLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

function intervalMatches(match: Match, window: WeeklyReportWindow): boolean {
  const at = Date.parse(match.completedAt);
  return Number.isFinite(at) && at >= Date.parse(window.startAt) && at < Date.parse(window.endAt);
}

function invalidPlayerStatistics(match: Match): boolean {
  const counts: Array<keyof PlayerMatchStats> = ["goals","assists","shots","passAttempts","passes",
    "tackleAttempts","tackles","interceptions","saves","goalsConceded","redCards","secondsPlayed","penaltySaves"];
  const players = new Set<string>();
  let goals = 0;
  let assists = 0;
  for (const player of match.playerStats) {
    if (!player.playerId || players.has(player.playerId)) return true;
    players.add(player.playerId);
    if (counts.some(key => {
      const value = player[key];
      return value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0);
    })) return true;
    if ((player.rating !== undefined && (!Number.isFinite(player.rating) || player.rating < 0 || player.rating > 10))
      || (player.cleanSheet !== undefined && typeof player.cleanSheet !== "boolean")
      || (player.playerOfTheMatch !== undefined && typeof player.playerOfTheMatch !== "boolean")
      || (player.passCompletionPercentage !== undefined && (!Number.isFinite(player.passCompletionPercentage)
        || player.passCompletionPercentage < 0 || player.passCompletionPercentage > 100))
      || (player.passes !== undefined && player.passAttempts !== undefined && player.passes > player.passAttempts)
      || (player.tackles !== undefined && player.tackleAttempts !== undefined && player.tackles > player.tackleAttempts)
      || (player.goals !== undefined && player.shots !== undefined && player.goals > player.shots)) return true;
    goals += player.goals ?? 0;
    assists += player.assists ?? 0;
  }
  return goals > match.clubScore || assists > match.clubScore;
}

function coverageProblem(
  sync: SyncState,
  baselineAt: string | undefined,
  pending: Match[],
  matches: Match[],
  window: WeeklyReportWindow,
  now: Date,
  env: Env,
  historicalPreview = false
): string | undefined {
  const start = Date.parse(window.startAt);
  const end = Date.parse(window.endAt);
  const baseline = baselineAt ? Date.parse(baselineAt) : NaN;
  const full = sync.lastFullAt ? Date.parse(sync.lastFullAt) : NaN;
  const latestMatchesSync = sync.lastMatchAt ? Date.parse(sync.lastMatchAt) : NaN;
  const policy: MatchTimestampPolicy = { eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: env.LEGACY_MATCH_SOURCE };
  const reviewedCandidate = historicalPreview && isHistoricalCoverageCandidate(sync, now.toISOString())
    && sync.gaps.some(gap => gap.startAt === sync.candidate?.startAt
      && intervalsOverlapHalfOpen(gap.startAt, gap.endAt, window.startAt, window.endAt));
  if (!Number.isFinite(baseline) || baseline > start) return "match archive baseline does not cover the full reporting interval";
  if (!Number.isFinite(full) || full < end || full > now.getTime()
    || now.getTime() - full > env.RECONCILIATION_INTERVAL_HOURS * 3_600_000) {
    return "a current full reconciliation after the reporting interval is unavailable";
  }
  if (!Number.isFinite(latestMatchesSync) || latestMatchesSync < end || latestMatchesSync > now.getTime()
    || sync.lastMatchAt !== sync.lastClubAt) {
    return "match history was not synchronized with the latest club snapshot";
  }
  if (sync.consecutiveFailures > 0 || sync.matchError || sync.clubError || sync.pollError
    || sync.memberUnavailable || sync.warnings?.length || sync.clubWarnings?.length
    || (sync.candidate && !reviewedCandidate
      && (historicalPreview || !isHistoricalCoverageCandidate(sync, window.startAt)))) {
    return "synchronization has unresolved failures or pending verification";
  }
  if (sync.discrepancies.some(item => !safeHistoricalDiscrepancy(item))) {
    return "synchronization has unclassified or conflicting discrepancies";
  }
  if (!historicalPreview && sync.gaps.some(gap => intervalsOverlapHalfOpen(gap.startAt, gap.endAt, window.startAt, window.endAt))) {
    return "a recorded coverage gap overlaps the reporting interval";
  }
  if (!historicalPreview && (sync.gaps.length > 0 || sync.discrepancies.length > 0)) {
    if (!hasIndependentWeeklyCoverage(sync, window.startAt, window.endAt, policy, now)) {
      return "historical discrepancies cannot be isolated from the reporting interval";
    }
  }
  const pendingInInterval = pending.some(match => intervalMatches(match, window));
  if (pendingInInterval) return "one or more reporting-interval matches are still being processed";
  if (matches.some(match => !match.completed && match.competitionType !== "friendly")) {
    return "one or more competitive archive records in the reporting interval are incomplete";
  }
  const competitiveMatches = matches.filter(match => match.completed && match.competitionType !== "friendly");
  if (competitiveMatches.some(match => !Number.isSafeInteger(match.clubScore) || match.clubScore < 0
    || !Number.isSafeInteger(match.opponentScore) || match.opponentScore < 0
    || match.result !== (match.clubScore > match.opponentScore ? "win" : match.clubScore < match.opponentScore ? "loss" : "draw"))) {
    return "one or more archived match scores or results are invalid";
  }
  if (competitiveMatches.some(invalidPlayerStatistics)) return "one or more archived player statistics are invalid";
  if (competitiveMatches.some(match => completionTimestampEvidence(match, policy) === "unverified")) {
    return "match completion timestamps lack verified or operator-confirmed evidence";
  }
  return undefined;
}

function reportState(
  window: WeeklyReportWindow,
  status: WeeklyReportRun["status"],
  reason: string | undefined,
  matches: Match[],
  now: Date
): WeeklyReportRun {
  return {
    weekKey: window.weekKey,
    intervalStartAt: window.startAt,
    intervalEndAt: window.endAt,
    scheduledAt: window.scheduledAt,
    status,
    reason,
    matchCount: matches.length,
    matchIds: matches.map(match => match.id),
    lastCheckedAt: now.toISOString()
  };
}

export class WeeklyRecapJob {
  private running = false;

  constructor(
    private readonly repository: BotRepository,
    private readonly env: Env,
    private readonly generator: AiGenerator,
    private readonly logger?: WeeklyRecapLogger
  ) {}

  async run(now = new Date()): Promise<WeeklyRecapOutcome> {
    if (!this.env.POST_WEEKLY_RECAPS) return { status: "disabled" };
    if (this.running) return { status: "overlapping" };
    this.running = true;
    try {
      const current = latestWeeklyReportWindow(now, this.env.TIMEZONE, this.env.WEEKLY_RECAP_POST_TIME);
      const due = Date.parse(current.scheduledAt) <= now.getTime();
      if (due && !(await this.repository.getWeeklyReport(current.weekKey))) {
        return await this.evaluate(current, now, false);
      }
      const withheld = await this.repository.getNextWithheldWeeklyReport(now.toISOString());
      if (withheld) {
        const calendar = weeklyReportWindowForWeek(withheld.weekKey, this.env.TIMEZONE);
        const scheduled = new Date(withheld.scheduledAt);
        const scheduledWindow = Number.isFinite(scheduled.getTime())
          ? weeklyReportWindowForNow(scheduled, this.env.TIMEZONE, "00:00") : undefined;
        if (Date.parse(calendar.startAt) !== Date.parse(withheld.intervalStartAt)
          || Date.parse(calendar.endAt) !== Date.parse(withheld.intervalEndAt)
          || scheduledWindow?.weekKey !== withheld.weekKey || scheduled.getTime() > now.getTime()
          || Date.parse(withheld.intervalEndAt) >= now.getTime()) {
          const reason = "The stored historical reporting period is invalid.";
          await this.repository.saveWeeklyReport({ ...withheld, reason, lastCheckedAt: now.toISOString() });
          return { status: "withheld", weekKey: withheld.weekKey, reason, matchCount: withheld.matchCount };
        }
        return await this.evaluate({ ...calendar, scheduledAt: withheld.scheduledAt }, now, false);
      }
      return due ? { status: "already_processed", weekKey: current.weekKey } : { status: "not_due" };
    } finally {
      this.running = false;
    }
  }

  async previewHistorical(weekKey: string, now = new Date()): Promise<WeeklyRecapOutcome> {
    if (this.running) return { status: "overlapping" };
    if (!this.env.POST_WEEKLY_RECAPS || !this.env.POST_WEEKLY_STANDOUTS
      || !this.env.GRAPHICS_ENABLED || !this.env.WEEKLY_RECAP_GRAPHICS_ENABLED) {
      return { status: "disabled", weekKey, reason: "Weekly recaps, standouts and weekly graphics must be enabled." };
    }
    this.running = true;
    try {
      const report = await this.repository.getWeeklyReport(weekKey);
      if (!report || report.status !== "withheld") {
        return { status: "withheld", weekKey, reason: "No withheld historical report exists." };
      }
      const calendar = weeklyReportWindowForWeek(weekKey, this.env.TIMEZONE);
      const scheduledAt = new Date(report.scheduledAt);
      const scheduledWindow = Number.isFinite(scheduledAt.getTime())
        ? weeklyReportWindowForNow(scheduledAt, this.env.TIMEZONE, "00:00") : undefined;
      if (Date.parse(calendar.startAt) !== Date.parse(report.intervalStartAt)
        || Date.parse(calendar.endAt) !== Date.parse(report.intervalEndAt)
        || scheduledWindow?.weekKey !== weekKey || scheduledAt.getTime() > now.getTime()
        || Date.parse(report.intervalEndAt) >= now.getTime()) {
        return { status: "withheld", weekKey, reason: "The stored historical reporting period is invalid." };
      }
      return await this.evaluate({ ...calendar, scheduledAt: report.scheduledAt }, now, true);
    } finally {
      this.running = false;
    }
  }

  private async evaluate(window: WeeklyReportWindow, now: Date, historicalPreview: boolean): Promise<WeeklyRecapOutcome> {
      const timestampPolicy: MatchTimestampPolicy = {
        eaSemantics: this.env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: this.env.LEGACY_MATCH_SOURCE
      };
      const previous = await this.repository.getWeeklyReport(window.weekKey);
      if (previous?.status === "queued" || previous?.status === "skipped") {
        return { status: "already_processed", weekKey: window.weekKey };
      }

      const matches: Match[] = [];
      let offset = 0;
      while (true) {
        const page = await this.repository.getMatchesInInterval(window.startAt, window.endAt, offset, 500);
        matches.push(...page.matches);
        if (!page.hasMore) break;
        if (page.matches.length === 0) throw new Error("Weekly match pagination reported more rows without returning any.");
        offset += page.matches.length;
      }
      const eligible = matches.filter(match => match.completed && match.competitionType !== "friendly");
      const [sync, state, pending, ambiguous] = await Promise.all([
        this.repository.getSyncState(),
        this.repository.getState(),
        this.repository.listPendingMatches(),
        this.repository.hasUnverifiedCompetitiveMatchesObservedSince(window.startAt, timestampPolicy)
      ]);
      const gaps = sync.gaps.filter(gap =>
        intervalsOverlapHalfOpen(gap.startAt, gap.endAt, window.startAt, window.endAt));
      const problem = ambiguous
        ? "match completion timestamps are not verified; an observed match could belong to this reporting interval"
        : state
        ? coverageProblem(sync, state.baselineEstablishedAt, pending, matches, window, now, this.env, historicalPreview)
        : "persistent bot state and its verified archive baseline are unavailable";
      if (problem) {
        if (!historicalPreview) await this.repository.saveWeeklyReport(reportState(window, "withheld", problem, eligible, now));
        this.logger?.warn({ weekKey: window.weekKey, matchCount: eligible.length, reason: problem }, "Weekly recap held for incomplete evidence");
        return { status: "withheld", weekKey: window.weekKey, reason: problem, matchCount: eligible.length };
      }
      if (historicalPreview && gaps.length === 0 && sync.discrepancies.length === 0) {
        return { status: "withheld", weekKey: window.weekKey, reason: "No historical completeness issue is available for review." };
      }

      if (eligible.length < this.env.MIN_MATCHES_FOR_WEEKLY_RECAP) {
        const reason = `only ${eligible.length} eligible matches are archived; ${this.env.MIN_MATCHES_FOR_WEEKLY_RECAP} required`;
        if (!historicalPreview) await this.repository.saveWeeklyReport(reportState(window, "withheld", reason, eligible, now));
        return { status: "withheld", weekKey: window.weekKey, reason, matchCount: eligible.length };
      }

      const recap = summarizeSession(eligible);
      const recapDateLabel = formatRecapDateRange(window.startAt, window.displayEndAt, this.env.TIMEZONE);
      const event: EventWithText = {
        id: `weekly-recap:${window.weekKey}`,
        type: "WEEKLY_RECAP",
        priority: 5,
        data: {
          matchIds: eligible.map(match => match.id),
          matches: recap.matches,
          wins: recap.wins,
          draws: recap.draws,
          losses: recap.losses,
          goalsFor: recap.goalsFor,
          goalsAgainst: recap.goalsAgainst,
          recap,
          intervalStartAt: window.startAt,
          intervalEndAt: window.endAt,
          weekKey: window.weekKey,
          recapDateLabel,
          ...(!historicalPreview && (sync.gaps.length > 0 || sync.discrepancies.length > 0) ? { verifiedCoverageRequired: true } : {}),
          ...(historicalPreview ? { coverageIncomplete: true, graphicRequired: true } : {})
        }
      };
      const context = buildGenerationContext({ event, clubName: this.env.CLUB_NAME, matches: eligible, timestampPolicy });
      if (!context.facts.verified) {
        const reason = context.facts.unverifiedReason ?? "weekly recap facts could not be verified";
        if (!historicalPreview) await this.repository.saveWeeklyReport(reportState(window, "withheld", reason, eligible, now));
        return { status: "withheld", weekKey: window.weekKey, reason, matchCount: eligible.length };
      }
      const text = (await this.generator.generateDetailed(event, context)).text;
      const memberState = await this.repository.getEaMemberState();
      const names = publicPlayerNames(memberState, characterOverrides(this.env.CHARACTER_NAME_OVERRIDES));
      const ranking = aggregateOverallPlayerPerformance(eligible, names, this.env.WEEKLY_MIN_RATED_APPEARANCES);
      const leaders = aggregatePlayerStandouts(eligible, names, this.env.WEEKLY_MIN_RATED_APPEARANCES, { minimumPassAttempts: 50 });
      event.data.performanceModel = "fr3sh-player-v2";
      event.data.performance = ranking;
      event.data.standings = leaders;
      const copyProblem = publicCopyProblem(text, memberState, names);
      if (copyProblem || !validateTweet(text)) {
        const reason = copyProblem ?? "generated weekly recap exceeds the supported tweet length";
        if (!historicalPreview) await this.repository.saveWeeklyReport(reportState(window, "withheld", reason, eligible, now));
        return { status: "withheld", weekKey: window.weekKey, reason, matchCount: eligible.length };
      }

      const events: Array<{ event: EventWithText; text: string }> = [{ event, text }];
      if (this.env.POST_WEEKLY_STANDOUTS) {
        const minimumPassAttempts = 50;
        if (leaders.length > 0) {
          const standout: EventWithText = {
            id: `weekly-standouts:${window.weekKey}`,
            type: "WEEKLY_STANDOUTS",
            priority: 5,
            dependsOnEventId: event.id,
            data: {
              weekKey: window.weekKey,
              matchIds: eligible.map(match => match.id),
              intervalStartAt: window.startAt,
              intervalEndAt: window.endAt,
              minimumRatedAppearances: this.env.WEEKLY_MIN_RATED_APPEARANCES,
              minimumPassAttempts,
              performanceModel: "fr3sh-player-v2",
              ...(!historicalPreview && (sync.gaps.length > 0 || sync.discrepancies.length > 0) ? { verifiedCoverageRequired: true } : {}),
              ...(historicalPreview ? { coverageIncomplete: true } : {}),
              leaders
            }
          };
          const standoutText = formatPlayerStandouts(leaders, "WEEKLY", recapDateLabel, ranking, historicalPreview);
          if (validateTweet(standoutText) && (!historicalPreview || !publicCopyProblem(standoutText, memberState, names))) events.push({ event: standout, text: standoutText });
          else this.logger?.warn({ weekKey: window.weekKey }, "Weekly standouts could not fit a complete category within the post limit");
        }
      }
      const queuedReport = reportState(window, "queued", undefined, eligible, now);
      if (historicalPreview) {
        if (events.length !== 2) {
          return { status: "withheld", weekKey: window.weekKey, reason: "An eligible standalone player standout could not be generated." };
        }
        return {
          status: "preview",
          weekKey: window.weekKey,
          matchCount: eligible.length,
          preview: { report: queuedReport, gaps, discrepancies: sync.discrepancies, matches: eligible, events }
        };
      }
      await this.repository.enqueueEventPair(events, {
        ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES,
        weeklyReport: queuedReport
      });
      this.logger?.info({ weekKey: window.weekKey, matchCount: eligible.length, events: events.length }, "Weekly recap pair queued");
      return { status: "queued", weekKey: window.weekKey, matchCount: eligible.length };
  }
}
