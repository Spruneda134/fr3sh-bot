import { describe, expect, it } from "vitest";
import { determineMode, getPollingInterval, isPeakTime } from "../src/scheduler/adaptive-scheduler.js";

const base = {
  timezone: "America/Chicago",
  inactiveMinutes: 30,
  peakMinutes: 15,
  activeMinutes: 5,
  peakStart: "19:00",
  peakEnd: "01:00",
  activeTimeoutMinutes: 60
};

describe("adaptive scheduler", () => {
  it("uses inactive mode at 3 PM Central", () => {
    expect(determineMode(new Date("2026-12-12T21:00:00Z"), base)).toBe("INACTIVE");
  });
  it("starts peak mode at 7 PM Central", () => {
    expect(isPeakTime(new Date("2026-12-13T01:00:00Z"), "America/Chicago")).toBe(true);
  });
  it("ends peak mode at 1 AM Central", () => {
    expect(isPeakTime(new Date("2026-12-13T07:00:00Z"), "America/Chicago")).toBe(false);
  });
  it("active mode overrides peak and clock intervals", () => {
    const config = { ...base, lastNewMatchAt: "2026-12-13T01:30:00Z" };
    expect(determineMode(new Date("2026-12-13T01:45:00Z"), config)).toBe("ACTIVE");
    expect(getPollingInterval(new Date("2026-12-13T01:45:00Z"), config)).toBe(5);
  });
  it("expires active mode after 60 minutes", () => {
    const config = { ...base, lastNewMatchAt: "2026-12-13T01:00:00Z" };
    expect(determineMode(new Date("2026-12-13T02:00:00Z"), config)).toBe("PEAK");
  });
});
