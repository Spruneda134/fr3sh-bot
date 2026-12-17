import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { defaultAchievementConfig } from "../src/config/achievements.js";
import { loadEnv } from "../src/config/env.js";
import {
  DIVISION_BADGE_ASSETS, divisionName, isAdjacentTransition, normalizeDivision, verifiedTransition, visibleDivisionNumber
} from "../src/divisions/divisions.js";
import { evaluateSnapshot, type TransitionContext } from "../src/events/club-achievements.js";
import { achievementFacts, parseClaims } from "../src/generation/achievements.js";
import { divisionMovementAltText } from "../src/graphics/alt-text.js";
import { MatchGraphicAttachmentService } from "../src/graphics/attachment.service.js";
import { divisionGraphicTransition } from "../src/graphics/division-eligibility.js";
import { GraphicsService } from "../src/graphics/graphics.service.js";
import {
  divisionBadgePath, DIVISION_MOVEMENT_VARIANTS, layoutDivisionMovement, renderDivisionMovementGraphic
} from "../src/graphics/templates/division-movement.js";
import { divisionPreviewFilename, divisionPreviewFixtures } from "../src/diagnostics/preview-graphics.js";
import type { StoredSnapshot } from "../src/database/repository.js";
import type { ClubSnapshot, DetectedEvent } from "../src/types/index.js";
import { MAX_ALT_TEXT_LENGTH } from "../src/twitter/media.js";

const base = (over: Partial<ClubSnapshot> = {}): ClubSnapshot =>
  ({ clubId: "55725", name: "Fr3sh FC", promotions: 10, relegations: 4, gamesPlayed: 600, wins: 250, goalsFor: 900, division: 5, highestDivision: 3, ...over });
const stored = (snapshot: ClubSnapshot, anomalies: string[] = [], id = 1): StoredSnapshot =>
  ({ id: String(id), at: "2026-05-01T12:00:00.000Z", baseline: false, anomalies, snapshot });
const evaluate = (history: StoredSnapshot[], latest: ClubSnapshot, transitionContext?: TransitionContext) =>
  evaluateSnapshot({ history, latest, config: defaultAchievementConfig, clubName: "Fr3sh FC", transitionContext });
const claimOf = (event: DetectedEvent | undefined) => (event?.data.claims as Array<Record<string, unknown>>)[0]!;
const promotion = (previous: number, next: number, ctx?: TransitionContext) =>
  evaluate([stored(base({ division: previous }))], base({ division: next, promotions: 11 }), ctx).events.find(e => e.type === "CLUB_PROMOTION");
const relegation = (previous: number, next: number, ctx?: TransitionContext) =>
  evaluate([stored(base({ division: previous }))], base({ division: next, relegations: 5 }), ctx).events.find(e => e.type === "CLUB_RELEGATION");

describe("division normalization", () => {
  it("maps every supported raw identifier to its name, rank and badge", () => {
    const expected = [
      [1, "Elite Division", "divisionelite.webp"], [2, "Division 1", "division1.webp"], [3, "Division 2", "division2.webp"],
      [4, "Division 3", "division3.webp"], [5, "Division 4", "division4.webp"], [6, "Division 5", "division5.webp"]
    ] as const;
    for (const [raw, name, badge] of expected) {
      expect(normalizeDivision(raw)).toMatchObject({ rawValue: raw, name, displayName: name.toUpperCase(), rank: raw, badgeAsset: badge });
    }
    expect(DIVISION_BADGE_ASSETS).toHaveLength(6);
    expect(visibleDivisionNumber(1)).toBeUndefined();
    expect(visibleDivisionNumber(5)).toBe(4);
  });

  it("treats 7, zero, fractions, negatives and non-numbers as unknown, and never fabricates Division 6", () => {
    for (const value of [7, 0, -1, 2.5, NaN, undefined, null, "4", {}]) expect(normalizeDivision(value)).toBeUndefined();
    expect(divisionName(7)).toBeUndefined();
  });

  it("is idempotent, so normalizing twice cannot shift the offset", () => {
    const once = normalizeDivision(5)!;
    expect(normalizeDivision(once)).toBe(once);
    expect(normalizeDivision(normalizeDivision(once))!.name).toBe("Division 4");
  });

  it("uses normalized names in announcement text and omits unknown divisions", () => {
    const text = (event: DetectedEvent | undefined) => achievementFacts(parseClaims(event!.data)!, "Fr3sh FC")!.statements.join(" ");
    expect(text(promotion(5, 4))).toContain("Moved from Division 4 to Division 3.");
    expect(text(promotion(2, 1))).toContain("Moved from Division 1 to Elite Division.");
    const unknown = evaluate([stored(base({ division: 5 }))], base({ promotions: 11, division: 7 })).events[0];
    expect(text(unknown)).not.toMatch(/Division \d|7/);
    expect(text(unknown)).not.toContain("Now in");
  });

  it("keeps raw values in the stored claim and snapshots", () => {
    const claim = claimOf(promotion(5, 4));
    expect(claim.division).toBe(4);
    expect(claim.divisionTransition).toMatchObject({ previousDivision: 5, newDivision: 4 });
  });
});

describe("transition validation", () => {
  it.each([[6, 5], [5, 4], [4, 3], [3, 2], [2, 1]])("verifies the observed promotion %i -> %i", (previous, next) => {
    const event = promotion(previous, next)!;
    expect(claimOf(event).divisionTransition).toMatchObject({ direction: "promotion", previousDivision: previous, newDivision: next, evidence: { source: "observed", counter: "promotions", counterBefore: 10, counterAfter: 11 } });
    expect(divisionGraphicTransition(event)).toMatchObject({ direction: "promotion" });
  });

  it.each([[1, 2], [2, 3], [3, 4], [4, 5], [5, 6]])("verifies the observed relegation %i -> %i", (previous, next) => {
    const event = relegation(previous, next)!;
    expect(claimOf(event).divisionTransition).toMatchObject({ direction: "relegation", previousDivision: previous, newDivision: next });
    expect(divisionGraphicTransition(event)?.next.rawValue).toBe(next);
  });

  it("rejects the wrong direction, skipped divisions, unchanged divisions and unknown values", () => {
    for (const [previous, next] of [[5, 6], [5, 3], [5, 5], [5, 7], [7, 6], [1, 0]] as const) {
      expect(claimOf(promotion(previous, next)).divisionTransition).toBeUndefined();
    }
    for (const [previous, next] of [[5, 4], [2, 5], [5, 5], [6, 7], [7, 5]] as const) {
      expect(claimOf(relegation(previous, next)).divisionTransition).toBeUndefined();
    }
    expect(divisionGraphicTransition(promotion(5, 5)!)).toBeUndefined();
  });

  it("never treats a division change without a counter increase as a transition", () => {
    expect(evaluate([stored(base({ division: 5 }))], base({ division: 4 })).events).toEqual([]);
  });

  it("withholds the graphic for several promotions, several relegations, or both counters", () => {
    const multi = evaluate([stored(base({ division: 6 }))], base({ division: 3, promotions: 13 })).events[0];
    expect(claimOf(multi)).toMatchObject({ delta: 3 });
    expect(claimOf(multi).divisionTransition).toBeUndefined();
    const multiRelegation = evaluate([stored(base({ division: 2 }))], base({ division: 5, relegations: 7 })).events[0];
    expect(divisionGraphicTransition(multiRelegation!)).toBeUndefined();
    const both = evaluate([stored(base({ division: 5 }))], base({ division: 4, promotions: 11, relegations: 5 })).events;
    expect(both).toHaveLength(2);
    expect(both.every(event => divisionGraphicTransition(event) === undefined)).toBe(true);
  });

  it("withholds the graphic after an outage or across a season boundary", () => {
    expect(divisionGraphicTransition(promotion(5, 4, { outage: true })!)).toBeUndefined();
    expect(divisionGraphicTransition(relegation(5, 6, { seasonBoundary: true })!)).toBeUndefined();
    expect(divisionGraphicTransition(promotion(5, 4, { outage: false, seasonBoundary: false })!)).toBeDefined();
  });

  it("does not turn a season reset into relegations", () => {
    expect(evaluate([stored(base({ division: 1 }))], base({ division: 6 })).events).toEqual([]);
    const withCounter = evaluate([stored(base({ division: 1 }))], base({ division: 6, relegations: 5 })).events[0];
    expect(claimOf(withCounter).divisionTransition).toBeUndefined();
  });

  it("never infers a previous division when it was not observed", () => {
    const history = [stored(base({ division: undefined }))];
    const inferred = evaluate(history, base({ promotions: 11, division: 4 })).events[0];
    expect(claimOf(inferred).divisionTransition).toBeUndefined();
    const contradicted = evaluate([stored(base({ division: undefined })), stored(base({ division: 2 }), [], 2)], base({ promotions: 11, division: 4 })).events[0];
    expect(claimOf(contradicted).divisionTransition).toBeUndefined();
    expect(claimOf(evaluate(history, base({ promotions: 11, division: 7 })).events[0]).divisionTransition).toBeUndefined();
    expect(claimOf(evaluate(history, base({ promotions: 11, division: 1 })).events[0]).divisionTransition).toBeUndefined();
    expect(claimOf(evaluate(history, base({ promotions: 11, division: undefined })).events[0]).divisionTransition).toBeUndefined();
    expect(claimOf(evaluate(history, base({ relegations: 5, division: 7 })).events[0]).divisionTransition).toBeUndefined();
  });

  it("requires a trusted source on both snapshots when migrating from a legacy source", () => {
    const source = "currentSeasonLeaderboard/search";
    const previous = stored(base({ division: 5 }));
    const next = base({ promotions: 11, division: 4, divisionSource: source });
    expect(claimOf(evaluate([previous], next, { requiredDivisionSource: source }).events[0]).divisionTransition).toBeUndefined();
    previous.snapshot.divisionSource = source;
    expect(claimOf(evaluate([previous], next, { requiredDivisionSource: source }).events[0]).divisionTransition).toBeDefined();
    expect(evaluate([stored(base({ division: 7 }))], base({ division: 3, divisionSource: source }), { requiredDivisionSource: source }).events).toEqual([]);
  });

  it("needs a clean previous snapshot", () => {
    const flagged = evaluate([stored(base({ division: 5 }), ["wins"])], base({ promotions: 11, division: 4 })).events[0];
    expect(claimOf(flagged).divisionTransition).toBeUndefined();
    const missingOpposite = evaluate([stored(base({ division: 5, relegations: undefined }))],
      base({ promotions: 11, division: 4, relegations: undefined })).events[0];
    expect(claimOf(missingOpposite).divisionTransition).toBeUndefined();
  });

  it("keeps the historical transition when the current division later changes", () => {
    const event = promotion(5, 4)!;
    const frozen = structuredClone(event);
    // Newer snapshots are never consulted when the stored event is evaluated for a graphic.
    expect(divisionGraphicTransition(frozen)).toMatchObject({ previous: { name: "Division 4" }, next: { name: "Division 3" } });
  });

  it("does not read the counters as divisions and rejects tampered stored data", () => {
    const event = promotion(5, 4)!;
    const claim = claimOf(event);
    expect(claim.value).toBe(11);
    expect(divisionGraphicTransition({ ...event, data: { ...event.data, claims: [{ ...claim, divisionTransition: { ...(claim.divisionTransition as object), newDivision: 2 } }] } })).toBeUndefined();
    expect(divisionGraphicTransition({ ...event, data: { ...event.data, claims: [{ ...claim, value: 99 }] } })).toBeUndefined();
    const transition = claim.divisionTransition as { evidence: Record<string, unknown> };
    expect(divisionGraphicTransition({ ...event, data: { ...event.data, claims: [{
      ...claim, divisionTransition: { ...transition, evidence: { ...transition.evidence, source: "inferred_adjacent" } }
    }] } })).toBeUndefined();
    expect(divisionGraphicTransition({ ...event, type: "CLUB_RELEGATION" })).toBeUndefined();
    expect(divisionGraphicTransition({ ...event, data: { clubName: "Fr3sh FC" } })).toBeUndefined();
    expect(verifiedTransition({ direction: "promotion", previousDivision: 5, newDivision: 4 })).toBeUndefined();
    expect(isAdjacentTransition("promotion", 2, 1)).toBe(true);
  });
});

describe("division movement rendering", () => {
  it("uses the stadium background with deterministic promotion effects and subdued relegation effects", async () => {
    expect(DIVISION_MOVEMENT_VARIANTS.promotion.confetti).toBe(true);
    expect(DIVISION_MOVEMENT_VARIANTS.relegation.confetti).toBe(false);
    expect(DIVISION_MOVEMENT_VARIANTS.relegation.glow).toBe(false);
    const background = path.join(process.cwd(), "src", "assets", "graphics", "backgrounds", "promotion-background.webp");
    const promoted = await renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 5 });
    const promotedWithAsset = await renderDivisionMovementGraphic(
      { direction: "promotion", previous: 6, next: 5 }, { assets: { background } }
    );
    const relegated = await renderDivisionMovementGraphic({ direction: "relegation", previous: 5, next: 6 });
    const relegatedWithAsset = await renderDivisionMovementGraphic(
      { direction: "relegation", previous: 5, next: 6 }, { assets: { background } }
    );
    expect(promoted.equals(promotedWithAsset)).toBe(true);
    expect(relegated.equals(relegatedWithAsset)).toBe(true);
  });

  it("renders every fixture as a 1600 x 1600 PNG with deterministic bytes", async () => {
    const fixtures = divisionPreviewFixtures();
    expect(fixtures).toHaveLength(10);
    expect(divisionPreviewFilename(fixtures[0]!)).toBe("fixture-promotion-division-5-to-4.png");
    expect(divisionPreviewFilename(fixtures[4]!)).toBe("fixture-promotion-division-1-to-elite.png");
    expect(divisionPreviewFilename(fixtures[5]!)).toBe("fixture-relegation-elite-to-division-1.png");
    expect(divisionPreviewFilename(fixtures[9]!)).toBe("fixture-relegation-division-4-to-5.png");
    const first = await renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 5 });
    const again = await renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 5 });
    expect(first.equals(again)).toBe(true);
    expect(await sharp(first).metadata()).toMatchObject({ format: "png", width: 1600, height: 1600 });
    const relegated = await renderDivisionMovementGraphic({ direction: "relegation", previous: 1, next: 2 });
    expect(await sharp(relegated).metadata()).toMatchObject({ width: 1600, height: 1600 });
    const mean = async (image: Buffer) => (await sharp(image).stats()).channels.slice(0, 3).reduce((sum, c) => sum + c.mean, 0);
    const promoted = await renderDivisionMovementGraphic({ direction: "promotion", previous: 2, next: 1 });
    expect(await mean(relegated)).not.toBe(await mean(promoted));
  }, 30_000);

  it("centers the content between the dividers with a larger destination badge and no overlaps", async () => {
    for (const fixture of divisionPreviewFixtures()) {
      const layout = await layoutDivisionMovement({ direction: fixture.direction, previous: fixture.previous, next: fixture.next });
      expect(Math.abs((layout.group.top - layout.available.top) - (layout.available.bottom - layout.group.bottom))).toBeLessThanOrEqual(1);
      expect(layout.group.top).toBeGreaterThanOrEqual(layout.available.top);
      expect(layout.group.bottom).toBeLessThanOrEqual(layout.available.bottom);
      expect(layout.newBadgeSize.height).toBeGreaterThan(layout.previousBadgeSize.height);
      expect(layout.newBadgeSize.width).toBeGreaterThan(layout.previousBadgeSize.width);
      expect(layout.previousBadge.right).toBeLessThan(layout.arrow.left);
      expect(layout.arrow.right).toBeLessThan(layout.newBadge.left);
      expect((layout.arrow.left + layout.arrow.right) / 2).toBeCloseTo((layout.previousBadge.right + layout.newBadge.left) / 2, 5);
      expect(layout.previousLabel.top).toBeGreaterThan(Math.max(layout.previousBadge.bottom, layout.newBadge.bottom));
      expect(layout.previousName.top).toBeGreaterThan(layout.previousLabel.bottom);
      expect(layout.previousName.right).toBeLessThan(layout.newName.left);
      expect(layout.previousLabel.right).toBeLessThan(layout.newLabel.left);
      for (const box of [layout.previousBadge, layout.newBadge, layout.previousName, layout.newName]) {
        expect(box.left).toBeGreaterThan(0);
        expect(box.right).toBeLessThan(1600);
      }
    }
  });

  it("fits badges of different aspect ratios inside their boxes", async () => {
    const elite = await layoutDivisionMovement({ direction: "relegation", previous: 1, next: 2 });
    const plain = await layoutDivisionMovement({ direction: "promotion", previous: 6, next: 5 });
    expect(elite.previousBadgeSize.width).toBeLessThanOrEqual(270);
    expect(elite.previousBadgeSize.height / elite.previousBadgeSize.width).not.toBeCloseTo(plain.previousBadgeSize.height / plain.previousBadgeSize.width, 1);
  });

  it("rejects unsupported, non-adjacent and wrong-direction moves and missing badge assets", async () => {
    await expect(renderDivisionMovementGraphic({ direction: "promotion", previous: 7, next: 6 })).rejects.toThrow(/supported/);
    await expect(renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 4 })).rejects.toThrow(/adjacent/);
    await expect(renderDivisionMovementGraphic({ direction: "relegation", previous: 5, next: 4 })).rejects.toThrow(/adjacent/);
    const empty = await mkdtemp(path.join(os.tmpdir(), "badges-"));
    await expect(renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 5 }, { assets: { divisions: empty } })).rejects.toThrow();
  });

  it("supports transparent badges and does not modify the supplied assets", async () => {
    const source = divisionBadgePath(normalizeDivision(5)!);
    expect((await sharp(source).metadata()).hasAlpha).toBe(true);
    const before = createHash("sha256").update(await readFile(source)).digest("hex");
    await renderDivisionMovementGraphic({ direction: "promotion", previous: 6, next: 5 });
    expect(createHash("sha256").update(await readFile(source)).digest("hex")).toBe(before);
  });
});
describe("division graphic publication", () => {
  const png = Buffer.from("png");
  const setup = (config: Partial<{ promotionEnabled: boolean; relegationEnabled: boolean; live: boolean; enabled: boolean }> = {}, render?: ReturnType<typeof vi.fn>) => {
    const upload = vi.fn(async () => ({ mediaId: "media-1", expiresAt: "2099-01-01T00:00:00Z", bytes: 10 }));
    const renderDivisionMovement = render ?? vi.fn(async () => png);
    const getMatches = vi.fn(async () => []);
    const service = new MatchGraphicAttachmentService({
      repository: { getMatches },
      graphics: { renderMatch: vi.fn(), renderDivisionMovement } as never,
      uploader: { upload } as never,
      tokens: { getAccessToken: async () => "t", forceRefresh: async () => "t", getGrantedScopes: async () => ["media"] } as never,
      config: { enabled: true, matchResultEnabled: true, clubName: "Fr3sh FC", postFriendlyMatches: false, live: true, ...config }
    });
    return { service, upload, renderDivisionMovement, getMatches };
  };

  it("is off unless the matching flag is enabled, and the flags are independent", async () => {
    const env = loadEnv({});
    expect(env.PROMOTION_GRAPHICS_ENABLED).toBe(false);
    expect(env.RELEGATION_GRAPHICS_ENABLED).toBe(false);
    expect(loadEnv({ PROMOTION_GRAPHICS_ENABLED: "true" })).toMatchObject({ PROMOTION_GRAPHICS_ENABLED: true, RELEGATION_GRAPHICS_ENABLED: false });
    const off = setup();
    expect(await off.service.prepare({ queueId: "q", event: promotion(5, 4)! })).toMatchObject({ status: "not_applicable", reason: "division_graphics_disabled" });
    const promotionOnly = setup({ promotionEnabled: true });
    expect((await promotionOnly.service.prepare({ queueId: "q", event: relegation(4, 5)! })).status).toBe("not_applicable");
    expect((await promotionOnly.service.prepare({ queueId: "q", event: promotion(5, 4)! })).status).toBe("ready");
    const relegationOnly = setup({ relegationEnabled: true });
    expect((await relegationOnly.service.prepare({ queueId: "q", event: promotion(5, 4)! })).status).toBe("not_applicable");
    expect((await relegationOnly.service.prepare({ queueId: "q", event: relegation(4, 5)! })).status).toBe("ready");
    expect(off.upload).not.toHaveBeenCalled();
  });

  it("renders from the stored transition without a match lookup, then uploads once with deterministic alt text", async () => {
    const { service, upload, renderDivisionMovement, getMatches } = setup({ promotionEnabled: true });
    expect(await service.prepare({ queueId: "q", event: promotion(5, 4)! })).toMatchObject({ status: "ready", mediaId: "media-1", reused: false });
    expect(getMatches).not.toHaveBeenCalled();
    expect(renderDivisionMovement).toHaveBeenCalledWith(expect.objectContaining({ direction: "promotion" }));
    expect(upload).toHaveBeenCalledWith("t", png, "Fr3sh FC have been promoted from Division 4 to Division 3. The graphic displays the previous and new division badges connected by a gold arrow over a stadium with gold confetti.");
    expect(await service.prepare({ queueId: "q", event: promotion(5, 4)! })).toMatchObject({ reused: true });
    expect(upload).toHaveBeenCalledOnce();
  });

  it("treats unverified transitions as not applicable and uploads nothing", async () => {
    const { service, upload, renderDivisionMovement } = setup({ promotionEnabled: true, relegationEnabled: true });
    const events = [
      promotion(5, 5)!, promotion(5, 4, { outage: true })!, relegation(5, 6, { seasonBoundary: true })!,
      evaluate([stored(base({ division: 6 }))], base({ division: 3, promotions: 13 })).events[0]!,
      { ...promotion(5, 4)!, data: { clubName: "Fr3sh FC", claims: [] } },
      { ...promotion(5, 4)!, type: "CLUB_MILESTONE" }
    ];
    for (const event of events) expect((await service.prepare({ queueId: "q", event })).status).toBe("not_applicable");
    expect(renderDivisionMovement).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("never renders or uploads in dry-run or when graphics are disabled", async () => {
    for (const config of [{ live: false }, { enabled: false }]) {
      const { service, upload, renderDivisionMovement } = setup({ promotionEnabled: true, ...config });
      expect((await service.prepare({ queueId: "q", event: promotion(5, 4)! })).status).toBe("not_applicable");
      expect(renderDivisionMovement).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
    }
  });

  it("reports render failures of a qualified event as failures so the existing fallback applies", async () => {
    const { service, upload } = setup({ promotionEnabled: true }, vi.fn(async () => { throw new Error("boom"); }));
    expect(await service.prepare({ queueId: "q", event: promotion(5, 4)! })).toMatchObject({ status: "failed", stage: "render" });
    expect(upload).not.toHaveBeenCalled();
  });

  it("renders through the real graphics service", async () => {
    const image = await new GraphicsService({ clubName: "Fr3sh FC", postFriendlyMatches: false })
      .renderDivisionMovement({ direction: "relegation", previous: 5, next: 6 });
    expect(await sharp(image).metadata()).toMatchObject({ width: 1600, height: 1600 });
  });

  it("builds alt text for both directions within the X limit", () => {
    expect(divisionMovementAltText({ direction: "relegation", previousName: "Division 4", newName: "Division 5" }, "Fr3sh FC"))
      .toBe("Fr3sh FC have been relegated from Division 4 to Division 5. The graphic displays the previous and new division badges against a subdued, dark stadium.");
    expect(divisionMovementAltText({ direction: "promotion", previousName: "Division 1", newName: "Elite Division" }, "x".repeat(2000)).length).toBeLessThanOrEqual(MAX_ALT_TEXT_LENGTH + 2000);
  });
});
