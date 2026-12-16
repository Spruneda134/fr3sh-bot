import type { BotRepository } from "../database/repository.js";
import type { DetectedEvent, Match } from "../types/index.js";
import { hasMediaScope, type OAuthTokenManager } from "../twitter/oauth.js";
import { MediaUploadError, type MediaFailureKind, type XMediaUploader } from "../twitter/media.js";
import { divisionMovementAltText, matchResultAltText } from "./alt-text.js";
import { DIVISION_GRAPHIC_EVENT_TYPES, divisionGraphicTransition } from "./division-eligibility.js";
import type { GraphicsService } from "./graphics.service.js";

export const GRAPHIC_EVENT_TYPES: ReadonlySet<string> = new Set(["MATCH_WIN", "MATCH_DRAW", "MATCH_LOSS"]);

export type GraphicFailureStage = "lookup" | "render" | "authorization" | "upload";

export type GraphicPreparation =
  | { status: "not_applicable"; reason: string }
  | { status: "ready"; mediaId: string; reused: boolean }
  | {
    status: "failed";
    stage: GraphicFailureStage;
    reason: string;
    permanent: boolean;
    kind?: MediaFailureKind;
    retryAfterSeconds?: number;
  };

export interface GraphicAttachmentProvider {
  prepare(input: { queueId: string; event: DetectedEvent }): Promise<GraphicPreparation>;
  /** Forgets a cached media identifier, e.g. after X rejected it when the post was submitted. */
  invalidate(queueId: string): void;
  /** Drops cached state once the queue item is settled. */
  release(queueId: string): void;
}

export interface GraphicLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface MatchGraphicAttachmentConfig {
  enabled: boolean;
  matchResultEnabled: boolean;
  /** Division graphics default to off; each direction is enabled independently. */
  promotionEnabled?: boolean;
  relegationEnabled?: boolean;
  clubName: string;
  postFriendlyMatches: boolean;
  /** Live publishing is active; false (dry-run or disabled bot) forbids any render or upload. */
  live: boolean;
}

type TokenSource = Pick<OAuthTokenManager, "getAccessToken" | "forceRefresh" | "getGrantedScopes">;

const REUSE_MARGIN_MS = 60_000;

export class MatchGraphicAttachmentService implements GraphicAttachmentProvider {
  private readonly uploads = new Map<string, { mediaId: string; expiresAt: number }>();

  constructor(
    private readonly deps: {
      repository: Pick<BotRepository, "getMatches">;
      graphics: Pick<GraphicsService, "renderMatch" | "renderDivisionMovement">;
      uploader: Pick<XMediaUploader, "upload">;
      tokens: TokenSource | null;
      config: MatchGraphicAttachmentConfig;
      logger?: GraphicLogger;
      clock?: () => Date;
    }
  ) {}

  private get now(): number {
    return (this.deps.clock?.() ?? new Date()).getTime();
  }

  invalidate(queueId: string): void {
    this.uploads.delete(queueId);
  }

  release(queueId: string): void {
    this.uploads.delete(queueId);
  }

  async prepare(input: { queueId: string; event: DetectedEvent }): Promise<GraphicPreparation> {
    const { config, logger } = this.deps;
    const { queueId, event } = input;
    if (!config.enabled) return { status: "not_applicable", reason: "graphics_disabled" };
    const divisionEvent = DIVISION_GRAPHIC_EVENT_TYPES.has(event.type);
    if (!divisionEvent && !GRAPHIC_EVENT_TYPES.has(event.type)) return { status: "not_applicable", reason: "unsupported_event_type" };
    if (divisionEvent) {
      const enabled = event.type === "CLUB_PROMOTION" ? config.promotionEnabled : config.relegationEnabled;
      if (!enabled) return { status: "not_applicable", reason: "division_graphics_disabled" };
    } else if (!config.matchResultEnabled) {
      return { status: "not_applicable", reason: "match_result_graphics_disabled" };
    }
    if (!config.live) return { status: "not_applicable", reason: "publishing_not_live" };
    // An unverified transition is a not-applicable condition, never a failure, so the text announcement still publishes.
    const transition = divisionEvent ? divisionGraphicTransition(event) : undefined;
    if (divisionEvent && !transition) return { status: "not_applicable", reason: "division_transition_unverified" };
    logger?.info({ queueId, eventType: event.type }, "Graphic-eligible announcement detected");

    const cached = this.uploads.get(queueId);
    if (cached && cached.expiresAt - this.now > REUSE_MARGIN_MS) {
      logger?.info({ queueId }, "Reusing previously uploaded graphic media");
      return { status: "ready", mediaId: cached.mediaId, reused: true };
    }
    this.uploads.delete(queueId);

    let matchForGraphic: Match | undefined;
    if (!transition) {
      const match = await this.lookupMatch(event);
      if ("failure" in match) return this.fail(queueId, "lookup", match.failure, true);
      matchForGraphic = match.match;
    }

    const authorization = await this.verifyAuthorization();
    if (authorization) return this.fail(queueId, "authorization", authorization, true, "missing_scope");

    const rendered = transition ? await this.renderDivision(transition) : await this.render(matchForGraphic!);
    if ("failure" in rendered) {
      return rendered.skip
        ? { status: "not_applicable", reason: rendered.failure }
        : this.fail(queueId, "render", rendered.failure, true);
    }

    const altText = transition
      ? divisionMovementAltText({ direction: transition.direction, previousName: transition.previous.name, newName: transition.next.name }, config.clubName)
      : matchResultAltText(matchForGraphic!, config.clubName);
    try {
      const uploaded = await this.upload(rendered.image, altText);
      this.uploads.set(queueId, { mediaId: uploaded.mediaId, expiresAt: Date.parse(uploaded.expiresAt) });
      logger?.info({ queueId, bytes: uploaded.bytes, expiresAt: uploaded.expiresAt }, "Graphic uploaded to X media storage");
      return { status: "ready", mediaId: uploaded.mediaId, reused: false };
    } catch (error) {
      if (error instanceof MediaUploadError) {
        if (error.kind === "missing_scope") logger?.warn({ queueId }, "X media permission is missing; run npm run bot:auth");
        return this.fail(queueId, "upload", error.message, error.permanent, error.kind, error.retryAfterSeconds);
      }
      return this.fail(queueId, "upload", "Graphic upload failed unexpectedly.", false);
    }
  }

  private fail(
    queueId: string,
    stage: GraphicFailureStage,
    reason: string,
    permanent: boolean,
    kind?: MediaFailureKind,
    retryAfterSeconds?: number
  ): GraphicPreparation {
    this.deps.logger?.warn({ queueId, stage, kind, permanent }, `Graphic ${stage} failed: ${reason}`);
    return { status: "failed", stage, reason, permanent, ...(kind ? { kind } : {}), ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
  }

  private async lookupMatch(event: DetectedEvent): Promise<{ match: Match } | { failure: string }> {
    if (!event.matchId) return { failure: "The announcement has no verified match reference." };
    let matches: Match[];
    try {
      matches = await this.deps.repository.getMatches(200);
    } catch {
      return { failure: "Verified match data could not be loaded." };
    }
    const match = matches.find(candidate => candidate.id === event.matchId);
    if (!match) return { failure: "Verified match data was not found for the announcement." };
    const expected = match.result === "win" ? "MATCH_WIN" : match.result === "loss" ? "MATCH_LOSS" : "MATCH_DRAW";
    if (event.type !== expected
      || (event.data.clubScore !== undefined && event.data.clubScore !== match.clubScore)
      || (event.data.opponentScore !== undefined && event.data.opponentScore !== match.opponentScore)) {
      return { failure: "The announcement does not match the verified match result." };
    }
    return { match };
  }

  /** Returns a failure reason when the stored grant verifiably lacks the media scope. */
  private async verifyAuthorization(): Promise<string | undefined> {
    const { tokens } = this.deps;
    if (!tokens) return "X OAuth token storage is not configured.";
    try {
      const scopes = await tokens.getGrantedScopes();
      if (scopes === null) return "No X OAuth tokens are stored. Run npm run bot:auth.";
      // A grant that recorded no scopes cannot be verified; X itself decides during the upload.
      if (scopes.length > 0 && !hasMediaScope(scopes)) {
        return "The stored X authorization lacks the media scope. Run npm run bot:auth to reauthorize.";
      }
    } catch {
      return "Stored X authorization could not be read.";
    }
    return undefined;
  }

  private async renderDivision(transition: NonNullable<ReturnType<typeof divisionGraphicTransition>>):   Promise<{ image: Buffer } | { failure: string; skip?: boolean }> {
    const started = Date.now();
    try {
      const image = await this.deps.graphics.renderDivisionMovement({ direction: transition.direction, previous: transition.previous, next: transition.next });
      this.deps.logger?.info({ durationMs: Date.now() - started, bytes: image.length }, "Division graphic rendered");
      return { image };
    } catch (error) {
      return { failure: error instanceof Error ? `Graphic rendering failed: ${error.message}` : "Graphic rendering failed." };
    }
  }

  private async render(match: Match): Promise<{ image: Buffer } | { failure: string; skip?: boolean }> {
    const started = Date.now();
    try {
      const rendered = await this.deps.graphics.renderMatch(match);
      if (!rendered) return { failure: "match_not_graphic_eligible", skip: true };
      this.deps.logger?.info({ durationMs: Date.now() - started, bytes: rendered.image.length }, "Graphic rendered");
      return { image: rendered.image };
    } catch (error) {
      return { failure: error instanceof Error ? `Graphic rendering failed: ${error.message}` : "Graphic rendering failed." };
    }
  }

  private async upload(image: Buffer, altText: string) {
    const { tokens, uploader } = this.deps;
    let accessToken = await tokens!.getAccessToken();
    try {
      return await uploader.upload(accessToken, image, altText);
    } catch (error) {
      if (!(error instanceof MediaUploadError) || error.kind !== "auth") throw error;
      // Nothing is created by a rejected upload, so one refresh and one repeat cannot duplicate anything.
      accessToken = await tokens!.forceRefresh();
      return uploader.upload(accessToken, image, altText);
    }
  }
}
