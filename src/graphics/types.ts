import type { Match } from "../types/index.js";
import type { NormalizedDivision } from "../divisions/divisions.js";

export type MatchResultGraphicEvent = "MATCH_WIN" | "MATCH_DRAW" | "MATCH_LOSS";

export interface GraphicAssetPaths {
  background: string;
  crest: string;
}

export interface FullTimeGraphicRenderOptions {
  clubName: string;
  assets?: Partial<GraphicAssetPaths>;
}

export interface GraphicTemplate {
  readonly id: string;
  readonly eventTypes: readonly string[];
  render(match: Match, options: FullTimeGraphicRenderOptions): Promise<Buffer>;
}

export interface DivisionMovementGraphicInput {
  direction: "promotion" | "relegation";
  /** Raw EA identifiers or already-normalized divisions. */
  previous: unknown;
  next: unknown;
}

export interface DivisionMovementRenderOptions {
  assets?: Partial<GraphicAssetPaths> & { divisions?: string };
}

export interface SessionRecapGraphicInput {
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  matches: number;
  goalDifference: number;
  startAt: string;
  endAt: string;
  timezone: string;
  endingDivision?: NormalizedDivision;
}
