import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { GraphicsService, matchResultGraphicEvent } from "../src/graphics/graphics.service.js";
import { getGraphicTemplate } from "../src/graphics/template-registry.js";
import { competitionLabel, FULL_TIME_TEMPLATE_CONFIG, layoutFullTimeContent, renderFullTimeGraphic } from "../src/graphics/templates/full-time.js";
import type { InkBox } from "../src/graphics/templates/full-time.js";
import { graphicPreviewFixtures, selectGraphicsPreviewMatches } from "../src/diagnostics/preview-graphics.js";
import type { Match } from "../src/types/index.js";

function match(overrides: Partial<Match> = {}): Match {
  return {
    id: "match-1",
    completedAt: "2026-12-15T20:00:00.000Z",
    opponentName: "Opponent FC",
    clubScore: 5,
    opponentScore: 2,
    result: "win",
    competitionType: "league",
    completed: true,
    playerStats: [],
    raw: {},
    ...overrides
  };
}

describe("full-time match graphics", () => {
  it("selects only supported completed match results and respects friendly configuration", () => {
    expect(matchResultGraphicEvent(match(), false)).toBe("MATCH_WIN");
    expect(matchResultGraphicEvent(match({ result: "draw", clubScore: 3, opponentScore: 3 }), false)).toBe("MATCH_DRAW");
    expect(matchResultGraphicEvent(match({ result: "loss", clubScore: 1, opponentScore: 4 }), false)).toBe("MATCH_LOSS");
    expect(matchResultGraphicEvent(match({ competitionType: "friendly" }), false)).toBeUndefined();
    expect(matchResultGraphicEvent(match({ competitionType: "friendly" }), true)).toBe("MATCH_WIN");
    expect(matchResultGraphicEvent(match({ completed: false }), true)).toBeUndefined();
    expect(matchResultGraphicEvent(match({ forfeitedByClub: true }), true)).toBeUndefined();
    expect(competitionLabel("league")).toBe("LEAGUE MATCH");
    expect(competitionLabel("playoff")).toBe("PLAYOFF MATCH");
    expect(competitionLabel("friendly")).toBe("FRIENDLY MATCH");
    expect(getGraphicTemplate("PLAYER_DEBUT")).toBeUndefined();
    expect(getGraphicTemplate("MATCH_WIN")).toBeDefined();
  });

  it("renders a deterministic 1600 x 1600 PNG with the club score on the left", async () => {
    const service = new GraphicsService({ clubName: "Fr3sh FC", postFriendlyMatches: false });
    const result = await service.renderMatch(match({ opponentScore: 12, clubScore: 10, result: "loss" }));
    expect(result?.eventType).toBe("MATCH_LOSS");
    const metadata = await sharp(result!.image).metadata();
    expect(metadata).toMatchObject({ format: "png", width: 1600, height: 1600 });
    const repeated = await renderFullTimeGraphic(match({ opponentScore: 12, clubScore: 10, result: "loss" }), { clubName: "Fr3sh FC" });
    expect(repeated.equals(result!.image)).toBe(true);
  });

  it("uses the light stadium for wins and draws and retains the red stadium for losses", async () => {
    const fixtures = [
      match(),
      match({ result: "draw", clubScore: 3, opponentScore: 3 }),
      match({ result: "loss", clubScore: 1, opponentScore: 4 })
    ];
    for (const fixture of fixtures) {
      const expectedBackground = fixture.result === "loss"
        ? FULL_TIME_TEMPLATE_CONFIG.assets.background
        : FULL_TIME_TEMPLATE_CONFIG.assets.matchResultGoodBackground;
      const [selected, expected] = await Promise.all([
        renderFullTimeGraphic(fixture, { clubName: "Fr3sh FC" }),
        renderFullTimeGraphic(fixture, { clubName: "Fr3sh FC", assets: { background: expectedBackground } })
      ]);
      expect(selected.equals(expected)).toBe(true);
    }
  });

  it("fits long and Unicode opponent names and scoreless matches", async () => {
    const longName = match({
      opponentName: "International Football United",
      clubScore: 0,
      opponentScore: 0,
      result: "draw"
    });
    const specialName = match({ opponentName: "Atlético & Sporting" });
    const [longImage, specialImage] = await Promise.all([
      renderFullTimeGraphic(longName, { clubName: "Fr3sh FC" }),
      renderFullTimeGraphic(specialName, { clubName: "Fr3sh FC" })
    ]);
    expect((await sharp(longImage).metadata()).width).toBe(1600);
    expect((await sharp(specialImage).metadata()).format).toBe("png");
  });

  it("falls back to Noto Sans for missing Oswald glyphs and rejects unsupported glyphs", async () => {
    const greekName = match({ opponentName: `${String.fromCodePoint(0x03a9)} United` });
    await expect(renderFullTimeGraphic(greekName, { clubName: "Fr3sh FC" })).resolves.toBeInstanceOf(Buffer);
    const unsupportedName = match({ opponentName: `${String.fromCodePoint(0x4e2d)} Club` });
    await expect(renderFullTimeGraphic(unsupportedName, { clubName: "Fr3sh FC" }))
      .rejects.toThrow("No bundled graphic font supports U+4E2D");
  });

  it("limits live previews to the five latest eligible completed matches", () => {
    const matches = Array.from({ length: 7 }, (_, index) => match({
      id: `m${index}`,
      completedAt: `2026-12-15T20:0${index}:00.000Z`
    }));
    matches.push(match({
      id: "friendly",
      completedAt: "2026-12-15T20:10:00.000Z",
      competitionType: "friendly"
    }));
    expect(selectGraphicsPreviewMatches(matches, false, true).map(item => item.id))
      .toEqual(["m6", "m5", "m4", "m3", "m2"]);
    expect(selectGraphicsPreviewMatches(matches, true, true)[0]?.id).toBe("friendly");
  });

  it("rejects invalid scores, inconsistent results, unsafe text, and missing assets", async () => {
    await expect(renderFullTimeGraphic(match({ clubScore: -1 }), { clubName: "Fr3sh FC" }))
      .rejects.toThrow("non-negative safe integers");
    await expect(renderFullTimeGraphic(match({ result: "draw" }), { clubName: "Fr3sh FC" }))
      .rejects.toThrow("does not match");
    await expect(renderFullTimeGraphic(match({ opponentName: "bad\u0001name" }), { clubName: "Fr3sh FC" }))
      .rejects.toThrow("cannot be represented safely");
    await expect(renderFullTimeGraphic(match(), {
      clubName: "Fr3sh FC",
      assets: { background: path.join("missing", "background.webp") }
    })).rejects.toThrow();
    await expect(renderFullTimeGraphic(match(), {
      clubName: "Fr3sh FC",
      assets: { crest: path.join("missing", "crest.webp") }
    })).rejects.toThrow();
  });

  it("uses the supplied background and crest without mutating either asset", async () => {
    const background = await readFile(FULL_TIME_TEMPLATE_CONFIG.assets.background);
    const crest = await readFile(FULL_TIME_TEMPLATE_CONFIG.assets.crest);
    await renderFullTimeGraphic(match(), { clubName: "Fr3sh FC" });
    expect(await readFile(FULL_TIME_TEMPLATE_CONFIG.assets.background)).toEqual(background);
    expect(await readFile(FULL_TIME_TEMPLATE_CONFIG.assets.crest)).toEqual(crest);
  });
});

describe("full-time vertical layout", () => {
  const overlaps = (a: InkBox, b: InkBox) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  async function layoutOf(fixture: Match) {
    const layout = await layoutFullTimeContent(fixture, "Fr3sh FC");
    const names = [...layout.boxes.clubNameLines, ...layout.boxes.opponentNameLines];
    return { layout, names };
  }

  it("keeps equal padding, a centered separator and no overlaps for every fixture", async () => {
    for (const fixture of graphicPreviewFixtures()) {
      const { layout, names } = await layoutOf(fixture);
      const { boxes, group, available } = layout;
      expect(Math.abs((group.top - available.top) - (available.bottom - group.bottom))).toBeLessThanOrEqual(0.5);
      expect(group.top).toBeGreaterThan(available.top);
      expect(group.bottom).toBeLessThan(available.bottom);
      const scoreMid = (Math.min(boxes.clubScore.top, boxes.opponentScore.top)
        + Math.max(boxes.clubScore.bottom, boxes.opponentScore.bottom)) / 2;
      expect(Math.abs((boxes.separator.top + boxes.separator.bottom) / 2 - scoreMid)).toBeLessThanOrEqual(0.5);
      const items = [boxes.clubScore, boxes.separator, boxes.opponentScore, ...names];
      items.forEach((a, i) => items.slice(i + 1).forEach(b => expect(overlaps(a, b)).toBe(false)));
      // Names sit below the score row and share the score baseline offset on both sides.
      expect(layout.leftName.baselines[0]).toBe(layout.rightName.baselines[0]);
      expect(layout.leftName.baselines[0]! - layout.scoreBaseline)
        .toBeCloseTo(FULL_TIME_TEMPLATE_CONFIG.layout.clubName.baselineGap, 6);
    }
  });

  it("balances double-digit scores and two-line opponent names", async () => {
    const wide = await layoutOf(match({ clubScore: 10, opponentScore: 11, result: "loss" }));
    expect(wide.layout.boxes.clubScore.right - wide.layout.boxes.clubScore.left)
      .toBeGreaterThan(wide.layout.boxes.separator.right - wide.layout.boxes.separator.left);
    const wrapped = await layoutOf(match({ opponentName: "Northern Lights Athletic Reserves United" }));
    expect(wrapped.layout.rightName.lines.length).toBe(2);
    expect(wrapped.layout.leftName.lines.length).toBe(1);
    const { group, available } = wrapped.layout;
    expect(Math.abs((group.top - available.top) - (available.bottom - group.bottom))).toBeLessThanOrEqual(0.5);
    expect(wrapped.layout.boxes.opponentNameLines[1]!.bottom).toBeLessThan(available.bottom);
    expect(wrapped.layout.leftName.baselines[0]).toBe(wrapped.layout.rightName.baselines[0]);
  });
});
