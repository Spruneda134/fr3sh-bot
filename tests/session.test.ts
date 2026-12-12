import { describe, expect, it } from "vitest";
import { SessionsService } from "../src/services/sessions.service.js";
import type { Match } from "../src/types/index.js";

const match = (id: string): Match => ({
  id, completedAt: "2026-12-12T02:00:00Z", opponentName: "Rival",
  clubScore: 3, opponentScore: 0, result: "win", competitionType: "league",
  completed: true, playerStats: [], raw: {}
});

describe("gaming sessions", () => {
  it("tracks a session and expires after inactivity", () => {
    const service = new SessionsService(60);
    const now = new Date("2026-12-12T02:00:00Z");
    let session = service.update(undefined, match("m1"), now);
    session = service.update(session, match("m2"), new Date("2026-12-12T02:30:00Z"));
    expect(session.matchIds).toHaveLength(2);
    expect(session.wins).toBe(2);
    expect(service.expire(session, new Date("2026-12-12T03:31:00Z"))?.active).toBe(false);
  });
});
