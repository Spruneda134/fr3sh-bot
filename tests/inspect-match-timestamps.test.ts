import { describe, expect, it } from "vitest";
import { inspectMatchTimestamps } from "../src/diagnostics/inspect-match-timestamps.js";
import type { Match } from "../src/types/index.js";

describe("EA match timestamp inspection", () => {
  it("reports source and archived times without assigning meanings to other EA fields", () => {
    const match: Match = {
      id: "m1", completedAt: "2026-12-17T01:00:00.000Z", completedAtVerified: false,
      opponentName: "Rivals", clubScore: 2, opponentScore: 1, result: "win",
      competitionType: "league", completed: true, playerStats: [],
      raw: { timestamp: 1797469200, matchDuration: 100, players: { hidden: true } }
    };
    const [row] = inspectMatchTimestamps([match], [{
      id: "m1", completed_at: "2026-12-17T01:00:00+00:00", created_at: "2026-12-17T02:00:00+00:00",
      raw: { completedAtVerified: false }
    }]);
    expect(row).toMatchObject({
      matchId: "m1", originalEaTimestamp: 1797469200, utc: "2026-12-17T01:00:00.000Z",
      storedCompletedAt: "2026-12-17T01:00:00+00:00", firstIngestedAt: "2026-12-17T02:00:00+00:00",
      otherEaTimingFieldsUnverified: { matchDuration: 100 }, completionTimestampVerified: false
    });
    expect(row?.americaChicago).toContain("7:00:00 PM");
    expect(row?.otherEaTimingFieldsUnverified).not.toHaveProperty("players");
    const policy = { eaSemantics: "completion" as const, legacySource: "ea" as const };
    const accepted = inspectMatchTimestamps([match], [{ id: "m1", completed_at: match.completedAt,
      created_at: "2026-12-17T02:00:00Z", raw: {} }], policy)[0];
    expect(accepted).toMatchObject({ completionTimestampVerified: false, completionTimestampEvidence: "operator_confirmed_ea",
      timestampPolicyPermitsWeekly: true });
    const imported = inspectMatchTimestamps([match], [{ id: "m1", completed_at: match.completedAt,
      created_at: "2026-12-17T02:00:00Z", raw: { matchSource: "json" } }], policy)[0];
    expect(imported).toMatchObject({ completionTimestampEvidence: "unverified", timestampPolicyPermitsWeekly: false });
  });
});
