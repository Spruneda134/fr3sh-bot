import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { main } from "../src/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const CLUB = { id: "common-gen5:permissions", externalClubId: "permissions", name: "Test", platform: "common-gen5" };
const BASELINE = "2026-12-01T00:00:00.000Z";
const SESSION = {
  id: "permissions-session", startAt: "2026-12-20T10:00:00.000Z", active: true,
  matchIds: ["match-1"], wins: 1, draws: 0, losses: 0, goalsFor: 2, goalsAgainst: 1,
  cleanSheets: 0, recapQueued: false
};

describe("worker state database permissions", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;

  beforeAll(async () => { ctx = await createTestDatabase({ serviceRole: true }); }, 60_000);
  afterAll(async () => { await ctx.db.close(); });
  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, CLUB);
    await repo.ensureClub();
    await repo.initializeBaseline({ matches: [], now: BASELINE });
  });

  it("reproduces the owner-only test gap on V1.5.1 and fixes existing state with the additive migration", async () => {
    const old = await createTestDatabase({
      serviceRole: true,
      throughMigration: "20261226000000_v151_automatic_session_shortcuts.sql"
    });
    try {
      const oldRepo = new SupabaseRepository(old.client, CLUB);
      await oldRepo.ensureClub();
      await oldRepo.initializeBaseline({ matches: [], now: BASELINE });
      const owner = await old.db.query<{ r: { exists: boolean } }>(
        "select public.bot_get_state($1::jsonb) r", [JSON.stringify({ club_id: CLUB.id })]);
      expect(owner.rows[0]?.r.exists).toBe(true);
      await expect(oldRepo.getState()).rejects.toThrow(/permission denied for table gaming_session_commands/i);

      const migration = readFileSync(join(process.cwd(), "supabase", "migrations", "20261227000000_v152_worker_state_permissions.sql"), "utf8");
      await old.db.exec(migration);
      expect(await oldRepo.getState()).toMatchObject({ baselineEstablishedAt: BASELINE });
    } finally {
      await old.db.close();
    }
  }, 60_000);

  it("returns the full state, active session and poll boost under service_role", async () => {
    await repo.saveSession(SESSION);
    await repo.saveState({
      mode: "ACTIVE", lastDetectedMatchAt: "2026-12-20T10:05:00.000Z",
      backoffUntil: "2026-12-20T10:10:00.000Z", consecutiveFailures: 2
    });
    await ctx.db.query(`update public.bot_state set last_processed_match_id='match-1',
      last_processed_match_at='2026-12-20T10:04:00Z' where club_id=$1`, [CLUB.id]);
    await ctx.db.query(`insert into public.gaming_session_commands
      (club_id,command_type,idempotency_key,status,requested_at,first_processing_at)
      values ($1,'start_session','state-test','processing',$2,$3)`,
    [CLUB.id, "2026-12-20T10:01:00Z", "2026-12-20T10:02:00Z"]);
    const result = await ctx.client.rpc("bot_get_state", { p: { club_id: CLUB.id } });
    expect(result.error).toBeNull();
    expect(result.data).toEqual({
      exists: true, activationAt: BASELINE, mode: "ACTIVE",
      lastDetectedMatchAt: "2026-12-20T10:05:00.000Z",
      pollBoostAt: "2026-12-20T10:02:00.000Z",
      lastProcessedMatchId: "match-1", lastProcessedMatchAt: "2026-12-20T10:04:00.000Z",
      baselineEstablishedAt: BASELINE, baselineMatchCount: 0,
      backoffUntil: "2026-12-20T10:10:00.000Z", consecutiveFailures: 2,
      session: { ...SESSION, coverageIncomplete: false }
    });
    await ctx.db.query(`insert into public.gaming_session_commands
      (club_id,command_type,idempotency_key,status,requested_at)
      values ($1,'end_session_recap','end-test','applied',$2)`, [CLUB.id, "2026-12-20T10:03:00Z"]);
    expect((await repo.getState())?.pollBoostAt).toBeUndefined();
    await ctx.db.query(`insert into public.gaming_session_commands
      (club_id,command_type,idempotency_key,status,requested_at)
      values ($1,'start_session','fallback-test','processing',$2)`, [CLUB.id, "2026-12-20T10:04:00Z"]);
    expect((await repo.getState())?.pollBoostAt).toBe("2026-12-20T10:04:00.000Z");
  });

  it("returns exists false for a missing club state", async () => {
    const result = await ctx.client.rpc("bot_get_state", { p: { club_id: "missing" } });
    expect(result).toEqual({ data: { exists: false }, error: null });
  });

  it("does not return a different club's session referenced by the state", async () => {
    await ctx.db.query("insert into public.clubs(id,external_club_id,name,platform) values($1,$2,$3,$4)",
      ["other-club", "other", "Other", "common-gen5"]);
    await ctx.db.query("insert into public.gaming_sessions(id,club_id,start_at) values($1,$2,$3)",
      ["other-session", "other-club", BASELINE]);
    await ctx.db.query("update public.bot_state set active_session_id='other-session' where club_id=$1", [CLUB.id]);
    expect((await repo.getState())?.session).toBeUndefined();
  });

  it("denies public roles and direct access to all protected V1.5 tables", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      await expect(ctx.db.transaction(async tx => {
        await tx.exec(`set local role ${role}`);
        await tx.query("select public.bot_get_state($1::jsonb)", [JSON.stringify({ club_id: CLUB.id })]);
      })).rejects.toThrow(/permission denied for function bot_get_state/i);
    }
    for (const role of ["anon", "authenticated", "service_role"] as const) {
      for (const table of ["gaming_session_commands", "gaming_session_manual_state", "player_performance_reports"] as const) {
        await expect(ctx.db.transaction(async tx => {
          await tx.exec(`set local role ${role}`);
          await tx.query(`select * from public.${table}`);
        })).rejects.toThrow(/permission denied for table/i);
        const privileges = await ctx.db.query<{ has_access: boolean; rls: boolean }>(
          `select has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') has_access,
            (select relrowsecurity from pg_class where oid=$2::regclass) rls`,
          [role, `public.${table}`]);
        expect(privileges.rows[0]).toEqual({ has_access: false, rls: true });
      }
    }
    const settings = await ctx.db.query<{ prosecdef: boolean; proconfig: string[] }>(
      "select prosecdef,proconfig from pg_proc where oid='public.bot_get_state(jsonb)'::regprocedure");
    expect(settings.rows[0]).toEqual({ prosecdef: true, proconfig: ['search_path=""'] });
  });

  it("runs the other V1.5 session RPCs as service_role without direct access to protected tables", async () => {
    await repo.saveSession(SESSION);
    expect(await repo.getGamingSession(SESSION.id)).toMatchObject({ id: SESSION.id, active: true });
    expect(await repo.acquireLock("fr3sh-bot-worker", "permissions-worker", 120)).toBe(true);
    await repo.saveManualSession(SESSION, "permissions-worker");
    const inserted = await ctx.db.query<{ id: string }>(`insert into public.gaming_session_commands
      (club_id,command_type,idempotency_key,status) values ($1,'start_session','command-test','pending')
      returning id`, [CLUB.id]);
    const id = inserted.rows[0]!.id;
    expect(await repo.getGamingSessionCommands()).toMatchObject([{ id, status: "pending" }]);
    const command = { commandId: id, workerId: "permissions-worker", commandType: "start_session" as const, sessionId: SESSION.id };
    expect(await repo.acknowledgeGamingSessionCommand({ ...command, status: "processing" })).toBe(true);
    expect(await repo.acknowledgeGamingSessionCommand({ ...command, status: "applied" })).toBe(true);
    expect((await repo.getState())?.pollBoostAt).toBeDefined();
    expect(await repo.closeGamingSession(SESSION.id, "permissions-worker", "2026-12-20T11:00:00.000Z"))
      .toMatchObject({ id: SESSION.id, active: false });
  });

  it("uses the V1.5 match projection through the service-role worker RPC", async () => {
    await ctx.db.query(`insert into public.matches
      (id,club_id,completed_at,opponent_name,club_score,opponent_score,result,competition_type,raw)
      values ('match-a',$1,$2,'Rival',2,1,'win','league',$3::jsonb)`,
    [CLUB.id, BASELINE, JSON.stringify({ playerPositions: { "player-a": "ST" } })]);
    await ctx.db.exec("insert into public.players(id,username) values ('player-a','Player')");
    await ctx.db.exec("insert into public.player_match_stats(match_id,player_id,goals) values ('match-a','player-a',2)");
    expect(await repo.getMatches(10)).toMatchObject([{
      id: "match-a", playerStats: [{ playerId: "player-a", goals: 2, matchPosition: "ST" }]
    }]);
  });

  it("completes real worker initialization with every RPC executed under service_role", async () => {
    const calls: string[] = [];
    const failures: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.hostname !== "project.invalid" || typeof init?.body !== "string") throw new Error("Unexpected request");
      const name = url.pathname.split("/").pop() ?? "";
      calls.push(name);
      const result = await ctx.client.rpc(name, JSON.parse(init.body) as Record<string, unknown>);
      if (result.error) failures.push(`${name}: ${result.error.message}`);
      return new Response(JSON.stringify(result.error ?? result.data), {
        status: result.error ? 400 : 200, headers: { "content-type": "application/json" }
      });
    };
    const env = loadEnv({
      NODE_ENV: "production", LOG_LEVEL: "silent", CLUB_ID: CLUB.externalClubId, CLUB_PLATFORM: CLUB.platform,
      SUPABASE_URL: "https://project.invalid", SUPABASE_SECRET_KEY: "test-secret", FC_DATA_PROVIDER: "mock",
      DRY_RUN: "true", BOT_ENABLED: "false", OBSERVABILITY_ENABLED: "true"
    });
    const previousExitCode = process.exitCode;
    const worker = await main({ env, fetcher, installSignalHandlers: false });
    try {
      expect(worker).toBeDefined();
      expect(calls).toContain("bot_acquire_lock");
      expect(calls).toContain("bot_get_state");
      expect(calls).toContain("bot_get_gaming_session_commands");
    } finally {
      await worker?.shutdown("TEST");
      process.exitCode = previousExitCode;
    }
    expect(failures).toEqual([]);
  }, 30_000);
});
