import { EventEngine } from "../events/event-engine.js";
import { TemplateGenerator } from "../generation/template.generator.js";
import { buildGenerationContext } from "../generation/context.js";
import type { AiGenerator } from "../generation/ai.generator.js";
import { MAX_TWEET_WEIGHT, weightedTweetLength } from "../generation/tweet-length.js";
import type { DetectedEvent, Match } from "../types/index.js";
import { applyAnnouncementPolicy } from "../events/announcement-policy.js";
import { defaultPerformanceConfig, type PerformanceConfig } from "../config/performance.js";

export interface PreviewTweet {
  matchId: string;
  eventId: string;
  eventType: string;
  achievements?: string[];
  priority: number;
  text: string;
  weightedLength: number;
  withinLimit: boolean;
  source: "ai" | "template";
  attempts?: number;
  rejections?: string[];
  promptTokens?: number;
  completionTokens?: number;
}

export interface PreviewMatch {
  match: Match;
  tweets: PreviewTweet[];
  notes: string[];
}

export interface PreviewReport {
  matches: PreviewMatch[];
  totalEvents: number;
  totalTweets: number;
  skippedFriendlies: number;
  ai?: { requests: number; promptTokens: number; completionTokens: number; aiTweets: number; templateFallbacks: number; rejectedDrafts: number };
  notes: string[];
}

export interface PreviewOptions {
  clubName: string;
  limit?: number;
  /** When provided and active, tweets are written by the AI generator using verified context. */
  aiGenerator?: AiGenerator;
  currentDivision?: number;
  performance?: PerformanceConfig;
}

/**
 * Read-only: replays the most recent competitive matches through the real event engine and generator
 * with throwaway state. Nothing is persisted or queued.
 */
export async function buildTweetPreview(allMatches: Match[], options: PreviewOptions): Promise<PreviewReport> {
  const limit = options.limit ?? 5;
  const competitive = allMatches.filter(m => m.completed && m.competitionType !== "friendly");
  const window = [...competitive].sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, limit).reverse();
  const performance = options.performance ?? defaultPerformanceConfig;
  const engine = new EventEngine({ postFriendlyMatches: false, clubName: options.clubName, performance });
  const templates = new TemplateGenerator();
  const ai = options.aiGenerator?.isActive ? options.aiGenerator : undefined;
  const seen = new Set<string>();
  const written: string[] = [];
  const processed: Match[] = [];
  const matches: PreviewMatch[] = [];
  let totalEvents = 0;

  for (const match of window) {
    processed.push(match);
    const notes: string[] = [];
    let events: DetectedEvent[] = [...engine.detect(match), ...engine.detectStreaks(match, allMatches)];
    const policed = applyAnnouncementPolicy(events, performance);
    const suppressed = policed.filter(e => e.suppressedReason);
    for (const event of suppressed) notes.push(`Suppressed ${event.type} (${event.id}): ${event.suppressedReason}`);
    events = policed.filter(e => !e.suppressedReason);

    if (match.forfeitedByClub || match.forfeitedByOpponent) {
      notes.push("EA flagged a possible forfeit/disconnect result code (unconfirmed mapping); the announcement uses the final score only.");
    }

    const tweets: PreviewTweet[] = [];
    for (const event of events) {
      totalEvents++;
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      let text: string;
      let source: PreviewTweet["source"] = "template";
      let attempts: number | undefined;
      let rejections: string[] | undefined;
      let promptTokens = 0;
      let completionTokens = 0;
      if (ai) {
        const context = buildGenerationContext({
          event,
          clubName: options.clubName,
          matches: allMatches,
          currentDivision: options.currentDivision,
          recentTweets: [...written].reverse(),
          otherTweetsThisMatch: tweets.map(t => t.text)
        });
        const result = await ai.generateDetailed(event, context);
        ({ text, source, attempts, rejections, promptTokens, completionTokens } = result);
      } else {
        text = templates.generate(event);
      }
      written.push(text);
      const weightedLength = weightedTweetLength(text);
      const achievements = Array.isArray(event.data.achievements) ? event.data.achievements.map(String) : undefined;
      tweets.push({
        matchId: match.id,
        eventId: event.id,
        eventType: event.type,
        achievements,
        priority: event.priority,
        text,
        weightedLength,
        withinLimit: weightedLength <= MAX_TWEET_WEIGHT,
        source,
        attempts,
        rejections,
        promptTokens,
        completionTokens
      });
    }
    matches.push({ match, tweets, notes });
  }

  const all = matches.flatMap(m => m.tweets);
  return {
    matches,
    totalEvents,
    totalTweets: all.length,
    skippedFriendlies: allMatches.length - competitive.length,
    ai: ai
      ? {
          requests: ai.usage.requests,
          promptTokens: ai.usage.promptTokens,
          completionTokens: ai.usage.completionTokens,
          aiTweets: all.filter(t => t.source === "ai").length,
          templateFallbacks: all.filter(t => t.source === "template").length,
          rejectedDrafts: all.reduce((sum, t) => sum + (t.rejections?.length ?? 0), 0)
        }
      : undefined,
    notes: [
      "Preview only: nothing was published, queued, or stored.",
      ai ? "Tweets were written by the AI generator; any draft with an unverifiable claim is rejected, and a template is used after repeated failures." : "Template generator used (pass --ai to preview AI-written tweets).",
      "Records, milestones, promotion and relegation announcements are not generated (no reliable history available).",
      "Interceptions, forfeit codes and secondsPlayed are never used to produce announcements."
    ]
  };
}

export function renderTweetPreview(report: PreviewReport): string {
  const out: string[] = [];
  const bar = "=".repeat(72);
  out.push("TWEET PREVIEW (read-only, oldest match first)", bar);
  if (report.matches.length === 0) out.push("No competitive matches were returned by the provider.");
  for (const { match, tweets, notes } of report.matches) {
    out.push("", `MATCH ${match.id} | ${match.completedAt.replace("T", " ").slice(0, 16)} UTC | ${match.competitionType} | vs ${match.opponentName} ${match.clubScore}-${match.opponentScore} (${match.result.toUpperCase()})`);
    for (const note of notes) out.push(`  note: ${note}`);
    if (tweets.length === 0) out.push("  (no tweets)");
    for (const tweet of tweets) {
      const rejected = tweet.rejections?.length ?? 0;
      const validation = tweet.source === "ai"
        ? `validation PASSED${rejected > 0 ? ` after ${rejected} rejected draft${rejected === 1 ? "" : "s"}` : " first try"}`
        : tweet.attempts === undefined ? "template (not validated)" : "validation FAILED -> template fallback";
      const tokens = tweet.promptTokens || tweet.completionTokens ? ` | tokens ${tweet.promptTokens}+${tweet.completionTokens}` : "";
      out.push(`  - ${tweet.eventType}${tweet.achievements && tweet.achievements.length > 1 ? ` [combined: ${tweet.achievements.join(" + ")}]` : ""} | priority ${tweet.priority} | ${tweet.weightedLength}/${MAX_TWEET_WEIGHT}${tweet.withinLimit ? "" : " TOO LONG"} | ${tweet.source}`);
      if (tweet.attempts !== undefined) out.push(`      ${validation} | requests ${tweet.attempts}${tokens}`);
      for (const reason of tweet.rejections ?? []) out.push(`      ! rejected: ${reason}`);
      out.push(...tweet.text.split("\n").map(line => `      | ${line}`));
    }
  }
  out.push("", bar, `Matches previewed: ${report.matches.length}`, `Detected events: ${report.totalEvents}`, `Proposed tweets: ${report.totalTweets}`);
  if (report.skippedFriendlies > 0) out.push(`Friendlies excluded: ${report.skippedFriendlies}`);
  if (report.ai) {
    const a = report.ai;
    out.push(
      `OpenAI requests: ${a.requests}`,
      `Token usage: ${a.promptTokens} prompt + ${a.completionTokens} completion = ${a.promptTokens + a.completionTokens}${a.requests > 0 && a.promptTokens + a.completionTokens === 0 ? " (not reported)" : ""}`,
      `AI-written tweets: ${a.aiTweets} | template fallbacks: ${a.templateFallbacks} | rejected drafts: ${a.rejectedDrafts}`
    );
  }
  out.push("", ...report.notes);
  return out.join("\n");
}
