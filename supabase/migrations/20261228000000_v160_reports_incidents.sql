-- Fr3sh FC V1.6 additive migration: report approvals and incident lifecycle actions.

alter table public.operational_incidents
  add column if not exists dashboard_state text
  check (dashboard_state in ('acknowledged','resolved','archived'));

create table if not exists incident_actions (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references public.clubs(id) on delete cascade,
  incident_id uuid not null references public.operational_incidents(id) on delete cascade,
  auth_user_id uuid,
  action text not null check (action in ('acknowledged','resolved','archived','reopened')),
  resolution_note text,
  created_at timestamptz not null default now()
);
create index if not exists incident_actions_incident_time
  on incident_actions(club_id,incident_id,created_at desc);

create table if not exists weekly_report_approval_commands (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references public.clubs(id) on delete cascade,
  week_key text not null,
  idempotency_key text not null,
  status text not null default 'pending'
    check (status in ('pending','processing','queued','published','failed','rejected')),
  coverage_reason text not null,
  coverage_gaps jsonb not null default '[]'::jsonb,
  auth_user_id uuid not null,
  worker_id text,
  requested_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  detail text,
  unique (club_id,idempotency_key)
);
create unique index if not exists weekly_report_approval_one_pending
  on weekly_report_approval_commands(club_id,week_key)
  where status in ('pending','processing','queued');
create index if not exists weekly_report_approval_pending
  on weekly_report_approval_commands(club_id,status,requested_at);

alter table public.incident_actions enable row level security;
alter table public.weekly_report_approval_commands enable row level security;
revoke all on public.incident_actions, public.weekly_report_approval_commands
  from public,anon,authenticated,service_role;

create or replace function public.dashboard_request_weekly_report_approval(
  p_club text,p_week_key text,p_idempotency_key text,p_confirmed boolean
) returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid());
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if v_user is null then raise exception 'UNAUTHENTICATED'; end if;
  raise exception 'WEEKLY_APPROVAL_PROCESSING_UNAVAILABLE';
end $$;
revoke all on function public.dashboard_request_weekly_report_approval(text,text,text,boolean) from public,anon;
grant execute on function public.dashboard_request_weekly_report_approval(text,text,text,boolean) to authenticated;

create or replace function public.dashboard_get_weekly_report_approvals(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id,'weekKey',c.week_key,'status',c.status,'coverageReason',c.coverage_reason,
    'coverageGaps',c.coverage_gaps,'requestedAt',public.bot_iso(c.requested_at),
    'acknowledgedAt',public.bot_iso(c.acknowledged_at),'detail',c.detail
  ) order by c.requested_at desc),'[]'::jsonb)
  from public.weekly_report_approval_commands c
  where c.club_id=p_club and public.dashboard_is_authorized(p_club)
$$;
revoke all on function public.dashboard_get_weekly_report_approvals(text) from public,anon;
grant execute on function public.dashboard_get_weekly_report_approvals(text) to authenticated;

create or replace function public.dashboard_mutate_incident(
  p_club text,p_incident_id uuid,p_action text,p_resolution_note text default null
) returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_status text; v_dashboard_state text; v_effective text;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if v_user is null then raise exception 'UNAUTHENTICATED'; end if;
  if p_action not in ('acknowledged','resolved','archived','reopened') then raise exception 'INVALID_INCIDENT_ACTION'; end if;
  select status,dashboard_state into v_status,v_dashboard_state from public.operational_incidents
    where id=p_incident_id and club_id=p_club for update;
  if not found then raise exception 'INCIDENT_NOT_FOUND'; end if;
  v_effective := case when v_dashboard_state='archived' then 'archived'
    when v_status='resolved' then 'resolved'
    else coalesce(v_dashboard_state,'active') end;
  if not ((p_action='acknowledged' and v_effective='active')
      or (p_action='resolved' and v_effective in ('active','acknowledged'))
      or (p_action='archived' and v_effective='resolved')
      or (p_action='reopened' and v_effective in ('resolved','archived'))) then
    raise exception 'INVALID_INCIDENT_TRANSITION';
  end if;
  update public.operational_incidents set
    status=case when p_action='reopened' then 'active' else status end,
    dashboard_state=case when p_action='reopened' then null else p_action end,
    resolution_at=case when p_action='reopened' then null else resolution_at end,
    updated_at=now()
  where id=p_incident_id and club_id=p_club;
  insert into public.incident_actions(club_id,incident_id,auth_user_id,action,resolution_note)
  values(p_club,p_incident_id,v_user,p_action,nullif(trim(coalesce(p_resolution_note,'')),''));
  return jsonb_build_object('id',p_incident_id,'status',case when p_action='reopened' then 'active' else p_action end);
end $$;
revoke all on function public.dashboard_mutate_incident(text,uuid,text,text) from public,anon;
grant execute on function public.dashboard_mutate_incident(text,uuid,text,text) to authenticated;

create or replace function public.bot_get_weekly_report_approval_commands(p jsonb)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id,'weekKey',c.week_key,'idempotencyKey',c.idempotency_key,'status',c.status,
    'coverageReason',c.coverage_reason,'coverageGaps',c.coverage_gaps,
    'requestedAt',public.bot_iso(c.requested_at),'detail',c.detail
  ) order by c.requested_at,c.id),'[]'::jsonb)
  from public.weekly_report_approval_commands c
  where c.club_id=p->>'club_id' and c.status='pending'
$$;
revoke all on function public.bot_get_weekly_report_approval_commands(jsonb) from public,anon,authenticated;
grant execute on function public.bot_get_weekly_report_approval_commands(jsonb) to service_role;

create or replace function public.bot_ack_weekly_report_approval(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_status text:=p->>'status'; v_command public.weekly_report_approval_commands;
begin
  if v_status not in ('processing','queued','published','failed','rejected') then raise exception 'INVALID_APPROVAL_STATUS'; end if;
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into v_command from public.weekly_report_approval_commands
    where id=(p->>'command_id')::uuid and club_id=p->>'club_id' for update;
  if not found then return jsonb_build_object('acknowledged',false); end if;
  update public.weekly_report_approval_commands set
    status=v_status,worker_id=p->>'worker_id',
    acknowledged_at=case when v_status='processing' then now() else coalesce(acknowledged_at,now()) end,
    detail=p->>'detail'
  where id=v_command.id;
  return jsonb_build_object('acknowledged',true);
end $$;
revoke all on function public.bot_ack_weekly_report_approval(jsonb) from public,anon,authenticated;
grant execute on function public.bot_ack_weekly_report_approval(jsonb) to service_role;

-- Return archived evidence and approval state with the existing narrow reports RPC.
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
      'performance',coalesce(r.ranking,e.data->'performance'),'standings',coalesce(r.standings,e.data->'standings'),
      'modelVersion',coalesce(r.model_version,e.data->>'performanceModel'),'finalizedAt',coalesce(r.finalized_at,e.created_at),
      'approval',(
        select jsonb_build_object('id',a.id,'status',a.status,'coverageReason',a.coverage_reason,
          'coverageGaps',a.coverage_gaps,'requestedAt',public.bot_iso(a.requested_at),
          'acknowledgedAt',public.bot_iso(a.acknowledged_at),'detail',a.detail)
        from public.weekly_report_approval_commands a
        where a.club_id=p_club and a.week_key=w.week_key::text
        order by a.requested_at desc limit 1
      )
    ) order by w.week_key desc) from public.weekly_recap_runs w
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      left join public.detected_events e on e.club_id=w.club_id and e.id='weekly-recap:'||w.week_key
      where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function public.dashboard_get_reports(text) from public,anon;
grant execute on function public.dashboard_get_reports(text) to authenticated;

create or replace function public.dashboard_get_incidents(p_club text,p_status text default null)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',i.id,'fingerprint',i.fingerprint,'category',i.category,'severity',i.severity,
    'status',case when i.dashboard_state='archived' then 'archived'
      when i.status='resolved' then 'resolved'
      else coalesce(i.dashboard_state,'active') end,
    'title',i.title,'description',i.description,'service',i.service,
    'firstOccurrenceAt',public.bot_iso(i.first_occurrence_at),
    'latestOccurrenceAt',public.bot_iso(i.latest_occurrence_at),
    'resolutionAt',public.bot_iso(i.resolution_at),'occurrenceCount',i.occurrence_count,
    'notificationState',i.notification_state,'diagnostics',i.diagnostics,
    'actions',coalesce((select jsonb_agg(jsonb_build_object(
      'action',a.action,'note',a.resolution_note,'at',public.bot_iso(a.created_at)
    ) order by a.created_at desc) from public.incident_actions a
    where a.club_id=p_club and a.incident_id=i.id),'[]'::jsonb)
  ) ) order by i.latest_occurrence_at desc),'[]'::jsonb)
  from public.operational_incidents i
  where i.club_id=p_club and public.dashboard_is_authorized(p_club)
    and (p_status is null or p_status='all' or
      (case when i.dashboard_state='archived' then 'archived'
        when i.status='resolved' then 'resolved'
        else coalesce(i.dashboard_state,'active') end)=p_status);
$$;
revoke all on function public.dashboard_get_incidents(text,text) from public,anon;
grant execute on function public.dashboard_get_incidents(text,text) to authenticated;
