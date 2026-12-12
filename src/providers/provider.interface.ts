import type { ClubSnapshot, Match } from "../types/index.js";

export interface ClubsProvider {
  name: string;
  check(): Promise<{ ok: boolean; detail: string }>;
  getClub(): Promise<ClubSnapshot>;
  getRecentMatches(): Promise<Match[]>;
}
