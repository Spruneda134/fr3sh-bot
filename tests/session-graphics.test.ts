import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { normalizeDivision } from "../src/divisions/divisions.js";
import { sessionEndingDivisionObservation } from "../src/services/session-recap.js";
import { divisionBadgePreviewFixtures, sessionPreviewFixtures, weeklyRecapPreviewFixtures } from "../src/diagnostics/preview-graphics.js";
import { loadDivisionBadge } from "../src/graphics/templates/division-movement.js";
import {
  computeSessionFooterPlacement, formatSessionDateRange, loadSessionFooterBadge, renderSessionRecapGraphic,
  SESSION_RECAP_TEMPLATE_CONFIG
} from "../src/graphics/templates/session-recap.js";
import { sessionRecapAltText, weeklyRecapAltText } from "../src/graphics/alt-text.js";
import { MatchGraphicAttachmentService } from "../src/graphics/attachment.service.js";
import type { DivisionObservation } from "../src/database/repository.js";
import type { DetectedEvent, Match } from "../src/types/index.js";
import type { SessionRecapGraphicInput } from "../src/graphics/types.js";

const graphicInput = (overrides: Partial<SessionRecapGraphicInput> = {}): SessionRecapGraphicInput => ({
  wins: 6, draws: 5, losses: 2, goalsFor: 42, goalsAgainst: 24, matches: 13, goalDifference: 18,
  startAt: "2026-12-17T00:00:00.000Z", endAt: "2026-12-17T07:00:00.000Z",
  timezone: "America/Chicago", endingDivision: normalizeDivision(3), ...overrides
});

const observation = (overrides: Partial<DivisionObservation> = {}): DivisionObservation => ({
  source: "currentSeasonLeaderboard/search", observedAt: "2026-12-17T04:00:00.000Z", rawDivision: 3, valid: true, ...overrides
});

const fixtureMatch = (completedAt: string): Match => ({
  id: "m1", completedAt, opponentName: "Rivals", clubScore: 3, opponentScore: 1, result: "win",
  competitionType: "league", completed: true, playerStats: [], raw: {}
});

const recapEvent = (overrides: { evidence?: unknown; data?: Record<string, unknown> } = {}): DetectedEvent => ({
  id: "session-recap:s1",
  type: "SESSION_RECAP",
  priority: 5,
  data: {
    sessionStartAt: "2026-12-17T00:00:00.000Z",
    sessionEndAt: "2026-12-17T07:00:00.000Z",
    sessionObservationAt: "2026-12-17T07:00:00.000Z",
    recap: { wins: 6, draws: 5, losses: 2, goalsFor: 42, goalsAgainst: 24, matches: 13, goalDifference: 18 },
    ...(overrides.evidence ? { endingDivisionObservation: overrides.evidence } : {}),
    ...overrides.data
  }
});

describe("session recap graphics", () => {
  it("formats same-day, overnight, month/year boundary and timezone-aware session dates", () => {
    expect(formatSessionDateRange("2026-12-17T00:00:00Z", "2026-12-17T05:00:00Z", "America/Chicago"))
      .toBe("DECEMBER 16, 2026");
    expect(formatSessionDateRange("2026-12-17T00:00:00Z", "2026-12-18T05:59:00Z", "America/Chicago"))
      .toBe("DECEMBER 16–17, 2026");
    expect(formatSessionDateRange("2026-12-17T01:00:00Z", "2026-12-17T07:00:00Z", "America/Chicago"))
      .toBe("DECEMBER 16–17, 2026");
    expect(formatSessionDateRange("2026-02-01T04:00:00Z", "2026-02-02T05:00:00Z", "America/Chicago"))
      .toBe("JANUARY 31–FEBRUARY 1, 2026");
    expect(formatSessionDateRange("2027-01-01T04:00:00Z", "2027-01-03T05:00:00Z", "America/Chicago"))
      .toBe("DECEMBER 31, 2026–JANUARY 2, 2027");
    expect(formatSessionDateRange("2026-03-08T07:30:00Z", "2026-03-09T05:00:00Z", "America/Chicago"))
      .toBe("MARCH 8–9, 2026");
  });

  it("renders a deterministic square graphic and rejects missing or inconsistent statistics", async () => {
    const input = graphicInput({ wins: 0, draws: 3, losses: 0, goalsFor: 0, goalsAgainst: 0, matches: 3, goalDifference: 0, endingDivision: undefined });
    const image = await renderSessionRecapGraphic(input);
    expect(await sharp(image).metadata()).toMatchObject({ format: "png", width: 1600, height: 1600 });
    expect((await renderSessionRecapGraphic(input)).equals(image)).toBe(true);
    await expect(renderSessionRecapGraphic({ ...input, matches: 4 })).rejects.toThrow("match counts are inconsistent");
    await expect(renderSessionRecapGraphic({ ...input, goalsFor: 1 })).rejects.toThrow("goal difference is inconsistent");
    await expect(renderSessionRecapGraphic({ ...input, goalsAgainst: -1 })).rejects.toThrow("non-negative safe integer");
  });

  it("uses every trimmed badge at consistent visible height with undistorted centered footer placement", async () => {
    const rawDivisions = [1, 2, 3, 4, 5, 6];
    const placements = [];
    for (const rawDivision of rawDivisions) {
      const division = normalizeDivision(rawDivision)!;
      const source = await loadDivisionBadge(division);
      const badge = await loadSessionFooterBadge(division);
      expect(source.width).toBeLessThan(1080);
      expect(source.height).toBeLessThan(1080);
      expect(badge.height).toBe(150);
      expect(badge.width / badge.height).toBeCloseTo(source.width / source.height, 2);
      placements.push(computeSessionFooterPlacement(badge.width, badge.height));
    }

    expect(placements.map(placement => placement.top)).toEqual(Array(6).fill(1360));
    expect(placements.every(placement => Math.abs(placement.left + placement.width / 2 - 800) <= 0.5)).toBe(true);
    await expect(loadSessionFooterBadge(normalizeDivision(1)!)).resolves.toMatchObject({ width: 137, height: 150 });
    expect(SESSION_RECAP_TEMPLATE_CONFIG.layout.footer).toMatchObject({ badgeCenterY: 1435, badgeMaxHeight: 150 });
  });

  it("keeps the statistics divider and leaves the footer empty when no division is verified", async () => {
    const input = graphicInput({ endingDivision: undefined });
    const image = await renderSessionRecapGraphic(input);
    const goldPixelsAt = async (y: number, left: number, width: number) => {
      const row = await sharp(image).extract({ left, top: y, width, height: 1 }).raw().toBuffer({ resolveWithObject: true });
      let count = 0;
      for (let index = 0; index < row.data.length; index += row.info.channels) {
        const red = row.data[index]!;
        const green = row.data[index + 1]!;
        const blue = row.data[index + 2]!;
        if (red > green + 15 && green > blue + 20 && red > 100) count++;
      }
      return count;
    };
    expect(await goldPixelsAt(1280, 180, 1240)).toBeGreaterThan(1000);
    expect(await goldPixelsAt(1335, 410, 780)).toBeLessThan(100);
    expect(await goldPixelsAt(1535, 410, 780)).toBeLessThan(100);
    expect(sessionRecapAltText(input)).not.toMatch(/division|unavailable/iu);
  });

  it("includes a plus sign and verified division in accessible alt text only when displayed", () => {
    expect(sessionRecapAltText(graphicInput())).toContain("DECEMBER 16–17, 2026");
    expect(sessionRecapAltText(graphicInput())).toContain("goal difference +18. Ending division: Division 2.");
    expect(sessionRecapAltText(graphicInput({ goalDifference: -18, goalsFor: 17, goalsAgainst: 35, endingDivision: undefined })))
      .toContain("goal difference -18.");
    expect(sessionRecapAltText(graphicInput({ goalDifference: 0, wins: 0, draws: 3, losses: 0, goalsFor: 0, goalsAgainst: 0, matches: 3, endingDivision: undefined })))
      .not.toMatch(/division|unavailable/iu);
  });

  it("uses only a clean supported current-season observation recorded at the final session poll boundary", () => {
    const matches = [fixtureMatch("2026-12-17T00:00:00.000Z"), fixtureMatch("2026-12-17T07:00:00.000Z")];
    const boundary = "2026-12-17T07:00:00.000Z";
    expect(sessionEndingDivisionObservation(matches, [observation()], boundary)).toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })], boundary)).toEqual({
      rawDivision: 3, source: "currentSeasonLeaderboard/search", observedAt: boundary
    });
    expect(sessionEndingDivisionObservation(matches, [
      observation({ observedAt: boundary }),
      observation({ observedAt: "2026-12-17T08:00:00Z", rawDivision: 2 })
    ], boundary)).toEqual({
      rawDivision: 3, source: "currentSeasonLeaderboard/search", observedAt: boundary
    });
    expect(sessionEndingDivisionObservation(matches, [observation({
      source: "clubs/overallStats", observedAt: boundary, rawDivision: 3
    })], boundary)).toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({
      observedAt: boundary, rawDivision: 7, valid: false
    })], boundary)).toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })], "2026-12-17T06:00:00Z"))
      .toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })])).toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })], boundary, [
      { state: "pending", detectedAt: "2026-12-17T06:30:00Z" }
    ])).toBeUndefined();
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })], boundary, [
      { state: "verified", detectedAt: "2026-12-17T06:30:00Z" }
    ])).toMatchObject({ rawDivision: 3 });
    expect(sessionEndingDivisionObservation(matches, [observation({ observedAt: boundary })], boundary, [
      { state: "pending", detectedAt: "2026-12-17T08:00:00Z" }
    ])).toMatchObject({ rawDivision: 3 });
  });

  it("keeps eight recap previews and creates one dedicated footer preview for each division", () => {
    expect(sessionPreviewFixtures()).toHaveLength(8);
    const badgePreviews = divisionBadgePreviewFixtures();
    expect(badgePreviews).toHaveLength(6);
    expect(badgePreviews.map(fixture => fixture.input.endingDivision?.key))
      .toEqual(["elite", "division1", "division2", "division3", "division4", "division5"]);
  });

  it("provides weekly visual fixtures including correctly described optional badges and calendar boundaries", async () => {
    const fixtures = weeklyRecapPreviewFixtures();
    expect(fixtures).toHaveLength(13);
    const elite = fixtures.find(fixture => fixture.id === "weekly-elite")!.input;
    const unknown = fixtures.find(fixture => fixture.id === "weekly-unknown-division")!.input;
    expect(weeklyRecapAltText(elite)).toContain("Ending division: Elite Division.");
    expect(weeklyRecapAltText(unknown)).not.toMatch(/division/iu);
    expect(await sharp(await renderSessionRecapGraphic(elite)).metadata()).toMatchObject({ width: 1600, height: 1600 });
    expect(weeklyRecapAltText(fixtures.find(fixture => fixture.id === "weekly-cross-year")!.input))
      .toContain("DECEMBER 28, 2026–JANUARY 3, 2027");
  });

  it("attaches eligible recap art to one media upload and skips it when the feature flag is off", async () => {
    const png = Buffer.from("png");
    const renderSessionRecap = vi.fn(async () => png);
    const upload = vi.fn(async () => ({ mediaId: "media-1", expiresAt: "2099-01-01T00:00:00Z", bytes: 3 }));
    const make = (sessionRecapEnabled: boolean) => new MatchGraphicAttachmentService({
      repository: { getMatches: vi.fn(async () => []) },
      graphics: { renderMatch: vi.fn(), renderDivisionMovement: vi.fn(), renderSessionRecap } as never,
      uploader: { upload } as never,
      tokens: { getAccessToken: async () => "token", forceRefresh: async () => "token", getGrantedScopes: async () => ["media"] } as never,
      config: {
        enabled: true, matchResultEnabled: true, sessionRecapEnabled, timezone: "America/Chicago",
        clubName: "Fr3sh FC", postFriendlyMatches: false, live: true
      }
    });
    expect(await make(false).prepare({ queueId: "off", event: recapEvent() }))
      .toMatchObject({ status: "not_applicable", reason: "session_recap_graphics_disabled" });
    expect(renderSessionRecap).not.toHaveBeenCalled();

    const result = await make(true).prepare({
      queueId: "on",
      event: recapEvent({ evidence: { rawDivision: 3, source: "currentSeasonLeaderboard/search", observedAt: "2026-12-17T07:00:00Z" } })
    });
    expect(result).toMatchObject({ status: "ready", mediaId: "media-1" });
    expect(renderSessionRecap).toHaveBeenCalledWith(expect.objectContaining({ matches: 13, endingDivision: normalizeDivision(3) }));
    expect(upload).toHaveBeenCalledWith("token", png, expect.stringContaining("Division 2"));

    await make(true).prepare({
      queueId: "stale",
      event: recapEvent({ evidence: { rawDivision: 3, source: "currentSeasonLeaderboard/search", observedAt: "2026-12-17T04:00:00Z" } })
    });
    expect(renderSessionRecap).toHaveBeenLastCalledWith(expect.objectContaining({ endingDivision: undefined }));
  });
});
