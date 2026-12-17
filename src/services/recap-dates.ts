export function formatRecapDateRange(startAt: string, endAt: string, timezone: string): string {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    throw new Error("Recap date range is invalid.");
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
  if (first.year === last.year && first.month === last.month && first.day === last.day) {
    return `${first.month} ${first.day}, ${first.year}`;
  }
  if (first.year === last.year && first.month === last.month) {
    return `${first.month} ${first.day}–${last.day}, ${first.year}`;
  }
  if (first.year === last.year) {
    return `${first.month} ${first.day}–${last.month} ${last.day}, ${first.year}`;
  }
  return `${first.month} ${first.day}, ${first.year}–${last.month} ${last.day}, ${last.year}`;
}
