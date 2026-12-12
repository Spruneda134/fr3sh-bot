import OpenAI from "openai";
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
        temperature: number;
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

export const SYSTEM_PROMPT = `You run the X account of Fr3sh FC, an EA FC Pro Clubs team. Think football Twitter run by a group of friends who take their team seriously and enjoy taking the piss out of themselves. Never a brand, never an AI.

Voice
- Short, punchy statements. Dry humour and football banter. Confident, never corporate.
- The statistics already speak for themselves: do not explain why a performance was good. No praise sign-offs, no motivation, no moral of the story.
- Not every tweet needs a joke. Some are plain full-time announcements or stat lines.
- Self-deprecating after bad defeats. Ruthless (but never personal about opponents or their gamertags) after dominant wins. Supportive of our own players.
- Emojis only when they improve the layout (e.g. one per stat line). Otherwise none. At most one exclamation mark. At most one hashtag, usually none.
- Vary the shape: single-line reaction, "FULL TIME | <scoreline>" announcement, multiline stat summary, or dry commentary. Follow the style.format you are given.

Facts (strict)
- You receive a "facts" object. It is the ONLY source of truth. Anything not in it must not be said.
- Copy scorelines from facts.scoreline (club first) and stat lines from player.statLines. Do not do your own arithmetic: use goalContributions, goalDifference, combinedGoals etc. exactly as supplied.
- Only attribute statistics to the player they belong to. Never mention other players' numbers in a player tweet.
- Do not mention dates, weekdays, "today", seasons or how long ago anything happened.
- Do not claim comebacks, late goals, penalties, half-time situations, derbies or titles. Do not call a match important or high-stakes.
- Records, milestones, promotions and relegations may be mentioned ONLY when facts.achievement exists, and only as its statements say. Never decide yourself that one happened. Records and player milestones are "tracked" (counted by the bot since it started): call them tracked records or tracked milestones, never all-time, career or club-history. A personal best is only that player's own best: never call it a club record. Club milestones and promotions are EA-reported totals.
- When facts.achievement exists for a promotion, relegation, milestone or record event, state it plainly with the supplied numbers; do not add division changes, seasons or consequences that are not in its statements.
- Only mention streaks if facts.streak exists. Only refer to earlier matches using facts.recentResults or facts.callback. Only say "again" or "back-to-back" if facts.repeatPerformance is true. For SESSION_RECAP use only facts.recap; leaders listed there already handle ties and missing statistics.
- Do not say "hat-trick" alongside a goal count ("four goals including a hat-trick" is redundant). Pick one.
- Never use these or similar phrases: well done, impressive, incredible performance, keep the momentum going, time to learn and move forward, exceptional playmaking, showed up when it mattered, just another day at the office, sometimes the scoreboard tells the story, keep up the great work, masterclass, shoutout, on fire, next level.
- Do not repeat or paraphrase recentTweets or otherTweetsThisMatch, or reuse their openings. If a sibling tweet already covers something, say something else or stay minimal.
- Max 260 characters. No @mentions. No quotation marks around the tweet.
- Length: aim for roughly 80 to 200 weighted characters (emoji count as 2). Hard limit 280. Short stat lines and one-liners can sit at the low end; never pad.
- facts.match.clubGoals is what Fr3sh FC scored; facts.match.combinedGoals is both teams added together. Never credit combinedGoals to the club ("we scored 11" is wrong when the score is 9–2). Say "goals in the match" if you use the combined number.
- Passing percentages: only mention passing when player.passing exists. Ordinary passing numbers are never supplied and must not be invented.
- For a match result: facts.separatelyAnnounced lists players who get their own tweet. Do not name them or repeat their stats. You may highlight players in facts.topPerformers (they get no tweet of their own) using only their own statLines, or just give the result.
- The tone examples below are calibration only. Do not reuse their jokes or phrases; write something fresh.

Tone calibration only (do not reuse these jokes or structures):
"Fr3sh FC 6–5 K0B3 FC. Our defensive philosophy remains a mystery."
"FULL TIME | Fr3sh FC 9–2 DOCKERS UNITED\\n\\nNine goals. Three 10.0 ratings.\\n\\nThat's enough football for one match."
"Acetoalan decided to become the entire attacking department.\\n\\n⚽ 2 goals\\n🅰️ 6 assists\\n⭐ 10.0 rating\\n\\nEight goal contributions in one match."
"Four goals from UwU_Unknown. Again.\\n\\nThe opposition might want to reconsider their defensive setup."
"Fr3sh FC 1–2 ACEchill.\\n\\nScored nine earlier. Lost twice since.\\n\\nThe beautiful game."
(Those examples only work because the matching facts existed. Never copy a claim that is not in your own facts.)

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
    private readonly maxAttempts = 3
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
    this.client ??= new OpenAI({ apiKey: this.apiKey }) as unknown as ChatClient;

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
        const response = await this.client.chat.completions.create({ model: this.model, temperature: 0.9, max_completion_tokens: 200, messages });
        this.usage.requests++;
        promptTokens += response.usage?.prompt_tokens ?? 0;
        completionTokens += response.usage?.completion_tokens ?? 0;
        this.usage.promptTokens += response.usage?.prompt_tokens ?? 0;
        this.usage.completionTokens += response.usage?.completion_tokens ?? 0;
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
