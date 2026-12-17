import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

describe("environment configuration", () => {
  it("accepts the new Supabase secret key variable", () => {
    const env = loadEnv({ SUPABASE_SECRET_KEY: "sb_secret_test" });
    expect(env.SUPABASE_SECRET_KEY).toBe("sb_secret_test");
  });

  it("keeps graphics disabled by default while validating the graphics flags", () => {
    const defaults = loadEnv({});
    expect(defaults.GRAPHICS_ENABLED).toBe(false);
    expect(defaults.MATCH_RESULT_GRAPHICS_ENABLED).toBe(true);
    expect(defaults.SESSION_RECAP_GRAPHICS_ENABLED).toBe(false);
    expect(defaults.GRAPHICS_FALLBACK_TO_TEXT).toBe(true);

    const enabled = loadEnv({
      GRAPHICS_ENABLED: "true",
      MATCH_RESULT_GRAPHICS_ENABLED: "false",
      SESSION_RECAP_GRAPHICS_ENABLED: "true",
      GRAPHICS_FALLBACK_TO_TEXT: "false"
    });
    expect(enabled).toMatchObject({
      GRAPHICS_ENABLED: true,
      MATCH_RESULT_GRAPHICS_ENABLED: false,
      SESSION_RECAP_GRAPHICS_ENABLED: true,
      GRAPHICS_FALLBACK_TO_TEXT: false
    });

  });

  it("validates the bounded division verification window", () => {
    expect(loadEnv({}).DIVISION_TRANSITION_VERIFICATION_MINUTES).toBe(30);
    expect(loadEnv({ DIVISION_TRANSITION_VERIFICATION_MINUTES: "45" }).DIVISION_TRANSITION_VERIFICATION_MINUTES).toBe(45);
    for (const value of ["0", "-1", "1.5", "1441", "invalid"]) {
      expect(() => loadEnv({ DIVISION_TRANSITION_VERIFICATION_MINUTES: value })).toThrow();
    }
  });

  it("defaults timestamp semantics and legacy provenance to unverified and validates opt-ins", () => {
    expect(loadEnv({})).toMatchObject({ EA_MATCH_TIMESTAMP_SEMANTICS: "unverified", LEGACY_MATCH_SOURCE: "unknown", WEEKLY_MIN_RATED_APPEARANCES: 5 });
    expect(loadEnv({ EA_MATCH_TIMESTAMP_SEMANTICS: "completion", LEGACY_MATCH_SOURCE: "ea" }))
      .toMatchObject({ EA_MATCH_TIMESTAMP_SEMANTICS: "completion", LEGACY_MATCH_SOURCE: "ea" });
    expect(() => loadEnv({ EA_MATCH_TIMESTAMP_SEMANTICS: "start" })).toThrow();
    expect(() => loadEnv({ LEGACY_MATCH_SOURCE: "json" })).toThrow();
  });
});
