import OpenAI from "openai";
import type { Fetch as OpenAiFetch } from "openai/core";
import type { DetectedEvent } from "../types/index.js";
import { buildGenerationContext, type GenerationContext } from "./context.js";
import { TemplateGenerator } from "./template.generator.js";
import { validateGeneratedTweet } from "./validation.js";

export { validateGeneratedTweet };

type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export interface ChatClient {
  chat: {
    completions: {
      create(args: {
        model: string;
        temperature?: number;
        reasoning_effort?: "none" | "low" | "medium" | "high" | "xhigh";
        max_completion_tokens: number;
        messages: ChatMessage[];
      }): Promise<{
        choices: Array<{ message: { content: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      }>;
    };
  };
}

export interface GeneratedTweet {
  text: string;
  source: "ai" | "template";
  /** OpenAI requests made for this tweet. */
  attempts: number;
  /** Why drafts were rejected, or why the template was used. */
  rejections: string[];
  promptTokens: number;
  completionTokens: number;
}

export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
}

export interface OpenAiRequestOptions {
  reasoningEffort?: "" | "none" | "low" | "medium" | "high" | "xhigh";
  maxCompletionTokens?: number;
  fetcher?: typeof fetch;
  onUsage?: (input: { promptTokens?: number; completionTokens?: number }) => void;
}

export const SYSTEM_PROMPT = `You write for the club media department of Fr3sh FC, an EA FC Pro Clubs team. Mix professional football announcements with football Twitter personality and self-deprecating humour.

Voice
- Short, punchy statements. Dry humour and football banter when appropriate. Confident, never corporate.
- Never publicly refer to the account as a bot, AI, automated system, or tracking software.
- The statistics already speak for themselves: do not explain why a performance was good. No praise sign-offs, no motivation, no moral of the story.
- Not every tweet needs a joke. Some are plain full-time announcements or stat lines.
- Self-deprecating after bad defeats. Ruthless (but never personal about opponents or their gamertags) after dominant wins. Supportive of our own players.
- Emojis only when they improve the layout (e.g. one per stat line). Otherwise none. At most one exclamation mark. At most one hashtag, usually none.
- Vary the shape: single-line reaction, "FULL TIME | <scoreline>" announcement, multiline stat summary, or dry commentary. Follow the style.format you are given.

Facts (strict)
- You receive a "facts" object. It is the ONLY source of truth. Anything not in it must not be said.
- facts.historicalContext is background only: do not quote its numbers or attribute it to this match. Use achievement statements for announced milestones.
- Copy scorelines from facts.scoreline (club first) and stat lines from player.statLines. Do not do your own arithmetic: use goalContributions, goalDifference, combinedGoals etc. exactly as supplied.
- When facts.match is present, explicitly identify the match as league, playoff, or friendly according to facts.match.competition. Do not infer playoff placement or a trophy.
- For a playoff match, do not claim a streak or imply an earlier playoff result; the supplied history may include league matches.
- Only attribute statistics to the player they belong to. Never mention other players' numbers in a player tweet.
- Do not mention dates, weekdays, "today", seasons or how long ago anything happened.
- Do not claim comebacks, late goals, penalties, half-time situations, derbies or titles. Do not call a match important or high-stakes.
- Records, milestones, promotions and relegations may be mentioned ONLY when facts.achievement exists, and only as its statements say. Never decide yourself that one happened. EA player totals have unverified historical scope: never call them lifetime or club-career totals, or attribute a cumulative milestone to a particular match. Locally recorded records and milestones must be distinguished from all-time claims. A personal best is only that player's own best: never call it a club record.
- When facts.achievement exists for a promotion, relegation, milestone or record event, state it plainly with the supplied numbers; do not add division changes, seasons or consequences that are not in its statements.
- Only mention streaks if facts.streak exists. Only refer to earlier matches using facts.recentResults or facts.callback. Only say "again" or "back-to-back" if facts.repeatPerformance is true. For SESSION_RECAP and WEEKLY_RECAP use only the supplied team recap facts; do not mention individual player rankings or performances.
- Do not say "hat-trick" alongside a goal count ("four goals including a hat-trick" is redundant). Pick one.
- Never use these or similar phrases: well done, impressive, incredible performance, keep the momentum going, time to learn and move forward, exceptional playmaking, showed up when it mattered, just another day at the office, sometimes the scoreboard tells the story, keep up the great work, masterclass, shoutout, on fire, next level.
- Do not repeat or paraphrase recentTweets or otherTweetsThisMatch, or reuse their openings. If a sibling tweet already covers something, say something else or stay minimal.
- Max 260 characters. No @mentions. No quotation marks around the tweet.
- Length: aim for roughly 80 to 200 weighted characters (emoji count as 2). Hard limit 280. Short stat lines and one-liners can sit at the low end; never pad.
- facts.match.clubGoals is what Fr3sh FC scored; facts.match.combinedGoals is both teams added together. Never credit combinedGoals to the club ("we scored 11" is wrong when the score is 9–2). Say "goals in the match" if you use the combined number.
- Passing percentages: only mention passing when player.passing exists. Ordinary passing numbers are never supplied and must not be invented.
- For a match result: facts.separatelyAnnounced lists players who get their own tweet. Do not name them or repeat their stats. You may highlight players in facts.topPerformers (they get no tweet of their own) using only their own statLines, or just give the result.
- The tone examples below are calibration only. Do not reuse their jokes or phrases; write something fresh.

Return only the tweet text.`;

function clean(raw: string): string {
  return raw.trim().replace(/^tweet:\s*/i, "").replace(/^["“'](.*)["”']$/s, "$1").replace(/[ \t]+$/gm, "").trim();
}

export class AiGenerator {
  private readonly fallback = new TemplateGenerator();
  private client?: ChatClient;
  readonly usage: UsageTotals = { requests: 0, promptTokens: 0, completionTokens: 0 };

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly enabled: boolean,
    client?: ChatClient,
    private readonly maxAttempts = 3,
    private readonly requestOptions: OpenAiRequestOptions = {}
  ) {
    this.client = client;
  }

  get isActive(): boolean {
    return this.enabled && Boolean(this.apiKey || this.client);
  }

  async generate(event: DetectedEvent, recentTweets: string[] = [], context?: GenerationContext): Promise<string> {
    const resolved = context ?? buildGenerationContext({ event, clubName: String(event.data.clubName ?? "Fr3sh FC"), matches: [], recentTweets });
    return (await this.generateDetailed(event, resolved)).text;
  }

  async generateDetailed(event: DetectedEvent, context: GenerationContext): Promise<GeneratedTweet> {
    const rejections: string[] = [];
    const result = (text: string, source: GeneratedTweet["source"], attempts: number, promptTokens: number, completionTokens: number): GeneratedTweet =>
      ({ text, source, attempts, rejections, promptTokens, completionTokens });

    if (!this.isActive) return result(this.fallback.generateWithClaims(event), "template", 0, 0, 0);
    if (!context.facts.verified) {
      rejections.push(`facts unavailable: ${context.facts.unverifiedReason ?? "unverified"}`);
      return result(this.fallback.generate(event), "template", 0, 0, 0);
    }
    if (event.type === "PLAYER_MILESTONE" || event.type === "MILESTONE_WATCH" || event.type === "PLAYER_DEBUT"
      || event.type === "SESSION_RECAP" || event.type === "WEEKLY_RECAP") {
      return result(this.fallback.generateWithClaims(event), "template", 0, 0, 0);
    }
    this.client ??= new OpenAI({
      apiKey: this.apiKey,
      ...(this.requestOptions.fetcher
        // OpenAI's Node shim declares a distinct RequestInfo type for the same fetch runtime contract.
        ? { fetch: this.requestOptions.fetcher as unknown as OpenAiFetch }
        : {})
    }) as unknown as ChatClient;

    const payload = {
      facts: context.facts,
      style: context.style,
      recentTweets: context.recentTweets,
      otherTweetsThisMatch: context.otherTweetsThisMatch
    };
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(payload) }
    ];
    let attempts = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    while (attempts < this.maxAttempts) {
      attempts++;
      try {
        const reasoningEffort = this.requestOptions.reasoningEffort;
        const response = await this.client.chat.completions.create({
          model: this.model,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : { temperature: 0.9 }),
          max_completion_tokens: this.requestOptions.maxCompletionTokens ?? 200,
          messages
        });
        this.usage.requests++;
        promptTokens += response.usage?.prompt_tokens ?? 0;
        completionTokens += response.usage?.completion_tokens ?? 0;
        this.usage.promptTokens += response.usage?.prompt_tokens ?? 0;
        this.usage.completionTokens += response.usage?.completion_tokens ?? 0;
        if (response.usage) this.requestOptions.onUsage?.({
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens
        });
        const text = clean(response.choices[0]?.message.content ?? "");
        const reason = validateGeneratedTweet(text, event, context);
        if (!reason) return result(text, "ai", attempts, promptTokens, completionTokens);
        rejections.push(reason);
        messages.push({ role: "assistant", content: text }, { role: "user", content: `Rejected: ${reason}. Write a different tweet that fixes this using only the supplied facts. Return only the tweet text.` });
      } catch (error) {
        rejections.push(`OpenAI request failed${error instanceof Error ? `: ${error.message.slice(0, 120)}` : ""}`);
        break;
      }
    }
    return result(this.fallback.generateWithClaims(event), "template", attempts, promptTokens, completionTokens);
  }
}
