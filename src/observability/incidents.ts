import type { IncidentSeverity, OperationalIncident } from "./types.js";

export function incidentFingerprint(clubId: string, category: string, subject: string): string {
  const normalized = subject.trim().toLowerCase().replace(/[^a-z0-9:_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120);
  return `${clubId.toLowerCase()}:${category.toLowerCase()}:${normalized}`;
}

export function mergeIncident(existing: OperationalIncident | undefined, update: Omit<OperationalIncident, "id" | "firstOccurrenceAt" | "latestOccurrenceAt" | "occurrenceCount"> & { at: string }): OperationalIncident {
  if (!existing) {
    return {
      ...update,
      id: update.fingerprint,
      firstOccurrenceAt: update.at,
      latestOccurrenceAt: update.at,
      occurrenceCount: 1
    };
  }
  return {
    ...existing,
    ...update,
    id: existing.id,
    latestOccurrenceAt: update.at,
    occurrenceCount: existing.status === "active" ? existing.occurrenceCount + 1 : 1,
    status: "active",
    resolutionAt: undefined
  };
}

export function escalateSeverity(current: IncidentSeverity, detected: IncidentSeverity): IncidentSeverity {
  const rank: Record<IncidentSeverity, number> = { informational: 0, warning: 1, high: 2, critical: 3 };
  return rank[detected] > rank[current] ? detected : current;
}
