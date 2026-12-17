import type { ClubsProvider } from "./provider.interface.js";
import type { ClubSnapshot, Match } from "../types/index.js";

export class MockProvider implements ClubsProvider {
  name = "mock";

  constructor(private readonly matches: Match[] = []) {}

  async check() {
    return { ok: true, detail: "Mock provider is ready." };
  }

  async getClub(): Promise<ClubSnapshot> {
    return { clubId: "mock-club", name: "Fr3sh FC", division: 5, season: 1, gamesPlayed: 0 };
  }

  async getRecentMatches() {
    return this.matches.map(match => ({ ...match, matchSource: "mock" as const }));
  }
}
