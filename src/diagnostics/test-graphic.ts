import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { Env } from "../config/env.js";
import { matchResultAltText } from "../graphics/alt-text.js";
import { GraphicsService } from "../graphics/graphics.service.js";
import { weightedTweetLength } from "../generation/tweet-length.js";
import { MediaUploadError, XMediaUploader, validatePngImage } from "../twitter/media.js";
import { hasMediaScope, type OAuthTokenManager } from "../twitter/oauth.js";
import { TwitterPublisher } from "../twitter/publisher.js";
import type { Match } from "../types/index.js";

export interface GraphicTestDependencies {
  tokens?: OAuthTokenManager | null;
  fetcher?: typeof fetch;
  outputDir?: string;
  clock?: () => Date;
}

export interface GraphicTestReport {
  ok: boolean;
  confirmed: boolean;
  caption: string;
  score: string;
  imagePath?: string;
  imageValid: boolean;
  ready: boolean;
  problems: string[];
  lines: string[];
  tweetId?: string;
  /** The post request may have succeeded; the account must be checked and the command not repeated. */
  uncertain?: boolean;
}

/** A clearly fictional fixture; it is never presented as a real recent result. */
export function graphicTestMatch(): Match {
  return {
    id: "graphic-connection-test",
    completedAt: "2026-01-01T00:00:00.000Z",
    opponentName: "Test Opponent",
    clubScore: 3,
    opponentScore: 1,
    result: "win",
    competitionType: "league",
    completed: true,
    playerStats: [],
    raw: {}
  };
}

export function graphicTestCaption(clubName: string, now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  return `${clubName} graphic connection test (${stamp} UTC). Sample data, not a real match result. Please ignore.`;
}

function readinessProblems(env: Env): string[] {
  const problems: string[] = [];
  if (!env.BOT_ENABLED) problems.push("BOT_ENABLED must be true.");
  if (env.DRY_RUN) problems.push("DRY_RUN must be false.");
  if (!env.GRAPHICS_ENABLED) problems.push("GRAPHICS_ENABLED must be true.");
  if (!env.X_CLIENT_ID || !env.X_TOKEN_ENCRYPTION_KEY || !env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    problems.push("X OAuth (X_CLIENT_ID, X_TOKEN_ENCRYPTION_KEY) and Supabase configuration are required.");
  }
  return problems;
}

/**
 * Renders one fixture graphic. Without `confirm` nothing is sent to X. With `confirm` exactly one clearly labelled
 * test post is attempted once: no retries, no worker, no queue, no database writes, no OpenAI requests.
 */
export async function runGraphicTest(
  env: Env,
  options: { confirm: boolean },
  deps: GraphicTestDependencies = {}
): Promise<GraphicTestReport> {
  const clock = deps.clock ?? (() => new Date());
  const match = graphicTestMatch();
  const caption = graphicTestCaption(env.CLUB_NAME, clock());
  const altText = `Graphic connection test using sample data, not a real match result. ${matchResultAltText(match, env.CLUB_NAME)}`;
  const score = `${match.clubScore}-${match.opponentScore}`;
  const problems = readinessProblems(env);
  if (weightedTweetLength(caption) > 280) problems.push("The test caption exceeds 280 weighted characters.");

  const report: GraphicTestReport = {
    ok: false, confirmed: options.confirm, caption, score, imageValid: false, ready: false, problems, lines: []
  };
  const say = (line: string) => report.lines.push(line);

  let image: Buffer;
  try {
    image = (await new GraphicsService({ clubName: env.CLUB_NAME, postFriendlyMatches: false }).renderMatch(match))!.image;
    validatePngImage(image);
    const metadata = await sharp(image).metadata();
    report.imageValid = metadata.format === "png" && metadata.width === 1600 && metadata.height === 1600;
    const directory = deps.outputDir ?? path.resolve("output", "graphics");
    await mkdir(directory, { recursive: true });
    report.imagePath = path.join(directory, "test-graphic.png");
    await writeFile(report.imagePath, image);
  } catch (error) {
    problems.push(`The test graphic could not be rendered: ${error instanceof Error ? error.message : "unknown error"}`);
    say(`Rendering failed: ${problems.at(-1)}`);
    return report;
  }

  let scopeProblem: string | undefined;
  if (deps.tokens) {
    try {
      const scopes = await deps.tokens.getGrantedScopes();
      if (scopes === null) scopeProblem = "No X OAuth tokens are stored. Run npm run bot:auth.";
      else if (scopes.length > 0 && !hasMediaScope(scopes)) scopeProblem = "The stored X authorization lacks the media scope. Run npm run bot:auth.";
    } catch {
      scopeProblem = "Stored X authorization could not be read.";
    }
  }
  if (scopeProblem) problems.push(scopeProblem);
  report.ready = problems.length === 0 && report.imageValid;

  say(`Caption: ${caption}`);
  say(`Sample score: ${env.CLUB_NAME} ${score} ${match.opponentName} (fixture data, not a real result)`);
  say(`Image: ${report.imagePath} (${image.length} bytes, valid PNG: ${report.imageValid ? "yes" : "no"})`);
  say(`Alt text: ${altText}`);
  say(report.ready ? "Configuration appears ready for a controlled publication." : `Configuration is not ready:\n- ${problems.join("\n- ")}`);

  if (!options.confirm) {
    say("Preview only: nothing was uploaded or published. Add --confirm to publish this one test post.");
    report.ok = report.imageValid;
    return report;
  }

  if (!report.ready) {
    say("Refusing to publish.");
    return report;
  }
  const tokens = deps.tokens;
  const publisher = new TwitterPublisher(tokens ?? null, {
    clientId: env.X_CLIENT_ID, clientSecret: env.X_CLIENT_SECRET, dryRun: env.DRY_RUN, botEnabled: env.BOT_ENABLED
  }, deps.fetcher);
  if (!tokens || !publisher.canPublish) {
    problems.push("Publishing safeguards are active.");
    say("Publishing safeguards are active; nothing was sent.");
    return report;
  }

  const uploader = new XMediaUploader(deps.fetcher);
  let mediaId: string;
  try {
    let accessToken = await tokens.getAccessToken();
    try {
      mediaId = (await uploader.upload(accessToken, image, altText)).mediaId;
    } catch (error) {
      if (!(error instanceof MediaUploadError) || error.kind !== "auth") throw error;
      accessToken = await tokens.forceRefresh();
      mediaId = (await uploader.upload(accessToken, image, altText)).mediaId;
    }
  } catch (error) {
    // Nothing has been posted at this point.
    const message = error instanceof Error ? error.message : "Media upload failed.";
    problems.push(message);
    say(`Media upload failed; no post was created: ${message}`);
    return report;
  }
  say("Media uploaded; submitting the single test post.");

  // One attempt only. An uncertain outcome is reported and never retried.
  const result = await publisher.publish(caption, { mediaIds: [mediaId] });
  if (result.ok && result.tweetId) {
    report.ok = true;
    report.tweetId = result.tweetId;
    say(`Published the test post. Post ID: ${result.tweetId}`);
  } else if (result.ambiguous) {
    report.uncertain = true;
    say("Outcome uncertain: check the X account for the test post. Do not run the command again until you have.");
  } else {
    problems.push(result.detail ?? "Publish failed.");
    say(`Publish failed; no post was created: ${result.detail ?? "unknown error"}`);
  }
  return report;
}
