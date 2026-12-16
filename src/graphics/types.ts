import type { Match } from "../types/index.js";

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
