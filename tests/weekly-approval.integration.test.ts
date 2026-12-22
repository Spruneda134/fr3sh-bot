import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { SupabaseRepository } from "../src/database/supabase.repository.js";
import { AiGenerator } from "../src/generation/ai.generator.js";
import { MatchGraphicAttachmentService } from "../src/graphics/attachment.service.js";
import { GraphicsService } from "../src/graphics/graphics.service.js";
import { WeeklyApprovalJob } from "../src/jobs/weekly-approval.job.js";
import { WeeklyRecapJob } from "../src/jobs/weekly-recap.job.js";
import { QueueWorker } from "../src/queue/queue.worker.js";
import type { TwitterPublisher } from "../src/twitter/publisher.js";
import type { Match } from "../src/types/index.js";
import { createTestDatabase } from "./helpers/pglite.js";

const club = { id: "weekly-approval", externalClubId: "weekly-approval", name: "Fr3sh FC", platform: "common-gen5" };
const admin = "11111111-1111-1111-1111-111111111111";
const outsider = "22222222-2222-2222-2222-222222222222";
const week = "2024-01-01";
const start = "2024-01-01T06:00:00.000Z";
const end = "2024-01-08T06:00:00.000Z";
const env = loadEnv({
  TIMEZONE: "America/Chicago", POST_WEEKLY_RECAPS: "true", POST_WEEKLY_STANDOUTS: "true",
  GRAPHICS_ENABLED: "true", WEEKLY_RECAP_GRAPHICS_ENABLED: "true",
  EA_MATCH_TIMESTAMP_SEMANTICS: "completion", LEGACY_MATCH_SOURCE: "ea",
  MIN_MATCHES_FOR_WEEKLY_RECAP: "1", WEEKLY_MIN_RATED_APPEARANCES: "1"
});

describe("historical weekly approval under production database roles", () => {
  let ctx: Awaited<ReturnType<typeof createTestDatabase>>;
  let repo: SupabaseRepository;
  let now: Date;

  beforeAll(async () => { ctx = await createTestDatabase({ serviceRole: true }); }, 60_000);
  afterAll(async () => { await ctx.db.close(); });
  beforeEach(async () => {
    await ctx.reset();
    repo = new SupabaseRepository(ctx.client, club);
    await repo.ensureClub();
    now = new Date();
    const matches: Match[] = Array.from({ length: 3 }, (_, i) => ({
      id: `weekly-approval-match-${i}`, completedAt: `2024-01-0${i + 2}T18:00:00.000Z`,
      completedAtVerified: true, opponentName: "Rivals", clubScore: 2, opponentScore: 1,
      result: "win", competitionType: "league", completed: true, raw: null,
      playerStats: [{ playerId: "player-a", username: "PrivateTag", matchPosition: "ST",
        goals: 1, assists: 0, rating: 8, secondsPlayed: 5400, passes: 20, passAttempts: 25 }]
    }));
    await repo.initializeBaseline({ matches, now: "2023-12-01T00:00:00.000Z" });
    await ctx.db.query(`insert into public.dashboard_administrators(auth_user_id,club_id) values($1,$2)`, [admin, club.id]);
    await ctx.db.query(`insert into public.ea_player_identities(club_id,player_id,gamertag,character_name)
      values($1,'player-a','PrivateTag','Ace')`, [club.id]);
    const sync = await repo.getSyncState();
    sync.lastFullAt = new Date(now.getTime() - 1000).toISOString();
    sync.lastMatchAt = sync.lastFullAt;
    sync.lastClubAt = sync.lastFullAt;
    sync.gaps = [{ id: "gap-1", startAt: "2024-01-03T00:00:00.000Z", endAt: "2024-01-04T00:00:00.000Z", status: "confirmed" }];
    expect(await repo.saveSyncState(sync)).toBe(true);
    await repo.saveWeeklyReport({
      weekKey: week, intervalStartAt: start, intervalEndAt: end, scheduledAt: "2024-01-08T18:00:00.000Z",
      status: "withheld", reason: "a recorded coverage gap overlaps the reporting interval",
      matchCount: matches.length, matchIds: matches.map(m => m.id), lastCheckedAt: now.toISOString()
    });
    expect(await repo.acquireLock("fr3sh-bot-worker", "worker-a", 120)).toBe(true);
  });

  async function asRole<T>(role: "anon" | "authenticated" | "service_role", user: string, sql: string, args: unknown[]) {
    return ctx.db.transaction(async tx => {
      await tx.exec(`set local role ${role}`);
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
      return tx.query<{ r: T }>(sql, args);
    });
  }
  const previewSql = "select public.dashboard_request_weekly_preview($1,$2) r";
  const regenerateSql = "select public.dashboard_regenerate_weekly_preview($1,$2) r";
  const graphicSql = "select public.dashboard_get_weekly_preview_graphic($1,$2::uuid) r";
  const confirmSql = "select public.dashboard_confirm_weekly_preview($1,$2::uuid,$3,$4) r";
  const makeJob = (worker = "worker-a") => new WeeklyApprovalJob(repo,
    new WeeklyRecapJob(repo, env, new AiGenerator("", "test", false)), env, worker);

  async function readyPreview() {
    const requested = await asRole<{id:string}>("authenticated", admin, previewSql, [club.id, week]);
    const id = requested.rows[0]!.r.id;
    expect(await makeJob().run(now)).toBe(true);
    const read = await asRole<{status:string;review:{teamPost:string;standoutPost:string;matches:unknown[]}}>(
      "authenticated", admin, "select public.dashboard_get_weekly_preview($1,$2) r", [club.id, week]);
    expect(read.rows[0]!.r.status).toBe("ready");
    return { id, review: read.rows[0]!.r.review };
  }

  it("reviews and queues the production-shaped 84-match historical discrepancy without duplicates", async () => {
    await ctx.reset();
    await repo.ensureClub();
    const productionWeek = "2026-12-14";
    const matches: Match[] = Array.from({length:84}, (_,i) => ({
      id:`december-match-${i}`, completedAt:new Date(Date.parse("2026-12-14T08:00:00Z")+i*3_600_000).toISOString(),
      completedAtVerified:true, opponentName:"Rivals", clubScore:2, opponentScore:1,
      result:"win", competitionType:"league", completed:true, raw:null,
      playerStats:[{playerId:"player-a",username:"PrivateTag",matchPosition:"ST",goals:1,assists:0,rating:8,secondsPlayed:5400}]
    }));
    await repo.initializeBaseline({matches,now:"2026-12-01T00:00:00Z"});
    await ctx.db.query("insert into public.dashboard_administrators(auth_user_id,club_id) values($1,$2)",[admin,club.id]);
    await ctx.db.query(`insert into public.ea_player_identities(club_id,player_id,gamertag,character_name)
      values($1,'player-a','PrivateTag','Ace')`,[club.id]);
    const sync=await repo.getSyncState();
    sync.lastFullAt=new Date(now.getTime()-1000).toISOString();
    sync.lastMatchAt=sync.lastFullAt;
    sync.lastClubAt=sync.lastFullAt;
    sync.lastMemberAt=sync.lastFullAt;
    sync.gaps=[{id:"gap:counter",startAt:"2026-12-14T13:47:09.024Z",endAt:"2026-12-15T02:37:47.419Z",
      status:"pending",evidence:"counter"}];
    sync.discrepancies=[
      {scope:"club",subject:"club",metric:"gamesPlayed",eaDelta:99,archivedDelta:95},
      {scope:"club",subject:"club",metric:"wins",eaDelta:39,archivedDelta:37},
      {scope:"club",subject:"club",metric:"draws",eaDelta:16,archivedDelta:15},
      {scope:"club",subject:"club",metric:"losses",eaDelta:44,archivedDelta:43},
      {scope:"club",subject:"club",metric:"goalsFor",eaDelta:271,archivedDelta:255},
      {scope:"club",subject:"club",metric:"goalsAgainst",eaDelta:264,archivedDelta:256},
      {scope:"player",subject:"player-a",metric:"appearances",eaDelta:99,archivedDelta:95},
      {scope:"player",subject:"player-a",metric:"goals",eaDelta:20,archivedDelta:18},
      {scope:"player",subject:"player-a",metric:"assists",eaDelta:10,archivedDelta:8}
    ];
    await repo.saveSyncState(sync);
    await repo.saveWeeklyReport({weekKey:productionWeek,intervalStartAt:"2026-12-14T06:00:00Z",
      intervalEndAt:"2026-12-21T06:00:00Z",scheduledAt:"2026-12-21T18:00:00Z",status:"withheld",
      reason:"synchronization has unresolved failures or discrepancies",matchCount:84,
      matchIds:matches.map(match=>match.id),lastCheckedAt:now.toISOString()});
    expect(await repo.acquireLock("fr3sh-bot-worker","worker-a",120)).toBe(true);
    const reports=await asRole<{weekly:Array<{reason:string;completenessIssues:{gaps:unknown[];discrepancies:unknown[]}}>} >(
      "authenticated",admin,"select public.dashboard_get_reports($1) r",[club.id]);
    expect(reports.rows[0]!.r.weekly[0]).toMatchObject({reason:"synchronization has unresolved failures or discrepancies",
      completenessIssues:{gaps:[expect.anything()],discrepancies:expect.arrayContaining([{scope:"club",subject:"club",
        metric:"gamesPlayed",eaDelta:99,archivedDelta:95}])}});
    await expect(asRole("authenticated",outsider,previewSql,[club.id,productionWeek])).rejects.toThrow(/UNAUTHORIZED/);
    const requested=await asRole<{id:string}>("authenticated",admin,previewSql,[club.id,productionWeek]);
    await makeJob().run(now);
    const preview=await asRole<{status:string;review:{matches:unknown[];discrepancies:unknown[];teamPost:string;standoutPost:string}}>(
      "authenticated",admin,"select public.dashboard_get_weekly_preview($1,$2) r",[club.id,productionWeek]);
    expect(preview.rows[0]!.r.status).toBe("ready");
    expect(preview.rows[0]!.r.review.matches).toHaveLength(84);
    expect(preview.rows[0]!.r.review.discrepancies).toHaveLength(9);
    expect(preview.rows[0]!.r.review.teamPost).toContain("Based on recorded matches.");
    expect(preview.rows[0]!.r.review.standoutPost).not.toContain("Man of the Week");
    const id=requested.rows[0]!.r.id;
    await expect(asRole("authenticated",outsider,confirmSql,[club.id,id,"scenario-approval",true])).rejects.toThrow(/UNAUTHORIZED/);
    await asRole("authenticated",admin,confirmSql,[club.id,id,"scenario-approval",true]);
    await asRole("authenticated",admin,confirmSql,[club.id,id,"scenario-approval",true]);
    await makeJob().run(now);
    await makeJob().run(now);
    expect((await ctx.db.query("select event_id from public.tweet_queue order by event_id")).rows).toEqual([
      {event_id:`weekly-recap:${productionWeek}`},{event_id:`weekly-standouts:${productionWeek}`}
    ]);
  });

  it("previews, confirms, atomically queues and validates exactly one disclosed pair", async () => {
    const { id, review } = await readyPreview();
    expect(review.matches).toHaveLength(3);
    expect(review.teamPost).toContain("Based on recorded matches.");
    expect(review.standoutPost).toContain("Based on recorded matches.");
    expect(review.standoutPost).not.toContain("Man of the Week");
    const graphic = Buffer.from((await asRole<string>("authenticated",admin,graphicSql,[club.id,id])).rows[0]!.r,"base64");
    expect(graphic.subarray(0,8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
    await expect(asRole("authenticated",outsider,graphicSql,[club.id,id])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(asRole("anon","",graphicSql,[club.id,id])).rejects.toThrow(/permission denied/i);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
    await expect(asRole("authenticated", admin, confirmSql, [club.id, id, "approval-key-1", false])).rejects.toThrow(/CONFIRMATION_REQUIRED/);
    const approved = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "approval-key-1", true]);
    const duplicate = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "approval-key-1", true]);
    expect(duplicate.rows[0]!.r.id).toBe(approved.rows[0]!.r.id);
    expect(await makeJob().run(now)).toBe(true);
    expect(await makeJob().run(now)).toBe(false);
    const queued = await ctx.db.query<{event_id:string;status:string;data:Record<string,unknown>;expires_at:string}>(
      `select q.event_id,q.status,e.data,q.expires_at from public.tweet_queue q
       join public.detected_events e on e.id=q.event_id order by q.event_id`);
    expect(queued.rows.map(q => q.event_id)).toEqual([`weekly-recap:${week}`, `weekly-standouts:${week}`]);
    expect(queued.rows.every(q => q.status === "pending" && Date.parse(q.expires_at) > now.getTime())).toBe(true);
    expect(queued.rows[0]!.data).toMatchObject({ coverageIncomplete: true, graphicRequired: true });
    const upload = vi.fn(async (_token: string, image: Buffer, alt: string) => {
      expect(image.subarray(0, 8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
      expect(image.equals(graphic)).toBe(true);
      expect(alt).toContain("Based on recorded matches.");
      return { mediaId: "fake-media", expiresAt: "2099-01-01T00:00:00.000Z", bytes: image.length };
    });

    const graphics = new MatchGraphicAttachmentService({
      repository: repo, graphics: new GraphicsService({ clubName: "Fr3sh FC", postFriendlyMatches: false }),
      uploader: { upload }, tokens: { getAccessToken: async () => "fake-token", forceRefresh: async () => "fake-token",
        getGrantedScopes: async () => ["tweet.write", "media"] },
      config: { enabled: true, matchResultEnabled: true, weeklyRecapEnabled: true, timezone: "America/Chicago",
        clubName: "Fr3sh FC", postFriendlyMatches: false, live: true }
    });
    const publish = vi.fn(async (text: string, options?: { mediaIds?: string[] }) =>
      ({ ok: true, tweetId: `fake-${text.length}-${options?.mediaIds?.length ?? 0}` }));
    const worker = new QueueWorker(repo, { canPublish: true, publish } as unknown as TwitterPublisher, {
      maxPerDay: 25, minSeconds: 0, clubName: "Fr3sh FC", timezone: "America/Chicago",
      weeklyMinRatedAppearances: 1, weeklyReconciliationIntervalHours: env.RECONCILIATION_INTERVAL_HOURS,
      timestampPolicy: { eaSemantics:"completion", legacySource:"ea" },
      graphics, workerId: "worker-a"
    });
    expect((await worker.processOne())?.status).toBe("published");
    expect((await worker.processOne())?.status).toBe("published");
    expect(upload).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0]?.[1]).toEqual({ mediaIds: ["fake-media"] });
    expect(publish.mock.calls[1]?.[1]).toBeUndefined();
    const statuses = await asRole<Array<{status:string}>>("authenticated", admin,
      "select public.dashboard_get_weekly_report_approvals($1) r", [club.id]);
    expect(statuses.rows[0]!.r[0]!.status).toBe("published");
    await expect(asRole("authenticated",admin,regenerateSql,[club.id,week])).rejects.toThrow(/REPORT_NOT_ELIGIBLE/);
  });

  it("supersedes a preview and requires a fresh confirmation without queueing during regeneration", async () => {
    const first = await readyPreview();
    await expect(asRole("authenticated",outsider,regenerateSql,[club.id,week])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(asRole("anon","",regenerateSql,[club.id,week])).rejects.toThrow(/permission denied/i);
    await ctx.db.query("update public.matches set club_score=3 where id=$1",["weekly-approval-match-0"]);
    await ctx.db.query("update public.player_match_stats set goals=0 where match_id=$1",["weekly-approval-match-0"]);
    const requested = await asRole<{id:string;status:string}>("authenticated",admin,regenerateSql,[club.id,week]);
    const secondId = requested.rows[0]!.r.id;
    expect(secondId).not.toBe(first.id);
    await expect(asRole("authenticated",admin,confirmSql,[club.id,first.id,"old-preview-key",true])).rejects.toThrow(/PREVIEW_NOT_READY/);
    await expect(asRole("authenticated",admin,graphicSql,[club.id,first.id])).rejects.toThrow(/PREVIEW_GRAPHIC_UNAVAILABLE/);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
    await makeJob().run(now);
    const latest=await asRole<{id:string;status:string;completedAt:string;review:{
      graphicDigest:string;teamPost:string;standoutPost:string;teamStats:{goalsFor:number}}}>(
      "authenticated",admin,"select public.dashboard_get_weekly_preview($1,$2) r",[club.id,week]);
    expect(latest.rows[0]!.r).toMatchObject({id:secondId,status:"ready",completedAt:expect.any(String),
      review:{graphicDigest:expect.stringMatching(/^[a-f0-9]{64}$/),teamStats:{goalsFor:7}}});
    expect(latest.rows[0]!.r.review.teamPost).not.toBe(first.review.teamPost);
    expect(latest.rows[0]!.r.review.standoutPost).not.toBe(first.review.standoutPost);
    await asRole("authenticated",admin,confirmSql,[club.id,secondId,"regenerated-key",true]);
    await expect(asRole("authenticated",admin,regenerateSql,[club.id,week])).rejects.toThrow(/APPROVAL_ALREADY_ACTIVE/);
    await makeJob().run(now);
    await makeJob().run(now);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("does not upload or publish if the approved graphic fingerprint changes", async () => {
    const {id}=await readyPreview();
    await asRole("authenticated",admin,confirmSql,[club.id,id,"graphic-change-key",true]);
    await makeJob().run(now);
    await ctx.db.query(`update public.detected_events
      set data=jsonb_set(data,'{approvedGraphicDigest}',to_jsonb($1::text)) where id=$2`,["0".repeat(64),`weekly-recap:${week}`]);
    const upload=vi.fn();
    const graphics=new MatchGraphicAttachmentService({
      repository:repo,graphics:new GraphicsService({clubName:"Fr3sh FC",postFriendlyMatches:false}),
      uploader:{upload},tokens:{getAccessToken:async()=>"fake",forceRefresh:async()=>"fake",getGrantedScopes:async()=>["tweet.write","media"]},
      config:{enabled:true,matchResultEnabled:true,weeklyRecapEnabled:true,timezone:"America/Chicago",
        clubName:"Fr3sh FC",postFriendlyMatches:false,live:true}
    });

    const publish=vi.fn();
    const worker=new QueueWorker(repo,{canPublish:true,publish} as unknown as TwitterPublisher,{
      maxPerDay:25,minSeconds:0,clubName:"Fr3sh FC",timezone:"America/Chicago",
      weeklyReconciliationIntervalHours:env.RECONCILIATION_INTERVAL_HOURS,
      timestampPolicy:{eaSemantics:"completion",legacySource:"ea"},graphics,workerId:"worker-a"
    });
    expect((await worker.processOne())?.status).toBe("retrying");
    expect(upload).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("discards a superseded in-flight preview and lets the worker finish its replacement", async () => {
    const first=(await asRole<{id:string}>("authenticated",admin,previewSql,[club.id,week])).rows[0]!.r.id;
    const next=(await asRole<{id:string}>("authenticated",admin,regenerateSql,[club.id,week])).rows[0]!.r.id;
    await expect(repo.finishWeeklyPreview({workerId:"worker-a",previewId:first,status:"rejected",detail:"late"}))
      .rejects.toThrow(/PREVIEW_NOT_PENDING/);
    await makeJob().run(now);
    const latest=await asRole<{id:string;status:string}>("authenticated",admin,
      "select public.dashboard_get_weekly_preview($1,$2) r",[club.id,week]);
    expect(latest.rows[0]!.r).toMatchObject({id:next,status:"ready"});
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
  });

  it("recovers a processing command after a worker restart without duplicate entries", async () => {
    const { id } = await readyPreview();
    const approved = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "restart-key", true]);
    await repo.acknowledgeWeeklyApproval({ workerId: "worker-a", commandId: approved.rows[0]!.r.id, status: "processing" });
    await repo.releaseLock("fr3sh-bot-worker", "worker-a");
    expect(await repo.acquireLock("fr3sh-bot-worker", "worker-b", 120)).toBe(true);
    expect(await makeJob("worker-b").run(now)).toBe(true);
    expect(await makeJob("worker-b").run(now)).toBe(false);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("allows review of classified cumulative deficits even without a dated overlapping gap", async () => {
    const sync=await repo.getSyncState();
    sync.gaps=[];
    sync.discrepancies=[{scope:"player",subject:"player-a",metric:"appearances",eaDelta:4,archivedDelta:3}];
    await repo.saveSyncState(sync);
    const {id}=await readyPreview();
    await asRole("authenticated",admin,confirmSql,[club.id,id,"discrepancy-only",true]);
    await makeJob().run(now);
    expect((await ctx.db.query("select event_id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("only treats a pending candidate as historical when it identifies the reviewed gap and deficit", async () => {
    const sync=await repo.getSyncState();
    sync.discrepancies=[{scope:"club",subject:"club",metric:"gamesPlayed",eaDelta:99,archivedDelta:95}];
    sync.candidate={startAt:sync.gaps[0]!.startAt,firstSeenAt:"2024-01-05T00:00:00Z",signature:"old-gap",deficit:4};
    await repo.saveSyncState(sync);
    const {id}=await readyPreview();
    const changed=await repo.getSyncState();
    changed.candidate={...changed.candidate!,startAt:"2024-01-06T00:00:00Z"};
    await repo.saveSyncState(changed);
    await expect(asRole("authenticated",admin,confirmSql,[club.id,id,"new-candidate",true])).rejects.toThrow(/PREVIEW_STALE/);
    const request=await asRole<{id:string}>("authenticated",admin,previewSql,[club.id,week]);
    await makeJob().run(now);
    const state=await ctx.db.query<{status:string;detail:string}>(
      "select status,detail from public.weekly_report_approval_previews where id=$1",[request.rows[0]!.r.id]);
    expect(state.rows[0]).toMatchObject({status:"rejected",detail:expect.stringMatching(/pending verification/)});
  });

  it("does not duplicate the pair when the automatic weekly scheduler runs concurrently", async () => {
    now = new Date("2024-01-08T19:00:00.000Z");
    const sync = await repo.getSyncState();
    sync.lastFullAt = "2024-01-08T18:00:00.000Z";
    sync.lastMatchAt = sync.lastFullAt;
    sync.lastClubAt = sync.lastFullAt;
    await repo.saveSyncState(sync);
    const { id } = await readyPreview();
    await asRole("authenticated", admin, confirmSql, [club.id, id, "concurrent-key", true]);
    const automatic = new WeeklyRecapJob(repo, env, new AiGenerator("", "test", false));
    const [automaticResult] = await Promise.all([automatic.run(now), makeJob().run(now)]);
    expect(["withheld", "already_processed"]).toContain(automaticResult.status);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("rolls back both queue entries on a database failure and retries safely", async () => {
    const { id } = await readyPreview();
    const approved = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "failure-key", true]);
    await ctx.db.exec(`create function public.test_fail_standout() returns trigger language plpgsql as $$
      begin if new.event_id like 'weekly-standouts:%' then raise exception 'TEST_QUEUE_FAILURE'; end if; return new; end $$;
      create trigger test_fail_standout before insert on public.tweet_queue
      for each row execute function public.test_fail_standout()`);
    await expect(makeJob().run(now)).rejects.toThrow(/TEST_QUEUE_FAILURE/);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
    expect((await ctx.db.query("select id from public.detected_events")).rows).toHaveLength(0);
    expect((await ctx.db.query<{status:string}>("select status from public.weekly_report_approval_commands where id=$1",
      [approved.rows[0]!.r.id])).rows[0]!.status).toBe("processing");
    await ctx.db.exec("drop trigger test_fail_standout on public.tweet_queue; drop function public.test_fail_standout()");
    await makeJob().run(now);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("rechecks approved evidence at publication and never falls back to text for the recap", async () => {
    const { id } = await readyPreview();
    await asRole("authenticated", admin, confirmSql, [club.id, id, "safety-key", true]);
    await makeJob().run(now);
    const publish = vi.fn(async () => ({ ok: true, tweetId: "unexpected" }));
    const worker = new QueueWorker(repo, { canPublish: true, publish } as unknown as TwitterPublisher, {
      maxPerDay: 25, minSeconds: 0, clubName: "Fr3sh FC", workerId: "worker-a",
      timezone: "America/Chicago", weeklyMinRatedAppearances: 1,
      weeklyReconciliationIntervalHours: env.RECONCILIATION_INTERVAL_HOURS,
      timestampPolicy: { eaSemantics:"completion", legacySource:"ea" }
    });
    expect((await worker.processOne())?.status).toBe("retrying");
    expect(publish).not.toHaveBeenCalled();
    await ctx.db.query("update public.player_match_stats set goals=goals+1 where match_id=$1", ["weekly-approval-match-0"]);
    await ctx.db.query("update public.tweet_queue set next_attempt_at=now() where event_id=$1", [`weekly-recap:${week}`]);
    expect((await worker.processOne())?.status).toBe("requires_review");
    expect(publish).not.toHaveBeenCalled();
  });

  it("reports actual processing, queue, and failure states and records the approval audit", async () => {
    const { id } = await readyPreview();
    const approved = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "status-key", true]);
    const status = async () => (await asRole<Array<{status:string}>>("authenticated", admin,
      "select public.dashboard_get_weekly_report_approvals($1) r", [club.id])).rows[0]!.r[0]!.status;
    expect(await status()).toBe("pending");
    await repo.acknowledgeWeeklyApproval({workerId:"worker-a",commandId:approved.rows[0]!.r.id,status:"processing"});
    expect(await status()).toBe("processing");
    await makeJob().run(now);
    expect(await status()).toBe("queued");
    await ctx.db.query("update public.tweet_queue set status='processing' where event_id=$1", [`weekly-recap:${week}`]);
    expect(await status()).toBe("processing");
    await ctx.db.query("update public.tweet_queue set status='failed' where event_id=$1", [`weekly-recap:${week}`]);
    expect(await status()).toBe("failed");
    const audit=await ctx.db.query<{action:string;auth_user_id:string|null}>(
      "select action,auth_user_id from public.weekly_report_approval_audit where command_id=$1 order by id", [approved.rows[0]!.r.id]);
    expect(audit.rows.map(row=>row.action)).toEqual(["approved","processing","queued"]);
    expect(audit.rows[0]!.auth_user_id).toBe(admin);
  });

  it("rejects stale approvals and independently invalid evidence", async () => {
    const { id } = await readyPreview();
    const approved = await asRole<{id:string}>("authenticated", admin, confirmSql, [club.id, id, "stale-key", true]);
    await ctx.db.query("update public.matches set club_score=3 where id=$1", ["weekly-approval-match-0"]);
    await makeJob().run(now);
    const status = await ctx.db.query<{status:string}>("select status from public.weekly_report_approval_commands where id=$1", [approved.rows[0]!.r.id]);
    expect(status.rows[0]!.status).toBe("rejected");
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
    await ctx.db.query("update public.matches set club_score=2,processing_status='pending' where id=$1", ["weekly-approval-match-0"]);
    const requested = await asRole<{id:string}>("authenticated", admin, previewSql, [club.id, week]);
    await makeJob().run(now);
    const rejected = await ctx.db.query<{status:string;detail:string}>(
      "select status,detail from public.weekly_report_approval_previews where id=$1", [requested.rows[0]!.r.id]);
    expect(rejected.rows[0]).toMatchObject({ status: "rejected", detail: expect.stringMatching(/still being processed/i) });
  });

  it("requires a fresh preview if archived data changes before confirmation", async () => {
    const { id } = await readyPreview();
    await ctx.db.query("update public.player_match_stats set assists=assists+1 where match_id=$1", ["weekly-approval-match-0"]);
    await expect(asRole("authenticated", admin, confirmSql, [club.id, id, "changed-key", true])).rejects.toThrow(/PREVIEW_STALE/);
    expect((await ctx.db.query("select id from public.weekly_report_approval_commands")).rows).toHaveLength(0);
  });

  it("rejects a preview if member synchronization fails after review", async () => {
    const { id } = await readyPreview();
    const sync = await repo.getSyncState();
    sync.memberUnavailable = true;
    await repo.saveSyncState(sync);
    await expect(asRole("authenticated", admin, confirmSql, [club.id, id, "member-failure-key", true]))
      .rejects.toThrow(/PREVIEW_STALE/);
  });

  it("revalidates routine healthy synchronization without invalidating unchanged report data", async () => {
    const { id } = await readyPreview();
    await ctx.db.query(`update public.ea_player_identities set updated_at=now(),trusted='{"goals":99}'::jsonb where club_id=$1`, [club.id]);
    await ctx.db.query("update public.players set updated_at=now() where id='player-a'");
    await ctx.db.query(`insert into public.matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,
      result,competition_type,raw) values('later-match',$1,'2024-01-15T12:00:00Z','Later',1,0,'win','league',
      '{"matchSource":"ea","completedAtVerified":false}'::jsonb)`, [club.id]);
    const sync=await repo.getSyncState();
    sync.lastFullAt=now.toISOString();
    sync.lastMatchAt=sync.lastFullAt;
    sync.lastClubAt=sync.lastFullAt;
    await repo.saveSyncState(sync);
    await asRole("authenticated", admin, confirmSql, [club.id,id,"healthy-sync-key",true]);
    await makeJob().run(now);
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(2);
  });

  it("detects newly ambiguous matches outside the reporting period", async () => {
    const { id } = await readyPreview();
    await ctx.db.query(`insert into public.matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,
      result,competition_type,raw) values('ambiguous-match',$1,'2024-01-15T12:00:00Z','Later',1,0,'win','league',
      '{"matchSource":"json","completedAtVerified":false}'::jsonb)`, [club.id]);
    await expect(asRole("authenticated", admin, confirmSql, [club.id,id,"ambiguous-key",true])).rejects.toThrow(/PREVIEW_STALE/);
  });

  it("holds queued publications if timestamp policy changes or new ambiguous matches appear", async () => {
    const { id } = await readyPreview();
    await asRole("authenticated", admin, confirmSql, [club.id,id,"policy-key",true]);
    await makeJob().run(now);
    const validate = (eaSemantics: "completion" | "unverified") => repo.validateWeeklyApprovalPublication(
      "worker-a", week, `weekly-recap:${week}`, env.RECONCILIATION_INTERVAL_HOURS,
      { eaSemantics, legacySource: "ea" });
    expect((await validate("completion")).valid).toBe(true);
    expect((await validate("unverified")).valid).toBe(false);
    await ctx.db.query(`insert into public.matches(id,club_id,completed_at,opponent_name,club_score,opponent_score,
      result,competition_type,raw) values('ambiguous-match',$1,'2024-01-15T12:00:00Z','Later',1,0,'win','league',
      '{"matchSource":"json","completedAtVerified":false}'::jsonb)`, [club.id]);
    expect((await validate("completion")).valid).toBe(false);
  });

  it("does not waive the minimum match requirement for a gap", async () => {
    const strict = { ...env, MIN_MATCHES_FOR_WEEKLY_RECAP: 4 };
    const result = await new WeeklyRecapJob(repo, strict, new AiGenerator("", "test", false)).previewHistorical(week, now);
    expect(result).toMatchObject({status:"withheld",reason:expect.stringMatching(/3 eligible matches.*4 required/)});
    expect((await ctx.db.query("select id from public.tweet_queue")).rows).toHaveLength(0);
  });

  it("reevaluates an older withheld week under service_role after temporary issues recover", async () => {
    const sync = await repo.getSyncState();
    sync.gaps = [];
    await repo.saveSyncState(sync);
    expect(await repo.getNextWithheldWeeklyReport(now.toISOString())).toMatchObject({weekKey:week,status:"withheld"});
    await expect(asRole("authenticated", admin, "select public.bot_get_next_withheld_weekly_report($1::jsonb)",
      [JSON.stringify({club_id:club.id,now:now.toISOString()})])).rejects.toThrow(/permission denied/i);
    const job = new WeeklyRecapJob(repo, env, new AiGenerator("", "test", false));
    const first = await job.run(now);
    const result = first.weekKey === week ? first : await job.run(now);
    expect(result).toMatchObject({status:"queued",weekKey:week});
    expect((await ctx.db.query<{event_id:string}>("select event_id from public.tweet_queue order by event_id"))
      .rows.map(row => row.event_id)).toEqual([`weekly-recap:${week}`,`weekly-standouts:${week}`]);
  });

  it("enforces role, club and worker-lock boundaries", async () => {
    await expect(asRole("anon", "", previewSql, [club.id, week])).rejects.toThrow(/permission denied/i);
    await expect(asRole("authenticated", outsider, previewSql, [club.id, week])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(asRole("authenticated", admin, previewSql, ["other-club", week])).rejects.toThrow(/UNAUTHORIZED/);
    const { id } = await readyPreview();
    await expect(asRole("anon", "", confirmSql, [club.id, id, "unauthorized-key", true])).rejects.toThrow(/permission denied/i);
    await expect(asRole("authenticated", outsider, confirmSql, [club.id, id, "unauthorized-key", true])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(asRole("authenticated", admin, confirmSql, ["other-club", id, "unauthorized-key", true])).rejects.toThrow(/UNAUTHORIZED/);
    await expect(asRole("service_role", "", confirmSql, [club.id, id, "unauthorized-key", true])).rejects.toThrow(/permission denied/i);
    await expect(repo.getWeeklyApprovalCommands("not-the-worker")).rejects.toThrow(/WORKER_LOCK_REQUIRED/);
    for (const role of ["anon", "authenticated", "service_role"] as const) {
      await expect(asRole(role, admin, "select * from public.weekly_report_approval_previews", [])).rejects.toThrow(/permission denied/i);
      await expect(asRole(role, admin, "select public.bot_weekly_completeness_issues($1,$2::date)", [club.id, week]))
        .rejects.toThrow(/permission denied/i);
      await expect(asRole(role, admin, "select public.bot_weekly_approval_evidence($1,$2::date,'{}'::jsonb)", [club.id, week]))
        .rejects.toThrow(/permission denied/i);
    }
    for (const name of ["bot_enqueue_approved_weekly_report(jsonb)", "bot_validate_weekly_approval_publication(jsonb)",
      "dashboard_request_weekly_preview(text,text)", "dashboard_get_reports(text)", "bot_get_next_withheld_weekly_report(jsonb)",
      "dashboard_confirm_weekly_preview(text,uuid,text,boolean)"]) {
      const settings = await ctx.db.query<{prosecdef:boolean;proconfig:string[]}>(
        "select prosecdef,proconfig from pg_proc where oid=$1::regprocedure", [`public.${name}`]);
      expect(settings.rows[0]).toEqual({ prosecdef: true, proconfig: ['search_path=""'] });
    }
  });
});
