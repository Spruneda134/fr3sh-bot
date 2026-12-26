import { beforeAll,describe,expect,it } from "vitest";
import { createTestDatabase } from "./helpers/pglite.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";

let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
const club="common-gen5:55725";
const other="common-gen5:999";
const admin="11111111-1111-1111-1111-111111111111";
const outsider="22222222-2222-2222-2222-222222222222";

beforeAll(async()=>{
  ({db}=await createTestDatabase());
  await db.exec(`
    insert into clubs(id,external_club_id,name,platform) values
      ('${club}','55725','Fr3sh FC','common-gen5'),
      ('${other}','999','Other FC','common-gen5');
  `);
});

describe("dashboard live and runtime migrations",()=>{
  it("executes V2.0.1 public projections with preferred names and separate EA totals",async()=>{
    await db.exec(`
      insert into players(id,username,position) values
        ('p1','UwU_Unknown','Forward'),
        ('p2','fr3sh_Cactus407','Midfielder')
      on conflict(id) do update set username=excluded.username, position=excluded.position;
      insert into ea_player_identities(club_id,player_id,gamertag,character_name,active,trusted)
      values
        ('${club}','p1','UwU_Unknown','Ramirez',true,'{}'::jsonb),
        ('${club}','p2','fr3sh_Cactus407','La Bomba',true,'{}'::jsonb)
      on conflict(club_id,player_id) do update set character_name=excluded.character_name,active=excluded.active,gamertag=excluded.gamertag;
      insert into player_career_stats(club_id,player_id,source,matches_played,goals,assists,rating_sum,rating_known_matches,as_of)
      values
        ('${club}','p1','ea_reported',788,420,120,240,30,now()),
        ('${club}','p2','ea_reported',600,95,260,210,28,now())
      on conflict(club_id,player_id,source) do update set matches_played=excluded.matches_played,goals=excluded.goals,assists=excluded.assists;
      insert into matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,result,competition_type,raw)
      values
        ('m1','${club}',now()-interval '2 days','Northbridge',4,1,'win','league','{}'::jsonb),
        ('m2','${club}',now()-interval '1 day','Atlas',2,2,'draw','league','{}'::jsonb)
      on conflict(id) do update set club_score=excluded.club_score;
      insert into player_match_stats(match_id,player_id,goals,assists,rating,passes,pass_attempts,tackles,interceptions,saves,clean_sheet,player_of_the_match)
      values
        ('m1','p1',3,1,9.2,40,50,3,2,0,false,true),
        ('m2','p1',1,2,8.8,35,44,2,1,0,false,false),
        ('m2','p2',0,3,8.6,52,61,5,4,0,true,false)
      on conflict(match_id,player_id) do update set goals=excluded.goals,assists=excluded.assists;
      insert into club_snapshots(club_id,snapshot_at,division,season,games_played,wins,draws,losses,goals_for,goals_against,source,raw)
      values ('${club}',now(),3,6,788,410,180,198,1420,900,'ea','{"skillRating":1850,"promotions":4,"relegations":2,"goalsFor":1420,"goalsAgainst":900}'::jsonb)
      on conflict do nothing;
    `);
    await db.exec("set role anon");
    try {
      const squad=await db.query<{r:{total:number;players:Array<{preferredName:string;eaMatches:number}>}}>(
        "select public_list_players(25,0,null) r");
      expect(squad.rows[0]?.r.total).toBeGreaterThanOrEqual(2);
      expect(squad.rows[0]?.r.players.map(p=>p.preferredName)).toContain("Ramirez");
      expect(squad.rows[0]?.r.players.map(p=>p.preferredName)).toContain("La Bomba");
      expect(squad.rows[0]?.r.players.find(p=>p.preferredName==="Ramirez")?.eaMatches).toBe(788);

      const overview=await db.query<{r:{eaSnapshot:{matchesPlayed:number};totals:{matchesPlayed:number}}}>(
        "select public_club_overview() r");
      expect(overview.rows[0]?.r.eaSnapshot.matchesPlayed).toBe(788);
      expect(overview.rows[0]?.r.totals.matchesPlayed).toBe(2);

      const leaderboard=await db.query<{r:{rows:Array<{name:string}>}}>(
        "select public_leaderboard('goals','all',null,null) r");
      expect(leaderboard.rows[0]?.r.rows.map(p=>p.name)).toContain("Ramirez");

      const compare=await db.query<{r:{players:Array<{name:string}>}}>(
        "select public_player_comparison('p1','p2') r");
      expect(compare.rows[0]?.r.players.map(p=>p.name)).toContain("La Bomba");
    } finally {
      await db.exec("reset role");
    }
  });

  it("rejects anonymous and unauthorized users",async()=>{
    await db.exec("select set_config('request.jwt.claim.sub','',false)");
    const result=await db.query<{r:unknown}>("select dashboard_get_overview($1) r",[club]);
    expect(result.rows[0]?.r).toBeNull();
  });

  it("isolates clubs and exposes only authorized live data",async()=>{
    await db.exec(`insert into dashboard_administrators(auth_user_id,club_id) values('${admin}','${club}')`);
    await db.exec(`select set_config('request.jwt.claim.sub','${outsider}',false)`);
    const outsiderResult=await db.query<{r:unknown}>("select dashboard_get_overview($1) r",[club]);
    expect(outsiderResult.rows[0]?.r).toBeNull();

    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    const authorized=await db.query<{r:unknown}>("select dashboard_get_overview($1) r",[club]);
    expect(authorized.rows[0]?.r).toBeTruthy();
  });

  it("authorizes and deduplicates session commands by club",async()=>{
    await db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2) on conflict do nothing",[admin,club]);
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    const first = await db.query<{r:{id:string;duplicate:boolean}}>("select dashboard_request_gaming_session_command($1,$2,$3) r",
      [club,"start_session","test-session-key"]);
    const duplicate = await db.query<{r:{id:string;duplicate:boolean}}>("select dashboard_request_gaming_session_command($1,$2,$3) r",
      [club,"start_session","test-session-key"]);
    expect(duplicate.rows[0]?.r).toMatchObject({id:first.rows[0]?.r.id,duplicate:true});
    await expect(db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
      [club,"end_session_recap","test-session-key"])).rejects.toThrow(/IDEMPOTENCY_KEY_CONFLICT/);
    await expect(db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
      [club,"end_session_recap","another-session-key"])).rejects.toThrow(/CONTRADICTORY_PENDING_COMMAND/);
    await expect(db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
      [other,"start_session","test-session-key"])).rejects.toThrow(/UNAUTHORIZED/);
    await db.query("delete from gaming_session_commands where club_id=$1",[club]);
  });

  it("enforces roles and administrator access for session commands and audits accepted requests",async()=>{
    await db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2) on conflict do nothing",[admin,club]);
    await db.exec("set role anon");
    try {
      await expect(db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
        [club,"start_session","anonymous-session-key"])).rejects.toThrow(/permission denied/i);
    } finally { await db.exec("reset role"); }
    await db.exec(`select set_config('request.jwt.claim.sub','${outsider}',false); set role authenticated`);
    try {
      await expect(db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
        [club,"start_session","outsider-session-key"])).rejects.toThrow(/UNAUTHORIZED/);
      await expect(db.query("select * from gaming_session_commands")).rejects.toThrow(/permission denied/i);
    } finally { await db.exec("reset role"); }
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false); set role authenticated`);
    try {
      await db.query("select dashboard_request_gaming_session_command($1,$2,$3)",
        [club,"start_session","audited-session-key"]);
    } finally { await db.exec("reset role"); }
    const audit=await db.query<{n:number}>(
      "select count(*)::int n from runtime_configuration_audit where club_id=$1 and auth_user_id=$2 and setting_key='MANUAL_GAMING_SESSION'",
      [club,admin]);
    expect(audit.rows[0]?.n).toBeGreaterThanOrEqual(1);
    await db.query("delete from gaming_session_commands where club_id=$1",[club]);
  });

  it("uses supported current-season observations and marks unsupported values unverified",async()=>{
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    await db.query(`insert into division_observations(club_id,observed_at,source,raw_division,valid)
      values ($1,now()-interval '2 minutes','currentSeasonLeaderboard/search','4'::jsonb,true),
             ($1,now()-interval '1 minute','allTimeLeaderboard/search','5'::jsonb,true)`,[club]);
    const first = await db.query<{r:{division:{division:string;status:string}}}>("select dashboard_get_overview($1) r",[club]);
    expect(first.rows[0]?.r.division).toMatchObject({division:"Division 3",status:"verified"});
    await db.query(`insert into division_observations(club_id,observed_at,source,raw_division,valid)
      values ($1,now(),'currentSeasonLeaderboard/search','7'::jsonb,true)`,[club]);
    const unsupported = await db.query<{r:{division:{division?:string;status:string}}}>("select dashboard_get_overview($1) r",[club]);
    expect(unsupported.rows[0]?.r.division.status).toBe("unverified");
    expect(unsupported.rows[0]?.r.division.division).toBeUndefined();
  });

  it("applies runtime updates atomically and records audit history",async()=>{
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    const update=await db.query<{r:unknown}>(
      "select dashboard_update_runtime_config($1,$2,$3::jsonb) r",
      [club,0,JSON.stringify({BOT_ENABLED:true,POST_SESSION_RECAPS:false})]
    );
    expect(update.rows[0]?.r).toBeTruthy();
    const controls=await db.query<{r:{audit:Array<unknown>;overrides:Record<string,unknown>;revision:number}}>(
      "select dashboard_get_controls($1) r",[club]
    );
    expect(controls.rows[0]?.r.revision).toBe(1);
    expect(controls.rows[0]?.r.overrides.POST_SESSION_RECAPS).toBe(false);
    expect(controls.rows[0]?.r.audit.length).toBeGreaterThan(0);
  });

  it("rejects unsupported settings and revision conflicts",async()=>{
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,1,JSON.stringify({SUPABASE_SECRET_KEY:"never-allow"})
    ])).rejects.toThrow();
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,0,JSON.stringify({DRY_RUN:false})
    ])).rejects.toThrow();
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,null,JSON.stringify({DRY_RUN:false})
    ])).rejects.toThrow(/REVISION_CONFLICT/);
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,1,JSON.stringify({BOT_ENABLED:"false"})
    ])).rejects.toThrow(/INVALID_SETTING_VALUE/);
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,1,JSON.stringify({QUEUE_CHECK_INTERVAL_SECONDS:0.1})
    ])).rejects.toThrow(/INVALID_SETTING_VALUE/);
    await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",[
      club,1,JSON.stringify({MAX_TWEETS_PER_DAY:1.5})
    ])).rejects.toThrow(/INVALID_SETTING_VALUE/);
    await expect(db.query("select dashboard_reset_runtime_setting($1,$2,$3)",[
      club,null,"BOT_ENABLED"
    ])).rejects.toThrow(/REVISION_CONFLICT/);
  });

  it("persists worker acknowledgements with the worker identifier", async () => {
    const ctx = await createTestDatabase();
    const repo = new SupabaseRepository(ctx.client, { id:club, externalClubId:"55725", name:"Fr3sh FC", platform:"common-gen5" });
    try {
      await repo.ensureClub();
      await repo.acknowledgeRuntimeConfiguration({ revision:2, workerId:"worker-test", status:"applied" });
      const result = await ctx.db.query<{worker_id:string;revision:string;status:string}>(
        "select worker_id,revision,status from runtime_configuration_applications where club_id=$1", [club]
      );
      expect(result.rows).toMatchObject([{worker_id:"worker-test",revision:2,status:"applied"}]);
    } finally {
      await ctx.db.close();
    }
  });

  it("enforces database roles, club scope and administrator revocation", async () => {
    await db.exec("set role anon");
    try {
      await expect(db.query("select dashboard_get_overview($1)",[club])).rejects.toThrow(/permission denied/i);
      await expect(db.query("select bot_get_runtime_configuration($1::jsonb)",[JSON.stringify({club_id:club})]))
        .rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec("reset role");
    }
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false); set role authenticated`);
    try {
      const result = await db.query<{r:unknown}>("select dashboard_get_overview($1) r",[other]);
      expect(result.rows[0]?.r).toBeNull();
      await expect(db.query("select dashboard_update_runtime_config($1,$2,$3::jsonb)",
        [other,0,JSON.stringify({BOT_ENABLED:false})])).rejects.toThrow(/UNAUTHORIZED/);
    } finally {
      await db.exec("reset role");
    }
    await db.query("delete from dashboard_administrators where auth_user_id=$1 and club_id=$2",[admin,club]);
    await db.exec("set role authenticated");
    try {
      const result = await db.query<{r:unknown}>("select dashboard_get_overview($1) r",[club]);
      expect(result.rows[0]?.r).toBeNull();
    } finally {
      await db.exec("reset role");
      await db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2)",[admin,club]);
    }
  });

  it("does not report unsafe budget totals as evaluated", async () => {
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    await expect(db.query("select dashboard_evaluate_budget($1)",[club]))
      .rejects.toThrow(/BUDGET_EVALUATION_UNAVAILABLE/);
  });

  it("validates and audits club-scoped manual expenses and budgets", async () => {
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false); set role authenticated`);
    const expense={provider:"railway",amount:25,periodStart:"2026-12-01T00:00:00Z",periodEnd:"2027-01-01T00:00:00Z"};
    try {
      await expect(db.query("select dashboard_save_manual_expense($1,$2::jsonb)",[other,JSON.stringify(expense)])).rejects.toThrow(/UNAUTHORIZED/);
      await expect(db.query("select dashboard_save_manual_expense($1,$2::jsonb)",[club,JSON.stringify({...expense,periodEnd:expense.periodStart})])).rejects.toThrow(/INVALID_EXPENSE/);
      await expect(db.query("select dashboard_save_manual_expense($1,$2::jsonb)",[club,JSON.stringify({...expense,amount:-1})])).rejects.toThrow(/INVALID_EXPENSE/);
      await expect(db.query("select dashboard_set_budget($1,$2::jsonb)",[club,JSON.stringify({monthlyBudget:null})])).rejects.toThrow();
      const saved=await db.query<{r:{id:string}}>("select dashboard_save_manual_expense($1,$2::jsonb) r",[club,JSON.stringify(expense)]);
      const id=saved.rows[0]!.r.id;
      await expect(db.query("select dashboard_correct_manual_expense($1,$2,$3::jsonb)",[other,id,JSON.stringify(expense)])).rejects.toThrow(/UNAUTHORIZED/);
      await db.query("select dashboard_correct_manual_expense($1,$2,$3::jsonb)",[club,id,JSON.stringify({...expense,amount:30})]);
      await db.query("select dashboard_set_budget($1,$2::jsonb)",[club,JSON.stringify({monthlyBudget:100})]);
      await expect(db.query("delete from infrastructure_billing_audit where club_id=$1",[club])).rejects.toThrow(/permission denied/i);
      const billing=await db.query<{r:{entries:Array<{amount:number}>}}>("select dashboard_get_billing($1) r",[club]);
      expect(billing.rows[0]?.r.entries[0]?.amount).toBe(30);
    } finally { await db.exec("reset role"); }
    const audit=await db.query<{action:string;previous_value:{amount:number}|null;new_value:{amount:number}}>(
      "select action,previous_value,new_value from infrastructure_billing_audit where club_id=$1 order by id",[club]);
    expect(audit.rows.map(row=>row.action)).toEqual(["create_manual_expense","correct_manual_expense","set_monthly_budget"]);
    expect(audit.rows[1]?.previous_value?.amount).toBe(25);
    expect(audit.rows[1]?.new_value.amount).toBe(30);
  });

  it("does not return notification recipient or body fields",async()=>{
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    await db.query(`insert into notification_outbox(
      club_id,notification_type,status,subject,html_body,text_body,from_email,to_emails,cooldown_key,idempotency_key
    ) values($1,'test','pending','safe subject','sensitive-html','sensitive-text','sensitive-from',
      '["sensitive-recipient"]'::jsonb,'test-cooldown','test-idempotency')`,[club]);
    const result=await db.query<{r:unknown}>("select dashboard_get_notifications($1,50,0) r",[club]);
    const projection = JSON.stringify(result.rows[0]?.r);
    expect(projection).toContain("safe subject");
    expect(projection).not.toContain("sensitive-");
    await db.exec(`select set_config('request.jwt.claim.sub','${outsider}',false); set role authenticated`);
    try {
      const unauthorized=await db.query<{r:unknown}>("select dashboard_get_notifications($1,50,0) r",[club]);
      expect(unauthorized.rows[0]?.r).toBeNull();
    } finally { await db.exec("reset role"); }
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    const invalid=await db.query<{r:unknown}>("select dashboard_get_notifications($1,101,0) r",[club]);
    expect(invalid.rows[0]?.r).toBeNull();
  });

  it("does not expose arbitrary bot settings", async () => {
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    await db.query("insert into bot_settings(club_id,settings) values($1,$2::jsonb) on conflict(club_id) do update set settings=excluded.settings",
      [club,JSON.stringify({secret:"sensitive-sentinel"})]);
    const result = await db.query<{r:unknown}>("select dashboard_get_settings($1) r",[club]);
    expect(JSON.stringify(result.rows[0]?.r)).not.toContain("sensitive-sentinel");
  });

  it("limits the historical anomaly filter to the affected club", async () => {
    await db.query("insert into dashboard_administrators(auth_user_id,club_id) values($1,$2)",[outsider,other]);
    await db.query(`insert into api_metric_buckets(club_id,bucket_start_at,service,operation,requests)
      values($1,'2026-12-20T12:00:00Z','supabase','rpc.bot_get_incidents',1),
            ($2,'2026-12-20T12:00:00Z','supabase','rpc.bot_get_incidents',1)`,[club,other]);
    const metrics = async (target: string, include: boolean) => (await db.query<{r:unknown[]}>(
      "select dashboard_get_metrics($1,'2026-12-20T00:00:00Z','2026-12-21T00:00:00Z',$2) r",[target,include]
    )).rows[0]?.r;
    await db.exec(`select set_config('request.jwt.claim.sub','${admin}',false)`);
    expect(await metrics(club,false)).toHaveLength(0);
    expect(await metrics(club,true)).toHaveLength(1);
    await db.exec(`select set_config('request.jwt.claim.sub','${outsider}',false)`);
    expect(await metrics(other,false)).toHaveLength(1);
  });
});
