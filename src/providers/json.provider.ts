import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { ClubsProvider } from "./provider.interface.js";
import type { ClubSnapshot, Match } from "../types/index.js";

const playerSchema = z.object({
  playerId: z.string(),
  username: z.string(),
  position: z.string().optional(),
  goals: z.number(),
  assists: z.number(),
  rating: z.number().optional(),
  shots: z.number().optional(),
  passes: z.number().optional(),
  passCompletionPercentage: z.number().optional(),
  tackles: z.number().optional(),
  interceptions: z.number().optional(),
  saves: z.number().optional(),
  cleanSheet: z.boolean().optional(),
  playerOfTheMatch: z.boolean().optional(),
  penaltySaves: z.number().optional()
}).passthrough();

const matchSchema = z.object({
  id: z.string(),
  completedAt: z.string(),
  opponentName: z.string(),
  opponentId: z.string().optional(),
  clubScore: z.number(),
  opponentScore: z.number(),
  result: z.enum(["win", "draw", "loss"]),
  competitionType: z.enum(["league", "playoff", "friendly"]),
  completed: z.boolean(),
  forfeitedByClub: z.boolean().optional(),
  forfeitedByOpponent: z.boolean().optional(),
  playerStats: z.array(playerSchema).default([]),
  raw: z.unknown().optional()
}).passthrough();

export class JsonProvider implements ClubsProvider {
  name = "json";

  constructor(private readonly filePath: string) {}

  async check() {
    try {
      await this.getClub();
      const matches = await this.getRecentMatches();
      return { ok: true, detail: `JSON fixture is valid (${matches.length} matches available).` };
    } catch {
      return { ok: false, detail: "JSON fixture could not be read or validated." };
    }
  }

  async getClub(): Promise<ClubSnapshot> {
    const data = JSON.parse(await readFile(this.filePath, "utf8")) as { club?: ClubSnapshot };
    return data.club ?? { clubId: "json-club", name: "Fr3sh FC" };
  }

  async getRecentMatches(): Promise<Match[]> {
    const data = JSON.parse(await readFile(this.filePath, "utf8")) as { matches?: unknown[] };
    return z.array(matchSchema).parse(data.matches ?? []).map(match => ({
      ...match,
      matchSource: "json" as const,
      completedAtVerified: match.completedAtVerified === true,
      raw: match.raw ?? match
    }));
  }
}
