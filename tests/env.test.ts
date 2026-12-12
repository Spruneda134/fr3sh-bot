import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

describe("environment configuration", () => {
  it("accepts the new Supabase secret key variable", () => {
    const env = loadEnv({ SUPABASE_SECRET_KEY: "sb_secret_test" });
    expect(env.SUPABASE_SECRET_KEY).toBe("sb_secret_test");
  });
});
