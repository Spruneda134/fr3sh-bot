import { verifiedTransition, type NormalizedDivision, type TransitionDirection } from "../divisions/divisions.js";
import { parseClaims } from "../generation/achievements.js";
import type { DetectedEvent } from "../types/index.js";

export const DIVISION_GRAPHIC_EVENT_TYPES: ReadonlySet<string> = new Set(["CLUB_PROMOTION", "CLUB_RELEGATION"]);

export interface DivisionGraphicTransition {
  direction: TransitionDirection;
  previous: NormalizedDivision;
  next: NormalizedDivision;
}

/**
 * The transition stored with the event when it was detected, or undefined when it does not qualify for a graphic.
 * Only exactly one verified, ordinary, adjacent move qualifies. Nothing is recomputed from current data.
 */
export function divisionGraphicTransition(event: DetectedEvent): DivisionGraphicTransition | undefined {
  const direction: TransitionDirection | undefined = event.type === "CLUB_PROMOTION" ? "promotion"
    : event.type === "CLUB_RELEGATION" ? "relegation" : undefined;
  if (!direction) return undefined;
  const claims = parseClaims(event.data);
  if (!claims) return undefined;
  const movement = claims.filter(claim => claim.kind === "promotion" || claim.kind === "relegation");
  if (movement.length !== 1) return undefined;
  const claim = movement[0]!;
  if (claim.kind !== direction || claim.delta !== 1 || !claim.divisionTransition) return undefined;
  const verified = verifiedTransition(claim.divisionTransition);
  if (!verified || verified.transition.direction !== direction) return undefined;
  const { evidence } = verified.transition;
  if (evidence.source !== "observed") return undefined;
  const counter = direction === "promotion" ? "promotions" : "relegations";
  if (evidence.counter !== counter || claim.metric !== counter) return undefined;
  if (evidence.counterAfter !== claim.value || evidence.counterBefore !== claim.previous || evidence.counterAfter - evidence.counterBefore !== 1) return undefined;
  return { direction, previous: verified.previous, next: verified.next };
}
