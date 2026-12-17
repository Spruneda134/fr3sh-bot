import type { Match } from "../types/index.js";

export interface MatchTimestampPolicy {
  eaSemantics: "unverified" | "completion";
  legacySource: "unknown" | "ea";
}

export function completionTimestampEvidence(match: Match, policy: MatchTimestampPolicy): "verified" | "operator_confirmed_ea" | "unverified" {
  if (match.completedAtVerified === true) return "verified";
  const eaSource = match.matchSource === "ea" || (match.matchSource === undefined && policy.legacySource === "ea");
  return eaSource && policy.eaSemantics === "completion" ? "operator_confirmed_ea" : "unverified";
}
