import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Match } from "../types/index.js";
import { GraphicsService, matchResultGraphicEvent } from "../graphics/graphics.service.js";
import { normalizeDivision, type TransitionDirection } from "../divisions/divisions.js";
import { renderDivisionMovementGraphic } from "../graphics/templates/division-movement.js";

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
