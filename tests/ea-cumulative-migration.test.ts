import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestDatabase } from "./helpers/pglite.js";

describe("EA cumulative persistence", () => {
  it("backfills and replaces verified snapshots without changing archive totals", async () => {
    const { db } = await createTestDatabase({ throughMigration: "20270104000000_v201_public_accuracy.sql" });
    const club = "common-gen5:55725";
    const stats = { gamertag: "account", appearances: 100, goals: 200, assists: 50, averageRating: 8.1, playerOfTheMatch: 20 };
    const trusted = { appearances: 100, goals: 200, assists: 50, averageRating: 8.1, playerOfTheMatch: 20 };
    await db.query("insert into clubs(id,external_club_id,name,platform) values($1,'55725','Club','common-gen5')", [club]);
    await db.exec(`
      insert into players(id,username) values ('player','account'),('outsider','other');
      insert into matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,result,competition_type,raw)
        values ('match','${club}','2026-12-01T00:00:00Z','Opponent',1,0,'win','league','{}');
      insert into player_match_stats(match_id,player_id,goals,assists) values ('match','player',1,0);
    `);
    await db.query(`insert into ea_player_identities(club_id,player_id,gamertag,character_name,trusted)
      values($1,'player','account','Player',$2::jsonb)`, [club, JSON.stringify(trusted)]);
    await db.query(`insert into player_career_stats(club_id,player_id,source,matches_played,goals,as_of)
      values($1,'player','bot_tracked',1,1,'2026-12-01T00:00:00Z')`, [club]);
    await db.query(`insert into ea_member_polls(club_id,observed_at,member_stats,career_stats)
      values($1,'2026-12-02T00:00:00Z',$2::jsonb,$2::jsonb)`, [club, JSON.stringify([stats])]);
    await db.exec(readFileSync(join(process.cwd(), "supabase", "migrations", "20270105000000_v202_ea_cumulative.sql"), "utf8"));

    const getRows = async () => (await db.query<{
      source: string; matches_played: number; goals: number; ea_average_rating: string | null;
      rating_sum: string | null; rating_known_matches: number; as_of: Date;
    }>("select source,matches_played,goals,ea_average_rating,rating_sum,rating_known_matches,as_of from player_career_stats where player_id='player' order by source")).rows;
    expect(await getRows()).toMatchObject([
      { source: "bot_tracked", matches_played: 1, goals: 1 },
      { source: "ea_reported", matches_played: 100, goals: 200, rating_sum: null, rating_known_matches: 0 }
    ]);
    await db.exec(`
      insert into clubs(id,external_club_id,name,platform) values ('other-club','999','Other','common-gen5');
      insert into players(id,username) values ('second','account2');
      insert into matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,result,competition_type,raw)
        values ('current','${club}',now(),'Opponent',1,0,'win','league','{}'),
          ('earlier','${club}','2026-11-24','Opponent',1,0,'win','league','{}'),
          ('other-match','other-club',now(),'Other private opponent',1,0,'win','league','{}');
      insert into player_match_stats(match_id,player_id,goals,assists)
        values ('current','second',0,2),('current','player',0,0),('earlier','player',0,0),('other-match','player',9999,9999),('other-match','outsider',1,0);
      update player_match_stats set saves=2 where match_id='match' and player_id='player';
      insert into ea_player_identities(club_id,player_id,gamertag,character_name,trusted)
        values ('${club}','second','account2','Second','{}');
      insert into player_career_stats(club_id,player_id,source,matches_played,goals,assists,ea_average_rating,as_of)
        values ('${club}','second','ea_reported',80,3,300,7.5,'2026-12-02T00:00:00Z');
      insert into division_observations(club_id,observed_at,source,raw_division,valid)
        values ('${club}',now()-interval '2 hours','currentSeasonLeaderboard/search','1'::jsonb,true),
          ('${club}',now()-interval '1 hour','currentSeasonLeaderboard/search','4'::jsonb,true),
          ('${club}',now(),'currentSeasonLeaderboard/search','7'::jsonb,true);
      insert into gaming_sessions(id,club_id,start_at,end_at,active,match_ids,recap_queued,coverage_incomplete)
        values ('session','${club}','2026-12-01','2026-12-02',false,'["match"]',true,false),
          ('incomplete','${club}','2026-12-02','2026-12-03',false,'["match"]',true,true),
          ('cross-club','${club}','2026-12-02','2026-12-03',false,'["match","other-match"]',true,false),
          ('unfinalized','${club}','2026-11-30','2026-12-01',false,'["match"]',true,false);
      insert into weekly_recap_runs(club_id,week_key,interval_start_at,interval_end_at,scheduled_at,status,match_count,match_ids,last_checked_at,reason)
        values ('${club}','2026-11-30','2026-11-30','2026-12-07','2026-12-07','queued',1,'["match"]',now(),'private reason'),
          ('${club}','2026-11-23','2026-11-23','2026-11-30','2026-11-30','queued',1,'["earlier"]',now(),'private reason'),
          ('${club}','2026-12-07','2026-12-07','2026-12-14','2026-12-14','queued',1,'["match"]',now(),'private reason');
      insert into detected_events(id,club_id,event_type,priority,status,data) values
        ('session-recap:session','${club}','SESSION_RECAP',1,'queued',
          '{"matchIds":["match"],"performanceModel":"fr3sh-player-v2","performance":[{"playerId":"player","name":"Unsafe","rank":1,"score":86,"components":{"secret":"private diagnostic"}},{"playerId":"outsider","rank":2,"score":70}]}'),
        ('weekly-recap:2026-11-30','${club}','WEEKLY_RECAP',1,'queued',
          '{"matchIds":["match"],"performanceModel":"fr3sh-player-v2","performance":[{"playerId":"player","rank":1,"score":86,"statistics":{"secret":"private diagnostic"}}]}'),
        ('weekly-recap:2026-12-07','${club}','WEEKLY_RECAP',1,'queued',
          '{"coverageIncomplete":true}');
      insert into player_performance_reports(club_id,report_type,report_period,model_version,ranking,standings,finalized_at)
        values ('${club}','weekly','2026-12-07','fr3sh-player-v2',
          '[{"playerId":"player","rank":1,"score":86}]','{"secret":"private standings"}',now()),
          ('${club}','weekly','2026-11-23','fr3sh-player-v2',
          '[{"playerId":"player","rank":1,"score":86}]','{}',now());
      insert into player_performance_reports(club_id,report_type,report_period,session_id,model_version,ranking,finalized_at)
        values ('${club}','session','cross-club','cross-club','fr3sh-player-v2',
          '[{"playerId":"player","rank":1,"score":86}]',now()),
          ('${club}','session','unfinalized','unfinalized','fr3sh-player-v2',
          '[{"playerId":"player","rank":1,"score":86}]',null);
    `);

    await db.exec("set role anon");
    try {
      const profile = await db.query<{ r: { eaReported: { matchesPlayed: number; goals: number; averageRating: number }; stats: { goals: number } } }>(
        "select public_get_player_profile('player','all',null,null) r");
      expect(profile.rows[0]?.r).toMatchObject({ eaReported: { matchesPlayed: 100, goals: 200, averageRating: 8.1 }, stats: { goals: 1 } });
      const directory = await db.query<{ r: { players: Array<{ id:string; goals:number; archive:{goals:number} }> } }>(
        "select public_list_players(25,0,null) r");
      expect(directory.rows[0]?.r.players.find(p=>p.id==="player")).toMatchObject({ goals:200, archive:{goals:1} });
      expect(directory.rows[0]?.r.players.some(p=>p.id==="outsider")).toBe(false);
      const leaders = await db.query<{ r: { rows: Array<{id:string}> } }>("select public_leaderboard('assists','ea',null,null) r");
      expect(leaders.rows[0]?.r.rows.map(p=>p.id)).toEqual(["second","player"]);
      const current = await db.query<{ r: { rows: Array<{id:string}> } }>("select public_leaderboard('assists','current_week',null,null) r");
      expect(current.rows[0]?.r.rows.map(p=>p.id)).toContain("second");
      const comparison = await db.query<{ r: { players: Array<{id:string; goals:number}> } }>("select public_player_comparison('player','second','ea') r");
      expect(comparison.rows[0]?.r.players).toMatchObject([{id:"player",goals:200},{id:"second",goals:3}]);
      const overview = await db.query<{r:{highestDivision:string;division:{label?:string};spotlight:{topScorer:{value:number}}}}>(
        "select public_club_overview() r");
      expect(overview.rows[0]?.r).toMatchObject({highestDivision:"Elite Division",spotlight:{topScorer:{value:200}}});
      expect(overview.rows[0]?.r.division.label).toBeUndefined();
      const archive = await db.query<{ r: { players: Array<{id:string; goals:number}> } }>("select public_player_comparison('player','second','archive') r");
      expect(archive.rows[0]?.r.players.find(p=>p.id==="player")?.goals).toBe(1);
      expect((await db.query<{ r: unknown }>("select public_get_player_profile('outsider','all',null,null) r")).rows[0]?.r).toBeNull();
      expect((await db.query<{ r: unknown }>("select public_get_player('outsider') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:unknown}>("select public_get_match('other-match') r")).rows[0]?.r).toEqual({match:null,players:[]});
      expect((await db.query<{r:{players:Array<{id:string}>}}>("select public_player_comparison('player','outsider','ea') r")).rows[0]?.r.players.map(p=>p.id)).toEqual(["player"]);
      expect((await db.query<{r:{opponents:unknown[]}}>("select public_head_to_head('Other private opponent') r")).rows[0]?.r.opponents).toEqual([]);
      expect(JSON.stringify((await db.query<{r:unknown}>("select public_club_records() r")).rows[0]?.r)).not.toContain("9999");
      const reports = (await db.query<{r:{sessions:Array<{id:string;manOfTheSession:{playerId:string;playerName:string}}>;weekly:Array<{weekKey:string;manOfTheWeek:{playerId:string}}>}}>("select public_reports() r")).rows[0]!.r;
      expect(reports.sessions).toMatchObject([{id:"session",manOfTheSession:{playerId:"player",playerName:"Player"}},{id:"unfinalized"}]);
      expect(reports.sessions[1]?.manOfTheSession).toBeUndefined();
      expect(reports.weekly).toMatchObject([{weekKey:"2026-11-30",manOfTheWeek:{playerId:"player"}},{weekKey:"2026-11-23"}]);
      expect(reports.weekly[1]?.manOfTheWeek).toBeUndefined();
      expect(JSON.stringify(reports)).not.toMatch(/private|reason|status|standings|components/i);
      const detail = (await db.query<{r:{ranking:Array<{playerId:string;name:string}>}}>("select public_report_detail('session','session') r")).rows[0]!.r;
      expect(detail.ranking).toEqual([{playerId:"player",name:"Player",rank:1,score:86}]);
      expect(JSON.stringify(detail)).not.toMatch(/private|standings|components|statistics/i);
      expect((await db.query<{r:unknown}>("select public_report_detail('weekly','2026-12-07') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:unknown}>("select public_report_detail('session','incomplete') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:unknown}>("select public_report_detail('session','cross-club') r")).rows[0]?.r).toBeNull();
      const awardOverview = (await db.query<{r:{spotlight:unknown}}>("select public_club_overview() r")).rows[0]!.r;
      expect(awardOverview.spotlight).toMatchObject({manOfTheSession:{playerId:"player"},manOfTheWeek:{playerId:"player"}});
      const awardProfile = (await db.query<{r:{manOfTheSession:unknown[];manOfTheWeek:unknown[]}}>("select public_get_player_profile('player','all',null,null) r")).rows[0]!.r;
      expect(awardProfile.manOfTheSession).toHaveLength(1);
      expect(awardProfile.manOfTheWeek).toHaveLength(1);
      const awards = (await db.query<{r:{manOfTheSession:unknown[];manOfTheWeek:unknown[];goalkeeper:unknown[]}}>("select public_awards(null) r")).rows[0]!.r;
      expect(awards.manOfTheSession).toMatchObject([{playerId:"player",awards:1}]);
      expect(awards.manOfTheWeek).toMatchObject([{playerId:"player",awards:1}]);
      expect(awards.goalkeeper).toMatchObject([{playerId:"player",playerName:"Player",cleanSheets:null}]);
      const chemistry = (await db.query<{r:{withWithout:Array<{playerId:string}>;pairs:Array<{playerAName:string;playerBName:string}>;lineups:Array<{players:Array<{name:string}>}>}}>("select public_club_chemistry(1) r")).rows[0]!.r;
      expect(chemistry.withWithout.some(p=>p.playerId==="outsider")).toBe(false);
      expect(chemistry.pairs).toMatchObject([{playerAName:"Player",playerBName:"Second"}]);
      expect(chemistry.lineups.some(lineup=>lineup.players.some(p=>p.name==="Player"))).toBe(true);
      await expect(db.query("select * from ea_player_identities")).rejects.toThrow(/permission denied/i);
      await expect(db.query("select bot__sync_ea_career('x','y')")).rejects.toThrow(/permission denied/i);
    } finally { await db.exec("reset role"); }
    await db.exec("set role service_role");
    try {
      expect((await db.query<{r:unknown}>("select public_get_player('outsider') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:{weekly:unknown[]}}>("select public_reports() r")).rows[0]!.r.weekly).toHaveLength(2);
      await expect(db.query("select public__period_reports()")).rejects.toThrow(/permission denied/i);
    } finally { await db.exec("reset role"); }
    await db.exec("update players set username='changed' where id='player'; set role anon");
    try {
      const changed = await db.query<{r:{eaReported:unknown}}>("select public_get_player_profile('player','all',null,null) r");
      expect(changed.rows[0]?.r.eaReported).toBeNull();
    } finally { await db.exec("reset role; update players set username='account' where id='player'"); }
    await db.exec("set role authenticated");
    try {
      expect((await db.query<{r:unknown}>("select public_preferred_name('outsider') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:unknown}>("select public_get_player('outsider') r")).rows[0]?.r).toBeNull();
      expect((await db.query<{r:{weekly:unknown[]}}>("select public_reports() r")).rows[0]!.r.weekly).toHaveLength(2);
      await expect(db.query("select * from player_career_stats")).rejects.toThrow(/permission denied/i);
      await expect(db.query("select public__period_reports()")).rejects.toThrow(/permission denied/i);
    } finally { await db.exec("reset role"); }

    const next = { ...stats, appearances: 101, goals: 202 };
    const nextTrusted = { ...trusted, appearances: 101, goals: 202 };
    expect((await db.query<{r:unknown}>(`select public.bot__verified_ea_number(
      '{"goals":"not numeric"}'::jsonb,'{"goals":1}'::jsonb,'{"goals":1}'::jsonb,'goals',100,true) r`)).rows[0]?.r).toBeNull();
    const poll = async (at: string, revision: string, member: object, career: object, identity: object, errors: string[] = []) =>
      db.query<{ r: { saved: boolean; stale: boolean } }>("select bot_process_ea_member_poll($1::jsonb) r", [JSON.stringify({
        club_id: club, at, expected_revision: revision, member_stats: [member], career_stats: [career], errors,
        identities: [{ playerId: "player", gamertag: "account", active: true, trusted: identity }], events: []
      })]);
    expect((await poll("2026-12-03T00:00:00Z", "1", next, next, nextTrusted)).rows[0]?.r.saved).toBe(true);
    expect((await poll("2026-12-04T00:00:00Z", "2", next, next, nextTrusted)).rows[0]?.r.saved).toBe(true);
    expect((await poll("2026-12-05T00:00:00Z", "2", next, next, nextTrusted)).rows[0]?.r.stale).toBe(true);
    expect(await getRows()).toMatchObject([
      { source: "bot_tracked", matches_played: 1, goals: 1 },
      { source: "ea_reported", matches_played: 101, goals: 202 }
    ]);
    expect(new Date((await getRows())[1]!.as_of).toISOString()).toBe("2026-12-04T00:00:00.000Z");

    const partial = { gamertag: "account", appearances: 102 };
    await poll("2026-12-06T00:00:00Z", "3", partial, partial, { ...nextTrusted, appearances: 102 });
    expect(await getRows()).toMatchObject([
      { source: "bot_tracked", matches_played: 1, goals: 1 },
      { source: "ea_reported", matches_played: 102, goals: null, ea_average_rating: null }
    ]);
    const warned = { gamertag:"account", appearances:103 };
    await poll("2026-12-07T00:00:00Z", "4", warned, warned, { ...nextTrusted, appearances:103 }, ["endpoint warning"]);
    expect(new Date((await getRows())[1]!.as_of).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    const failed = { gamertag:"account", appearances:104 };
    await poll("2026-12-08T00:00:00Z", "5", failed, failed, { ...nextTrusted, appearances:104 }, ["members/stats: request failed"]);
    expect(new Date((await getRows())[1]!.as_of).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    await db.query(`insert into ea_member_polls(club_id,observed_at,member_stats,career_stats,errors)
      values($1,'2027-01-01','[]','[]','{}')`, [club]);
    const later = { gamertag:"account", appearances:105 };
    expect((await poll("2026-12-09T00:00:00Z", "7", later, later, { ...nextTrusted, appearances:105 })).rows[0]?.r.saved).toBe(true);
    expect((await getRows())[1]).toMatchObject({matches_played:105,goals:null});
    const unexpectedAnonFunctions = await db.query<{name:string}>(`
      select p.proname name from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.prosecdef and has_function_privilege('anon',p.oid,'EXECUTE')
        and left(p.proname,7)<>'public_'`);
    expect(unexpectedAnonFunctions.rows).toEqual([]);
    await db.exec(`grant select on public.ea_member_polls,public.ea_player_identities,
      public.detected_events,public.player_performance_reports to anon; set role anon`);
    try {
      for (const table of ["ea_member_polls","ea_player_identities","detected_events","player_performance_reports"]) {
        expect((await db.query<{count:number}>(`select count(*)::int count from public.${table}`)).rows[0]?.count).toBe(0);
      }
    } finally { await db.exec("reset role"); }
    await db.close();
  });
});
