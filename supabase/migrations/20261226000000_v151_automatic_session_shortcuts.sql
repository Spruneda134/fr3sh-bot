-- V1.5.1: restore automatic expiry without deleting sessions or command history.
update gaming_sessions set manual_active=false, manual_started_at=null, session_boundary_at=null
where manual_active or manual_started_at is not null or session_boundary_at is not null;
update gaming_session_manual_state set mode='automatic', manual_started_at=null, updated_at=now()
where mode <> 'automatic' or manual_started_at is not null;

alter table gaming_session_commands add column if not exists first_processing_at timestamptz;

create or replace function bot_get_state(p jsonb) returns jsonb
language plpgsql stable as $$
declare st bot_state; ses gaming_sessions; boost timestamptz;
begin
  select * into st from bot_state where club_id=p->>'club_id';
  if not found then return jsonb_build_object('exists',false); end if;
  select * into ses from gaming_sessions where id=st.active_session_id and club_id=st.club_id;
  select coalesce(c.first_processing_at,c.requested_at) into boost from gaming_session_commands c
    where c.club_id=st.club_id and c.command_type='start_session' and c.status in ('processing','applied')
      and not exists(select 1 from gaming_session_commands e where e.club_id=c.club_id
        and e.command_type in ('end_session_recap','return_to_automatic') and e.status='applied'
        and (e.requested_at,e.id) > (c.requested_at,c.id))
    order by c.requested_at desc,c.id desc limit 1;
  return jsonb_strip_nulls(jsonb_build_object(
    'exists',true,'activationAt',bot_iso(st.activation_at),'mode',st.mode,
    'lastDetectedMatchAt',bot_iso(st.last_detected_match_at),'pollBoostAt',bot_iso(boost),
    'lastProcessedMatchId',st.last_processed_match_id,'lastProcessedMatchAt',bot_iso(st.last_processed_match_at),
    'baselineEstablishedAt',bot_iso(st.baseline_established_at),'baselineMatchCount',st.baseline_match_count,
    'backoffUntil',bot_iso(st.backoff_until),'consecutiveFailures',st.consecutive_failures,
    'session',case when ses.id is null then null else bot_session_json(ses) end
  ));
end $$;

create or replace function dashboard_get_gaming_session(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'state',coalesce((select jsonb_strip_nulls(jsonb_build_object(
      'mode',m.mode,'activeSessionId',m.active_session_id,'lastAcknowledgedAt',public.bot_iso(m.last_acknowledged_at),
      'updatedAt',public.bot_iso(m.updated_at)
    )) from public.gaming_session_manual_state m where m.club_id=p_club),'{"mode":"automatic"}'::jsonb),
    'session',(select jsonb_strip_nulls(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),'endAt',public.bot_iso(g.end_at),
      'active',g.active,'matchIds',g.match_ids,'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete
    )) from public.gaming_sessions g where g.club_id=p_club and g.active order by g.start_at desc limit 1),
    'worker',(select jsonb_strip_nulls(jsonb_build_object(
      'state',w.state,'pollingMode',w.polling_mode,'lastHeartbeatAt',public.bot_iso(w.last_heartbeat_at),
      'lastSuccessfulEaPollAt',public.bot_iso(w.last_successful_ea_poll_at)
    )) from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1),
    'commands',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',c.id,'commandType',c.command_type,'status',c.status,'requestedAt',public.bot_iso(c.requested_at),
      'acknowledgedAt',public.bot_iso(c.acknowledged_at),'workerId',c.worker_id,'detail',c.detail,
      'sessionBoundaryAt',public.bot_iso(c.session_boundary_at)
    ) order by c.requested_at desc,c.id desc),'[]'::jsonb)
      from public.gaming_session_commands c where c.club_id=p_club)
  ) where public.dashboard_is_authorized(p_club);
$$;

create or replace function dashboard_get_reports(p_club text)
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
      left join public.detected_events e on e.club_id=g.club_id and e.id='session-recap:' || g.id
      where g.club_id=p_club),'[]'::jsonb),
    'weekly',coalesce((select jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',w.interval_start_at,'intervalEndAt',w.interval_end_at,
      'scheduledAt',w.scheduled_at,'status',w.status,'reason',w.reason,'matchCount',w.match_count,
      'matchIds',w.match_ids,'lastCheckedAt',w.last_checked_at,
      'performance',coalesce(r.ranking,e.data->'performance'),'standings',coalesce(r.standings,e.data->'standings'),
      'modelVersion',coalesce(r.model_version,e.data->>'performanceModel'),'finalizedAt',coalesce(r.finalized_at,e.created_at)
    ) order by w.week_key desc) from public.weekly_recap_runs w
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      left join public.detected_events e on e.club_id=w.club_id and e.id='weekly-recap:' || w.week_key
      where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;

create or replace function bot_ack_gaming_session_command(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_status text:=p->>'status'; v_command public.gaming_session_commands;
begin
  if v_status not in ('processing','applied','failed','rejected') then raise exception 'INVALID_COMMAND_STATUS'; end if;
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at > now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into v_command from public.gaming_session_commands
    where id=(p->>'command_id')::uuid and club_id=p->>'club_id' for update;
  if not found then return jsonb_build_object('acknowledged',false); end if;
  if v_command.command_type is distinct from p->>'command_type' then raise exception 'COMMAND_TYPE_MISMATCH'; end if;
  if v_command.status not in ('pending','processing') then return jsonb_build_object('acknowledged',false); end if;
  if v_status <> 'processing' and (v_command.status <> 'processing' or v_command.worker_id <> p->>'worker_id') then
    raise exception 'COMMAND_NOT_CLAIMED';
  end if;
  if v_command.session_id is not null and p->>'session_id' is not null
    and v_command.session_id <> p->>'session_id' then raise exception 'COMMAND_SESSION_MISMATCH'; end if;
  update public.gaming_session_commands set
    status=v_status,worker_id=p->>'worker_id',session_id=coalesce(p->>'session_id',session_id),
    first_processing_at=coalesce(first_processing_at,now()),
    was_manual=coalesce(was_manual,(p->>'was_manual')::boolean),
    session_boundary_at=coalesce((p->>'session_boundary_at')::timestamptz,session_boundary_at),
    acknowledged_at=case when v_status='processing' then acknowledged_at else now() end,
    detail=left(coalesce(p->>'detail',''),500)
  where id=v_command.id and club_id=p->>'club_id';
  if v_status='applied' then
    insert into public.gaming_session_manual_state(club_id,mode,active_session_id,manual_started_at,last_acknowledged_at)
    values(p->>'club_id','automatic',p->>'session_id',null,now())
    on conflict(club_id) do update set mode='automatic',active_session_id=excluded.active_session_id,
      manual_started_at=null,last_acknowledged_at=now(),updated_at=now();
  end if;
  return jsonb_build_object('acknowledged',true);
end $$;
