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

  it("starts and preserves a manual session without automatic inactivity expiry", () => {
    const service = new SessionsService(60);
    const now = new Date("2026-12-12T02:00:00Z");
    const session = service.activateManual(undefined, now);
    expect(session.active).toBe(true);
    expect(session.manualActive).toBe(true);
    expect(service.expire(session, new Date("2027-01-12T02:00:00Z"))?.active).toBe(true);
    const automatic = service.deactivateManual(session, now);
    expect(automatic?.manualActive).toBe(false);
  });

  it("keeps the existing manual session when a later match follows a long break", () => {
    const service = new SessionsService(60);
    const start = new Date("2026-12-12T02:00:00Z");
    const session = service.update(service.activateManual(undefined, start), match("m1"), start);
    const later = new Date("2026-12-12T04:00:00Z");
    const updated = service.update(session, { ...match("m2"), completedAt: later.toISOString() }, later);
    expect(updated.id).toBe(session.id);
    expect(updated.matchIds).toEqual(["m1", "m2"]);
    expect(updated.manualActive).toBe(true);
  });
});
