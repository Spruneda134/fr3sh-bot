export interface WeeklyReportWindow {
  weekKey: string;
  startAt: string;
  endAt: string;
  scheduledAt: string;
  displayEndAt: string;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6
};

function localParts(date: Date, timezone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short"
  }).formatToParts(date);
  const value = (type: string) => parts.find(part => part.type === type)?.value;
  const year = Number(value("year"));
  const month = Number(value("month"));
  const day = Number(value("day"));
  const hour = Number(value("hour"));
  const minute = Number(value("minute"));
  const weekday = value("weekday");
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)
    || !Number.isInteger(hour) || !Number.isInteger(minute) || !weekday || !(weekday in WEEKDAY_INDEX)) {
    throw new Error("Could not resolve the local calendar date.");
  }
  return { year, month, day, hour, minute, weekday };
}

function localDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function localDateAtUtcMidnight(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day);
}

/** Converts a local calendar date/time to UTC without assuming a fixed timezone offset. */
function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = target;
  for (let attempt = 0; attempt < 5; attempt++) {
    const actual = localParts(new Date(candidate), timezone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute);
    const adjustment = target - actualAsUtc;
    if (adjustment === 0) return new Date(candidate);
    candidate += adjustment;
  }
  throw new Error("Could not resolve the weekly reporting time in the configured timezone.");
}

function parseTime(value: string): { hour: number; minute: number } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error("Weekly reporting time must use HH:MM in local time.");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function windowForCurrentLocalWeek(
  local: LocalParts,
  timezone: string,
  hour: number,
  minute: number
): WeeklyReportWindow {
  const today = localDateAtUtcMidnight(local.year, local.month, local.day);
  const daysSinceMonday = (WEEKDAY_INDEX[local.weekday]! + 6) % 7;
  const monday = new Date(today - daysSinceMonday * 86_400_000);
  const reportStart = new Date(monday.getTime() - 7 * 86_400_000);
  const start = zonedDateTimeToUtc(reportStart.getUTCFullYear(), reportStart.getUTCMonth() + 1,
    reportStart.getUTCDate(), 0, 0, timezone);
  const end = zonedDateTimeToUtc(monday.getUTCFullYear(), monday.getUTCMonth() + 1,
    monday.getUTCDate(), 0, 0, timezone);
  const scheduled = zonedDateTimeToUtc(monday.getUTCFullYear(), monday.getUTCMonth() + 1,
    monday.getUTCDate(), hour, minute, timezone);
  return {
    weekKey: localDateKey(reportStart.getUTCFullYear(), reportStart.getUTCMonth() + 1, reportStart.getUTCDate()),
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    scheduledAt: scheduled.toISOString(),
    displayEndAt: new Date(end.getTime() - 1).toISOString()
  };
}

/** Returns the last completed Monday-to-Monday interval only during its Monday publication window. */
export function weeklyReportWindowForNow(
  now: Date,
  timezone: string,
  postTime: string
): WeeklyReportWindow | undefined {
  if (!Number.isFinite(now.getTime())) throw new Error("Weekly reporting clock is invalid.");
  const { hour, minute } = parseTime(postTime);
  const local = localParts(now, timezone);
  if (local.weekday !== "Mon" || local.hour * 60 + local.minute < hour * 60 + minute) return undefined;
  return windowForCurrentLocalWeek(local, timezone, hour, minute);
}

/** Returns the reporting interval ending on the Monday of the current local week. */
export function latestWeeklyReportWindow(now: Date, timezone: string, postTime: string): WeeklyReportWindow {
  if (!Number.isFinite(now.getTime())) throw new Error("Weekly reporting clock is invalid.");
  const { hour, minute } = parseTime(postTime);
  return windowForCurrentLocalWeek(localParts(now, timezone), timezone, hour, minute);
}

export function weeklyReportWindowForWeek(weekKey: string, timezone: string): WeeklyReportWindow {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(weekKey);
  if (!match) throw new Error("Weekly reporting week key must be YYYY-MM-DD.");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day
    || date.getUTCDay() !== 1) {
    throw new Error("Weekly reporting week key must be a Monday calendar date.");
  }
  const next = new Date(date.getTime() + 7 * 86_400_000);
  const startAt = zonedDateTimeToUtc(year, month, day, 0, 0, timezone).toISOString();
  const endAt = zonedDateTimeToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1,
    next.getUTCDate(), 0, 0, timezone).toISOString();
  return {
    weekKey,
    startAt,
    endAt,
    scheduledAt: zonedDateTimeToUtc(year, month, day, 12, 0, timezone).toISOString(),
    displayEndAt: new Date(Date.parse(endAt) - 1).toISOString()
  };
}

export function intervalsOverlapHalfOpen(
  firstStart: string,
  firstEnd: string,
  secondStart: string,
  secondEnd: string
): boolean {
  const values = [firstStart, firstEnd, secondStart, secondEnd].map(Date.parse);
  if (values.some(value => !Number.isFinite(value)) || values[0]! >= values[1]! || values[2]! >= values[3]!) {
    throw new Error("Coverage interval is invalid.");
  }
  return values[0]! < values[3]! && values[2]! < values[1]!;
}
