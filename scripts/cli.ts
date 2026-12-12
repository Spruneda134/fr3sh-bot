import pino from "pino";
import { loadEnv } from "../src/config/env.js";
import { MockProvider } from "../src/providers/mock.provider.js";
import { JsonProvider } from "../src/providers/json.provider.js";
import { EaProvider } from "../src/providers/ea.provider.js";
import { createIsolatedRepository, createProductionRepository } from "../src/database/factory.js";
import { applyBaseline, planBaseline, renderBaselinePlan } from "../src/jobs/init-baseline.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { TemplateGenerator } from "../src/generation/template.generator.js";
import { runApiChecks } from "../src/diagnostics/api-check.js";
import { collectInspectReport, renderInspectReport } from "../src/diagnostics/inspect-club.js";
import { buildTweetPreview, renderTweetPreview } from "../src/diagnostics/preview-tweets.js";
import { AiGenerator } from "../src/generation/ai.generator.js";
import type { DetectedEvent } from "../src/types/index.js";

const command = process.argv[2] ?? "once";

async function createProvider(env: ReturnType<typeof loadEnv>) {
  if (env.FC_DATA_PROVIDER === "json") return new JsonProvider(env.FC_IMPORT_PATH || "fixtures/matches.json");
  if (env.FC_DATA_PROVIDER === "ea") return new EaProvider({ baseUrl: env.FC_API_BASE_URL, clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME });
  return new MockProvider();
}

async function main() {
  const env = loadEnv();
  const logger = pino({ level: env.LOG_LEVEL });
  const provider = await createProvider(env);

  if (command === "init-baseline") {
    const confirmed = process.argv.includes("--confirm");
    const plan = await planBaseline(provider, provider instanceof EaProvider ? { verifyClub: () => provider.verifyClub() } : {});
    console.log(renderBaselinePlan(plan, confirmed));
    if (!confirmed) return;
    const result = await applyBaseline(createProductionRepository(env), plan);
    console.log(result.already
      ? `Baseline already exists (established ${result.baselineEstablishedAt}); nothing was changed.`
      : `Baseline stored: ${result.matchesStored} matches at ${result.baselineEstablishedAt}. No tweets were generated.`);
    return;
  }
  if (command === "status") {
    const repository = createProductionRepository(env);
    console.log(JSON.stringify({ state: await repository.getState(), ...(await repository.getStatus()) }, null, 2));
    return;
  }
  // Every remaining command runs on isolated in-memory storage and never touches Supabase.
  const repository = createIsolatedRepository();

  if (command === "preview-tweets") {
    const useAi = process.argv.includes("--ai");
    if (useAi && !env.OPENAI_API_KEY) {
      console.error("--ai requires OPENAI_API_KEY to be set.");
      process.exitCode = 1;
      return;
    }
    const matches = await provider.getRecentMatches();
    let currentDivision: number | undefined;
    if (useAi && provider instanceof EaProvider) {
      currentDivision = await provider.getCurrentDivision(env.CLUB_NAME).catch(() => undefined);
    }
    const aiGenerator = useAi ? new AiGenerator(env.OPENAI_API_KEY, env.OPENAI_MODEL, true) : undefined;
    console.log(renderTweetPreview(await buildTweetPreview(matches, { clubName: env.CLUB_NAME, aiGenerator, currentDivision })));
    return;
  }
  if (command === "inspect-club") {
    if (!(provider instanceof EaProvider)) {
      console.error("inspect-club requires FC_DATA_PROVIDER=ea with CLUB_ID and CLUB_PLATFORM set.");
      process.exitCode = 1;
      return;
    }
    const report = await collectInspectReport(provider, { clubId: env.CLUB_ID, platform: env.CLUB_PLATFORM, clubName: env.CLUB_NAME });
    console.log(renderInspectReport(report));
    if (!report.verification?.verified || Object.keys(report.errors).length > 0) process.exitCode = 1;
    return;
  }

  if (command === "check-api") {
    const report = await runApiChecks(env, provider);
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "fail") process.exitCode = 1;
    return;
  }
  if (command === "simulate") {
    const event: DetectedEvent = {
      id: "simulate-win",
      type: "MATCH_WIN",
      priority: 3,
      data: { clubName: "Fr3sh FC", opponentName: "Sunday League FC", clubScore: 4, opponentScore: 1 }
    };
    console.log(new TemplateGenerator().generate(event));
    return;
  }
  if (command === "dry-run") {
    logger.info("Dry run: no live Twitter publishing will occur.");
  }
  if (command === "seed") {
    const matches = await provider.getRecentMatches();
    await repository.initializeBaseline({ matches });
    console.log(`Seeded ${repository.matches.size} historical matches into isolated memory without publishing.`);
    return;
  }

  const job = new PollMatchesJob(provider, repository, env, { autoBaseline: true });
  try {
    const result = await job.run();
    console.log(JSON.stringify({ result, mode: job.currentMode, nextIntervalMinutes: job.getInterval(), queue: repository.queue }, null, 2));
  } catch (error) {
    logger.error({ err: error }, "Polling cycle failed");
    process.exitCode = 1;
  }
}

main();
