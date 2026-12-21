import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { PollMatchesJob } from "../src/jobs/poll-matches.job.js";
import { SessionCommandsJob } from "../src/jobs/session-commands.job.js";
import type { ClubsProvider } from "../src/providers/provider.interface.js";
import type { Match } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const club = { id: "common-gen5:55725", externalClubId: "55725", name: "Fr3sh FC", platform: "common-gen5" };
const admin = "11111111-1111-1111-1111-111111111111";
const env = loadEnv({
  POST_SESSION_RECAPS: "true", POST_SESSION_STANDOUTS: "true", MIN_MATCHES_FOR_SESSION_RECAP: "1",
  ACTIVE_SESSION_TIMEOUT_MINUTES: "1", CHARACTER_NAME_OVERRIDES: JSON.stringify({ p1: "Ace" })
});
const logger = { warn: () => undefined };

function match(id: string, time: Date): Match {
  return {
    id, completedAt: time.toISOString(), opponentName: "Rivals", clubScore: 2, opponentScore: 1,
    result: "win", competitionType: "league", completed: true, raw: null,
    playerStats: [{ playerId: "p1", username: "PrivateTag", goals: 2, assists: 0, rating: 8 }]
  };
}

class Provider implements ClubsProvider {
  name = "test";
  matches: Match[] = [];
  error?: Error;
  calls = 0;
  async check() { return { ok: true, detail: "ok" }; }
  async getClub() { return { clubId: club.externalClubId, name: club.name, gamesPlayed: 10 }; }
  async getRecentMatches() {
    this.calls++;
    if (this.error) throw this.error;
    return this.matches;
  }
}

describe("dashboard manual session command integration", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;
  let provider: Provider;
  let now: Date;
  let job: PollMatchesJob;
  let commands: SessionCommandsJob;

  beforeAll(async () => { ctx = await createTestDatabase(); }, 60_000);
  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    await repo.acquireLock("fr3sh-bot-worker", "worker-a", 120);
    await ctx.db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2)", [admin, club.id]);
    await ctx.db.query("select set_config('request.jwt.claim.sub',$1,false)", [admin]);
    now = new Date();
    const old = match("old", new Date(now.getTime() - 600_000));
    await repo.initializeBaseline({ matches: [old], now: new Date(now.getTime() - 120_000).toISOString() });
    const members = await repo.getEaMemberState();
    await repo.processEaMemberPoll({
      at: now.toISOString(), expectedRevision: members.revision, errors: [], memberStats: [], careerStats: [],
      identities: [{ playerId: "p1", gamertag: "PrivateTag", characterName: "Ace", active: true,
        trusted: {}, milestoneBasis: {}, watchTargets: {} }], events: [], ttlMinutes: 360
    });
    provider = new Provider();
    provider.matches = [old];
    job = new PollMatchesJob(provider, repo, env);
    commands = new SessionCommandsJob(repo, job, "worker-a", env, logger);
  });

  async function request(type: string, key: string) {
    const result = await ctx.db.query<{ r: { id: string; duplicate: boolean; status: string } }>(
      "select dashboard_request_gaming_session_command($1,$2,$3) r", [club.id, type, key]);
    return result.rows[0]!.r;
  }

  async function queued() {
    return (await ctx.db.query<{ event_id: string }>(
      "select event_id from tweet_queue where event_id like 'session-%' order by event_id")).rows.map(row => row.event_id);
  }

  it("preserves an open session, persists active mode, and queues one pair after restart and duplicate requests", async () => {
    provider.matches.push(match("first", new Date(now.getTime() - 30_000)));
    await job.run(now);
    const original = (await repo.getState())?.session;
    expect(original?.active).toBe(true);

    const start = await request("start_session", "start-session-key");
    expect((await request("start_session", "start-session-key"))).toMatchObject({ id: start.id, duplicate: true });
    await commands.run(now);
    expect(provider.calls).toBe(2);
    expect((await repo.getState())?.session).toMatchObject({ id: original?.id, manualActive: true, matchIds: ["first"] });
    expect((await repo.getState())?.mode).toBe("ACTIVE");

    job = new PollMatchesJob(provider, new SupabaseRepository(ctx.client, club), env);
    commands = new SessionCommandsJob(repo, job, "worker-a", env, logger);
    const later = new Date(now.getTime() + 120_000);
    await job.run(later);
    expect((await repo.getState())?.session).toMatchObject({ id: original?.id, active: true, manualActive: true });
    expect(job.currentMode).toBe("ACTIVE");
    expect(job.getInterval(later)).toBe(env.ACTIVE_POLL_INTERVAL_MINUTES);

    provider.matches.push(match("final", new Date(later.getTime() - 10_000)));
    const end = await request("end_session_recap", "end-session-key");
    expect((await request("end_session_recap", "end-session-key"))).toMatchObject({ id: end.id, duplicate: true });
    const realAck = repo.acknowledgeGamingSessionCommand.bind(repo);
    const ack = vi.spyOn(repo, "acknowledgeGamingSessionCommand");
    let interrupted = false;
    ack.mockImplementation(async input => {
      if (input.commandType === "end_session_recap" && input.status === "applied" && !interrupted) {
        interrupted = true;
        throw new Error("worker stopped before acknowledgement");
      }
      return realAck(input);
    });
    await expect(commands.run(later)).rejects.toThrow("worker stopped");
    expect((await repo.getState())?.session).toMatchObject({ active: false, matchIds: ["first", "final"] });
    expect(await queued()).toEqual([`session-recap:${original!.id}`, `session-standouts:${original!.id}`]);
    ack.mockRestore();
    await repo.releaseLock("fr3sh-bot-worker", "worker-a");
    await repo.acquireLock("fr3sh-bot-worker", "worker-b", 120);
    repo = new SupabaseRepository(ctx.client, club);
    job = new PollMatchesJob(provider, repo, env);
    commands = new SessionCommandsJob(repo, job, "worker-b", env, logger);
    await commands.run(new Date(later.getTime() + 1000));
    expect(await queued()).toEqual([`session-recap:${original!.id}`, `session-standouts:${original!.id}`]);
    const dependency = await ctx.db.query<{event_id:string;depends_on_event_id:string}>(
      "select event_id,depends_on_event_id from tweet_queue where event_id=$1", [`session-standouts:${original!.id}`]);
    expect(dependency.rows[0]?.depends_on_event_id).toBe(`session-recap:${original!.id}`);
    expect((await request("end_session_recap", "end-session-key")).status).toBe("applied");
    await request("end_session_recap", "repeated-end-key");
    await commands.run(new Date(later.getTime() + 2000));
    expect(await queued()).toEqual([`session-recap:${original!.id}`, `session-standouts:${original!.id}`]);
    const state = await ctx.db.query<{mode:string}>("select mode from gaming_session_manual_state where club_id=$1", [club.id]);
    expect(state.rows[0]?.mode).toBe("automatic");
  });

  it("does not close a manual session or queue a recap when final synchronization fails", async () => {
    await request("start_session", "failure-start-key");
    await commands.run(now);
    const sessionId = (await repo.getState())?.session?.id;
    provider.error = new Error("EA unavailable");
    await request("end_session_recap", "failure-end-key");
    await commands.run(new Date(now.getTime() + 1000));
    expect((await repo.getState())?.session).toMatchObject({ id: sessionId, active: true, manualActive: true });
    expect((await request("end_session_recap", "failure-end-key")).status).toBe("failed");
    expect(await queued()).toEqual([]);
  });

  it("handles empty sessions and restores automatic mode without closing on return", async () => {
    await request("start_session", "empty-start-key");
    await commands.run(now);
    const id = (await repo.getState())?.session?.id;
    await request("return_to_automatic", "automatic-return-key");
    await commands.run(now);
    expect((await repo.getState())?.session).toMatchObject({ id, active: true });
    expect((await repo.getState())?.session?.manualActive).toBeFalsy();
    await request("end_session_recap", "empty-end-key");
    await commands.run(new Date(now.getTime() + 1000));
    expect((await repo.getState())?.session).toMatchObject({ id, active: false });
    expect(await queued()).toEqual([]);
  });

  it("restores an automatic session if the final poll is backed off", async () => {
    provider.matches.push(match("automatic", new Date(now.getTime() - 10_000)));
    await job.run(now);
    const id = (await repo.getState())?.session?.id;
    await repo.saveState({ backoffUntil: new Date(now.getTime() + 60_000).toISOString() });
    await request("end_session_recap", "backoff-end-key");
    await commands.run(new Date(now.getTime() + 1000));
    const state = await repo.getState();
    expect(state?.session).toMatchObject({ id, active: true });
    expect(state?.session?.manualActive).toBeFalsy();
    expect((await request("end_session_recap", "backoff-end-key")).status).toBe("failed");
    expect(await queued()).toEqual([]);
  });

  it("recovers a start interrupted after persisting the manual override", async () => {
    await request("start_session", "restart-start-key");
    const realAck = repo.acknowledgeGamingSessionCommand.bind(repo);
    const ack = vi.spyOn(repo, "acknowledgeGamingSessionCommand").mockImplementation(async input => {
      if (input.status === "applied") throw new Error("worker stopped");
      return realAck(input);
    });
    await expect(commands.run(now)).rejects.toThrow("worker stopped");
    const saved = (await repo.getState())?.session;
    expect(saved).toMatchObject({ active: true, manualActive: true });
    ack.mockRestore();
    await repo.releaseLock("fr3sh-bot-worker", "worker-a");
    await repo.acquireLock("fr3sh-bot-worker", "worker-b", 120);
    repo = new SupabaseRepository(ctx.client, club);
    job = new PollMatchesJob(provider, repo, env);
    commands = new SessionCommandsJob(repo, job, "worker-b", env, logger);
    await commands.run(new Date(now.getTime() + 1000));
    expect((await repo.getState())?.session).toMatchObject({ id: saved?.id, active: true, manualActive: true });
    expect((await request("start_session", "restart-start-key")).status).toBe("applied");
  });

  it("includes a recently completed match first discovered by the start poll", async () => {
    const recent = match("recent", new Date(now.getTime() - 10_000));
    provider.matches.push(recent);
    await request("start_session", "recent-start-key");
    await commands.run(now);
    expect((await repo.getState())?.session).toMatchObject({
      active: true, manualActive: true, startAt: recent.completedAt, matchIds: ["recent"]
    });
  });

  it("finalizes without queuing a recap when recap posting is disabled", async () => {
    const disabled = { ...env, POST_SESSION_RECAPS: false };
    job = new PollMatchesJob(provider, repo, disabled);
    commands = new SessionCommandsJob(repo, job, "worker-a", disabled, logger);
    provider.matches.push(match("disabled", new Date(now.getTime() - 10_000)));
    await request("start_session", "disabled-start-key");
    await commands.run(now);
    await request("end_session_recap", "disabled-end-key");
    await commands.run(new Date(now.getTime() + 1000));
    expect((await repo.getState())?.session?.active).toBe(false);
    expect((await request("end_session_recap", "disabled-end-key")).status).toBe("applied");
    expect(await queued()).toEqual([]);
  });

  it("refuses to close a session after the worker loses its lock", async () => {
    await request("start_session", "lock-start-key");
    await commands.run(now);
    const id = (await repo.getState())!.session!.id;
    await repo.releaseLock("fr3sh-bot-worker", "worker-a");
    const active = (await repo.getState())!.session!;
    await expect(repo.saveManualSession({ ...active, manualActive: false }, "worker-a"))
      .rejects.toThrow(/WORKER_LOCK_REQUIRED/);
    await expect(repo.closeGamingSession(id, "worker-a", new Date(now.getTime() + 1000).toISOString()))
      .rejects.toThrow(/WORKER_LOCK_REQUIRED/);
    expect((await repo.getState())?.session).toMatchObject({ id, active: true, manualActive: true });
  });
});
