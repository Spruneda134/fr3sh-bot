import pino from "pino";
import { loadEnv } from "../src/config/env.js";
import { MockProvider } from "../src/providers/mock.provider.js";
import { JsonProvider } from "../src/providers/json.provider.js";
import { CURRENT_DIVISION_ENDPOINT, EaProvider } from "../src/providers/ea.provider.js";
import { createIsolatedRepository, createProductionRepository } from "../src/database/factory.js";
import { applyBaseline, planBaseline, renderBaselinePlan } from "../src/jobs/init-baseline.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { TemplateGenerator } from "../src/generation/template.generator.js";
import { runApiChecks } from "../src/diagnostics/api-check.js";
import { collectInspectReport, renderInspectReport } from "../src/diagnostics/inspect-club.js";
import { buildTweetPreview, renderTweetPreview } from "../src/diagnostics/preview-tweets.js";
import { AiGenerator } from "../src/generation/ai.generator.js";
import type { DetectedEvent } from "../src/types/index.js";
import { calculateSeasonTotals, parseSeasonCalendar } from "../src/services/season-calendar.js";
import { comparableClubDeltas, comparablePlayerDeltas, synchronizationHealth } from "../src/services/reconciliation.js";
import { startOfDayInTimezone } from "../src/queue/queue.worker.js";
import { normalizeDivision } from "../src/divisions/divisions.js";
import { latestWeeklyReportWindow } from "../src/services/weekly-calendar.js";
import { renderIncidentEmail } from "../src/observability/notifications.js";
import type { OperationalIncident } from "../src/observability/types.js";

const command = process.argv[2] ?? "once";

async function createProvider(env: ReturnType<typeof loadEnv>) {
  if (env.FC_DATA_PROVIDER === "json") return new JsonProvider(env.FC_IMPORT_PATH || "fixtures/matches.json");
  if (env.FC_DATA_PROVIDER === "ea") return new EaProvider({ baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME });
  return new MockProvider();
}

async function main() {
  const env = loadEnv();
  const logger = pino({ level: env.LOG_LEVEL });
  const provider = await createProvider(env);

  if (command === "init-baseline") {
    const confirmed = process.argv.includes("--confirm");
    const plan = await planBaseline(provider, provider instanceof EaProvider ? { verifyClub: () => provider.verifyClub() } : {});
    console.log(renderBaselinePlan(plan, confirmed));
    if (!confirmed) return;
    const result = await applyBaseline(createProductionRepository(env), plan);
    console.log(result.already
      ? `Baseline already exists (established ${result.baselineEstablishedAt}); nothing was changed.`
      : `Baseline stored: ${result.matchesStored} matches at ${result.baselineEstablishedAt}. No tweets were generated.`);
    return;
  }
  if (command === "status") {
    const repository = createProductionRepository(env);
    const seasons = parseSeasonCalendar(env.SEASON_CALENDAR);
    const matches = seasons.length > 0 ? await repository.getMatches(1001) : [];
    const now = new Date();
    const weeklyWindow = latestWeeklyReportWindow(now, env.TIMEZONE, env.WEEKLY_RECAP_POST_TIME);
    const weeklyRecap = await repository.getWeeklyReport(weeklyWindow.weekKey);
    const state = await repository.getSyncState();
    const diagnostics = await repository.getDivisionDiagnostics();
    const divisionTransitions = await repository.getDivisionTransitions();
    const currentSnapshot = diagnostics.current;
    const lastValid = diagnostics.lastValid;
    const currentValid = currentSnapshot?.snapshot.divisionSource === CURRENT_DIVISION_ENDPOINT
      ? normalizeDivision(currentSnapshot.snapshot.division) : undefined;
    const observation = currentSnapshot?.snapshot.divisionObservation;
    const currentAge = currentSnapshot ? Math.floor((now.getTime() - Date.parse(currentSnapshot.at)) / 1000) : null;
    const fresh = currentAge !== null && currentAge >= 0
      && currentAge <= Math.max(env.INACTIVE_POLL_INTERVAL_MINUTES, env.PEAK_POLL_INTERVAL_MINUTES, env.ACTIVE_POLL_INTERVAL_MINUTES) * 120
      && !state.clubError && !state.matchError && !state.pollError && !state.consecutiveFailures;
    const status = await repository.getStatus({ dayStart: startOfDayInTimezone(now, env.TIMEZONE).toISOString(),
      maxPerDay: env.MAX_TWEETS_PER_DAY, resultReserve: env.MATCH_RESULT_DAILY_RESERVE,
      now: now.toISOString(), maxAgeMinutes: env.MAX_TWEET_AGE_MINUTES, publishingEnabled: env.BOT_ENABLED && !env.DRY_RUN });
    const counts = status.matches && typeof status.matches === "object" ? Object.values(status.matches) : [];
    const archived = counts.reduce<number>((sum, count) => sum + (typeof count === "number" ? count : 0), 0);
    const fullAge = state.lastFullAt ? now.getTime() - Date.parse(state.lastFullAt) : Infinity;
    let reconciled = Boolean(state.lastFullAt && state.lastClubAt && state.lastMatchAt === state.lastClubAt
      && state.lastMemberAt && state.memberAnchor && state.clubAnchor?.settled && state.latestClub
      && fullAge >= 0 && fullAge <= env.RECONCILIATION_INTERVAL_HOURS * 3_600_000
      && !state.consecutiveFailures && !state.discrepancies.length && !state.warnings?.length && !state.clubWarnings?.length && !state.candidate);
    if (reconciled && state.clubAnchor && state.latestClub && state.lastClubAt && state.memberAnchor && state.lastMemberAt) {
      const clubMatches = await repository.getMatchesBetween(state.clubAnchor.at, state.lastClubAt);
      const playerMatches = await repository.getMatchesBetween(state.memberAnchor.at, state.lastMemberAt);
      const members = await repository.getEaMemberState();
      const clubComparison = comparableClubDeltas(state.clubAnchor.snapshot, state.latestClub, clubMatches);
      reconciled = clubComparison.consistent && clubComparison.discrepancies.length === 0
        && comparablePlayerDeltas(state.memberAnchor.identities, members.identities, playerMatches).length === 0
        && (await repository.getSyncState()).revision === state.revision;
    }
    console.log(JSON.stringify({
      state: await repository.getState(),
      ...status,
      division: {
        currentRaw: fresh ? observation?.rawDivision ?? currentValid?.rawValue ?? null : null,
        currentNormalized: fresh ? currentValid?.name ?? null : null,
        currentObservationValid: fresh ? observation?.valid ?? Boolean(currentValid) : false,
        currentObservationError: fresh ? observation?.error ?? null : null,
        source: CURRENT_DIVISION_ENDPOINT,
        lastSuccessfulObservationAt: lastValid?.at ?? null,
        observationAgeSeconds: lastValid ? Math.max(0, Math.floor((now.getTime() - Date.parse(lastValid.at)) / 1000)) : null,
        lastKnownValid: lastValid ? { raw: lastValid.snapshot.division, name: normalizeDivision(lastValid.snapshot.division)?.name, at: lastValid.at } : null,
        baselineEstablished: Boolean(lastValid),
        transitions: divisionTransitions.map(({ event: _event, ...transition }) => { void _event; return transition; }),
        sourceDisagreement: null,
        observationStatus: !currentValid ? "unavailable" : fresh ? "fresh" : "stale_or_poll_failure",
        graphics: diagnostics.graphics,
        graphicsMetricsNote: "Counts cover recorded decisions only; unrecorded publications have unknown media status."
      },
      synchronization: synchronizationHealth(state, now, archived),
      weeklyRecap: {
        enabled: env.POST_WEEKLY_RECAPS,
        standoutsEnabled: env.POST_WEEKLY_STANDOUTS,
        graphicsEnabled: env.WEEKLY_RECAP_GRAPHICS_ENABLED,
        timezone: env.TIMEZONE,
        postTime: env.WEEKLY_RECAP_POST_TIME,
        timestampPolicy: {
          eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS,
          legacySource: env.LEGACY_MATCH_SOURCE,
          permitsEaWeeklyTimestamps: env.EA_MATCH_TIMESTAMP_SEMANTICS === "completion",
          note: "Operator acceptance is not independent verification; all other coverage safeguards remain in force."
        },
        window: { weekKey: weeklyWindow.weekKey, startAt: weeklyWindow.startAt, endAt: weeklyWindow.endAt },
        latestRun: weeklyRecap
      },
      ...(seasons.length > 0 ? { seasons: seasons.map(season => calculateSeasonTotals(season, matches, { now, queryLimit: 1000, reconciled, gaps: state.gaps })) } : {})
    }, null, 2));
    return;
  }
  if (command === "health") {
    const repository = createProductionRepository(env);
    const health = await repository.getWorkerHealth?.();
    console.log(JSON.stringify({
      observabilityEnabled: env.OBSERVABILITY_ENABLED,
      healthchecksEnabled: env.HEALTHCHECKS_ENABLED,
      intervalSeconds: env.HEALTHCHECKS_INTERVAL_SECONDS,
      workers: health ?? []
    }, null, 2));
    return;
  }
  if (command === "incidents") {
    const repository = createProductionRepository(env);
    const incidents = await repository.getIncidents?.(true);
    console.log(JSON.stringify({ incidents: incidents ?? [] }, null, 2));
    return;
  }
  if (command === "metrics") {
    const repository = createProductionRepository(env);
    const now = new Date();
    const start = new Date(now.getTime() - (process.argv.includes("--7d") ? 7 : 1) * 24 * 60 * 60_000).toISOString();
    const metrics = await repository.getApiMetrics?.(start, now.toISOString());
    console.log(JSON.stringify({ periodStartAt: start, periodEndAt: now.toISOString(), metrics: metrics ?? [] }, null, 2));
    return;
  }
  if (command === "preview-notifications") {
    const incident: OperationalIncident = {
      id: "00000000-0000-4000-8000-000000000001",
      clubId: "synthetic-club",
      fingerprint: "synthetic-club:ea:ea-api-outage",
      category: "ea_connectivity",
      severity: "high",
      status: "active",
      title: "EA API outage detected",
      description: "Three consecutive EA polling cycles failed. Check EA connectivity and restore the provider endpoint.",
      service: "EA Clubs API",
      firstOccurrenceAt: new Date().toISOString(),
      latestOccurrenceAt: new Date().toISOString(),
      occurrenceCount: 3,
      notificationState: "pending"
    };
    const email = renderIncidentEmail(incident, env.TIMEZONE);
    console.log(JSON.stringify({ previewOnly: true, subject: email.subject, html: email.html, text: email.text }, null, 2));
    return;
  }
  if (command === "test-notification") {
    if (!process.argv.includes("--confirm")) {
      console.log("Preview-only: add --confirm to send a controlled test email. No email was sent.");
      const incident: OperationalIncident = {
        id: "00000000-0000-4000-8000-000000000002",
        clubId: "synthetic-club",
        fingerprint: "synthetic-club:test:controlled-test",
        category: "notification_test",
        severity: "warning",
        status: "active",
        title: "Controlled notification test",
        description: "This is a controlled operational test notification.",
        service: "Resend",
        firstOccurrenceAt: new Date().toISOString(),
        latestOccurrenceAt: new Date().toISOString(),
        occurrenceCount: 1,
        notificationState: "pending"
      };
      const email = renderIncidentEmail(incident, env.TIMEZONE);
      console.log(JSON.stringify({ previewOnly: true, subject: email.subject, text: email.text }, null, 2));
      return;
    }
    if (!env.NOTIFICATIONS_ENABLED) {
      console.error("NOTIFICATIONS_ENABLED=false; live test notification was not sent.");
      process.exitCode = 1;
      return;
    }
    if (!env.RESEND_API_KEY || !env.NOTIFICATION_FROM_EMAIL || !env.NOTIFICATION_TO_EMAILS) {
      console.error("Resend credentials are incomplete.");
      process.exitCode = 1;
      return;
    }
    const { Resend } = await import("resend");
    const resend = new Resend(env.RESEND_API_KEY);
    const incident: OperationalIncident = {
      id: "00000000-0000-4000-8000-000000000002",
      clubId: env.CLUB_ID || "unconfigured",
      fingerprint: `${env.CLUB_ID}:notification_test:controlled-test`,
      category: "notification_test",
      severity: "warning",
      status: "active",
      title: "Controlled notification test",
      description: "This is a controlled operational test notification.",
      service: "Resend",
      firstOccurrenceAt: new Date().toISOString(),
      latestOccurrenceAt: new Date().toISOString(),
      occurrenceCount: 1,
      notificationState: "pending"
    };
    const email = renderIncidentEmail(incident, env.TIMEZONE);
    const recipients = env.NOTIFICATION_TO_EMAILS.split(",").map(value => value.trim()).filter(Boolean);
    const result = await resend.emails.send({
      from: env.NOTIFICATION_FROM_EMAIL,
      to: recipients,
      subject: email.subject,
      html: email.html,
      text: email.text
    }, { idempotencyKey: incident.fingerprint });
    if (result.error) {
      console.error(`Resend rejected the test notification: ${result.error.message}`);
      process.exitCode = 1;
    } else {
      console.log("Test notification accepted by Resend. Inbox delivery is not confirmed.");
    }
    return;
  }
  // Every remaining command runs on isolated in-memory storage and never touches Supabase.
  const repository = createIsolatedRepository();

  if (command === "preview-tweets") {
    const useAi = process.argv.includes("--ai");
    if (useAi && !env.OPENAI_API_KEY) {
      console.error("--ai requires OPENAI_API_KEY to be set.");
      process.exitCode = 1;
      return;
    }
    const matches = await provider.getRecentMatches();
    let currentDivision: number | undefined;
    if (useAi && provider instanceof EaProvider) {
      currentDivision = await provider.getCurrentDivision(env.CLUB_NAME).catch(() => undefined);
    }
    const aiGenerator = useAi ? new AiGenerator(env.OPENAI_API_KEY, env.OPENAI_MODEL, true, undefined, 3, {
      reasoningEffort: env.OPENAI_REASONING_EFFORT,
      maxCompletionTokens: env.OPENAI_MAX_COMPLETION_TOKENS
    }) : undefined;
    console.log(renderTweetPreview(await buildTweetPreview(matches, { clubName: env.CLUB_NAME, aiGenerator, currentDivision })));
    return;
  }
  if (command === "inspect-club") {
    if (!(provider instanceof EaProvider)) {
      console.error("inspect-club requires FC_DATA_PROVIDER=ea with CLUB_ID and CLUB_PLATFORM set.");
      process.exitCode = 1;
      return;
    }
    const report = await collectInspectReport(provider, { clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME });
    console.log(renderInspectReport(report));
    if (!report.verification?.verified || Object.keys(report.errors).length > 0) process.exitCode = 1;
    return;
  }

  if (command === "check-api") {
    const report = await runApiChecks(env, provider);
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "fail") process.exitCode = 1;
    return;
  }
  if (command === "simulate") {
    const event: DetectedEvent = {
      id: "simulate-win",
      type: "MATCH_WIN",
      priority: 3,
      data: { clubName: "Fr3sh FC", opponentName: "Sunday League FC", clubScore: 4, opponentScore: 1 }
    };
    console.log(new TemplateGenerator().generate(event));
    return;
  }
  if (command === "dry-run") {
    logger.info("Dry run: no live Twitter publishing will occur.");
  }
  if (command === "seed") {
    const matches = await provider.getRecentMatches();
    await repository.initializeBaseline({ matches });
    console.log(`Seeded ${repository.matches.size} historical matches into isolated memory without publishing.`);
    return;
  }

  const job = new PollMatchesJob(provider, repository, env, { autoBaseline: true });
  try {
    const result = await job.run();
    console.log(JSON.stringify({ result, mode: job.currentMode, nextIntervalMinutes: job.getInterval(), queue: repository.queue }, null, 2));
  } catch (error) {
    logger.error({ err: error }, "Polling cycle failed");
    process.exitCode = 1;
  }
}

main();
