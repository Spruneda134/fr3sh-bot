-- Historical weekly previews and approvals. Existing automatic reporting remains separate.
create table public.weekly_report_approval_previews (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references public.clubs(id) on delete cascade,
  week_key date not null,
  status text not null default 'requested' check (status in ('requested','ready','rejected')),
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  completed_at timestamptz,
  evidence text,
  review jsonb,
  detail text
);
create index weekly_report_approval_previews_work on public.weekly_report_approval_previews(club_id,status,requested_at);
alter table public.weekly_report_approval_previews enable row level security;
revoke all on public.weekly_report_approval_previews from public,anon,authenticated,service_role;

alter table public.weekly_report_approval_commands
  add column preview_id uuid references public.weekly_report_approval_previews(id);

create table public.weekly_report_approval_audit (
  id bigint generated always as identity primary key,
  club_id text not null references public.clubs(id) on delete cascade,
  command_id uuid not null references public.weekly_report_approval_commands(id) on delete cascade,
  auth_user_id uuid,
  worker_id text,
  action text not null,
  detail text,
  created_at timestamptz not null default now()
);
alter table public.weekly_report_approval_audit enable row level security;
revoke all on public.weekly_report_approval_audit from public,anon,authenticated,service_role;

-- Only an equality token leaves this function; the underlying evidence remains protected.
create function public.bot_weekly_approval_evidence(p_club text,p_week date,p_policy jsonb)
returns text language sql stable set search_path=''
as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_object(
    'report',(select jsonb_build_object('start',w.interval_start_at,'end',w.interval_end_at,'scheduled',w.scheduled_at)
      from public.weekly_recap_runs w where w.club_id=p_club and w.week_key=p_week),
    'baseline',(select b.baseline_established_at from public.bot_state b where b.club_id=p_club),
    'sync',(select jsonb_build_object(
      'gaps',s.state->'gaps','failures',s.state->'consecutiveFailures',
      'matchError',s.state->'matchError','clubError',s.state->'clubError','pollError',s.state->'pollError',
      'warnings',s.state->'warnings','clubWarnings',s.state->'clubWarnings',
      'discrepancies',s.state->'discrepancies','candidate',s.state->'candidate',
      'fullAfterInterval',(s.state->>'lastFullAt')::timestamptz>=w.interval_end_at
        and (s.state->>'lastFullAt')::timestamptz<=now(),
      'matchesSynchronized',(s.state->>'lastMatchAt')::timestamptz>=w.interval_end_at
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
revoke all on function public.bot_weekly_approval_evidence(text,date,jsonb) from public,anon,authenticated,service_role;

create function public.dashboard_request_weekly_preview(p_club text,p_week_key text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_id uuid; v_week date; v_user uuid := (select auth.uid());
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_week_key !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'INVALID_WEEK'; end if;
  v_week:=p_week_key::date;
  if not exists (select 1 from public.weekly_recap_runs w
      where w.club_id=p_club and w.week_key=v_week and w.status='withheld'
        and w.reason='a recorded coverage gap overlaps the reporting interval'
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
revoke all on function public.dashboard_request_weekly_preview(text,text) from public,anon;
grant execute on function public.dashboard_request_weekly_preview(text,text) to authenticated;

create function public.dashboard_get_weekly_preview(p_club text,p_week_key text)
returns jsonb language plpgsql stable security definer set search_path=''
as $$
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  return (select jsonb_build_object('id',v.id,'weekKey',v.week_key,'status',v.status,
    'requestedAt',public.bot_iso(v.requested_at),'completedAt',public.bot_iso(v.completed_at),
    'review',v.review,'detail',v.detail)
    from public.weekly_report_approval_previews v
    where v.club_id=p_club and v.week_key=p_week_key::date order by v.requested_at desc,v.id desc limit 1);
end $$;
revoke all on function public.dashboard_get_weekly_preview(text,text) from public,anon;
grant execute on function public.dashboard_get_weekly_preview(text,text) to authenticated;

create function public.dashboard_confirm_weekly_preview(p_club text,p_preview_id uuid,p_idempotency_key text,p_confirmed boolean)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_preview public.weekly_report_approval_previews; v_id uuid; v_status text;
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
  if not exists (select 1 from public.weekly_recap_runs w
    where w.club_id=p_club and w.week_key=v_preview.week_key and w.status='withheld'
      and w.reason='a recorded coverage gap overlaps the reporting interval' and w.interval_end_at<now())
    then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if v_preview.evidence is distinct from public.bot_weekly_approval_evidence(p_club,v_preview.week_key,v_preview.review->'timestampPolicy')
    then raise exception 'PREVIEW_STALE'; end if;
  if jsonb_typeof(v_preview.review->'gaps') is distinct from 'array'
    or jsonb_array_length(v_preview.review->'gaps')=0 then raise exception 'PREVIEW_INVALID'; end if;
  insert into public.weekly_report_approval_commands
    (club_id,week_key,idempotency_key,coverage_reason,coverage_gaps,auth_user_id,preview_id)
  values(p_club,v_preview.week_key::text,p_idempotency_key,
    'a recorded coverage gap overlaps the reporting interval',v_preview.review->'gaps',v_user,v_preview.id)
  returning id into v_id;
  insert into public.weekly_report_approval_audit(club_id,command_id,auth_user_id,action)
    values(p_club,v_id,v_user,'approved');
  return jsonb_build_object('id',v_id,'status','pending');
end $$;
revoke all on function public.dashboard_confirm_weekly_preview(text,uuid,text,boolean) from public,anon;
grant execute on function public.dashboard_confirm_weekly_preview(text,uuid,text,boolean) to authenticated;

create function public.bot_get_weekly_preview_requests(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now();
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'weekKey',v.week_key)
    order by v.requested_at,v.id),'[]'::jsonb)
    from public.weekly_report_approval_previews v where v.club_id=p->>'club_id' and v.status='requested');
end $$;
revoke all on function public.bot_get_weekly_preview_requests(jsonb) from public,anon,authenticated;
grant execute on function public.bot_get_weekly_preview_requests(jsonb) to service_role;

create function public.bot_get_weekly_preview_evidence(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now();
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  if jsonb_typeof(p->'timestamp_policy') is distinct from 'object' then raise exception 'INVALID_TIMESTAMP_POLICY'; end if;
  return jsonb_build_object('evidence',public.bot_weekly_approval_evidence(
    p->>'club_id',(p->>'week_key')::date,p->'timestamp_policy'));
end $$;
revoke all on function public.bot_get_weekly_preview_evidence(jsonb) from public,anon,authenticated;
grant execute on function public.bot_get_weekly_preview_evidence(jsonb) to service_role;

create function public.bot_finish_weekly_preview(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_preview public.weekly_report_approval_previews; v_status text:=p->>'status';
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into v_preview from public.weekly_report_approval_previews
    where id=(p->>'preview_id')::uuid and club_id=p->>'club_id' and status='requested' for update;
  if not found then raise exception 'PREVIEW_NOT_PENDING'; end if;
  if v_status not in ('ready','rejected') then raise exception 'INVALID_PREVIEW_STATUS'; end if;
  if v_status='ready' and (p->>'evidence' is null or jsonb_typeof(p->'review') is distinct from 'object'
    or jsonb_typeof(p->'review'->'timestampPolicy') is distinct from 'object'
    or p->>'evidence' is distinct from public.bot_weekly_approval_evidence(
      v_preview.club_id,v_preview.week_key,p->'review'->'timestampPolicy'))
    then raise exception 'PREVIEW_STALE'; end if;
  update public.weekly_report_approval_previews set status=v_status,completed_at=now(),
    evidence=case when v_status='ready' then p->>'evidence' end,
    review=case when v_status='ready' then p->'review' end,detail=p->>'detail'
    where id=v_preview.id;
  return jsonb_build_object('saved',true);
end $$;
revoke all on function public.bot_finish_weekly_preview(jsonb) from public,anon,authenticated;
grant execute on function public.bot_finish_weekly_preview(jsonb) to service_role;

create or replace function public.bot_get_weekly_report_approval_commands(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now();
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'weekKey',c.week_key,'status',c.status,
    'previewId',v.id,'evidence',v.evidence,'review',v.review) order by c.requested_at,c.id),'[]'::jsonb)
    from public.weekly_report_approval_commands c join public.weekly_report_approval_previews v on v.id=c.preview_id
    where c.club_id=p->>'club_id' and c.status in ('pending','processing'));
end $$;

create or replace function public.bot_ack_weekly_report_approval(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_status text:=p->>'status'; v_command public.weekly_report_approval_commands;
begin
  if v_status not in ('processing','failed','rejected') then raise exception 'INVALID_APPROVAL_STATUS'; end if;
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into v_command from public.weekly_report_approval_commands
    where id=(p->>'command_id')::uuid and club_id=p->>'club_id' for update;
  if not found or v_command.status not in ('pending','processing') then raise exception 'COMMAND_NOT_PENDING'; end if;
  update public.weekly_report_approval_commands set status=v_status,worker_id=p->>'worker_id',
    acknowledged_at=coalesce(acknowledged_at,now()),detail=p->>'detail' where id=v_command.id;
  if v_command.status is distinct from v_status then
    insert into public.weekly_report_approval_audit(club_id,command_id,worker_id,action,detail)
      values(v_command.club_id,v_command.id,p->>'worker_id',v_status,p->>'detail');
  end if;
  return jsonb_build_object('acknowledged',true);
end $$;

-- Qualify existing queue helpers so they also work from an empty-search-path definer.
create or replace function public.bot__store_event(p_club text,e jsonb,p_default_match text,p_ttl integer)
returns integer language plpgsql as $$
declare n integer; v_suppressed text:=nullif(e->>'suppressedReason','');
begin
  insert into public.detected_events(id,club_id,match_id,event_type,priority,data,status,suppressed_reason)
  values(e->>'id',p_club,coalesce(e->>'matchId',p_default_match),e->>'type',(e->>'priority')::integer,
    coalesce(e->'data','{}'::jsonb),case when v_suppressed is null then 'queued' else 'suppressed' end,v_suppressed)
  on conflict(id) do nothing;
  get diagnostics n=row_count;
  if n=0 then return 0; end if;
  if v_suppressed is null and nullif(e->>'text','') is not null then
    insert into public.tweet_queue(club_id,event_id,text,priority,status,expires_at,depends_on_event_id)
    values(p_club,e->>'id',e->>'text',(e->>'priority')::integer,'pending',
      coalesce((e->>'expiresAt')::timestamptz,now()+make_interval(mins=>p_ttl)),nullif(e->>'dependsOnEventId',''))
    on conflict(event_id) do nothing;
    get diagnostics n=row_count;
    if n>0 then return 2; end if;
  end if;
  return 1;
end $$;

create or replace function public.bot_save_weekly_report(p jsonb) returns jsonb language plpgsql as $$
declare r jsonb:=p->'report'; v_status text:=r->>'status';
begin
  if v_status is null or v_status not in ('withheld','queued','skipped')
    or (r->>'matchCount') is null or (r->>'matchCount')::integer<0
    or jsonb_typeof(coalesce(r->'matchIds','[]'::jsonb))<>'array'
    then raise exception 'INVALID_WEEKLY_REPORT: state is malformed'; end if;
  insert into public.weekly_recap_runs(club_id,week_key,interval_start_at,interval_end_at,scheduled_at,
    status,reason,match_count,match_ids,last_checked_at)
  values(p->>'club_id',(r->>'weekKey')::date,(r->>'intervalStartAt')::timestamptz,
    (r->>'intervalEndAt')::timestamptz,(r->>'scheduledAt')::timestamptz,
    v_status,nullif(r->>'reason',''),(r->>'matchCount')::integer,
    coalesce(r->'matchIds','[]'::jsonb),(r->>'lastCheckedAt')::timestamptz)
  on conflict(club_id,week_key) do update set interval_start_at=excluded.interval_start_at,
    interval_end_at=excluded.interval_end_at,scheduled_at=excluded.scheduled_at,status=excluded.status,
    reason=excluded.reason,match_count=excluded.match_count,match_ids=excluded.match_ids,
    last_checked_at=excluded.last_checked_at
  where weekly_recap_runs.status not in ('queued','skipped');
  return jsonb_build_object('saved',true);
end $$;

create or replace function public.bot_enqueue_event_pair(p jsonb) returns jsonb language plpgsql as $$
declare e jsonb; stored integer; v_queued integer:=0; v_ttl integer:=coalesce((p->>'ttl_minutes')::integer,360);
  v_report_status text;
begin
  if jsonb_typeof(p->'events') is distinct from 'array' or jsonb_array_length(p->'events') not between 1 and 2
    then raise exception 'INVALID_EVENT_PAIR: expected one or two events'; end if;
  if jsonb_array_length(p->'events')=2
    and (p->'events'->1->>'dependsOnEventId') is distinct from (p->'events'->0->>'id')
    then raise exception 'INVALID_EVENT_PAIR: secondary event must depend on primary event'; end if;
  if p->'weekly_report' is not null and p->'weekly_report'<>'null'::jsonb then
    select status into v_report_status from public.weekly_recap_runs
      where club_id=p->>'club_id' and week_key=(p->'weekly_report'->>'weekKey')::date for update;
    if v_report_status in ('queued','skipped') then return jsonb_build_object('queued',0); end if;
  end if;
  for e in select * from jsonb_array_elements(p->'events') loop
    stored:=public.bot__store_event(p->>'club_id',e,null,v_ttl);
    if stored=2 then v_queued:=v_queued+1;
    elsif stored=0 and nullif(e->>'suppressedReason','') is null and nullif(e->>'text','') is not null then
      insert into public.tweet_queue(club_id,event_id,text,priority,status,expires_at,depends_on_event_id)
      select p->>'club_id',e->>'id',e->>'text',(e->>'priority')::integer,'pending',
        coalesce((e->>'expiresAt')::timestamptz,now()+make_interval(mins=>v_ttl)),nullif(e->>'dependsOnEventId','')
      from public.detected_events d
      where d.club_id=p->>'club_id' and d.id=e->>'id' and d.suppressed_reason is null
      on conflict(event_id) do nothing;
      get diagnostics stored=row_count;
      v_queued:=v_queued+stored;
    end if;
  end loop;
  if p->>'session_id' is not null then
    update public.gaming_sessions set recap_queued=true,updated_at=now()
      where club_id=p->>'club_id' and id=p->>'session_id';
  end if;
  if p->'weekly_report' is not null and p->'weekly_report'<>'null'::jsonb then
    perform public.bot_save_weekly_report(jsonb_build_object('club_id',p->>'club_id','report',p->'weekly_report'));
  end if;
  return jsonb_build_object('queued',v_queued);
end $$;

create function public.bot_enqueue_approved_weekly_report(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare c public.weekly_report_approval_commands; v public.weekly_report_approval_previews;
  w public.weekly_recap_runs; result jsonb; v_week text; events jsonb:=p->'events';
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
  if not found or w.status<>'withheld' or w.reason<>'a recorded coverage gap overlaps the reporting interval'
    or w.interval_end_at>=now() then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if v.evidence is distinct from public.bot_weekly_approval_evidence(c.club_id,w.week_key,v.review->'timestampPolicy')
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
revoke all on function public.bot_enqueue_approved_weekly_report(jsonb) from public,anon,authenticated;
grant execute on function public.bot_enqueue_approved_weekly_report(jsonb) to service_role;

create function public.bot_validate_weekly_approval_publication(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare c public.weekly_report_approval_commands; v public.weekly_report_approval_previews;
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now();
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into c from public.weekly_report_approval_commands
    where club_id=p->>'club_id' and week_key=p->>'week_key' and status='queued'
    order by requested_at desc limit 1;
  if not found or p->>'event_id' not in ('weekly-recap:'||c.week_key,'weekly-standouts:'||c.week_key)
    then return jsonb_build_object('valid',false,'reason','No matching queued approval.'); end if;
  select * into v from public.weekly_report_approval_previews where id=c.preview_id and club_id=c.club_id;
  if not found or v.review->'timestampPolicy' is distinct from p->'timestamp_policy'
    or v.evidence is distinct from public.bot_weekly_approval_evidence(c.club_id,c.week_key::date,v.review->'timestampPolicy')
    then return jsonb_build_object('valid',false,'reason','Approved report evidence changed after confirmation.'); end if;
  if nullif(p->>'reconciliation_hours','') is null or (p->>'reconciliation_hours')::numeric<=0
    or not exists(select 1 from public.sync_reconciliation s where s.club_id=c.club_id
      and (s.state->>'lastFullAt')::timestamptz>=now()-((p->>'reconciliation_hours')::numeric*interval '1 hour'))
    then return jsonb_build_object('valid',false,'reason','A current full reconciliation is unavailable.'); end if;
  return jsonb_build_object('valid',true);
end $$;
revoke all on function public.bot_validate_weekly_approval_publication(jsonb) from public,anon,authenticated;
grant execute on function public.bot_validate_weekly_approval_publication(jsonb) to service_role;

create or replace function public.dashboard_get_weekly_report_approvals(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id,'weekKey',c.week_key,'status',case when c.status<>'queued' then c.status
      when recap.status='published' and standout.status='published' then 'published'
      when recap.status in ('failed','skipped','expired','requires_review')
        or standout.status in ('failed','skipped','expired','requires_review')
        or recap.status is null or standout.status is null then 'failed'
      when recap.status='processing' or standout.status='processing' then 'processing'
      else 'queued' end,
    'coverageReason',c.coverage_reason,'coverageGaps',c.coverage_gaps,
    'requestedAt',public.bot_iso(c.requested_at),'acknowledgedAt',public.bot_iso(c.acknowledged_at),
    'detail',c.detail,'recapStatus',recap.status,'standoutStatus',standout.status
  ) order by c.requested_at desc),'[]'::jsonb)
  from public.weekly_report_approval_commands c
  left join public.tweet_queue recap on recap.club_id=c.club_id and recap.event_id='weekly-recap:'||c.week_key
  left join public.tweet_queue standout on standout.club_id=c.club_id and standout.event_id='weekly-standouts:'||c.week_key
  where c.club_id=p_club and public.dashboard_is_authorized(p_club)
$$;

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
        when w.status='withheld' and w.reason='a recorded coverage gap overlaps the reporting interval' then true end,
      'performance',coalesce(r.ranking,e.data->'performance'),'standings',coalesce(r.standings,e.data->'standings'),
      'modelVersion',coalesce(r.model_version,e.data->>'performanceModel'),'finalizedAt',coalesce(r.finalized_at,e.created_at),
      'approval',(select a.item from jsonb_array_elements(public.dashboard_get_weekly_report_approvals(p_club))
        with ordinality a(item,ord) where a.item->>'weekKey'=w.week_key::text order by a.ord limit 1)
    ) order by w.week_key desc) from public.weekly_recap_runs w
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      left join public.detected_events e on e.club_id=w.club_id and e.id='weekly-recap:'||w.week_key
      where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
