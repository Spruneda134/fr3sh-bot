import { describe, expect, it } from "vitest";
import {
  intervalsOverlapHalfOpen,
  latestWeeklyReportWindow,
  weeklyReportWindowForNow,
  weeklyReportWindowForWeek
} from "../src/services/weekly-calendar.js";
import { formatRecapDateRange } from "../src/services/recap-dates.js";

describe("weekly reporting calendar", () => {
  it("uses the local Monday-noon schedule and only the immediately previous week", () => {
    expect(weeklyReportWindowForNow(new Date("2026-12-21T17:59:00Z"), "America/Chicago", "12:00")).toBeUndefined();
    const due = weeklyReportWindowForNow(new Date("2026-12-21T18:00:00Z"), "America/Chicago", "12:00");
    expect(due).toMatchObject({
      weekKey: "2026-12-14",
      startAt: "2026-12-14T06:00:00.000Z",
      endAt: "2026-12-21T06:00:00.000Z",
      scheduledAt: "2026-12-21T18:00:00.000Z",
      displayEndAt: "2026-12-21T05:59:59.999Z"
    });
    expect(weeklyReportWindowForNow(new Date("2026-12-22T18:00:00Z"), "America/Chicago", "12:00")).toBeUndefined();
    expect(latestWeeklyReportWindow(new Date("2026-12-22T18:00:00Z"), "America/Chicago", "12:00").weekKey)
      .toBe("2026-12-14");
  });

  it("uses local calendar weeks across daylight-saving changes and year boundaries", () => {
    const spring = weeklyReportWindowForWeek("2026-03-02", "America/Chicago");
    expect(Date.parse(spring.endAt) - Date.parse(spring.startAt)).toBe(167 * 60 * 60 * 1000);
    const fall = weeklyReportWindowForWeek("2026-10-26", "America/Chicago");
    expect(Date.parse(fall.endAt) - Date.parse(fall.startAt)).toBe(169 * 60 * 60 * 1000);
    expect(weeklyReportWindowForWeek("2026-12-28", "America/Chicago").endAt)
      .toBe("2027-01-04T06:00:00.000Z");
  });

  it("formats actual match dates across midnight, month and year boundaries", () => {
    expect(formatRecapDateRange("2026-12-17T01:00:00Z", "2026-12-17T07:00:00Z", "America/Chicago"))
      .toBe("December 16–17, 2026");
    expect(formatRecapDateRange("2026-12-31T18:00:00Z", "2027-01-01T18:00:00Z", "America/Chicago"))
      .toBe("December 31, 2026–January 1, 2027");
    expect(formatRecapDateRange("2026-11-30T18:00:00Z", "2026-12-01T18:00:00Z", "America/Chicago"))
      .toBe("November 30–December 1, 2026");
  });

  it("treats match and gap intervals as half-open at both boundaries", () => {
    expect(intervalsOverlapHalfOpen("2026-12-07T06:00:00Z", "2026-12-14T06:00:00Z",
      "2026-12-14T06:00:00Z", "2026-12-15T06:00:00Z")).toBe(false);
    expect(intervalsOverlapHalfOpen("2026-12-07T06:00:00Z", "2026-12-14T06:00:00Z",
      "2026-12-13T23:00:00Z", "2026-12-14T06:00:00Z")).toBe(true);
    expect(() => intervalsOverlapHalfOpen("invalid", "2026-12-14T06:00:00Z",
      "2026-12-13T23:00:00Z", "2026-12-14T06:00:00Z")).toThrow(/invalid/);
  });
});
