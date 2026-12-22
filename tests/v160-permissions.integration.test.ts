import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "./helpers/pglite.js";

const club = "v160-club";
const other = "v160-other";
const admin = "11111111-1111-1111-1111-111111111111";
const outsider = "22222222-2222-2222-2222-222222222222";

describe("V1.6 database permissions and incident transitions", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let incidentId: string;

  beforeAll(async () => {
    ctx = await createTestDatabase({ serviceRole: true });
    await ctx.db.query(`insert into public.clubs(id,external_club_id,name,platform)
      values ($1,'1','One','common-gen5'),($2,'2','Two','common-gen5')`, [club, other]);
    await ctx.db.query("insert into public.dashboard_administrators(auth_user_id,club_id) values ($1,$2)", [admin, club]);
    const result = await ctx.db.query<{ id: string }>(`insert into public.operational_incidents
      (club_id,fingerprint,category,severity,status,title,description,service,first_occurrence_at,latest_occurrence_at)
      values ($1,'gap','match_coverage_gap','high','active','Gap','Gap','EA',now(),now()) returning id`, [club]);
    incidentId = result.rows[0]!.id;
  }, 60_000);
  afterAll(async () => { await ctx.db.close(); });

  async function callAs(role: "authenticated" | "anon" | "service_role", user: string, sql: string, params: unknown[]) {
    return ctx.db.transaction(async tx => {
      await tx.exec(`set local role ${role}`);
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
      return tx.query<{ r: unknown }>(sql, params);
    });
  }
  const action = "select public.dashboard_mutate_incident($1,$2::uuid,$3,$4) r";

  it("denies anonymous, unauthorized and cross-club mutations", async () => {
    await expect(callAs("anon", "", action, [club, incidentId, "acknowledged", null])).rejects.toThrow(/permission denied/i);
    await expect(callAs("authenticated", outsider, action, [club, incidentId, "acknowledged", null])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(callAs("authenticated", admin, action, [other, incidentId, "acknowledged", null])).rejects.toThrow(/UNAUTHORIZED/);
  });

  it("keeps the worker condition active through acknowledgement, manual resolution and archive", async () => {
    for (const [step, expected] of [["acknowledged","acknowledged"],["resolved","resolved"],["archived","archived"],["reopened","active"]] as const) {
      const result = await callAs("authenticated", admin, action, [club, incidentId, step, "reviewed"]);
      expect(result.rows[0]?.r).toMatchObject({ status: expected });
      const stored = await ctx.db.query<{ status:string }>("select status from public.operational_incidents where id=$1", [incidentId]);
      expect(stored.rows[0]?.status).toBe("active");
      const dashboard = await callAs("authenticated", admin, "select public.dashboard_get_incidents($1,$2) r", [club, expected]);
      expect(dashboard.rows[0]?.r).toEqual(expect.arrayContaining([expect.objectContaining({ id: incidentId, status: expected })]));
    }
    const audit = await ctx.db.query<{ action: string; auth_user_id: string; resolution_note: string }>(
      "select action,auth_user_id,resolution_note from public.incident_actions where incident_id=$1 order by created_at,id", [incidentId]);
    expect(audit.rows).toHaveLength(4);
    expect(audit.rows.every(row => row.auth_user_id === admin && row.resolution_note === "reviewed")).toBe(true);
    await expect(callAs("authenticated", admin, action, [club, incidentId, "archived", null])).rejects.toThrow(/INVALID_INCIDENT_TRANSITION/);
  });

  it("does not allow the old preview-less approval RPC", async () => {
    const sql = "select public.dashboard_request_weekly_report_approval($1,$2,$3,true) r";
    await expect(callAs("anon", "", sql, [club,"2026-12-14","test-key-1"])).rejects.toThrow(/permission denied/i);
    await expect(callAs("authenticated", outsider, sql, [club,"2026-12-14","test-key-1"])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(callAs("authenticated", admin, sql, [club,"2026-12-14","test-key-1"])).rejects.toThrow(/WEEKLY_APPROVAL_PROCESSING_UNAVAILABLE/);
  });

  it("preserves the ongoing worker condition and creates a new occurrence after actual recovery", async () => {
    const signal = { fingerprint:"recurrence",category:"match_coverage_gap",severity:"high",title:"Gap",
      description:"Coverage gap",service:"EA",at:"2026-12-20T12:00:00Z" };
    const first = await ctx.client.rpc("bot_upsert_incident", { p:{ club_id:club,incident:signal } });
    expect(first.error).toBeNull();
    const firstId = (first.data as { id:string }).id;
    await callAs("authenticated", admin, action, [club,firstId,"acknowledged",null]);
    await callAs("authenticated", admin, action, [club,firstId,"resolved","Reviewed without recovering the matches"]);
    const repeated = await ctx.client.rpc("bot_upsert_incident", { p:{ club_id:club,incident:signal } });
    expect(repeated.data).toMatchObject({id:firstId,created:false});
    const resolved = await ctx.client.rpc("bot_resolve_incident_with_recovery", {
      p:{club_id:club,fingerprint:"recurrence",incident_id:firstId,at:"2026-12-21T12:00:00Z"}
    });
    expect(resolved.data).toMatchObject({resolved:1});
    const recurring = await ctx.client.rpc("bot_upsert_incident", { p:{ club_id:club,incident:signal } });
    expect(recurring.data).toMatchObject({created:true});
    expect((recurring.data as {id:string}).id).not.toBe(firstId);
  });

  it("protects new tables and restricts worker functions to service_role", async () => {
    for (const role of ["anon","authenticated","service_role"] as const) {
      for (const table of ["incident_actions","weekly_report_approval_commands","weekly_report_approval_previews","weekly_report_approval_audit"]) {
        await expect(callAs(role, admin, `select * from public.${table}`, [])).rejects.toThrow(/permission denied/i);
      }
    }
    for (const role of ["anon","authenticated"] as const) {
      await expect(callAs(role, admin, "select public.bot_get_weekly_report_approval_commands($1::jsonb) r", [JSON.stringify({club_id:club})]))
        .rejects.toThrow(/permission denied/i);
    }
    await ctx.db.query("insert into public.worker_locks(name,holder,expires_at) values('fr3sh-bot-worker','test-worker',now()+interval '5 minutes')");
    const commands = await callAs("service_role", "", "select public.bot_get_weekly_report_approval_commands($1::jsonb) r",
      [JSON.stringify({club_id:club,worker_id:"test-worker"})]);
    expect(commands.rows[0]?.r).toEqual([]);
    const settings = await ctx.db.query<{ prosecdef:boolean; proconfig:string[] }>(
      "select prosecdef,proconfig from pg_proc where oid='public.dashboard_mutate_incident(text,uuid,text,text)'::regprocedure");
    expect(settings.rows[0]).toEqual({ prosecdef:true, proconfig:['search_path=""'] });
  });
});
