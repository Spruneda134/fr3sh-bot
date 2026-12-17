import type { Match } from "../types/index.js";
import { getGraphicTemplate } from "./template-registry.js";
import type { FullTimeGraphicRenderOptions, MatchResultGraphicEvent } from "./types.js";
import { validateFullTimeMatch } from "./templates/full-time.js";
import { renderDivisionMovementGraphic } from "./templates/division-movement.js";
import { sessionRecapTemplate } from "./templates/session-recap.js";
import type { DivisionMovementGraphicInput, SessionRecapGraphicInput, WeeklyRecapGraphicInput } from "./types.js";

export interface GraphicsServiceOptions extends FullTimeGraphicRenderOptions {
  postFriendlyMatches: boolean;
  timezone?: string;
}

export interface RenderedMatchGraphic {
  eventType: MatchResultGraphicEvent;
  image: Buffer;
}

export function matchResultGraphicEvent(
  match: Match,
  postFriendlyMatches: boolean
): MatchResultGraphicEvent | undefined {
  if (!match.completed || match.forfeitedByClub || match.forfeitedByOpponent) return undefined;
  if (match.competitionType !== "league" && match.competitionType !== "playoff" && match.competitionType !== "friendly") {
    return undefined;
  }
  if (match.competitionType === "friendly" && !postFriendlyMatches) return undefined;
  validateFullTimeMatch(match, "Fr3sh FC");
  switch (match.result) {
    case "win": return "MATCH_WIN";
    case "draw": return "MATCH_DRAW";
    case "loss": return "MATCH_LOSS";
  }
}

export class GraphicsService {
  constructor(private readonly options: GraphicsServiceOptions) {}

  /** Renders a verified adjacent division move. Throws on anything that is not exactly one such move. */
  renderDivisionMovement(input: DivisionMovementGraphicInput): Promise<Buffer> {
    return renderDivisionMovementGraphic(input);
  }

  renderSessionRecap(input: Omit<SessionRecapGraphicInput, "timezone">): Promise<Buffer> {
    return sessionRecapTemplate.render({ ...input, timezone: this.options.timezone ?? "America/Chicago" });
  }

  renderWeeklyRecap(input: Omit<WeeklyRecapGraphicInput, "timezone">): Promise<Buffer> {
    return sessionRecapTemplate.render({ ...input, timezone: this.options.timezone ?? "America/Chicago" });
  }

  async renderMatch(match: Match): Promise<RenderedMatchGraphic | undefined> {
    const eventType = matchResultGraphicEvent(match, this.options.postFriendlyMatches);
    if (!eventType) return undefined;
    const template = getGraphicTemplate(eventType);
    if (!template) return undefined;
    return {
      eventType,
      image: await template.render(match, this.options)
    };
  }
}
