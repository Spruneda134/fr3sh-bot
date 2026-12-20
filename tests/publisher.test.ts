import { describe, expect, it } from "vitest";
import { TwitterPublisher } from "../src/twitter/publisher.js";
import { TemplateGenerator, validateTweet } from "../src/generation/template.generator.js";

describe("publishing safeguards", () => {
  it("does not publish in dry run mode", async () => {
    const publisher = new TwitterPublisher(null, { clientId: "", clientSecret: "", dryRun: true, botEnabled: false });
    expect(await publisher.publish("Test tweet")).toMatchObject({ ok: false, paused: true });
  });
  it("rejects oversized tweets", () => {
    expect(validateTweet("a".repeat(281))).toBe(false);
    expect(validateTweet("Valid")).toBe(true);
  });
  it("generates template text", () => {
    const text = new TemplateGenerator().generate({ id: "match-win", type: "MATCH_WIN", priority: 3, data: { clubName: "Fr3sh FC", opponentName: "Rival", clubScore: 3, opponentScore: 1 } });
    expect(text).toContain("Fr3sh FC");
  });
});
