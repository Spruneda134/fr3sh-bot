import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as fontkit from "fontkit";
import sharp from "sharp";
import type { Font } from "fontkit";
import type { Match } from "../../types/index.js";
import type { FullTimeGraphicRenderOptions, GraphicAssetPaths, GraphicTemplate } from "../types.js";

const ASSET_ROOT = new URL("../../assets/graphics/", import.meta.url);

export const FULL_TIME_TEMPLATE_CONFIG = {
  canvas: { width: 1600, height: 1600 },
  assets: {
    background: fileURLToPath(new URL("backgrounds/matchday.webp", ASSET_ROOT)),
    matchResultGoodBackground: fileURLToPath(new URL("backgrounds/match-result-good.webp", ASSET_ROOT)),
    crest: fileURLToPath(new URL("branding/crest.webp", ASSET_ROOT)),
    oswaldFont: fileURLToPath(new URL("fonts/Oswald-Variable.ttf", ASSET_ROOT)),
    fallbackFont: fileURLToPath(new URL("fonts/NotoSans-Variable.ttf", ASSET_ROOT))
  },
  colors: { cream: "#FFF3D6", gold: "#E8C52C", shadow: "#080606" },
  fonts: { weight: 700, fallbackWeight: 400 },
  textStrokeWidths: { headline: 6, score: 10, clubName: 5, competition: 4 },
  layout: {
    crest: { centerX: 0.5, centerY: 0.135, width: 0.19 },
    headline: { centerX: 0.5, centerY: 0.3, fontSize: 106, letterSpacing: 12 },
    upperDivider: { y: 0.38, x1: 0.175, x2: 0.825, width: 8 },
    separator: { centerX: 0.5 },
    score: {
      leftCenterX: 0.3,
      rightCenterX: 0.7,
      maxWidth: 500,
      fontSize: 286,
      minFontSize: 150,
      separatorFontSize: 116
    },
    clubName: {
      leftCenterX: 0.3,
      rightCenterX: 0.7,
      baselineGap: 108,
      maxWidth: 570,
      fontSize: 62,
      minFontSize: 34,
      lineHeight: 66,
      maxLines: 2
    },
    lowerDivider: { y: 0.69, x1: 0.175, x2: 0.825, width: 8 },
    competition: { centerX: 0.5, baselineY: 0.73, fontSize: 44, letterSpacing: 8 }
  }
} as const;

export interface LoadedFonts {
  display: Font;
  fallback: Font;
  regular: Font;
}

let fontsPromise: Promise<LoadedFonts> | undefined;

function createFont(buffer: Buffer): Font {
  const parsed = fontkit.create(buffer);
  if ("fonts" in parsed) throw new Error("Graphics font asset must be a single font, not a collection.");
  return parsed;
}

export function loadFonts(): Promise<LoadedFonts> {
  if (!fontsPromise) {
    fontsPromise = Promise.all([
      readFile(FULL_TIME_TEMPLATE_CONFIG.assets.oswaldFont),
      readFile(FULL_TIME_TEMPLATE_CONFIG.assets.fallbackFont)
    ]).then(([displayBuffer, fallbackBuffer]) => ({
      display: createFont(displayBuffer).getVariation({ wght: FULL_TIME_TEMPLATE_CONFIG.fonts.weight }),
      fallback: createFont(fallbackBuffer).getVariation({ wght: FULL_TIME_TEMPLATE_CONFIG.fonts.weight }),
      regular: createFont(fallbackBuffer).getVariation({ wght: FULL_TIME_TEMPLATE_CONFIG.fonts.fallbackWeight })
    }));
  }
  return fontsPromise;
}

function assertSafeText(value: string, label: string): void {
  if (!value.trim() || [...value].length > 1000) throw new Error(`Graphic ${label} is empty or too long.`);
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if ((codePoint >= 0xd800 && codePoint <= 0xdfff)
      || (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d)
      || (codePoint >= 0xfffe && codePoint <= 0xffff)) {
      throw new Error(`Graphic ${label} contains text that cannot be represented safely.`);
    }
  }
}

export function validateFullTimeMatch(match: Match, clubName: string): void {
  if (!match || typeof match !== "object" || typeof match.id !== "string" || !match.id.trim()) {
    throw new Error("Graphic match ID is missing.");
  }
  if (!Number.isSafeInteger(match.clubScore) || match.clubScore < 0
    || !Number.isSafeInteger(match.opponentScore) || match.opponentScore < 0) {
    throw new Error("Graphic scores must be non-negative safe integers.");
  }
  if (match.result !== "win" && match.result !== "draw" && match.result !== "loss") {
    throw new Error("Graphic match result is invalid.");
  }
  const expectedResult = match.clubScore > match.opponentScore ? "win"
    : match.clubScore < match.opponentScore ? "loss" : "draw";
  if (match.result !== expectedResult) throw new Error("Graphic match result does not match the verified scores.");
  if (!["league", "playoff", "friendly"].includes(match.competitionType)) {
    throw new Error("Graphic competition type is invalid.");
  }
  if (typeof match.opponentName !== "string") throw new Error("Graphic opponent name is missing.");
  assertSafeText(match.opponentName, "opponent name");
  assertSafeText(clubName, "club name");
}

export function competitionLabel(competitionType: Match["competitionType"]): string {
  if (competitionType === "playoff") return "PLAYOFF MATCH";
  if (competitionType === "friendly") return "FRIENDLY MATCH";
  if (competitionType === "league") return "LEAGUE MATCH";
  throw new Error("Graphic competition type is invalid.");
}

function fontSupportsText(font: Font, text: string): boolean {
  return [...text].every(character => font.hasGlyphForCodePoint(character.codePointAt(0)!));
}

export function selectFont(text: string, preferred: Font, fallback: Font): Font {
  if (fontSupportsText(preferred, text)) return preferred;
  if (fontSupportsText(fallback, text)) return fallback;
  const missing = [...text].find(character =>
    !preferred.hasGlyphForCodePoint(character.codePointAt(0)!)
    && !fallback.hasGlyphForCodePoint(character.codePointAt(0)!));
  const codePoint = missing?.codePointAt(0);
  throw new Error(`No bundled graphic font supports U+${codePoint?.toString(16).toUpperCase() ?? "UNKNOWN"}.`);
}

export function textWidth(text: string, fontSize: number, font: Font, letterSpacing = 0): number {
  const run = font.layout(text);
  return run.advanceWidth * fontSize / font.unitsPerEm + Math.max(0, run.glyphs.length - 1) * letterSpacing;
}

function wrapName(text: string, maxWidth: number, fontSize: number, font: Font): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.trim().split(/\s+/u)) {
    if (textWidth(word, fontSize, font) > maxWidth) {
      if (line) {
        lines.push(line);
        line = "";
      }
      let segment = "";
      for (const character of word) {
        const candidate = segment + character;
        if (segment && textWidth(candidate, fontSize, font) > maxWidth) {
          lines.push(segment);
          segment = character;
        } else {
          segment = candidate;
        }
      }
      line = segment;
      continue;
    }
    const candidate = line ? `${line} ${word}` : word;
    if (line && textWidth(candidate, fontSize, font) > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function fitName(text: string, settings: {
  maxWidth: number;
  fontSize: number;
  minFontSize: number;
  maxLines: number;
}, displayFont: Font, fallbackFont: Font): { lines: string[]; fontSize: number; font: Font } {
  const upper = text.toLocaleUpperCase();
  const font = selectFont(upper, displayFont, fallbackFont);
  for (let fontSize = settings.fontSize; fontSize >= settings.minFontSize; fontSize -= 2) {
    const lines = wrapName(upper, settings.maxWidth, fontSize, font);
    if (lines.length <= settings.maxLines && lines.every(line => textWidth(line, fontSize, font) <= settings.maxWidth)) {
      return { lines, fontSize, font };
    }
  }
  throw new Error("Graphic club name cannot fit within the two-line layout.");
}

function fitScoreFontSize(clubScore: number, opponentScore: number, font: Font): number {
  const { maxWidth, fontSize, minFontSize } = FULL_TIME_TEMPLATE_CONFIG.layout.score;
  for (let size = fontSize; size >= minFontSize; size -= 2) {
    if ([clubScore, opponentScore].every(score => textWidth(String(score), size, font) <= maxWidth)) return size;
  }
  throw new Error("Graphic score cannot fit within the score layout.");
}

export function svgTextPath(input: {
  text: string;
  centerX: number;
  baselineY: number;
  fontSize: number;
  font: Font;
  fill: string;
  stroke: string;
  strokeWidth: number;
  letterSpacing?: number;
  italic?: boolean;
}): string {
  const { text, centerX, baselineY, fontSize, font, fill, stroke, strokeWidth } = input;
  const letterSpacing = input.letterSpacing ?? 0;
  const scale = fontSize / font.unitsPerEm;
  const run = font.layout(text);
  const totalWidth = run.advanceWidth * scale + Math.max(0, run.glyphs.length - 1) * letterSpacing;
  let cursorX = centerX - totalWidth / 2;
  const shear = input.italic ? scale * 0.18 : 0;
  const paths = run.glyphs.map((glyph, index) => {
    const position = run.positions[index]!;
    const x = cursorX + position.xOffset * scale;
    const y = baselineY - position.yOffset * scale;
    cursorX += position.xAdvance * scale + letterSpacing;
    if (!glyph.path.commands.length) return "";
    const transform = `matrix(${scale} 0 ${shear} ${-scale} ${x} ${y})`;
    return `<path d="${glyph.path.toSVG()}" transform="${transform}" />`;
  }).join("");
  return `<g fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth / scale}" stroke-linejoin="round" paint-order="stroke fill">${paths}</g>`;
}

export interface InkBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface FullTimeContentLayout {
  scoreFontSize: number;
  scoreBaseline: number;
  leftName: { lines: string[]; fontSize: number; font: Font; baselines: number[] };
  rightName: { lines: string[]; fontSize: number; font: Font; baselines: number[] };
  separatorBaseline: number;
  boxes: {
    clubScore: InkBox;
    separator: InkBox;
    opponentScore: InkBox;
    clubNameLines: InkBox[];
    opponentNameLines: InkBox[];
  };
  group: InkBox;
  available: { top: number; bottom: number };
}

// Rendered ink bounds from glyph outlines, including the stroke, for a text run centered on centerX.
export function inkBounds(text: string, centerX: number, baselineY: number, fontSize: number, font: Font,
  strokeWidth: number, letterSpacing = 0): InkBox {
  const scale = fontSize / font.unitsPerEm;
  const run = font.layout(text);
  const totalWidth = run.advanceWidth * scale + Math.max(0, run.glyphs.length - 1) * letterSpacing;
  let cursorX = centerX - totalWidth / 2;
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  run.glyphs.forEach((glyph, index) => {
    const position = run.positions[index]!;
    const x = cursorX + position.xOffset * scale;
    const y = baselineY - position.yOffset * scale;
    cursorX += position.xAdvance * scale + letterSpacing;
    if (!glyph.path.commands.length) return;
    const box = glyph.path.bbox;
    left = Math.min(left, x + box.minX * scale);
    right = Math.max(right, x + box.maxX * scale);
    top = Math.min(top, y - box.maxY * scale);
    bottom = Math.max(bottom, y - box.minY * scale);
  });
  const half = strokeWidth / 2;
  return { left: left - half, right: right + half, top: top - half, bottom: bottom + half };
}

export function computeFullTimeContentLayout(match: Match, clubName: string, fonts: LoadedFonts): FullTimeContentLayout {
  const { width, height } = FULL_TIME_TEMPLATE_CONFIG.canvas;
  const { layout, textStrokeWidths } = FULL_TIME_TEMPLATE_CONFIG;
  const display = fonts.display;
  const score = layout.score;
  const scoreFontSize = fitScoreFontSize(match.clubScore, match.opponentScore, display);
  const leftName = fitName(clubName, layout.clubName, display, fonts.fallback);
  const rightName = fitName(match.opponentName, layout.clubName, display, fonts.fallback);
  const leftX = width * score.leftCenterX;
  const rightX = width * score.rightCenterX;
  const centerX = width * layout.separator.centerX;

  const measure = (scoreBaseline: number) => {
    const nameBaselines = (lines: string[]) =>
      lines.map((_, index) => scoreBaseline + layout.clubName.baselineGap + index * layout.clubName.lineHeight);
    const leftBaselines = nameBaselines(leftName.lines);
    const rightBaselines = nameBaselines(rightName.lines);
    const clubScore = inkBounds(String(match.clubScore), leftX, scoreBaseline, scoreFontSize, display, textStrokeWidths.score);
    const opponentScore = inkBounds(String(match.opponentScore), rightX, scoreBaseline, scoreFontSize, display, textStrokeWidths.score);
    const scoreTop = Math.min(clubScore.top, opponentScore.top);
    const scoreBottom = Math.max(clubScore.bottom, opponentScore.bottom);
    // The separator is centered on the visible score digits, not on the text baseline.
    const scoreMid = (scoreTop + scoreBottom) / 2;
    const dashAtZero = inkBounds("–", centerX, 0, score.separatorFontSize, display, 0);
    const separatorBaseline = scoreMid - (dashAtZero.top + dashAtZero.bottom) / 2;
    const separator = inkBounds("–", centerX, separatorBaseline, score.separatorFontSize, display, 0);
    const clubNameLines = leftName.lines.map((line, index) =>
      inkBounds(line, leftX, leftBaselines[index]!, leftName.fontSize, leftName.font, textStrokeWidths.clubName));
    const opponentNameLines = rightName.lines.map((line, index) =>
      inkBounds(line, rightX, rightBaselines[index]!, rightName.fontSize, rightName.font, textStrokeWidths.clubName));
    const all = [clubScore, opponentScore, separator, ...clubNameLines, ...opponentNameLines];
    const group: InkBox = {
      left: Math.min(...all.map(box => box.left)),
      right: Math.max(...all.map(box => box.right)),
      top: Math.min(clubScore.top, opponentScore.top),
      bottom: Math.max(...clubNameLines.map(box => box.bottom), ...opponentNameLines.map(box => box.bottom))
    };
    return {
      group, separatorBaseline, leftBaselines, rightBaselines,
      boxes: { clubScore, separator, opponentScore, clubNameLines, opponentNameLines }
    };
  };

  const available = {
    top: height * layout.upperDivider.y + layout.upperDivider.width / 2,
    bottom: height * layout.lowerDivider.y - layout.lowerDivider.width / 2
  };
  const reference = measure(0);
  const groupHeight = reference.group.bottom - reference.group.top;
  if (groupHeight > available.bottom - available.top) {
    throw new Error("Graphic content does not fit between the dividers.");
  }
  const scoreBaseline = available.top + (available.bottom - available.top - groupHeight) / 2 - reference.group.top;
  const placed = measure(scoreBaseline);
  return {
    scoreFontSize,
    scoreBaseline,
    leftName: { ...leftName, baselines: placed.leftBaselines },
    rightName: { ...rightName, baselines: placed.rightBaselines },
    separatorBaseline: placed.separatorBaseline,
    boxes: placed.boxes,
    group: placed.group,
    available
  };
}

export async function layoutFullTimeContent(match: Match, clubName: string): Promise<FullTimeContentLayout> {
  validateFullTimeMatch(match, clubName);
  return computeFullTimeContentLayout(match, clubName, await loadFonts());
}

function createOverlaySvg(match: Match, clubName: string, fonts: LoadedFonts): string {
  const { width, height } = FULL_TIME_TEMPLATE_CONFIG.canvas;
  const { layout, colors, textStrokeWidths } = FULL_TIME_TEMPLATE_CONFIG;
  const display = fonts.display;
  const placed = computeFullTimeContentLayout(match, clubName, fonts);
  const { leftName, rightName, scoreFontSize: scoreSize, scoreBaseline: baseline } = placed;
  const competition = competitionLabel(match.competitionType);
  const score = layout.score;
  const textPath = (text: string, centerX: number, baselineY: number, fontSize: number, font: Font, fill: string, strokeWidth: number, letterSpacing = 0, italic = false) =>
    svgTextPath({ text, centerX, baselineY, fontSize, font, fill, stroke: colors.shadow, strokeWidth, letterSpacing, italic });
  const line = (divider: { y: number; x1: number; x2: number; width: number }) =>
    `<line x1="${Math.round(width * divider.x1)}" y1="${Math.round(height * divider.y)}" x2="${Math.round(width * divider.x2)}" y2="${Math.round(height * divider.y)}" stroke="${colors.gold}" stroke-width="${divider.width}" />`;
  const renderNameLines = (name: typeof leftName, centerX: number) => name.lines.map((value, index) =>
    textPath(value, centerX, name.baselines[index]!,
      name.fontSize, name.font, colors.cream, textStrokeWidths.clubName)).join("");
  const content = [
    textPath("FULL TIME", Math.round(width * layout.headline.centerX), Math.round(height * layout.headline.centerY),
      layout.headline.fontSize, display, colors.cream, textStrokeWidths.headline, layout.headline.letterSpacing, true),
    line(layout.upperDivider),
    textPath(String(match.clubScore), Math.round(width * score.leftCenterX), baseline, scoreSize, display, colors.cream, textStrokeWidths.score),
    textPath("–", Math.round(width * layout.separator.centerX), placed.separatorBaseline,
      score.separatorFontSize, display, colors.gold, 0),
    textPath(String(match.opponentScore), Math.round(width * score.rightCenterX), baseline, scoreSize, display, colors.cream, textStrokeWidths.score),
    renderNameLines(leftName, Math.round(width * layout.clubName.leftCenterX)),
    renderNameLines(rightName, Math.round(width * layout.clubName.rightCenterX)),
    line(layout.lowerDivider),
    textPath(competition, Math.round(width * layout.competition.centerX), Math.round(height * layout.competition.baselineY),
      layout.competition.fontSize, fonts.regular, colors.cream, textStrokeWidths.competition, layout.competition.letterSpacing)
  ].join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>`;
}

export async function renderFullTimeGraphic(
  match: Match,
  options: FullTimeGraphicRenderOptions
): Promise<Buffer> {
  validateFullTimeMatch(match, options.clubName);
  const assets: GraphicAssetPaths = {
    background: options.assets?.background ?? (match.result === "loss"
      ? FULL_TIME_TEMPLATE_CONFIG.assets.background
      : FULL_TIME_TEMPLATE_CONFIG.assets.matchResultGoodBackground),
    crest: options.assets?.crest ?? FULL_TIME_TEMPLATE_CONFIG.assets.crest
  };
  const fonts = await loadFonts();
  const { width, height } = FULL_TIME_TEMPLATE_CONFIG.canvas;
  const crestWidth = Math.round(width * FULL_TIME_TEMPLATE_CONFIG.layout.crest.width);
  const crest = await sharp(assets.crest)
    .resize({ width: crestWidth, height: crestWidth, fit: "contain" })
    .png()
    .toBuffer();
  const crestLeft = Math.round(width * FULL_TIME_TEMPLATE_CONFIG.layout.crest.centerX - crestWidth / 2);
  const crestTop = Math.round(height * FULL_TIME_TEMPLATE_CONFIG.layout.crest.centerY - crestWidth / 2);
  const overlay = Buffer.from(createOverlaySvg(match, options.clubName, fonts));
  const background = await readFile(assets.background);
  return sharp(background)
    .resize(width, height, { fit: "cover", position: "centre" })
    .composite([{ input: crest, left: crestLeft, top: crestTop }, { input: overlay }])
    .png()
    .toBuffer();
}

export const fullTimeTemplate: GraphicTemplate = {
  id: "full-time",
  eventTypes: ["MATCH_WIN", "MATCH_DRAW", "MATCH_LOSS"],
  render: renderFullTimeGraphic
};
