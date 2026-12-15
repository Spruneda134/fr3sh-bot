import { randomUUID } from "node:crypto";
import type { BotRepository, QueueItem } from "../database/repository.js";
import type { TwitterPublisher } from "../twitter/publisher.js";
import { publicCopyProblem, publicPlayerNames } from "../services/ea-members.js";

export interface QueueWorkerOptions {
  maxPerDay: number;
  resultReserve?: number;
  minSeconds: number;
  timezone?: string;
  maxRetries?: number;
  leaseSeconds?: number;
  workerId?: string;
  characterNameOverrides?: Record<string, string>;
}

/** UTC instant of local midnight for `now` in the given IANA timezone. */
export function startOfDayInTimezone(now: Date, timezone: string): Date {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  const localTime = (date: Date) => {
    const parts = formatter.formatToParts(date);
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  };
  const parts = formatter.formatToParts(now);
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const midnight = Date.UTC(get("year"), get("month") - 1, get("day"));
  let candidate = midnight - (localTime(now) - Math.floor(now.getTime() / 1000) * 1000);
  for (let i = 0; i < 4; i++) {
    const adjustment = midnight - localTime(new Date(candidate));
    if (adjustment === 0) break;
    candidate += adjustment;
  }
  return new Date(candidate);
}

const AUTH_PAUSE_MS = 30 * 60_000;

export class QueueWorker {
  readonly workerId: string;
  private pausedUntil = 0;

  get authPausedUntil(): Date | undefined {
    return this.pausedUntil > this.clock().getTime() ? new Date(this.pausedUntil) : undefined;
  }

  constructor(
    private readonly repository: BotRepository,
    private readonly publisher: TwitterPublisher,
    private readonly options: QueueWorkerOptions,
    private readonly clock: () => Date = () => new Date()
  ) {
    this.workerId = options.workerId ?? `worker-${randomUUID()}`;
  }

  async processOne(): Promise<QueueItem | null> {
    // Dry-run and disabled modes leave queued tweets untouched instead of consuming them.
    if (!this.publisher.canPublish) return null;
    const now = this.clock();
    // After a permanent authentication/permission failure publishing pauses instead of failing every queued tweet.
    if (now.getTime() < this.pausedUntil) return null;
    const claim = await this.repository.claimTweet({
      workerId: this.workerId,
      dayStart: startOfDayInTimezone(now, this.options.timezone ?? "UTC").toISOString(),
      maxPerDay: this.options.maxPerDay,
      resultReserve: this.options.resultReserve ?? 0,
      minSeconds: this.options.minSeconds,
      leaseSeconds: this.options.leaseSeconds ?? 300
    });
    const item = claim.item;
    if (!item) return null;

    const queued = await this.repository.getQueuedEvent(item.id, this.workerId);
    if (!queued) throw new Error("Claimed queue item or its event is unavailable for publication validation.");
    const members = await this.repository.getEaMemberState();
    const names = publicPlayerNames(members, this.options.characterNameOverrides ?? {});
    const event = queued.event;
    const claims = Array.isArray(event.data.claims) ? event.data.claims : [];
    const unsafeMilestone = claims.some(claim => !claim || typeof claim !== "object"
      || (claim.kind === "player_milestone" && claim.scope !== "ea_reported"));
    const playerId = typeof event.data.playerId === "string" ? event.data.playerId : undefined;
    const name = playerId ? names.get(playerId) : undefined;
    const problem = queued.publicCopyVersion !== 2 ? "public copy version requires review"
      : unsafeMilestone || (event.type === "PLAYER_MILESTONE"
        && !claims.some(claim => claim && typeof claim === "object" && claim.kind === "player_milestone" && claim.scope === "ea_reported"))
        ? "local or unverified player milestone requires review"
        : playerId && (!name || event.data.username !== name || !item.text.toLowerCase().includes(name.toLowerCase()))
          ? "player identity or character name requires review"
          : publicCopyProblem(item.text, members, names);
    if (problem) {
      if (!(await this.repository.failTweet(item.id, this.workerId, { status: "requires_review", attempts: item.attempts, error: problem }))) {
        throw new Error("Could not hold the claimed queue item for review.");
      }
      return { ...item, status: "requires_review", lastError: problem };
    }

    // Recorded before the network call: if the process dies after this point the tweet is never resent blindly.
    if (!(await this.repository.markPublishStarted(item.id, this.workerId))) return null;

    const result = await this.publisher.publish(item.text);
    if (result.ok && result.tweetId) {
      await this.persistPublished(item.id, result.tweetId);
      return { ...item, status: "published", xTweetId: result.tweetId };
    }

    const attempts = item.attempts + 1;
    const error = result.detail ?? `Publish failed${result.errorCode ? ` (HTTP ${result.errorCode})` : ""}`;
    if (result.permanent) {
      await this.repository.failTweet(item.id, this.workerId, { status: "failed", attempts, error: `auth_required: ${error}` });
      this.pausedUntil = this.clock().getTime() + AUTH_PAUSE_MS;
      return { ...item, status: "failed", attempts, lastError: `auth_required: ${error}` };
    }
    if (result.ambiguous) {
      await this.repository.failTweet(item.id, this.workerId, { status: "requires_review", attempts, error });
      return { ...item, status: "requires_review", attempts, lastError: error };
    }
    if (attempts >= (this.options.maxRetries ?? 3)) {
      await this.repository.failTweet(item.id, this.workerId, { status: "failed", attempts, error });
      return { ...item, status: "failed", attempts, lastError: error };
    }
    const delaySeconds = result.retryAfterSeconds ?? Math.min(3600, 60 * (2 ** attempts));
    const nextAttemptAt = new Date(this.clock().getTime() + delaySeconds * 1000).toISOString();
    await this.repository.failTweet(item.id, this.workerId, { status: "retrying", attempts, nextAttemptAt, error });
    return { ...item, status: "retrying", attempts, nextAttemptAt, lastError: error };
  }

  private async persistPublished(queueId: string, tweetId: string) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (await this.repository.completeTweet(queueId, this.workerId, tweetId)) return;
        lastError = new Error("Queue item no longer owned by this worker");
        break;
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    // The tweet exists on X. The item stays 'processing' with publish intent set, so recovery marks it
    // requires_review and it is never republished.
    throw new Error(`Tweet ${tweetId} was published but could not be recorded: ${lastError instanceof Error ? lastError.message : "unknown error"}`);
  }
}
