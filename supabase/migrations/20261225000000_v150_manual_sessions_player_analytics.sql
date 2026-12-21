-- Fr3sh FC V1.5 additive migration: manual gaming sessions and player performance reports.
-- Apply manually after approval. This migration does not alter or backfill existing records.

-- A player's profile position is not evidence of their position in an archived match.
-- New ingestions store only per-match positions in the existing sanitized match metadata.
create or replace function bot_match_json(m matches) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', m.id, 'completedAt', bot_iso(m.completed_at), 'opponentName', m.opponent_name,
    'opponentId', m.opponent_id, 'clubScore', m.club_score, 'opponentScore', m.opponent_score,
    'result', m.result, 'competitionType', m.competition_type, 'completed', m.completed,
    'forfeitedByClub', m.forfeited_by_club, 'forfeitedByOpponent', m.forfeited_by_opponent,
    'status', m.processing_status,
    'playerStats', coalesce((
      select jsonb_agg(jsonb_build_object(
        'playerId', s.player_id, 'username', pl.username, 'position', pl.position,
        'matchPosition', m.raw->'playerPositions'->>s.player_id,
        'goals', s.goals, 'assists', s.assists, 'rating', s.rating, 'shots', s.shots,
        'passAttempts', s.pass_attempts, 'passes', s.passes,
        'passCompletionPercentage', s.pass_completion_percentage,
        'tackleAttempts', s.tackle_attempts, 'tackles', s.tackles, 'interceptions', s.interceptions,
        'saves', s.saves, 'goalsConceded', s.goals_conceded, 'cleanSheet', s.clean_sheet,
        'playerOfTheMatch', s.player_of_the_match, 'redCards', s.red_cards,
        'secondsPlayed', s.seconds_played, 'penaltySaves', s.penalty_saves
      ) order by s.player_id)
      from player_match_stats s join players pl on pl.id = s.player_id
      where s.match_id = m.id
    ), '[]'::jsonb)
  ))
$$;

alter table gaming_sessions add column if not exists manual_active boolean not null default false;
alter table gaming_sessions add column if not exists manual_started_at timestamptz;
alter table gaming_sessions add column if not exists session_boundary_at timestamptz;

create or replace function bot_session_json(g gaming_sessions) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', g.id, 'startAt', public.bot_iso(g.start_at), 'endAt', public.bot_iso(g.end_at), 'active', g.active,
    'matchIds', g.match_ids, 'wins', g.wins, 'draws', g.draws, 'losses', g.losses,
    'goalsFor', g.goals_for, 'goalsAgainst', g.goals_against, 'cleanSheets', g.clean_sheets,
    'recapQueued', g.recap_queued, 'coverageIncomplete', g.coverage_incomplete,
    'manualActive', case when g.manual_active then true else null end, 'manualStartedAt', public.bot_iso(g.manual_started_at),
    'sessionBoundaryAt', public.bot_iso(g.session_boundary_at)
  ))
$$;

create or replace function bot__save_session(p_club text, s jsonb) returns void
language plpgsql as $$
begin
  insert into gaming_sessions (id, club_id, start_at, end_at, active, match_ids, wins, draws, losses,
    goals_for, goals_against, clean_sheets, recap_queued, coverage_incomplete,
    manual_active, manual_started_at, session_boundary_at, updated_at)
  values (s->>'id', p_club, (s->>'startAt')::timestamptz, (s->>'endAt')::timestamptz,
    coalesce((s->>'active')::boolean, true), coalesce(s->'matchIds', '[]'::jsonb),
    coalesce((s->>'wins')::int, 0), coalesce((s->>'draws')::int, 0), coalesce((s->>'losses')::int, 0),
    coalesce((s->>'goalsFor')::int, 0), coalesce((s->>'goalsAgainst')::int, 0), coalesce((s->>'cleanSheets')::int, 0),
    coalesce((s->>'recapQueued')::boolean, false), coalesce((s->>'coverageIncomplete')::boolean, false),
    coalesce((s->>'manualActive')::boolean, false), (s->>'manualStartedAt')::timestamptz,
    (s->>'sessionBoundaryAt')::timestamptz, now())
  on conflict (id) do update set
    start_at = excluded.start_at, end_at = excluded.end_at, active = excluded.active, match_ids = excluded.match_ids,
    wins = excluded.wins, draws = excluded.draws, losses = excluded.losses,
    goals_for = excluded.goals_for, goals_against = excluded.goals_against, clean_sheets = excluded.clean_sheets,
    recap_queued = gaming_sessions.recap_queued or excluded.recap_queued,
    manual_active = case when s ? 'manualActive' then excluded.manual_active else gaming_sessions.manual_active end,
    manual_started_at = case when s ? 'manualActive' then excluded.manual_started_at else gaming_sessions.manual_started_at end,
    session_boundary_at = case when s ? 'manualActive' then excluded.session_boundary_at else gaming_sessions.session_boundary_at end,
    coverage_incomplete = excluded.coverage_incomplete or exists (
      select 1 from sync_reconciliation sr, jsonb_array_elements(coalesce(sr.state->'gaps', '[]'::jsonb)) g
      where sr.club_id = p_club and excluded.start_at <= (g->>'endAt')::timestamptz
        and coalesce(excluded.end_at, now()) >= (g->>'startAt')::timestamptz
    ), updated_at = now()
  where gaming_sessions.club_id = p_club;
  if not found then raise exception 'SESSION_CLUB_MISMATCH'; end if;
  update bot_state set active_session_id = s->>'id', updated_at = now() where club_id = p_club;
end $$;

create or replace function bot_get_gaming_session(p jsonb) returns jsonb
language sql stable security definer set search_path='' as $$
  select public.bot_session_json(g) from public.gaming_sessions g
  where g.club_id=p->>'club_id' and g.id=p->>'session_id'
$$;
revoke all on function bot_get_gaming_session(jsonb) from public,anon,authenticated;
grant execute on function bot_get_gaming_session(jsonb) to service_role;

create or replace function bot_save_manual_session(p jsonb) returns jsonb
language plpgsql as $$
begin
  perform 1 from worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at > now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  perform bot__save_session(p->>'club_id',p->'session');
  return jsonb_build_object('saved',true);
end $$;
revoke all on function bot_save_manual_session(jsonb) from public,anon,authenticated;
grant execute on function bot_save_manual_session(jsonb) to service_role;

create or replace function bot_close_gaming_session(p jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare g public.gaming_sessions;
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at > now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into g from public.gaming_sessions
    where club_id=p->>'club_id' and id=p->>'session_id' for update;
  if not found then raise exception 'SESSION_NOT_FOUND'; end if;
  if g.active then
    if p->>'ended_at' is null or (p->>'ended_at')::timestamptz < greatest(g.start_at,coalesce(g.end_at,g.start_at)) then
      raise exception 'INVALID_SESSION_END_TIME';
    end if;
    if not exists(select 1 from public.bot_state where club_id=p->>'club_id' and active_session_id=g.id) then
      raise exception 'SESSION_NOT_CURRENT';
    end if;
    update public.gaming_sessions set active=false,manual_active=false,manual_started_at=null,
      end_at=(p->>'ended_at')::timestamptz,updated_at=now()
    where id=g.id and club_id=p->>'club_id' returning * into g;
  end if;
  return public.bot_session_json(g);
end $$;
revoke all on function bot_close_gaming_session(jsonb) from public,anon,authenticated;
grant execute on function bot_close_gaming_session(jsonb) to service_role;

create table if not exists gaming_session_manual_state (
  club_id text primary key references clubs(id) on delete cascade,
  mode text not null default 'automatic' check (mode in ('automatic','manual')),
  active_session_id text,
  manual_started_at timestamptz,
  manual_started_by uuid,
  last_acknowledged_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists gaming_session_commands (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  command_type text not null check (command_type in ('start_session','end_session_recap','return_to_automatic')),
  idempotency_key text not null,
  status text not null default 'pending' check (status in ('pending','processing','applied','failed','rejected')),
  session_id text,
  was_manual boolean,
  session_boundary_at timestamptz,
  auth_user_id uuid,
  worker_id text,
  requested_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  detail text,
  unique (club_id, idempotency_key)
);
create index if not exists gaming_session_commands_pending
  on gaming_session_commands(club_id,status,requested_at);

create table if not exists player_performance_reports (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  report_type text not null check (report_type in ('session','weekly')),
  report_period text not null,
  session_id text,
  model_version text not null,
  ranking jsonb not null,
  standings jsonb not null default '{}'::jsonb,
  finalized_at timestamptz,
  queue_status text,
  created_at timestamptz not null default now(),
  unique (club_id, report_type, report_period)
);

alter table gaming_session_manual_state enable row level security;
alter table gaming_session_commands enable row level security;
alter table player_performance_reports enable row level security;

revoke all on gaming_session_manual_state from public, anon, authenticated, service_role;
revoke all on gaming_session_commands from public, anon, authenticated, service_role;
revoke all on player_performance_reports from public, anon, authenticated, service_role;

create or replace function dashboard_request_gaming_session_command(
  p_club text, p_command_type text, p_idempotency_key text
)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_existing public.gaming_session_commands; v_id uuid;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if v_user is null then raise exception 'UNAUTHENTICATED'; end if;
  if p_command_type not in ('start_session','end_session_recap','return_to_automatic') then raise exception 'INVALID_COMMAND'; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) < 8 or length(p_idempotency_key) > 128 then raise exception 'INVALID_IDEMPOTENCY_KEY'; end if;
  perform pg_advisory_xact_lock(hashtextextended('gaming-session-command:' || p_club,0));
  select * into v_existing from public.gaming_session_commands
    where club_id=p_club and idempotency_key=p_idempotency_key;
  if found then
    if v_existing.command_type <> p_command_type then raise exception 'IDEMPOTENCY_KEY_CONFLICT'; end if;
    return jsonb_build_object('id',v_existing.id,'status',v_existing.status,'duplicate',true);
  end if;
  if exists(select 1 from public.gaming_session_commands
    where club_id=p_club and status in ('pending','processing')) then
    raise exception 'CONTRADICTORY_PENDING_COMMAND';
  end if;
  insert into public.gaming_session_commands(club_id,command_type,idempotency_key,auth_user_id)
  values(p_club,p_command_type,p_idempotency_key,v_user)
  returning id into v_id;
  insert into public.runtime_configuration_audit(club_id,revision,auth_user_id,setting_key,previous_value,new_value)
  select p_club,coalesce((select revision from public.runtime_configuration_revisions r where r.club_id=p_club),0),
    v_user,'MANUAL_GAMING_SESSION','null'::jsonb,jsonb_build_object('command',p_command_type,'commandId',v_id)
  on conflict do nothing;
  return jsonb_build_object('id',v_id,'status','pending','duplicate',false);
end $$;
revoke all on function dashboard_request_gaming_session_command(text,text,text) from public,anon;
grant execute on function dashboard_request_gaming_session_command(text,text,text) to authenticated;

create or replace function bot_get_gaming_session_commands(p jsonb)
returns jsonb language sql stable security definer set search_path=''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id,'commandType',c.command_type,'idempotencyKey',c.idempotency_key,
    'status',c.status,'sessionId',c.session_id,'wasManual',c.was_manual,'sessionBoundaryAt',public.bot_iso(c.session_boundary_at),
    'requestedAt',public.bot_iso(c.requested_at),'workerId',c.worker_id,
    'acknowledgedAt',public.bot_iso(c.acknowledged_at),'detail',c.detail
  ) order by c.requested_at) ,'[]'::jsonb)
  from public.gaming_session_commands c
  where c.club_id=p->>'club_id' and c.status in ('pending','processing');
$$;
revoke all on function bot_get_gaming_session_commands(jsonb) from public,anon,authenticated;
grant execute on function bot_get_gaming_session_commands(jsonb) to service_role;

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
    status=v_status,worker_id=p->>'worker_id',
    session_id=coalesce(p->>'session_id',session_id),
    was_manual=coalesce(was_manual,(p->>'was_manual')::boolean),
    session_boundary_at=coalesce((p->>'session_boundary_at')::timestamptz,session_boundary_at),
    acknowledged_at=case when v_status='processing' then acknowledged_at else now() end,
    detail=left(coalesce(p->>'detail',''),500)
  where id=(p->>'command_id')::uuid and club_id=p->>'club_id';
  if v_status='applied' then
    insert into public.gaming_session_manual_state(club_id,mode,active_session_id,manual_started_at,last_acknowledged_at)
    values(p->>'club_id',case when v_command.command_type='start_session' then 'manual' else 'automatic' end,
      p->>'session_id',case when v_command.command_type='start_session'
        then coalesce((p->>'manual_started_at')::timestamptz,now()) else null end,now())
    on conflict(club_id) do update set mode=excluded.mode,active_session_id=excluded.active_session_id,
      manual_started_at=excluded.manual_started_at,last_acknowledged_at=now(),updated_at=now();
  end if;
  return jsonb_build_object('acknowledged',true);
end $$;
revoke all on function bot_ack_gaming_session_command(jsonb) from public,anon,authenticated;
grant execute on function bot_ack_gaming_session_command(jsonb) to service_role;

create or replace function dashboard_get_gaming_session(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'state',coalesce((select jsonb_strip_nulls(jsonb_build_object(
      'mode',m.mode,'activeSessionId',m.active_session_id,'manualStartedAt',public.bot_iso(m.manual_started_at),
      'lastAcknowledgedAt',public.bot_iso(m.last_acknowledged_at),'updatedAt',public.bot_iso(m.updated_at)
    )) from public.gaming_session_manual_state m where m.club_id=p_club),'{"mode":"automatic"}'::jsonb),
    'session',(select jsonb_strip_nulls(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),'endAt',public.bot_iso(g.end_at),
      'active',g.active,'matchIds',g.match_ids,'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete
    )) from public.gaming_sessions g where g.club_id=p_club
      and (g.active or g.id=(select active_session_id from public.gaming_session_manual_state s where s.club_id=p_club))
      order by g.start_at desc limit 1),
    'commands',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',c.id,'commandType',c.command_type,'status',c.status,'requestedAt',public.bot_iso(c.requested_at),
      'acknowledgedAt',public.bot_iso(c.acknowledged_at),'workerId',c.worker_id,'detail',c.detail,
      'sessionBoundaryAt',public.bot_iso(c.session_boundary_at)
    ) order by c.requested_at desc),'[]'::jsonb)
      from public.gaming_session_commands c where c.club_id=p_club)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_gaming_session(text) from public,anon;
grant execute on function dashboard_get_gaming_session(text) to authenticated;

create or replace function dashboard_get_reports(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'sessions',coalesce((select jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',g.start_at,'endAt',g.end_at,'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete,
      'recapQueued',g.recap_queued,'performance',r.ranking,'standings',r.standings,
      'modelVersion',r.model_version,'finalizedAt',r.finalized_at,'queueStatus',r.queue_status
    ) order by g.start_at desc) from public.gaming_sessions g
      left join public.player_performance_reports r
      on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      where g.club_id=p_club),'[]'::jsonb),
    'weekly',coalesce((select jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',w.interval_start_at,'intervalEndAt',w.interval_end_at,
      'scheduledAt',w.scheduled_at,'status',w.status,'reason',w.reason,'matchCount',w.match_count,
      'matchIds',w.match_ids,'lastCheckedAt',w.last_checked_at
    ) order by w.week_key desc) from public.weekly_recap_runs w where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_reports(text) from public,anon;
grant execute on function dashboard_get_reports(text) to authenticated;

create or replace function dashboard_get_overview(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'club',(select jsonb_build_object('id',c.id,'name',c.name,'platform',c.platform) from public.clubs c where c.id=p_club),
    'worker',(select jsonb_strip_nulls(jsonb_build_object(
      'workerId',w.worker_id,'appVersion',w.app_version,'environment',w.environment,
      'startedAt',w.started_at,'lastHeartbeatAt',w.last_heartbeat_at,'state',w.state,
      'pollingMode',w.polling_mode,'publishingEnabled',w.publishing_enabled,'dryRun',w.dry_run,
      'consecutivePollingFailures',w.consecutive_polling_failures,'backoffUntil',w.backoff_until,
      'lastSuccessfulEaPollAt',w.last_successful_ea_poll_at,'lastSuccessfulQueueCycleAt',w.last_successful_queue_cycle_at,
      'lastSuccessfulReconciliationAt',w.last_successful_reconciliation_at,'lastSuccessfulMatchIngestionAt',w.last_successful_match_ingestion_at,
      'lastSuccessfulPublicationAt',w.last_successful_x_publication_at,'subsystemHealth',w.subsystem_health
    )) from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1),
    'division',(select jsonb_strip_nulls(jsonb_build_object(
      'rawDivision',d.raw_division,'division',
        case when d.valid then case d.raw_division::text when '1' then 'Elite Division'
          when '2' then 'Division 1' when '3' then 'Division 2' when '4' then 'Division 3'
          when '5' then 'Division 4' when '6' then 'Division 5' else null end else null end,
      'source',d.source,'observedAt',public.bot_iso(d.observed_at),
      'verified',coalesce(d.valid and d.raw_division::text in ('1','2','3','4','5','6')
        and d.observed_at <= now(),false),
      'stale',d.observed_at < now()-interval '30 minutes',
      'status',case when not d.valid or d.raw_division::text not in ('1','2','3','4','5','6')
                          or d.raw_division is null or d.observed_at > now() then 'unverified'
                    when d.observed_at < now()-interval '30 minutes' then 'stale' else 'verified' end
    )) from public.division_observations d
      where d.club_id=p_club and d.source='currentSeasonLeaderboard/search'
      order by d.observed_at desc limit 1),
    'gamingSession',(select public.dashboard_get_gaming_session(p_club)->'session'),
    'publishedTotal',(select count(*) from public.published_tweets t where t.club_id=p_club),
    'publishedToday',(select count(*) from public.published_tweets t where t.club_id=p_club and t.published_at>=date_trunc('day',now())),
    'pendingQueue',(select count(*) from public.tweet_queue q where q.club_id=p_club and q.status in ('pending','processing','retrying','requires_review')),
    'activeIncidents',(select count(*) from public.operational_incidents i where i.club_id=p_club and i.status='active'),
    'archivedMatches',(select count(*) from public.matches m where m.club_id=p_club),
    'lastEaPoll',(select w.last_successful_ea_poll_at from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1),
    'publicationActivity',(select coalesce(jsonb_agg(row_to_json(d) order by d.bucket_day),'[]'::jsonb) from (
      select date_trunc('day',published_at) bucket_day,count(*) posts
      from public.published_tweets where club_id=p_club and published_at>=now()-interval '30 days' group by 1
    ) d),
    'recentIncidents',(select coalesce(jsonb_agg(row_to_json(i) order by i.latest_occurrence_at desc),'[]'::jsonb) from (
      select id,title,severity,service,first_occurrence_at,latest_occurrence_at,status,occurrence_count
      from public.operational_incidents where club_id=p_club and status='active' order by latest_occurrence_at desc limit 10
    ) i)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_overview(text) from public,anon;
grant execute on function dashboard_get_overview(text) to authenticated;
