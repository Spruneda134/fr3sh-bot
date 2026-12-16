/**
 * EA reports division identifiers offset from the visible names: raw 1 is the Elite Division, raw 2 is Division 1,
 * and raw 6 is Division 5. Raw 7 has been observed but is unverified and is treated as unknown.
 * Raw values stay in stored snapshots; only normalized objects are used for names, badges and graphics.
 */
export type DivisionKey = "elite" | "division1" | "division2" | "division3" | "division4" | "division5";

export interface NormalizedDivision {
  /** Raw EA identifier exactly as reported. */
  rawValue: number;
  key: DivisionKey;
  /** Title-case name, e.g. "Division 4". */
  name: string;
  /** Upper-case name for graphics, e.g. "DIVISION 4". */
  displayName: string;
  /** Competitive rank, 1 = best (Elite). */
  rank: number;
  /** File name under assets/graphics/divisions. */
  badgeAsset: string;
}

const KEYS: readonly DivisionKey[] = ["elite", "division1", "division2", "division3", "division4", "division5"];

export const SUPPORTED_RAW_DIVISIONS: readonly number[] = [1, 2, 3, 4, 5, 6];

const build = (rawValue: number): NormalizedDivision => {
  const key = KEYS[rawValue - 1]!;
  const name = rawValue === 1 ? "Elite Division" : `Division ${rawValue - 1}`;
  return Object.freeze({ rawValue, key, name, displayName: name.toUpperCase(), rank: rawValue, badgeAsset: `${key === "elite" ? "divisionelite" : key}.webp` });
};

const TABLE: ReadonlyMap<number, NormalizedDivision> = new Map(SUPPORTED_RAW_DIVISIONS.map(raw => [raw, build(raw)]));

export const DIVISION_BADGE_ASSETS: readonly string[] = [...TABLE.values()].map(d => d.badgeAsset);

/**
 * Maps a raw EA identifier to its division. Unsupported values (including 7, 0, fractions) return undefined.
 * Passing an already-normalized division returns it unchanged, so normalization cannot be applied twice.
 */
export function normalizeDivision(value: unknown): NormalizedDivision | undefined {
  if (typeof value === "object" && value !== null && "rawValue" in value) {
    const raw = (value as { rawValue: unknown }).rawValue;
    return typeof raw === "number" ? TABLE.get(raw) : undefined;
  }
  return typeof value === "number" && Number.isInteger(value) ? TABLE.get(value) : undefined;
}

/** User-facing name for a raw identifier, or undefined so callers omit the label rather than print a raw number. */
export function divisionName(raw: unknown): string | undefined {
  return normalizeDivision(raw)?.name;
}

/** The visible "Division N" number for a raw identifier; the Elite Division and unsupported values have none. */
export function visibleDivisionNumber(raw: unknown): number | undefined {
  const division = normalizeDivision(raw);
  return division && division.rank > 1 ? division.rank - 1 : undefined;
}

export type TransitionDirection = "promotion" | "relegation";

/** Verified evidence that one ordinary adjacent division move occurred, stored with the event when it is detected. */
export interface DivisionTransition {
  direction: TransitionDirection;
  /** Raw EA identifiers. */
  previousDivision: number;
  newDivision: number;
  evidence: {
    /** "observed": both divisions came from consecutive snapshots. "inferred_adjacent": previous derived from the destination. */
    source: "observed" | "inferred_adjacent";
    counter: "promotions" | "relegations";
    counterBefore: number;
    counterAfter: number;
    previousSnapshotAt?: string;
    detectedAt?: string;
  };
}

/** True when the move is exactly one division in the right direction between two supported divisions. */
export function isAdjacentTransition(direction: TransitionDirection, previous: unknown, next: unknown): boolean {
  const a = normalizeDivision(previous);
  const b = normalizeDivision(next);
  if (!a || !b) return false;
  return direction === "promotion" ? b.rawValue === a.rawValue - 1 : b.rawValue === a.rawValue + 1;
}

/** Re-validates stored transition data; returns the normalized divisions only when it is internally consistent. */
export function verifiedTransition(value: unknown): { transition: DivisionTransition; previous: NormalizedDivision; next: NormalizedDivision } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const t = value as DivisionTransition;
  if (t.direction !== "promotion" && t.direction !== "relegation") return undefined;
  if (!isAdjacentTransition(t.direction, t.previousDivision, t.newDivision)) return undefined;
  const source = t.evidence?.source;
  if (source !== "observed" && source !== "inferred_adjacent") return undefined;
  const previous = normalizeDivision(t.previousDivision)!;
  const next = normalizeDivision(t.newDivision)!;
  return { transition: t, previous, next };
}
