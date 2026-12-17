import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import type { Font } from "fontkit";
import { normalizeDivision } from "../../divisions/divisions.js";
import type { NormalizedDivision } from "../../divisions/divisions.js";
import type { SessionRecapGraphicInput } from "../types.js";
import { loadDivisionBadge } from "./division-movement.js";
import { FULL_TIME_TEMPLATE_CONFIG, loadFonts, svgTextPath, textWidth } from "./full-time.js";

const ASSET_ROOT = new URL("../../assets/graphics/", import.meta.url);
const SESSION_BACKGROUND = fileURLToPath(new URL("backgrounds/session-background.webp", ASSET_ROOT));

export const SESSION_RECAP_TEMPLATE_CONFIG = {
  canvas: { width: 1600, height: 1600 },
  assets: {
    background: SESSION_BACKGROUND,
    crest: FULL_TIME_TEMPLATE_CONFIG.assets.crest
  },
  colors: { cream: "#FFF3D6", gold: "#E8C52C", red: "#D95950", shadow: "#080606" },
  layout: {
    crest: { width: 210, top: 50 },
    headline: { baseline: 370, fontSize: 106, letterSpacing: 8 },
    date: { baseline: 455, fontSize: 42, minFontSize: 28, maxWidth: 1360 },
    dividers: [530, 770, 1020, 1280] as const,
    record: { valueBaseline: 650, labelBaseline: 710, centers: [300, 800, 1300] as const },
    goals: { valueBaseline: 895, labelBaseline: 955, centers: [520, 1080] as const },
    totals: { valueBaseline: 1155, labelBaseline: 1215, centers: [520, 1080] as const },
    footer: { badgeCenterY: 1435, badgeMaxWidth: 320, badgeMaxHeight: 150 }
  },
  stroke: { headline: 6, date: 3, value: 5, label: 3 }
} as const;

export interface SessionFooterPlacement {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SessionFooterBadgeImage {
  buffer: Buffer;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
}

export function computeSessionFooterPlacement(visibleWidth: number, visibleHeight: number): SessionFooterPlacement {
  const { width } = SESSION_RECAP_TEMPLATE_CONFIG.canvas;
  const footer = SESSION_RECAP_TEMPLATE_CONFIG.layout.footer;
  if (!Number.isSafeInteger(visibleWidth) || !Number.isSafeInteger(visibleHeight)
    || visibleWidth <= 0 || visibleHeight <= 0 || visibleWidth > footer.badgeMaxWidth || visibleHeight > footer.badgeMaxHeight) {
    throw new Error("Session recap footer artwork does not fit its reserved area.");
  }
  return {
    left: Math.round((width - visibleWidth) / 2),
    top: Math.round(footer.badgeCenterY - visibleHeight / 2),
    width: visibleWidth,
    height: visibleHeight
  };
}

export async function loadSessionFooterBadge(division: NormalizedDivision): Promise<SessionFooterBadgeImage> {
  const source = await loadDivisionBadge(division);
  const { data, info } = await sharp(source.buffer)
    .resize({
      width: SESSION_RECAP_TEMPLATE_CONFIG.layout.footer.badgeMaxWidth,
      height: SESSION_RECAP_TEMPLATE_CONFIG.layout.footer.badgeMaxHeight,
      fit: "inside"
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { buffer: data, width: info.width, height: info.height, sourceWidth: source.width, sourceHeight: source.height };
}

function assertCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Session recap ${label} must be a non-negative safe integer.`);
}

export function formatSessionDateRange(startAt: string, endAt: string, timezone: string): string {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    throw new Error("Session recap date range is invalid.");
  }
  const parts = (time: number) => {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, month: "long", day: "numeric", year: "numeric"
    }).formatToParts(new Date(time));
    const values = Object.fromEntries(formatted.map(part => [part.type, part.value]));
    return { month: values.month!, day: Number(values.day), year: Number(values.year) };
  };
  const first = parts(start);
  const last = parts(end);
  const month = (value: string) => value.toLocaleUpperCase("en-US");
  if (first.year === last.year && first.month === last.month && first.day === last.day) {
    return `${month(first.month)} ${first.day}, ${first.year}`;
  }
  if (first.year === last.year && first.month === last.month) {
    return `${month(first.month)} ${first.day}–${last.day}, ${first.year}`;
  }
  if (first.year === last.year) {
    return `${month(first.month)} ${first.day}–${month(last.month)} ${last.day}, ${first.year}`;
  }
  return `${month(first.month)} ${first.day}, ${first.year}–${month(last.month)} ${last.day}, ${last.year}`;
}

function fittedSize(text: string, font: Font, initial: number, minimum: number, maxWidth: number): number {
  for (let size = initial; size >= minimum; size -= 2) {
    if (textWidth(text, size, font) <= maxWidth) return size;
  }
  throw new Error("Session recap text cannot fit within the graphic.");
}

function validateInput(input: SessionRecapGraphicInput): void {
  for (const [label, value] of [
    ["wins", input.wins], ["draws", input.draws], ["losses", input.losses], ["goals scored", input.goalsFor],
    ["goals conceded", input.goalsAgainst], ["matches played", input.matches]
  ] as const) assertCount(value, label);
  if (!Number.isSafeInteger(input.goalDifference)) throw new Error("Session recap goal difference must be a safe integer.");
  if (input.matches !== input.wins + input.draws + input.losses) throw new Error("Session recap match counts are inconsistent.");
  if (input.goalDifference !== input.goalsFor - input.goalsAgainst) throw new Error("Session recap goal difference is inconsistent.");
  if (input.endingDivision && !normalizeDivision(input.endingDivision)) throw new Error("Session recap ending division is unsupported.");
}

function overlaySvg(input: SessionRecapGraphicInput, dateLabel: string, fonts: Awaited<ReturnType<typeof loadFonts>>): string {
  const { width, height } = SESSION_RECAP_TEMPLATE_CONFIG.canvas;
  const { layout, colors, stroke } = SESSION_RECAP_TEMPLATE_CONFIG;
  const text = (value: string, centerX: number, baseline: number, size: number, font: Font, fill: string, strokeWidth: number, letterSpacing = 0, italic = false) =>
    svgTextPath({ text: value, centerX, baselineY: baseline, fontSize: size, font, fill, stroke: colors.shadow, strokeWidth, letterSpacing, italic });
  const line = (y: number, x1 = 180, x2 = 1420, opacity = 0.95) =>
    `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${colors.gold}" stroke-width="5" stroke-opacity="${opacity}"/>`;
  const vertical = (x: number, y1: number, y2: number) =>
    `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="${colors.gold}" stroke-width="3" stroke-opacity="0.62"/>`;
  const value = (label: string, centerX: number, baseline: number, size: number, color: string, maxWidth = 460) =>
    text(label, centerX, baseline, fittedSize(label, fonts.display, size, 30, maxWidth), fonts.display, color, stroke.value);
  const caption = (label: string, centerX: number, baseline: number, size = 34) =>
    text(label, centerX, baseline, size, fonts.regular, colors.cream, stroke.label, 2);

  const elements = [
    `<rect width="${width}" height="${height}" fill="#080606" fill-opacity="0.36"/>`,
    `<defs><linearGradient id="shade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#080606" stop-opacity="0.5"/><stop offset="0.5" stop-color="#080606" stop-opacity="0.28"/><stop offset="1" stop-color="#080606" stop-opacity="0.62"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#shade)"/>`,
    text("SESSION RECAP", width / 2, layout.headline.baseline, layout.headline.fontSize, fonts.display, colors.cream, stroke.headline, layout.headline.letterSpacing, true),
    text(dateLabel, width / 2, layout.date.baseline,
      fittedSize(dateLabel, fonts.regular, layout.date.fontSize, layout.date.minFontSize, layout.date.maxWidth),
      fonts.regular, colors.cream, stroke.date),
    ...layout.dividers.map(y => line(y)),
    vertical(550, 570, 730),
    vertical(1050, 570, 730),
    value(String(input.wins), layout.record.centers[0], layout.record.valueBaseline, 92, colors.gold, 400),
    value(String(input.draws), layout.record.centers[1], layout.record.valueBaseline, 92, colors.cream, 400),
    value(String(input.losses), layout.record.centers[2], layout.record.valueBaseline, 92, colors.red, 400),
    caption("WINS", layout.record.centers[0], layout.record.labelBaseline),
    caption("DRAWS", layout.record.centers[1], layout.record.labelBaseline),
    caption("LOSSES", layout.record.centers[2], layout.record.labelBaseline),
    vertical(800, 810, 985),
    value(String(input.goalsFor), layout.goals.centers[0], layout.goals.valueBaseline, 88, colors.cream, 500),
    value(String(input.goalsAgainst), layout.goals.centers[1], layout.goals.valueBaseline, 88, colors.cream, 500),
    caption("GOALS SCORED", layout.goals.centers[0], layout.goals.labelBaseline),
    caption("GOALS CONCEDED", layout.goals.centers[1], layout.goals.labelBaseline),
    vertical(800, 1060, 1245),
    value(String(input.matches), layout.totals.centers[0], layout.totals.valueBaseline, 88, colors.cream, 500),
    value(input.goalDifference > 0 ? `+${input.goalDifference}` : String(input.goalDifference),
      layout.totals.centers[1], layout.totals.valueBaseline, 88, colors.cream, 500),
    caption("MATCHES PLAYED", layout.totals.centers[0], layout.totals.labelBaseline),
    caption("GOAL DIFFERENCE", layout.totals.centers[1], layout.totals.labelBaseline)
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${elements.join("")}</svg>`;
}

export async function renderSessionRecapGraphic(input: SessionRecapGraphicInput): Promise<Buffer> {
  validateInput(input);
  const dateLabel = formatSessionDateRange(input.startAt, input.endAt, input.timezone);
  const fonts = await loadFonts();
  const { width, height } = SESSION_RECAP_TEMPLATE_CONFIG.canvas;
  const division = input.endingDivision ? normalizeDivision(input.endingDivision) : undefined;
  const badge = division ? await loadSessionFooterBadge(division) : undefined;
  const crestWidth = SESSION_RECAP_TEMPLATE_CONFIG.layout.crest.width;
  const crest = await sharp(SESSION_RECAP_TEMPLATE_CONFIG.assets.crest)
    .resize({ width: crestWidth, height: crestWidth, fit: "contain" }).png().toBuffer();
  const crestLeft = Math.round((width - crestWidth) / 2);
  const crestTop = SESSION_RECAP_TEMPLATE_CONFIG.layout.crest.top;
  const badgePlacement = badge ? computeSessionFooterPlacement(badge.width, badge.height) : undefined;
  const background = await readFile(SESSION_RECAP_TEMPLATE_CONFIG.assets.background);
  return sharp(background)
    .resize(width, height, { fit: "cover", position: "centre" })
    .composite([
      { input: Buffer.from(overlaySvg(input, dateLabel, fonts)) },
      ...(badge && badgePlacement ? [{ input: badge.buffer, left: badgePlacement.left, top: badgePlacement.top }] : []),
      { input: crest, left: crestLeft, top: crestTop }
    ])
    .png()
    .toBuffer();
}

export const sessionRecapTemplate = {
  id: "session-recap",
  eventTypes: ["SESSION_RECAP"],
  render: renderSessionRecapGraphic
} as const;
