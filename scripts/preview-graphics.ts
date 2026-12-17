import {
  graphicPreviewFixtures,
  writeDivisionPreviews,
  writeGraphicsPreviews,
  writeSessionPreviews,
  writeWeeklyPreviews
} from "../src/diagnostics/preview-graphics.js";
import { EaProvider } from "../src/providers/ea.provider.js";
import { JsonProvider } from "../src/providers/json.provider.js";
import { MockProvider } from "../src/providers/mock.provider.js";

async function main(): Promise<void> {
  if (process.argv.includes("--sessions")) {
    const paths = await writeSessionPreviews();
    console.log(`Generated ${paths.length} session recap fixture graphics preview(s):`);
    for (const outputPath of paths) console.log(outputPath);
    return;
  }
  if (process.argv.includes("--divisions")) {
    const paths = await writeDivisionPreviews();
    console.log(`Generated ${paths.length} division graphics preview(s):`);
    for (const outputPath of paths) console.log(outputPath);
    return;
  }
  if (process.argv.includes("--weekly")) {
    const paths = await writeWeeklyPreviews();
    console.log(`Generated ${paths.length} weekly recap fixture graphic preview(s):`);
    for (const outputPath of paths) console.log(outputPath);
    return;
  }
  const live = process.argv.includes("--live");
  let clubName = "Fr3sh FC";
  let postFriendlyMatches = false;
  let matches = graphicPreviewFixtures(clubName);

  if (live) {
    await import("dotenv/config");
    const { loadEnv } = await import("../src/config/env.js");
    const env = loadEnv();
    clubName = env.CLUB_NAME;
    postFriendlyMatches = env.POST_FRIENDLY_MATCHES;
    let provider;
    if (env.FC_DATA_PROVIDER === "ea") {
      if (!env.CLUB_ID || !env.CLUB_PLATFORM) {
        throw new Error("Live graphics preview requires CLUB_ID and CLUB_PLATFORM.");
      }
      provider = new EaProvider({
        baseUrl: env.FC_API_BASE_URL,
        clubId: env.CLUB_ID,
        platform: env.CLUB_PLATFORM,
        clubName
      });
    } else if (env.FC_DATA_PROVIDER === "json") {
      provider = new JsonProvider(env.FC_IMPORT_PATH || "fixtures/matches.json");
    } else {
      provider = new MockProvider();
    }
    matches = await provider.getRecentMatches();
  }

  const paths = await writeGraphicsPreviews({ matches, clubName, postFriendlyMatches, live });
  if (paths.length === 0) {
    console.log("No completed eligible matches were available for graphics preview.");
    return;
  }
  console.log(`Generated ${paths.length} ${live ? "live" : "fixture"} graphics preview(s):`);
  for (const outputPath of paths) console.log(outputPath);
}

main().catch(error => {
  console.error("Graphics preview failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
