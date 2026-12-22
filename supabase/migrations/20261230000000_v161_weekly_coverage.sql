-- Historical completeness is reviewed as evidence, not inferred from a display string.
create function public.bot_weekly_completeness_issues(p_club text, p_week date)
returns jsonb language sql stable set search_path=''
as $$
  select jsonb_build_object(
    'gaps',coalesce((select jsonb_agg(g.item)
      from jsonb_array_elements(coalesce(s.state->'gaps','[]'::jsonb)) g(item)
      where (g.item->>'startAt')::timestamptz < w.interval_end_at
        and (g.item->>'endAt')::timestamptz > w.interval_start_at),'[]'::jsonb),
    'discrepancies',coalesce(s.state->'discrepancies','[]'::jsonb))
  from public.weekly_recap_runs w
  left join public.sync_reconciliation s on s.club_id=w.club_id
  where w.club_id=p_club and w.week_key=p_week
$$;
revoke all on function public.bot_weekly_completeness_issues(text,date) from public,anon,authenticated,service_role;

create function public.bot_get_next_withheld_weekly_report(p jsonb)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce((select jsonb_build_object('exists',true,'report',jsonb_strip_nulls(jsonb_build_object(
      'weekKey',w.week_key::text,'intervalStartAt',public.bot_iso(w.interval_start_at),
      'intervalEndAt',public.bot_iso(w.interval_end_at),'scheduledAt',public.bot_iso(w.scheduled_at),
      'status',w.status,'reason',w.reason,'matchCount',w.match_count,'matchIds',w.match_ids,
      'lastCheckedAt',public.bot_iso(w.last_checked_at))))
    from public.weekly_recap_runs w
    where w.club_id=p->>'club_id' and w.status='withheld' and w.scheduled_at<=(p->>'now')::timestamptz
    order by w.last_checked_at,w.week_key limit 1),'{"exists":false}'::jsonb)
$$;
revoke all on function public.bot_get_next_withheld_weekly_report(jsonb) from public,anon,authenticated;
grant execute on function public.bot_get_next_withheld_weekly_report(jsonb) to service_role;

create or replace function public.bot_weekly_approval_evidence(p_club text,p_week date,p_policy jsonb)
returns text language sql stable set search_path=''
as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_object(
    'report',(select jsonb_build_object('start',w.interval_start_at,'end',w.interval_end_at,'scheduled',w.scheduled_at)
      from public.weekly_recap_runs w where w.club_id=p_club and w.week_key=p_week),
    'baseline',(select b.baseline_established_at from public.bot_state b where b.club_id=p_club),
    'sync',(select jsonb_build_object(
      'gaps',s.state->'gaps','failures',s.state->'consecutiveFailures',
      'matchError',s.state->'matchError','clubError',s.state->'clubError','pollError',s.state->'pollError',
      'memberUnavailable',s.state->'memberUnavailable',
      'warnings',s.state->'warnings','clubWarnings',s.state->'clubWarnings',
      'discrepancies',s.state->'discrepancies','candidate',s.state->'candidate',
      'fullAfterInterval',(s.state->>'lastFullAt')::timestamptz>=w.interval_end_at
        and (s.state->>'lastFullAt')::timestamptz<=now(),
      'matchesSynchronized',(s.state->>'lastMatchAt')::timestamptz>=w.interval_end_at
        and (s.state->>'lastMatchAt')::timestamptz<=now()
        and s.state->>'lastMatchAt'=s.state->>'lastClubAt')
      from public.sync_reconciliation s join public.weekly_recap_runs w on w.club_id=s.club_id and w.week_key=p_week
      where s.club_id=p_club),
    'configuration',(select r.revision from public.runtime_configuration_revisions r where r.club_id=p_club),
    'matches',(select coalesce(jsonb_agg(to_jsonb(m) order by m.id),'[]'::jsonb)
      from public.matches m join public.weekly_recap_runs w on w.club_id=m.club_id and w.week_key=p_week
      where m.club_id=p_club and m.completed_at>=w.interval_start_at and m.completed_at<w.interval_end_at),
    'ambiguous',exists(select 1 from public.matches m
      join public.weekly_recap_runs w on w.club_id=m.club_id and w.week_key=p_week
      where m.club_id=p_club and m.competition_type in ('league','playoff')
        and (not m.completed or m.created_at>=w.interval_start_at)
        and (not m.completed or (coalesce(m.raw->'completedAtVerified'='true'::jsonb,false)=false
          and (p_policy->>'eaSemantics'='completion' and
            (m.raw->>'matchSource'='ea' or (not (m.raw ? 'matchSource') and p_policy->>'legacySource'='ea'))) is not true))),
    'stats',(select coalesce(jsonb_agg(to_jsonb(s) order by s.match_id,s.player_id),'[]'::jsonb)
      from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.weekly_recap_runs w on w.club_id=m.club_id and w.week_key=p_week
      where m.club_id=p_club and m.completed_at>=w.interval_start_at and m.completed_at<w.interval_end_at),
    'players',(select coalesce(jsonb_agg(jsonb_build_object('id',pl.id,'username',pl.username,'position',pl.position)
      order by pl.id),'[]'::jsonb) from public.players pl
      where exists (select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
        where s.player_id=pl.id and m.club_id=p_club)),
    'identities',(select coalesce(jsonb_agg(jsonb_build_object('playerId',i.player_id,'gamertag',i.gamertag,
      'characterName',i.character_name,'active',i.active) order by i.player_id),'[]'::jsonb)
      from public.ea_player_identities i where i.club_id=p_club)
  )::text,'UTF8')),'hex')
$$;

create or replace function public.dashboard_request_weekly_preview(p_club text,p_week_key text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_id uuid; v_week date; v_user uuid := (select auth.uid());
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_week_key !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'INVALID_WEEK'; end if;
  v_week:=p_week_key::date;
  if not exists (select 1 from public.weekly_recap_runs w
      where w.club_id=p_club and w.week_key=v_week and w.status='withheld'
        and w.interval_end_at<now()) then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if exists (select 1 from public.weekly_report_approval_commands c
      where c.club_id=p_club and c.week_key=p_week_key and c.status in ('pending','processing','queued','published'))
    then raise exception 'APPROVAL_ALREADY_ACTIVE'; end if;
  select id into v_id from public.weekly_report_approval_previews
    where club_id=p_club and week_key=v_week and status='requested' order by requested_at desc limit 1;
  if v_id is null then
    insert into public.weekly_report_approval_previews(club_id,week_key,requested_by)
      values(p_club,v_week,v_user) returning id into v_id;
  end if;
  return jsonb_build_object('id',v_id,'status','requested');
end $$;

create or replace function public.dashboard_confirm_weekly_preview(p_club text,p_preview_id uuid,p_idempotency_key text,p_confirmed boolean)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_preview public.weekly_report_approval_previews;
  v_report public.weekly_recap_runs; v_issues jsonb; v_id uuid; v_status text;
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_confirmed is not true or length(trim(coalesce(p_idempotency_key,'')))<8
    or length(p_idempotency_key)>128 then raise exception 'CONFIRMATION_REQUIRED'; end if;
  select id into v_id from public.weekly_report_approval_commands
    where club_id=p_club and idempotency_key=p_idempotency_key;
  if v_id is not null then
    if not exists(select 1 from public.weekly_report_approval_commands where id=v_id and preview_id=p_preview_id)
      then raise exception 'IDEMPOTENCY_KEY_CONFLICT'; end if;
    select item->>'status' into v_status
      from jsonb_array_elements(public.dashboard_get_weekly_report_approvals(p_club)) item
      where item->>'id'=v_id::text;
    return jsonb_build_object('id',v_id,'status',v_status);
  end if;
  select * into v_preview from public.weekly_report_approval_previews
    where id=p_preview_id and club_id=p_club for update;
  if not found or v_preview.status<>'ready' or v_preview.review is null or v_preview.evidence is null
    then raise exception 'PREVIEW_NOT_READY'; end if;
  select * into v_report from public.weekly_recap_runs w
    where w.club_id=p_club and w.week_key=v_preview.week_key and w.status='withheld' and w.interval_end_at<now();
  if not found then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if v_preview.evidence is distinct from public.bot_weekly_approval_evidence(p_club,v_preview.week_key,v_preview.review->'timestampPolicy')
    then raise exception 'PREVIEW_STALE'; end if;
  v_issues:=public.bot_weekly_completeness_issues(p_club,v_preview.week_key);
  if jsonb_typeof(v_preview.review->'gaps') is distinct from 'array'
    or jsonb_typeof(v_preview.review->'discrepancies') is distinct from 'array'
    or v_preview.review->'gaps' is distinct from v_issues->'gaps'
    or v_preview.review->'discrepancies' is distinct from v_issues->'discrepancies'
    or (jsonb_array_length(v_preview.review->'gaps')=0 and jsonb_array_length(v_preview.review->'discrepancies')=0)
    then raise exception 'PREVIEW_INVALID'; end if;
  insert into public.weekly_report_approval_commands
    (club_id,week_key,idempotency_key,coverage_reason,coverage_gaps,auth_user_id,preview_id)
  values(p_club,v_preview.week_key::text,p_idempotency_key,
    coalesce(v_report.reason,'historical completeness issues'),v_preview.review->'gaps',v_user,v_preview.id)
  returning id into v_id;
  insert into public.weekly_report_approval_audit(club_id,command_id,auth_user_id,action)
    values(p_club,v_id,v_user,'approved');
  return jsonb_build_object('id',v_id,'status','pending');
end $$;

create or replace function public.bot_enqueue_approved_weekly_report(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare c public.weekly_report_approval_commands; v public.weekly_report_approval_previews;
  w public.weekly_recap_runs; result jsonb; v_week text; events jsonb:=p->'events'; issues jsonb;
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into c from public.weekly_report_approval_commands
    where id=(p->>'command_id')::uuid and club_id=p->>'club_id' for update;
  if not found or c.status not in ('pending','processing') then raise exception 'COMMAND_NOT_PENDING'; end if;
  select * into v from public.weekly_report_approval_previews where id=c.preview_id and club_id=c.club_id;
  if not found or v.status<>'ready' or v.review is distinct from p->'review'
    or v.evidence is distinct from p->>'evidence' then raise exception 'PREVIEW_STALE'; end if;
  lock table public.matches, public.player_match_stats, public.players, public.ea_player_identities,
    public.sync_reconciliation, public.bot_state, public.runtime_configuration_revisions in share mode;
  select * into w from public.weekly_recap_runs where club_id=c.club_id and week_key=c.week_key::date for update;
  if not found or w.status<>'withheld' or w.interval_end_at>=now() then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if v.evidence is distinct from public.bot_weekly_approval_evidence(c.club_id,w.week_key,v.review->'timestampPolicy')
    then raise exception 'PREVIEW_STALE'; end if;
  issues:=public.bot_weekly_completeness_issues(c.club_id,w.week_key);
  if v.review->'gaps' is distinct from issues->'gaps'
    or v.review->'discrepancies' is distinct from issues->'discrepancies'
    or (jsonb_array_length(issues->'gaps')=0 and jsonb_array_length(issues->'discrepancies')=0)
    then raise exception 'PREVIEW_STALE'; end if;
  v_week:=w.week_key::text;
  if jsonb_typeof(events) is distinct from 'array' or jsonb_array_length(events)<>2
    or events->0->>'id' is distinct from 'weekly-recap:'||v_week
    or events->1->>'id' is distinct from 'weekly-standouts:'||v_week
    or events->0->>'type' is distinct from 'WEEKLY_RECAP'
    or events->1->>'type' is distinct from 'WEEKLY_STANDOUTS'
    or events->1->>'dependsOnEventId' is distinct from events->0->>'id'
    or events->0->'data'->'coverageIncomplete' is distinct from 'true'::jsonb
    or events->0->'data'->'graphicRequired' is distinct from 'true'::jsonb
    or events->1->'data'->'coverageIncomplete' is distinct from 'true'::jsonb
    or events->0 is distinct from (v.review->'generatedEvents'->0->'event'
      || jsonb_build_object('text',v.review->'generatedEvents'->0->>'text'))
    or events->1 is distinct from (v.review->'generatedEvents'->1->'event'
      || jsonb_build_object('text',v.review->'generatedEvents'->1->>'text'))
    or events->0->>'text' is distinct from v.review->>'teamPost'
    or events->1->>'text' is distinct from v.review->>'standoutPost'
    or events->0->'data'->'matchIds' is distinct from v.review->'matchIds'
    or events->1->'data'->'matchIds' is distinct from v.review->'matchIds'
    or p->'weekly_report'->>'weekKey' is distinct from v_week
    or p->'weekly_report'->>'status' is distinct from 'queued'
    or p->'weekly_report'->'matchIds' is distinct from v.review->'matchIds'
    or (p->'weekly_report'->>'intervalStartAt')::timestamptz is distinct from w.interval_start_at
    or (p->'weekly_report'->>'intervalEndAt')::timestamptz is distinct from w.interval_end_at
    or (p->'weekly_report'->>'scheduledAt')::timestamptz is distinct from w.scheduled_at
    then raise exception 'INVALID_APPROVAL_OUTPUT'; end if;
  if exists(select 1 from public.detected_events e
    where e.id in ('weekly-recap:'||v_week,'weekly-standouts:'||v_week))
    then raise exception 'REPORT_ALREADY_EXISTS'; end if;
  result:=public.bot_enqueue_event_pair(jsonb_build_object('club_id',c.club_id,'events',events,
    'ttl_minutes',p->'ttl_minutes','weekly_report',p->'weekly_report'));
  if (result->>'queued')::integer<>2 or
    (select count(*) from public.tweet_queue q where q.club_id=c.club_id
      and q.event_id in ('weekly-recap:'||v_week,'weekly-standouts:'||v_week) and q.status='pending')<>2
    then raise exception 'APPROVAL_QUEUE_INCOMPLETE'; end if;
  update public.weekly_report_approval_commands set status='queued',worker_id=p->>'worker_id',
    acknowledged_at=coalesce(acknowledged_at,now()),detail=null where id=c.id;
  insert into public.weekly_report_approval_audit(club_id,command_id,worker_id,action)
    values(c.club_id,c.id,p->>'worker_id','queued');
  return jsonb_build_object('queued',2);
end $$;

create or replace function public.dashboard_get_reports(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'sessions',coalesce((select jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',g.start_at,'endAt',g.end_at,'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete,
      'recapQueued',g.recap_queued,'performance',coalesce(r.ranking,e.data->'performance'),
      'standings',coalesce(r.standings,e.data->'standings'),
      'modelVersion',coalesce(r.model_version,e.data->>'performanceModel'),'finalizedAt',coalesce(r.finalized_at,e.created_at),
      'queueStatus',r.queue_status
    ) order by g.start_at desc) from public.gaming_sessions g
      left join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      left join public.detected_events e on e.club_id=g.club_id and e.id='session-recap:'||g.id
      where g.club_id=p_club),'[]'::jsonb),
    'weekly',coalesce((select jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',w.interval_start_at,'intervalEndAt',w.interval_end_at,
      'scheduledAt',w.scheduled_at,'status',w.status,'reason',w.reason,'matchCount',w.match_count,
      'matchIds',w.match_ids,'lastCheckedAt',w.last_checked_at,
      'wins',e.data->'wins','draws',e.data->'draws','losses',e.data->'losses',
      'goalsFor',e.data->'goalsFor','goalsAgainst',e.data->'goalsAgainst',
      'coverageIncomplete',case when e.id is not null then coalesce((e.data->>'coverageIncomplete')::boolean,false)
        when w.status='withheld' then
          jsonb_array_length(issues.data->'gaps')>0 or jsonb_array_length(issues.data->'discrepancies')>0 end,
      'completenessIssues',case when w.status='withheld' then issues.data end,
      'performance',coalesce(r.ranking,e.data->'performance'),'standings',coalesce(r.standings,e.data->'standings'),
      'modelVersion',coalesce(r.model_version,e.data->>'performanceModel'),'finalizedAt',coalesce(r.finalized_at,e.created_at),
      'queueStatus',coalesce(q.status,r.queue_status),
      'approval',(select a.item from jsonb_array_elements(public.dashboard_get_weekly_report_approvals(p_club))
        with ordinality a(item,ord) where a.item->>'weekKey'=w.week_key::text order by a.ord limit 1)
    ) order by w.week_key desc) from public.weekly_recap_runs w
      cross join lateral (select public.bot_weekly_completeness_issues(p_club,w.week_key) data) issues
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      left join public.detected_events e on e.club_id=w.club_id and e.id='weekly-recap:'||w.week_key
      left join public.tweet_queue q on q.club_id=w.club_id and q.event_id=e.id
      where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
