import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { Env } from "../config/env.js";
import type { BotRepository, WeeklyApprovalCommand, WeeklyApprovalReview } from "../database/repository.js";
import { RepositoryError } from "../database/repository.js";
import type { WeeklyApprovalPreview, WeeklyRecapJob } from "./weekly-recap.job.js";
import { weeklyRecapInput } from "../graphics/attachment.service.js";
import { GraphicsService } from "../graphics/graphics.service.js";

type ApprovalRepository = BotRepository & Required<Pick<BotRepository,
  "getWeeklyPreviewRequests" | "getWeeklyApprovalEvidence" | "finishWeeklyPreview"
  | "getWeeklyApprovalCommands" | "acknowledgeWeeklyApproval" | "enqueueApprovedWeeklyReport">>;

async function reviewFor(preview: WeeklyApprovalPreview, env: Env, graphics: GraphicsService): Promise<{ review: WeeklyApprovalReview; graphic: string }> {
  const [recap, standout] = preview.events;
  if (!recap || !standout) throw new Error("Historical preview is missing its report pair.");
  const image = await graphics.renderWeeklyRecap(weeklyRecapInput(recap.event, env.TIMEZONE));
  const graphicDigest = createHash("sha256").update(image).digest("hex");
  recap.event.data.approvedGraphicDigest = graphicDigest;
  const review: WeeklyApprovalReview = {
    weekKey: preview.report.weekKey,
    graphicDigest,
    timestampPolicy: { eaSemantics: env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: env.LEGACY_MATCH_SOURCE },
    intervalStartAt: preview.report.intervalStartAt,
    intervalEndAt: preview.report.intervalEndAt,
    gaps: preview.gaps,
    discrepancies: preview.discrepancies,
    matches: preview.matches.map(match => ({
      id: match.id, completedAt: match.completedAt, opponentName: match.opponentName,
      clubScore: match.clubScore, opponentScore: match.opponentScore, result: match.result
    })),
    matchIds: preview.report.matchIds,
    teamStats: recap.event.data.recap,
    ranking: recap.event.data.performance,
    standings: recap.event.data.standings,
    teamPost: recap.text,
    standoutPost: standout.text,
    generatedEvents: preview.events
  };
  return { review, graphic: image.toString("base64") };
}

export class WeeklyApprovalJob {
  private readonly repository: ApprovalRepository;
  private readonly graphics: GraphicsService;
  private running = false;

  constructor(
    repository: BotRepository,
    private readonly weekly: WeeklyRecapJob,
    private readonly env: Env,
    private readonly workerId: string
  ) {
    if (!repository.getWeeklyPreviewRequests || !repository.getWeeklyApprovalEvidence
      || !repository.finishWeeklyPreview || !repository.getWeeklyApprovalCommands
      || !repository.acknowledgeWeeklyApproval || !repository.enqueueApprovedWeeklyReport) {
      throw new Error("The repository does not support weekly approvals.");
    }
    this.repository = repository as ApprovalRepository;
    this.graphics = new GraphicsService({ clubName: env.CLUB_NAME, postFriendlyMatches: env.POST_FRIENDLY_MATCHES, timezone: env.TIMEZONE });
  }

  async run(now = new Date()): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      const [command] = await this.repository.getWeeklyApprovalCommands(this.workerId);
      if (command) {
        try {
          await this.processCommand(command, now);
        } catch (error) {
          if (!(error instanceof RepositoryError) || /INVALID_APPROVAL_OUTPUT|APPROVAL_QUEUE_INCOMPLETE/.test(error.message)) {
            await this.repository.acknowledgeWeeklyApproval({
              workerId: this.workerId, commandId: command.id, status: "failed",
              detail: error instanceof Error ? error.message : "Unexpected weekly approval processing error."
            });
          }
          throw error;
        }
        return true;
      }
      const [request] = await this.repository.getWeeklyPreviewRequests(this.workerId);
      if (!request) return false;
      const evidence = await this.repository.getWeeklyApprovalEvidence(this.workerId, request.weekKey,
        { eaSemantics: this.env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: this.env.LEGACY_MATCH_SOURCE });
      const outcome = await this.weekly.previewHistorical(request.weekKey, now);
      if (outcome.status === "overlapping") return false;
      if (!outcome.preview) {
        await this.repository.finishWeeklyPreview({
          workerId: this.workerId, previewId: request.id, status: "rejected",
          detail: outcome.reason ?? `Weekly preview is ${outcome.status}.`
        });
        return true;
      }
      let generated: Awaited<ReturnType<typeof reviewFor>>;
      try {
        generated = await reviewFor(outcome.preview, this.env, this.graphics);
      } catch (error) {
        await this.repository.finishWeeklyPreview({
          workerId: this.workerId, previewId: request.id, status: "rejected",
          detail: `Weekly graphic preview could not be rendered: ${error instanceof Error ? error.message : "unknown rendering error"}.`
        });
        return true;
      }
      await this.repository.finishWeeklyPreview({
        workerId: this.workerId, previewId: request.id, status: "ready", evidence, ...generated
      });
      return true;
    } finally {
      this.running = false;
    }
  }

  private async processCommand(command: WeeklyApprovalCommand, now: Date): Promise<void> {
    await this.repository.acknowledgeWeeklyApproval({ workerId: this.workerId, commandId: command.id, status: "processing" });
    const reject = (detail: string) => this.repository.acknowledgeWeeklyApproval({
      workerId: this.workerId, commandId: command.id, status: "rejected", detail
    });
    const evidence = await this.repository.getWeeklyApprovalEvidence(this.workerId, command.weekKey,
      { eaSemantics: this.env.EA_MATCH_TIMESTAMP_SEMANTICS, legacySource: this.env.LEGACY_MATCH_SOURCE });
    if (evidence !== command.evidence) {
      await reject("Report evidence changed after approval. Request and confirm a new preview.");
      return;
    }
    const outcome = await this.weekly.previewHistorical(command.weekKey, now);
    if (outcome.status === "overlapping") return;
    if (!outcome.preview) {
      await reject(outcome.reason ?? `The report is ${outcome.status}.`);
      return;
    }
    const { review } = await reviewFor(outcome.preview, this.env, this.graphics);
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(review)), command.review)) {
      await reject("The report or its generated copy changed after approval. Confirm a new preview.");
      return;
    }
    try {
      await this.repository.enqueueApprovedWeeklyReport({
        workerId: this.workerId, commandId: command.id, evidence, review,
        events: outcome.preview.events, report: outcome.preview.report, ttlMinutes: this.env.MAX_TWEET_AGE_MINUTES
      });
    } catch (error) {
      if (error instanceof RepositoryError && /PREVIEW_STALE|REPORT_NOT_ELIGIBLE|REPORT_ALREADY_EXISTS/.test(error.message)) {
        await reject("The report changed or was already queued. Request a new preview if still eligible.");
        return;
      }
      throw error;
    }
  }
}
