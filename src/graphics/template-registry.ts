import { fullTimeTemplate } from "./templates/full-time.js";
import type { GraphicTemplate } from "./types.js";

export const GRAPHIC_TEMPLATES: readonly GraphicTemplate[] = [fullTimeTemplate];

const templatesByEvent = new Map(
  GRAPHIC_TEMPLATES.flatMap(template => template.eventTypes.map(eventType => [eventType, template] as const))
);

export function getGraphicTemplate(eventType: string): GraphicTemplate | undefined {
  return templatesByEvent.get(eventType);
}
