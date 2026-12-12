export type PollingMode = "INACTIVE" | "PEAK" | "ACTIVE";

export interface SchedulerConfig {
  timezone: string;
  inactiveMinutes: number;
  peakMinutes: number;
  activeMinutes: number;
  peakStart: string;
  peakEnd: string;
  activeTimeoutMinutes: number;
  lastNewMatchAt?: string;
}

export function isPeakTime(date: Date, timezone: string, start = "19:00", end = "01:00"): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const hour = Number(parts.find(part => part.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find(part => part.type === "minute")?.value ?? 0);
  const value = hour * 60 + minute;
  const [startHour = 19, startMinute = 0] = start.split(":").map(Number);
  const [endHour = 1, endMinute = 0] = end.split(":").map(Number);
  const startValue = startHour * 60 + startMinute;
  const endValue = endHour * 60 + endMinute;
  return startValue <= endValue
    ? value >= startValue && value < endValue
    : value >= startValue || value < endValue;
}

export function determineMode(now: Date, config: SchedulerConfig): PollingMode {
  if (config.lastNewMatchAt) {
    const last = new Date(config.lastNewMatchAt).getTime();
    if (Number.isFinite(last) && now.getTime() - last < config.activeTimeoutMinutes * 60_000) return "ACTIVE";
  }
  return isPeakTime(now, config.timezone, config.peakStart, config.peakEnd) ? "PEAK" : "INACTIVE";
}

export function getPollingInterval(now: Date, config: SchedulerConfig): number {
  const mode = determineMode(now, config);
  if (mode === "ACTIVE") return config.activeMinutes;
  return mode === "PEAK" ? config.peakMinutes : config.inactiveMinutes;
}
