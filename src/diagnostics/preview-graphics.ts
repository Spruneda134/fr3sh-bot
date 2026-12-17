import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Match } from "../types/index.js";
import { GraphicsService, matchResultGraphicEvent } from "../graphics/graphics.service.js";
import { normalizeDivision, type TransitionDirection } from "../divisions/divisions.js";
import { renderDivisionMovementGraphic } from "../graphics/templates/division-movement.js";
import { renderSessionRecapGraphic } from "../graphics/templates/session-recap.js";
import type { SessionRecapGraphicInput, WeeklyRecapGraphicInput } from "../graphics/types.js";

const OUTPUT_DIRECTORY = fileURLToPath(new URL("../../output/graphics/", import.meta.url));

function fixtureMatch(
  id: string,
  opponentName: string,
  clubScore: number,
  opponentScore: number,
  competitionType: Match["competitionType"] = "league"
): Match {
  return {
    id,
    completedAt: "2026-12-15T20:00:00.000Z",
    opponentName,
    clubScore,
    opponentScore,
    result: clubScore > opponentScore ? "win" : clubScore < opponentScore ? "loss" : "draw",
    competitionType,
    completed: true,
    playerStats: [],
    raw: {}
  };
}

export function graphicPreviewFixtures(clubName = "Fr3sh FC"): Match[] {
  return [
    fixtureMatch("fixture-league-victory", "Hoppers B", 5, 2),
    fixtureMatch("fixture-league-draw", "GDL 27", 3, 3),
    fixtureMatch("fixture-league-defeat", "DOCKERS UNITED", 1, 4),
    fixtureMatch("fixture-double-digit-victory", "Athletic Club", 12, 0),
    fixtureMatch("fixture-double-digit-defeat", "Opponent FC", 0, 10),
    fixtureMatch("fixture-scoreless-draw", "Opponent FC", 0, 0),
    fixtureMatch("fixture-playoff-victory", "La Real Masia", 4, 2, "playoff"),
    fixtureMatch("fixture-long-opponent", "International Football United", 2, 1),
    fixtureMatch("fixture-double-digit-long-opponent", "A Long Opponent Name", 10, 11),
    fixtureMatch("fixture-unicode-special-characters", "Atlético & Sporting", 3, 2)
  ].map(match => ({ ...match, raw: { preview: true, clubName } }));
}

function filenamePart(value: string): string {
  const slug = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return slug || "match";
}

export function selectGraphicsPreviewMatches(
  matches: Match[],
  postFriendlyMatches: boolean,
  live = false
): Match[] {
  const candidates = matches
    .filter(match => matchResultGraphicEvent(match, postFriendlyMatches))
    .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || b.id.localeCompare(a.id));
  return live ? candidates.slice(0, 5) : candidates;
}

export async function writeGraphicsPreviews(input: {
  matches: Match[];
  clubName: string;
  postFriendlyMatches: boolean;
  live?: boolean;
}): Promise<string[]> {
  const service = new GraphicsService({
    clubName: input.clubName,
    postFriendlyMatches: input.postFriendlyMatches
  });
  const selected = selectGraphicsPreviewMatches(input.matches, input.postFriendlyMatches, input.live);
  await mkdir(OUTPUT_DIRECTORY, { recursive: true });
  const paths: string[] = [];
  for (const match of selected) {
    const graphic = await service.renderMatch(match);
    if (!graphic) continue;
    const filename = `${filenamePart(match.id)}-${filenamePart(match.opponentName)}-${match.clubScore}-${match.opponentScore}.png`;
    const outputPath = path.join(OUTPUT_DIRECTORY, filename);
    await writeFile(outputPath, graphic.image);
    paths.push(outputPath);
  }
  return paths;
}

export interface DivisionPreviewFixture {
  direction: TransitionDirection;
  /** Raw EA identifiers. */
  previous: number;
  next: number;
}

/** Visual fixtures only; these are not historical Fr3sh FC events. */
export function divisionPreviewFixtures(): DivisionPreviewFixture[] {
  return [
    ...[6, 5, 4, 3, 2].map(previous => ({ direction: "promotion" as const, previous, next: previous - 1 })),
    ...[1, 2, 3, 4, 5].map(previous => ({ direction: "relegation" as const, previous, next: previous + 1 }))
  ];
}

export function divisionPreviewFilename(fixture: DivisionPreviewFixture): string {
  const previous = normalizeDivision(fixture.previous);
  const next = normalizeDivision(fixture.next);
  if (!previous || !next) throw new Error("Division preview fixture uses an unsupported division.");
  const part = (key: string) => key === "elite" ? "elite" : key.replace("division", "division-");
  const target = next.key === "elite" || previous.key === "elite" ? part(next.key) : next.key.replace("division", "");
  return `fixture-${fixture.direction}-${part(previous.key)}-to-${target}.png`;
}

export async function writeDivisionPreviews(): Promise<string[]> {
  await mkdir(OUTPUT_DIRECTORY, { recursive: true });
  const paths: string[] = [];
  for (const fixture of divisionPreviewFixtures()) {
    const image = await renderDivisionMovementGraphic({ direction: fixture.direction, previous: fixture.previous, next: fixture.next });
    const outputPath = path.join(OUTPUT_DIRECTORY, divisionPreviewFilename(fixture));
    await writeFile(outputPath, image);
    paths.push(outputPath);
  }
  return paths;
}

export interface SessionPreviewFixture {
  id: string;
  input: SessionRecapGraphicInput;
}

/** Fixed offline examples. Division values are normalized objects, never EA counter values. */
export function sessionPreviewFixtures(): SessionPreviewFixture[] {
  const fixture = (id: string, values: Omit<SessionRecapGraphicInput, "timezone">): SessionPreviewFixture => ({
    id,
    input: { ...values, timezone: "America/Chicago" }
  });
  return [
    fixture("standard-winning", {
      wins: 6, draws: 5, losses: 2, goalsFor: 42, goalsAgainst: 24, matches: 13, goalDifference: 18,
      startAt: "2026-12-16T19:00:00-06:00", endAt: "2026-12-17T01:00:00-06:00", endingDivision: normalizeDivision(3)
    }),
    fixture("dominant", {
      wins: 10, draws: 0, losses: 0, goalsFor: 51, goalsAgainst: 8, matches: 10, goalDifference: 43,
      startAt: "2026-12-16T18:00:00-06:00", endAt: "2026-12-16T23:00:00-06:00", endingDivision: normalizeDivision(1)
    }),
    fixture("losing", {
      wins: 1, draws: 2, losses: 8, goalsFor: 17, goalsAgainst: 35, matches: 11, goalDifference: -18,
      startAt: "2026-12-16T18:00:00-06:00", endAt: "2026-12-17T01:00:00-06:00"
    }),
    fixture("scoreless", {
      wins: 0, draws: 3, losses: 0, goalsFor: 0, goalsAgainst: 0, matches: 3, goalDifference: 0,
      startAt: "2026-12-16T18:00:00-06:00", endAt: "2026-12-16T23:00:00-06:00"
    }),
    fixture("large-session", {
      wins: 20, draws: 8, losses: 12, goalsFor: 120, goalsAgainst: 101, matches: 40, goalDifference: 19,
      startAt: "2026-12-16T08:00:00-06:00", endAt: "2026-12-17T01:00:00-06:00"
    }),
    fixture("unknown-division", {
      wins: 4, draws: 1, losses: 2, goalsFor: 18, goalsAgainst: 11, matches: 7, goalDifference: 7,
      startAt: "2026-12-16T18:00:00-06:00", endAt: "2026-12-16T23:00:00-06:00"
    }),
    fixture("month-boundary", {
      wins: 2, draws: 1, losses: 0, goalsFor: 9, goalsAgainst: 4, matches: 3, goalDifference: 5,
      startAt: "2026-01-31T22:00:00-06:00", endAt: "2026-02-01T01:00:00-06:00"
    }),
    fixture("year-boundary", {
      wins: 1, draws: 1, losses: 1, goalsFor: 5, goalsAgainst: 5, matches: 3, goalDifference: 0,
      startAt: "2026-12-31T22:00:00-06:00", endAt: "2027-01-01T01:00:00-06:00"
    })
  ];
}

export function divisionBadgePreviewFixtures(): SessionPreviewFixture[] {
  return [1, 2, 3, 4, 5, 6].map(rawDivision => {
    const division = normalizeDivision(rawDivision);
    if (!division) throw new Error(`Unsupported division badge preview value: ${rawDivision}.`);
    return {
      id: `division-badge-${division.key}`,
      input: {
        wins: 3, draws: 1, losses: 0, goalsFor: 11, goalsAgainst: 4, matches: 4, goalDifference: 7,
        startAt: "2026-12-16T19:00:00-06:00", endAt: "2026-12-17T01:00:00-06:00",
        timezone: "America/Chicago", endingDivision: division
      }
    };
  });
}

export async function writeSessionPreviews(): Promise<string[]> {
  await mkdir(OUTPUT_DIRECTORY, { recursive: true });
  const paths: string[] = [];
  for (const fixture of [...sessionPreviewFixtures(), ...divisionBadgePreviewFixtures()]) {
    const image = await renderSessionRecapGraphic(fixture.input);
    const outputPath = path.join(OUTPUT_DIRECTORY, `fixture-session-${filenamePart(fixture.id)}.png`);
    await writeFile(outputPath, image);
    paths.push(outputPath);
  }
  return paths;
}

export function weeklyRecapPreviewFixtures(): Array<{ id: string; input: WeeklyRecapGraphicInput }> {
  const base: WeeklyRecapGraphicInput = {
    period: "weekly", wins: 9, draws: 3, losses: 2, goalsFor: 38, goalsAgainst: 19, matches: 14, goalDifference: 19,
    startAt: "2026-12-07T06:00:00.000Z", endAt: "2026-12-14T05:59:59.999Z", timezone: "America/Chicago"
  };
  const fixture = (id: string, changes: Partial<WeeklyRecapGraphicInput> = {}) => ({ id: `weekly-${id}`, input: { ...base, ...changes } });
  return [
    fixture("standard"),
    fixture("winning", { wins: 10, draws: 1, losses: 1, matches: 12 }),
    fixture("losing", { wins: 1, draws: 2, losses: 8, matches: 11, goalsFor: 12, goalsAgainst: 25, goalDifference: -13 }),
    fixture("balanced", { wins: 4, draws: 4, losses: 4, matches: 12 }),
    fixture("draw-heavy", { wins: 1, draws: 9, losses: 1, matches: 11 }),
    fixture("large-statistics", { wins: 40, draws: 30, losses: 30, matches: 100, goalsFor: 240, goalsAgainst: 180, goalDifference: 60 }),
    fixture("negative-difference", { goalsFor: 10, goalsAgainst: 20, goalDifference: -10 }),
    fixture("zero-difference", { goalsFor: 20, goalsAgainst: 20, goalDifference: 0 }),
    fixture("elite", { endingDivision: normalizeDivision(1) }),
    fixture("numbered-division", { endingDivision: normalizeDivision(3) }),
    fixture("unknown-division"),
    fixture("cross-month", { startAt: "2026-01-26T06:00:00.000Z", endAt: "2026-02-02T05:59:59.999Z" }),
    fixture("cross-year", { startAt: "2026-12-28T06:00:00.000Z", endAt: "2027-01-04T05:59:59.999Z" })
  ];
}

export async function writeWeeklyPreviews(): Promise<string[]> {
  await mkdir(OUTPUT_DIRECTORY, { recursive: true });
  const paths: string[] = [];
  for (const fixture of weeklyRecapPreviewFixtures()) {
    const image = await renderSessionRecapGraphic(fixture.input);
    const outputPath = path.join(OUTPUT_DIRECTORY, `fixture-${filenamePart(fixture.id)}.png`);
    await writeFile(outputPath, image);
    paths.push(outputPath);
  }
  return paths;
}
