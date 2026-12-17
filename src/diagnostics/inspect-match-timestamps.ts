import type { Match } from "../types/index.js";
import { completionTimestampEvidence, type MatchTimestampPolicy } from "../services/match-timestamp-policy.js";

export interface ArchivedMatchTiming {
  id: string;
  completed_at: string;
  created_at: string;
  raw: unknown;
}

export function inspectMatchTimestamps(matches: Match[], archived: ArchivedMatchTiming[],
  policy: MatchTimestampPolicy = { eaSemantics: "unverified", legacySource: "unknown" }) {
  const rows = new Map(archived.map(row => [row.id, row]));
  const chicago = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", dateStyle: "full", timeStyle: "long"
  });
  return [...matches].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt) || a.id.localeCompare(b.id))
    .slice(0, 10).map(match => {
      const raw = match.raw && typeof match.raw === "object" && !Array.isArray(match.raw)
        ? Object.fromEntries(Object.entries(match.raw)) : {};
      const timingFields = Object.fromEntries(Object.entries(raw).filter(([key, value]) =>
        key !== "timestamp" && /time|date|duration/i.test(key)
        && (typeof value === "number" || typeof value === "string" || typeof value === "boolean")));
      const row = rows.get(match.id);
      const storedRaw = row?.raw && typeof row.raw === "object" && !Array.isArray(row.raw)
        ? Object.fromEntries(Object.entries(row.raw)) : {};
      const instant = new Date(match.completedAt);
      if (!Number.isFinite(instant.getTime())) throw new Error(`Invalid EA timestamp for match ${match.id}.`);
      const source = row
        ? !Object.prototype.hasOwnProperty.call(storedRaw, "matchSource") ? undefined
          : storedRaw.matchSource === "ea" || storedRaw.matchSource === "json" || storedRaw.matchSource === "mock"
            ? storedRaw.matchSource : "unknown"
        : "ea";
      const evidence = completionTimestampEvidence({
        ...match, matchSource: source, completedAtVerified: row ? storedRaw.completedAtVerified === true : match.completedAtVerified
      }, policy);
      return {
        matchId: match.id, opponent: match.opponentName, competitionType: match.competitionType,
        finalScore: `${match.clubScore}-${match.opponentScore}`, originalEaTimestamp: raw.timestamp ?? null,
        utc: instant.toISOString(), americaChicago: chicago.format(instant),
        storedCompletedAt: row?.completed_at ?? null, firstIngestedAt: row?.created_at ?? null,
        otherEaTimingFieldsUnverified: timingFields,
        completionTimestampVerified: evidence === "verified",
        completionTimestampEvidence: evidence,
        timestampPolicyPermitsWeekly: evidence !== "unverified"
      };
    });
}
