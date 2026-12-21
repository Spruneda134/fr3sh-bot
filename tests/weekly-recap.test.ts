import { describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { MemoryRepository } from "../src/database/memory.repository.js";
import { AiGenerator } from "../src/generation/ai.generator.js";
import { WeeklyRecapJob } from "../src/jobs/weekly-recap.job.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import type { Match } from "../src/types/index.js";
import type { TwitterPublisher } from "../src/twitter/publisher.js";

const now = new Date("2026-12-21T18:00:00.000Z");
const match = (completedAtVerified: boolean): Match => ({
  id: `weekly-match-${completedAtVerified ? "verified" : "unverified"}`,
  completedAt: "2026-12-16T01:00:00.000Z",
  completedAtVerified,
  opponentName: "Rivals FC",
  clubScore: 3,
  opponentScore: 1,
  result: "win",
  competitionType: "league",
  completed: true,
  playerStats: [],
  raw: null
});

async function readyRepository(archivedMatches: Match[]): Promise<MemoryRepository> {
  const repository = new MemoryRepository(() => now);
  await repository.initializeBaseline({ matches: archivedMatches, now: "2026-12-01T00:00:00.000Z" });
  const sync = await repository.getSyncState();
  sync.lastFullAt = "2026-12-21T17:00:00.000Z";
  sync.lastMatchAt = sync.lastFullAt;
  sync.lastClubAt = sync.lastFullAt;
  await repository.saveSyncState(sync);
  return repository;
}

describe("weekly recap evidence gating", () => {
  const env = loadEnv({
    TIMEZONE: "America/Chicago",
    POST_WEEKLY_RECAPS: "true",
    MIN_MATCHES_FOR_WEEKLY_RECAP: "1"
  });

  it("withholds the weekly pair when EA completion-time semantics are unverified", async () => {
    const repository = await readyRepository([match(false)]);
    const job = new WeeklyRecapJob(repository, env, new AiGenerator("", "test", false));

    const result = await job.run(now);

    expect(result).toMatchObject({ status: "withheld", weekKey: "2026-12-14" });
    expect(result.reason).toMatch(/completion timestamps are not verified/i);
    expect(repository.queue).toHaveLength(0);
    expect(await repository.getWeeklyReport("2026-12-14")).toMatchObject({ status: "withheld" });
  });

  it("queues and revalidates the weekly recap against eligible archived matches", async () => {
    const friendly = { ...match(true), id: "weekly-friendly", competitionType: "friendly" as const };
    const repository = await readyRepository([match(true), friendly]);
    const job = new WeeklyRecapJob(repository, env, new AiGenerator("", "test", false));

    const result = await job.run(now);

    expect(result).toMatchObject({ status: "queued", weekKey: "2026-12-14", matchCount: 1 });
    expect(repository.queue.map(item => repository.events.get(item.eventId)?.type)).toEqual(["WEEKLY_RECAP"]);
    expect(await repository.getWeeklyReport("2026-12-14")).toMatchObject({ status: "queued", matchCount: 1 });
    const publisher = {
      canPublish: true,
      publish: async () => ({ ok: true, tweetId: "test-weekly" })
    } as unknown as TwitterPublisher;
    const worker = new QueueWorker(repository, publisher, { maxPerDay: 25, minSeconds: 0, clubName: "Fr3sh FC" }, () => now);
    expect((await worker.processOne())?.status).toBe("published");
  });

  it("holds weekly copy when the archived match changes after generation", async () => {
    const archived = match(true);
    const repository = await readyRepository([archived]);
    await new WeeklyRecapJob(repository, env, new AiGenerator("", "test", false)).run(now);
    const stored = repository.stored.get(archived.id);
    if (!stored) throw new Error("Expected the weekly match to remain archived.");
    stored.match.clubScore++;
    let published = false;
    const publisher = {
      canPublish: true,
      publish: async () => { published = true; return { ok: true, tweetId: "unexpected" }; }
    } as unknown as TwitterPublisher;
    const worker = new QueueWorker(repository, publisher, { maxPerDay: 25, minSeconds: 0, clubName: "Fr3sh FC" }, () => now);

    expect((await worker.processOne())?.status).toBe("requires_review");
    expect(published).toBe(false);
  });

  it("withholds even when an ambiguous match's unverified timestamp lies outside the interval", async () => {
    const outside = { ...match(false), completedAt: "2026-12-22T01:00:00.000Z" };
    const repository = await readyRepository([match(true), outside]);
    const result = await new WeeklyRecapJob(repository, env, new AiGenerator("", "test", false)).run(now);
    expect(result).toMatchObject({ status: "withheld" });
    expect(result.reason).toMatch(/could belong/i);
    expect(repository.queue).toHaveLength(0);
  });

  it("uses configured EA completion times across Monday even when observed later, and publishes both posts", async () => {
    const production = loadEnv({
      TIMEZONE: "America/Chicago", POST_WEEKLY_RECAPS: "true", POST_WEEKLY_STANDOUTS: "true",
      EA_MATCH_TIMESTAMP_SEMANTICS: "completion", LEGACY_MATCH_SOURCE: "ea"
    });
    const players = [{ playerId: "p1", username: "PrivateTag", matchPosition: "midfielder",
      goals: 1, assists: 0, rating: 8, secondsPlayed: 5400, passes: 20, passAttempts: 25,
      tackles: 2, playerOfTheMatch: false }];
    const played = Array.from({ length: 5 }, (_, i): Match => ({
      ...match(false), id: `m${i}`, matchSource: i === 0 ? undefined : "ea", playerStats: players,
      completedAt: i === 4 ? "2026-12-21T05:59:59.000Z" : `2026-12-${15 + i}T18:00:00.000Z`
    }));
    const monday = { ...played[0]!, id: "monday", completedAt: "2026-12-21T06:00:00.000Z", matchSource: "ea" as const };
    const friendly = { ...played[0]!, id: "friendly", competitionType: "friendly" as const };
    const repository = await readyRepository([...played, monday, friendly]);
    vi.spyOn(repository, "getEaMemberState").mockResolvedValue({
      revision: "1", candidates: [{ playerId: "p1", gamertag: "PrivateTag" }],
      identities: [{ playerId: "p1", gamertag: "PrivateTag", characterName: "Ace", active: true,
        trusted: {}, milestoneBasis: {}, watchTargets: {} }]
    });
    const result = await new WeeklyRecapJob(repository, production, new AiGenerator("", "test", false)).run(now);
    expect(result).toMatchObject({ status: "queued", matchCount: 5 });
    expect(repository.queue).toHaveLength(2);
    expect(repository.queue[1]?.text).toContain("⭐ Avg. rating: Ace (8.0)");
    expect(repository.queue[1]?.text).toContain("Man of the Week: Ace");
    expect(repository.queue[1]?.text).toContain("December 14–20, 2026");
    const publish = vi.fn(async (text: string, options?: { mediaIds?: string[] }) => {
      void text; void options;
      return { ok: true, tweetId: "posted" };
    });
    const worker = new QueueWorker(repository, { canPublish: true, publish } as unknown as TwitterPublisher, {
      maxPerDay: 25, minSeconds: 0, clubName: "Fr3sh FC", timezone: "America/Chicago",
      timestampPolicy: { eaSemantics: "completion", legacySource: "ea" }
    }, () => now);
    expect((await worker.processOne())?.status).toBe("published");
    expect((await worker.processOne())?.status).toBe("published");
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.every(call => call.length === 2 && call[1] === undefined)).toBe(true);
  });

  it("does not accept unrelated sources or bypass unresolved coverage gaps", async () => {
    const configured = loadEnv({ POST_WEEKLY_RECAPS: "true", EA_MATCH_TIMESTAMP_SEMANTICS: "completion", LEGACY_MATCH_SOURCE: "ea" });
    const imported = await readyRepository([{ ...match(false), matchSource: "json" }]);
    expect((await new WeeklyRecapJob(imported, configured, new AiGenerator("", "test", false)).run(now)).status).toBe("withheld");
    const repository = await readyRepository([{ ...match(false), matchSource: "ea" }]);
    const sync = await repository.getSyncState();
    sync.gaps.push({ id: "gap", startAt: "2026-12-16T00:00:00Z", endAt: "2026-12-17T00:00:00Z", status: "pending" });
    await repository.saveSyncState(sync);
    expect((await new WeeklyRecapJob(repository, configured, new AiGenerator("", "test", false)).run(now)).status).toBe("withheld");
  });
});
