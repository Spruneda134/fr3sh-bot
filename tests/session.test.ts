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

  it("expires even when a legacy manual override is present", () => {
    const service = new SessionsService(60);
    const now = new Date("2026-12-12T02:00:00Z");
    const session = { ...service.update(undefined, match("m1"), now), manualActive: true };
    expect(service.expire(session, new Date("2027-01-12T02:00:00Z"))?.active).toBe(false);
  });

  it("preserves the selected session while a final sync is being processed", () => {
    const service = new SessionsService(60);
    const start = new Date("2026-12-12T02:00:00Z");
    const session = service.update(undefined, match("m1"), start);
    const later = new Date("2026-12-12T04:00:00Z");
    const updated = service.update(session, { ...match("m2"), completedAt: later.toISOString() }, later, true);
    expect(updated.id).toBe(session.id);
    expect(updated.matchIds).toEqual(["m1", "m2"]);
  });
});
