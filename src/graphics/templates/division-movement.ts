import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import type { Font } from "fontkit";
import { normalizeDivision, type NormalizedDivision, type TransitionDirection } from "../../divisions/divisions.js";
import {
  FULL_TIME_TEMPLATE_CONFIG, inkBounds, loadFonts, selectFont, svgTextPath, textWidth,
  type InkBox, type LoadedFonts
} from "./full-time.js";
import type { DivisionMovementGraphicInput, DivisionMovementRenderOptions } from "../types.js";

const DIVISION_ROOT = new URL("../../assets/graphics/divisions/", import.meta.url);
const { canvas, colors, assets: baseAssets } = FULL_TIME_TEMPLATE_CONFIG;
const PROMOTION_BACKGROUND = fileURLToPath(new URL("../../assets/graphics/backgrounds/promotion-background.webp", import.meta.url));

interface VariantStyle {
  headline: string;
  arrow: string;
  newLabel: string;
  previousLabel: string;
  dividerOpacity: number;
  glow: boolean;
  confetti: boolean;
  /** Multiplies the background brightness and saturation; relegation is darker and plain. */
  background: { brightness: number; saturation: number };
}

export const DIVISION_MOVEMENT_VARIANTS: Record<TransitionDirection, VariantStyle> = {
  promotion: {
    headline: "PROMOTED", arrow: colors.gold, newLabel: colors.gold, previousLabel: "#D8CDB2", dividerOpacity: 1,
    glow: true, confetti: true, background: { brightness: 1, saturation: 1 }
  },
  relegation: {
    headline: "RELEGATED", arrow: "#BBA77C", newLabel: "#CDB97E", previousLabel: "#BDB39A", dividerOpacity: 0.78,
    glow: false, confetti: false, background: { brightness: 0.72, saturation: 0.75 }
  }
};

export const DIVISION_MOVEMENT_CONFIG = {
  canvas,
  layout: {
    crest: FULL_TIME_TEMPLATE_CONFIG.layout.crest,
    headline: { centerX: 0.5, centerY: 0.3, fontSize: 150, letterSpacing: 8 },
    upperDivider: { y: 0.38, x1: 0.175, x2: 0.825, width: 6 },
    lowerDivider: { y: 0.845, x1: 0.175, x2: 0.825, width: 6 },
    previous: { centerX: 0.305, maxWidth: 270, maxHeight: 350 },
    next: { centerX: 0.69, maxWidth: 360, maxHeight: 470 },
    arrow: { width: 96, height: 56, stroke: 8 },
    labelGap: 54,
    nameGap: 22,
    label: { fontSize: 38, letterSpacing: 3, stroke: 3 },
    name: { previousFontSize: 68, nextFontSize: 80, minFontSize: 40, maxWidth: 500, stroke: 4 },
    footer: { centerX: 0.5, baselineY: 0.905, fontSize: 44, letterSpacing: 6 }
  },
  strokes: { headline: 6, footer: 4 }
} as const;

export interface DivisionMovementLayout {
  previousBadge: InkBox;
  newBadge: InkBox;
  arrow: InkBox;
  previousLabel: InkBox;
  newLabel: InkBox;
  previousName: InkBox;
  newName: InkBox;
  group: InkBox;
  available: { top: number; bottom: number };
  labelBaseline: number;
  nameBaseline: number;
  previousNameFontSize: number;
  newNameFontSize: number;
  previousBadgeSize: { width: number; height: number };
  newBadgeSize: { width: number; height: number };
}

export interface LoadedDivisionBadge {
  buffer: Buffer;
  width: number;
  height: number;
}

const badgeCache = new Map<string, Promise<LoadedDivisionBadge>>();

/** Loads a badge and crops its transparent padding so sizing and alignment use the visible artwork. */
function loadBadge(file: string): Promise<LoadedDivisionBadge> {
  let cached = badgeCache.get(file);
  if (!cached) {
    cached = (async () => {
      const { data, info } = await sharp(await readFile(file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let left = info.width, right = -1, top = info.height, bottom = -1;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[(y * info.width + x) * 4 + 3]! > 8) {
            left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
          }
        }
      }
      if (right < left || bottom < top) throw new Error(`Division badge ${file} is empty.`);
      const width = right - left + 1;
      const height = bottom - top + 1;
      const buffer = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
        .extract({ left, top, width, height }).png().toBuffer();
      return { buffer, width, height };
    })();
    badgeCache.set(file, cached);
  }
  return cached;
}

export const divisionBadgePath = (division: NormalizedDivision, root?: string): string =>
  root ? path.join(root, division.badgeAsset) : fileURLToPath(new URL(division.badgeAsset, DIVISION_ROOT));

export function loadDivisionBadge(division: NormalizedDivision, root?: string): Promise<LoadedDivisionBadge> {
  return loadBadge(divisionBadgePath(division, root));
}

function fitBox(source: { width: number; height: number }, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height);
  return { width: Math.round(source.width * scale), height: Math.round(source.height * scale) };
}

function fitNameFontSize(text: string, start: number, font: Font): number {
  const { maxWidth, minFontSize } = DIVISION_MOVEMENT_CONFIG.layout.name;
  for (let size = start; size >= minFontSize; size -= 2) if (textWidth(text, size, font) <= maxWidth) return size;
  throw new Error("Division name cannot fit within the graphic.");
}

const union = (...boxes: InkBox[]): InkBox => ({
  left: Math.min(...boxes.map(b => b.left)), right: Math.max(...boxes.map(b => b.right)),
  top: Math.min(...boxes.map(b => b.top)), bottom: Math.max(...boxes.map(b => b.bottom))
});

export function computeDivisionMovementLayout(
  previous: NormalizedDivision, next: NormalizedDivision, fonts: LoadedFonts,
  badges: { previous: { width: number; height: number }; next: { width: number; height: number } }
): DivisionMovementLayout {
  const { layout } = DIVISION_MOVEMENT_CONFIG;
  const { width, height } = canvas;
  const prevSize = fitBox(badges.previous, layout.previous.maxWidth, layout.previous.maxHeight);
  const nextSize = fitBox(badges.next, layout.next.maxWidth, layout.next.maxHeight);
  const prevX = width * layout.previous.centerX;
  const nextX = width * layout.next.centerX;
  const rowHeight = Math.max(prevSize.height, nextSize.height);
  const rowCenter = rowHeight / 2;

  const previousNameFontSize = fitNameFontSize(previous.displayName, layout.name.previousFontSize, fonts.display);
  const newNameFontSize = fitNameFontSize(next.displayName, layout.name.nextFontSize, fonts.display);
  const labelFont = selectFont("PREVIOUS NEW DIVISION", fonts.regular, fonts.fallback);
  const label = (text: string, centerX: number) => inkBounds(text, centerX, 0, layout.label.fontSize, labelFont, layout.label.stroke, layout.label.letterSpacing);
  const nameAt = (text: string, centerX: number, size: number) => inkBounds(text, centerX, 0, size, fonts.display, layout.name.stroke);

  const prevLabelZero = label("PREVIOUS", prevX);
  const newLabelZero = label("NEW DIVISION", nextX);
  const labelBaseline = rowHeight + layout.labelGap - Math.min(prevLabelZero.top, newLabelZero.top);
  const labelBottom = labelBaseline + Math.max(prevLabelZero.bottom, newLabelZero.bottom);
  const prevNameZero = nameAt(previous.displayName, prevX, previousNameFontSize);
  const newNameZero = nameAt(next.displayName, nextX, newNameFontSize);
  const nameBaseline = labelBottom + layout.nameGap - Math.min(prevNameZero.top, newNameZero.top);

  const place = (box: InkBox, baseline: number): InkBox => ({ ...box, top: box.top + baseline, bottom: box.bottom + baseline });
  const rel = {
    previousBadge: { left: prevX - prevSize.width / 2, right: prevX + prevSize.width / 2, top: rowCenter - prevSize.height / 2, bottom: rowCenter + prevSize.height / 2 },
    newBadge: { left: nextX - nextSize.width / 2, right: nextX + nextSize.width / 2, top: rowCenter - nextSize.height / 2, bottom: rowCenter + nextSize.height / 2 },
    previousLabel: place(prevLabelZero, labelBaseline),
    newLabel: place(newLabelZero, labelBaseline),
    previousName: place(prevNameZero, nameBaseline),
    newName: place(newNameZero, nameBaseline)
  };
  const groupRel = union(...Object.values(rel));
  const available = {
    top: height * layout.upperDivider.y + layout.upperDivider.width / 2,
    bottom: height * layout.lowerDivider.y - layout.lowerDivider.width / 2
  };
  const groupHeight = groupRel.bottom - groupRel.top;
  if (groupHeight > available.bottom - available.top) throw new Error("Division graphic content does not fit between the dividers.");
  const offset = available.top + (available.bottom - available.top - groupHeight) / 2 - groupRel.top;
  const shift = (box: InkBox): InkBox => ({ ...box, top: box.top + offset, bottom: box.bottom + offset });

  const previousBadge = shift(rel.previousBadge);
  const newBadge = shift(rel.newBadge);
  const arrowCenterX = (previousBadge.right + newBadge.left) / 2;
  const arrowCenterY = (previousBadge.top + previousBadge.bottom) / 2 + 0;
  const arrow: InkBox = {
    left: arrowCenterX - layout.arrow.width / 2, right: arrowCenterX + layout.arrow.width / 2,
    top: arrowCenterY - layout.arrow.height / 2, bottom: arrowCenterY + layout.arrow.height / 2
  };
  return {
    previousBadge, newBadge, arrow,
    previousLabel: shift(rel.previousLabel), newLabel: shift(rel.newLabel),
    previousName: shift(rel.previousName), newName: shift(rel.newName),
    group: shift(groupRel), available,
    labelBaseline: labelBaseline + offset, nameBaseline: nameBaseline + offset,
    previousNameFontSize, newNameFontSize, previousBadgeSize: prevSize, newBadgeSize: nextSize
  };
}

/** Deterministic pseudo-random sequence so previews and publications are reproducible. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function confettiSvg(): string {
  const random = seeded(2727);
  const { width, height } = canvas;
  const pieces: string[] = [];
  while (pieces.length < 34) {
    const x = random() * width;
    const y = random() * height;
    const insideContent = x > width * 0.17 && x < width * 0.83 && y > height * 0.22 && y < height * 0.93;
    const nearCrest = Math.abs(x - width / 2) < width * 0.12 && y < height * 0.23;
    if (insideContent || nearCrest) continue;
    const w = 7 + random() * 10;
    const h = 14 + random() * 14;
    const angle = Math.round(random() * 180);
    const opacity = (0.35 + random() * 0.5).toFixed(2);
    pieces.push(`<rect x="${(-w / 2).toFixed(1)}" y="${(-h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="${colors.gold}" opacity="${opacity}" transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${angle})" />`);
  }
  return pieces.join("");
}

function backdropSvg(direction: TransitionDirection, layout: DivisionMovementLayout): string {
  const { width, height } = canvas;
  const style = DIVISION_MOVEMENT_VARIANTS[direction];
  const cx = (layout.newBadge.left + layout.newBadge.right) / 2;
  const cy = (layout.newBadge.top + layout.newBadge.bottom) / 2;
  const glow = style.glow
    ? `<defs><radialGradient id="g" cx="${cx}" cy="${cy}" r="${width * 0.34}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFB02E" stop-opacity="0.42"/><stop offset="0.55" stop-color="#E8A020" stop-opacity="0.14"/><stop offset="1" stop-color="#E8A020" stop-opacity="0"/></radialGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/>`
    : "";
  const vignette = direction === "relegation"
    ? `<defs><radialGradient id="v" cx="50%" cy="45%" r="72%"><stop offset="42%" stop-color="#080606" stop-opacity="0"/><stop offset="100%" stop-color="#080606" stop-opacity="0.58"/></radialGradient></defs><rect width="${width}" height="${height}" fill="url(#v)"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${glow}${vignette}${style.confetti ? confettiSvg() : ""}</svg>`;
}

function overlaySvg(direction: TransitionDirection, previous: NormalizedDivision, next: NormalizedDivision, layout: DivisionMovementLayout, fonts: LoadedFonts): string {
  const { width, height } = canvas;
  const cfg = DIVISION_MOVEMENT_CONFIG.layout;
  const style = DIVISION_MOVEMENT_VARIANTS[direction];
  const text = (value: string, centerX: number, baselineY: number, fontSize: number, font: Font, fill: string, strokeWidth: number, letterSpacing = 0, italic = false) =>
    svgTextPath({ text: value, centerX, baselineY, fontSize, font, fill, stroke: colors.shadow, strokeWidth, letterSpacing, italic });
  const line = (divider: { y: number; x1: number; x2: number; width: number }) =>
    `<line x1="${Math.round(width * divider.x1)}" y1="${Math.round(height * divider.y)}" x2="${Math.round(width * divider.x2)}" y2="${Math.round(height * divider.y)}" stroke="${colors.gold}" stroke-opacity="${style.dividerOpacity}" stroke-width="${divider.width}" />`;
  const labelFont = selectFont("PREVIOUS NEW DIVISION", fonts.regular, fonts.fallback);
  const prevX = width * cfg.previous.centerX;
  const nextX = width * cfg.next.centerX;
  const { arrow } = layout;
  const midY = (arrow.top + arrow.bottom) / 2;
  const arrowSvg = `<g fill="none" stroke="${style.arrow}" stroke-width="${cfg.arrow.stroke}" stroke-linecap="round" stroke-linejoin="round"><path d="M${arrow.left} ${midY} H${arrow.right}"/><path d="M${arrow.right - cfg.arrow.height / 2} ${arrow.top} L${arrow.right} ${midY} L${arrow.right - cfg.arrow.height / 2} ${arrow.bottom}"/></g>`;
  const content = [
    text(style.headline, Math.round(width * cfg.headline.centerX), Math.round(height * cfg.headline.centerY),
      cfg.headline.fontSize, fonts.display, colors.cream, DIVISION_MOVEMENT_CONFIG.strokes.headline, cfg.headline.letterSpacing, true),
    line(cfg.upperDivider),
    arrowSvg,
    text("PREVIOUS", prevX, layout.labelBaseline, cfg.label.fontSize, labelFont, style.previousLabel, cfg.label.stroke, cfg.label.letterSpacing),
    text("NEW DIVISION", nextX, layout.labelBaseline, cfg.label.fontSize, labelFont, style.newLabel, cfg.label.stroke, cfg.label.letterSpacing),
    text(previous.displayName, prevX, layout.nameBaseline, layout.previousNameFontSize, fonts.display, "#E6DCC3", cfg.name.stroke),
    text(next.displayName, nextX, layout.nameBaseline, layout.newNameFontSize, fonts.display, colors.cream, cfg.name.stroke),
    line(cfg.lowerDivider),
    text("EA SPORTS FC 27 CLUBS", Math.round(width * cfg.footer.centerX), Math.round(height * cfg.footer.baselineY),
      cfg.footer.fontSize, fonts.regular, colors.cream, DIVISION_MOVEMENT_CONFIG.strokes.footer, cfg.footer.letterSpacing)
  ].join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>`;
}

/** Throws unless the input is exactly one supported adjacent move in the stated direction. */
export function validateDivisionMovement(input: DivisionMovementGraphicInput): { previous: NormalizedDivision; next: NormalizedDivision } {
  if (input.direction !== "promotion" && input.direction !== "relegation") throw new Error("Division graphic direction is invalid.");
  const previous = normalizeDivision(input.previous);
  const next = normalizeDivision(input.next);
  if (!previous || !next) throw new Error("Division graphic requires two supported divisions.");
  const step = input.direction === "promotion" ? -1 : 1;
  if (next.rawValue - previous.rawValue !== step) throw new Error("Division graphic requires one adjacent transition in the stated direction.");
  return { previous, next };
}

export async function layoutDivisionMovement(input: DivisionMovementGraphicInput, options: DivisionMovementRenderOptions = {}): Promise<DivisionMovementLayout> {
  const { previous, next } = validateDivisionMovement(input);
  const [prevBadge, nextBadge] = await Promise.all([
    loadBadge(divisionBadgePath(previous, options.assets?.divisions)),
    loadBadge(divisionBadgePath(next, options.assets?.divisions))
  ]);
  return computeDivisionMovementLayout(previous, next, await loadFonts(), { previous: prevBadge, next: nextBadge });
}

export async function renderDivisionMovementGraphic(input: DivisionMovementGraphicInput, options: DivisionMovementRenderOptions = {}): Promise<Buffer> {
  const { previous, next } = validateDivisionMovement(input);
  const { width, height } = canvas;
  const cfg = DIVISION_MOVEMENT_CONFIG.layout;
  const style = DIVISION_MOVEMENT_VARIANTS[input.direction];
  const fonts = await loadFonts();
  const [prevBadge, nextBadge] = await Promise.all([
    loadBadge(divisionBadgePath(previous, options.assets?.divisions)),
    loadBadge(divisionBadgePath(next, options.assets?.divisions))
  ]);
  const layout = computeDivisionMovementLayout(previous, next, fonts, { previous: prevBadge, next: nextBadge });
  const resizeBadge = (badge: LoadedDivisionBadge, size: { width: number; height: number }) =>
    sharp(badge.buffer).resize({ width: size.width, height: size.height, fit: "fill" }).png().toBuffer();
  const crestWidth = Math.round(width * cfg.crest.width);
  const crest = await sharp(options.assets?.crest ?? baseAssets.crest)
    .resize({ width: crestWidth, height: crestWidth, fit: "contain" }).png().toBuffer();
  const [prevBuffer, nextBuffer] = await Promise.all([
    resizeBadge(prevBadge, layout.previousBadgeSize), resizeBadge(nextBadge, layout.newBadgeSize)
  ]);
  const background = await readFile(options.assets?.background ?? PROMOTION_BACKGROUND);
  return sharp(background)
    .resize(width, height, { fit: "cover", position: "centre" })
    .modulate({ brightness: style.background.brightness, saturation: style.background.saturation })
    .composite([
      { input: Buffer.from(backdropSvg(input.direction, layout)) },
      { input: crest, left: Math.round(width * cfg.crest.centerX - crestWidth / 2), top: Math.round(height * cfg.crest.centerY - crestWidth / 2) },
      { input: prevBuffer, left: Math.round(layout.previousBadge.left), top: Math.round(layout.previousBadge.top) },
      { input: nextBuffer, left: Math.round(layout.newBadge.left), top: Math.round(layout.newBadge.top) },
      { input: Buffer.from(overlaySvg(input.direction, previous, next, layout, fonts)) }
    ])
    .png()
    .toBuffer();
}

export const divisionMovementTemplate = {
  id: "division-movement",
  eventTypes: ["CLUB_PROMOTION", "CLUB_RELEGATION"],
  render: renderDivisionMovementGraphic
} as const;
