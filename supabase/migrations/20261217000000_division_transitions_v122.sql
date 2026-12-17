-- Additive state for counter changes awaiting a corroborating division observation.
create table division_transitions (
  club_id text not null references clubs(id) on delete cascade,
  event_id text not null,
  state text not null check (state in ('pending', 'verified', 'expired', 'ambiguous')),
  deadline_at timestamptz not null,
  payload jsonb not null,
  resolved_at timestamptz,
  reason text,
  primary key (club_id, event_id)
);
create index division_transitions_pending_deadline on division_transitions (club_id, deadline_at) where state = 'pending';
alter table division_transitions enable row level security;
revoke all on table division_transitions from public, anon, authenticated;
grant all on table division_transitions to service_role;

create table division_observations (
  club_id text not null references clubs(id) on delete cascade,
  observed_at timestamptz not null,
  source text not null,
  raw_division jsonb,
  valid boolean not null,
  error text,
  promotions jsonb,
  relegations jsonb,
  primary key (club_id, observed_at, source)
);
create index division_observations_latest on division_observations (club_id, observed_at desc);
alter table division_observations enable row level security;
revoke all on table division_observations from public, anon, authenticated;
grant all on table division_observations to service_role;

create function bot__record_division_observation(v_club text, snap jsonb) returns void
language plpgsql as $$
declare obs jsonb := snap->'divisionObservation';
begin
  if obs is null or obs = 'null'::jsonb then return; end if;
  insert into division_observations (club_id, observed_at, source, raw_division, valid, error, promotions, relegations)
  values (v_club, (obs->>'observedAt')::timestamptz, obs->>'source', obs->'rawDivision',
    (obs->>'valid')::boolean, obs->>'error', snap->'promotions', snap->'relegations')
  on conflict (club_id, observed_at, source) do nothing;
end $$;

create function bot_record_division_observation(p jsonb) returns jsonb
language plpgsql as $$
begin
  perform bot__record_division_observation(p->>'club_id', p->'snapshot');
  return jsonb_build_object('ok', true);
end $$;

alter table tweet_queue add column graphic_decision jsonb;

create function bot_record_graphic_decision(p jsonb) returns jsonb
language plpgsql as $$
declare n integer;
begin
  if p->'decision'->>'outcome' not in ('ready', 'not_applicable', 'fallback', 'required') then
    raise exception 'invalid graphic decision';
  end if;
  update tweet_queue set graphic_decision = p->'decision'
  where club_id = p->>'club_id' and id = (p->>'queue_id')::uuid and status = 'processing'
    and claimed_by = p->>'worker_id' and publish_started_at is null;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', n = 1);
end $$;

create function bot_division_diagnostics(p jsonb) returns jsonb
language sql stable as $$
  with current_snapshot as (
    select snapshot_at, raw from club_snapshots where club_id = p->>'club_id' order by id desc limit 1
  ), valid_snapshot as (
    select snapshot_at, raw from club_snapshots where club_id = p->>'club_id'
      and raw->>'divisionSource' = 'currentSeasonLeaderboard/search' and raw->>'division' in ('1','2','3','4','5','6')
    order by id desc limit 1
  ), current_observation as (
    select * from division_observations where club_id = p->>'club_id' order by observed_at desc limit 1
  ), valid_observation as (
    select * from division_observations where club_id = p->>'club_id' and source = 'currentSeasonLeaderboard/search'
      and valid and raw_division::text in ('1','2','3','4','5','6') order by observed_at desc limit 1
  ), published as (
    select q.graphic_decision from published_tweets t left join tweet_queue q on q.id = t.queue_id
    where t.club_id = p->>'club_id'
  )
  select jsonb_build_object(
    'current', coalesce((select jsonb_build_object('at', bot_iso(observed_at), 'snapshot', jsonb_build_object(
      'division', case when valid then raw_division else null end, 'divisionSource', source,
      'divisionObservation', jsonb_strip_nulls(jsonb_build_object('source', source, 'observedAt', bot_iso(observed_at),
        'rawDivision', raw_division, 'valid', valid, 'error', error)))) from current_observation),
      (select jsonb_build_object('at', bot_iso(snapshot_at), 'snapshot',
        jsonb_build_object('division', raw->'division', 'divisionSource', raw->'divisionSource',
          'divisionObservation', raw->'divisionObservation')) from current_snapshot)),
    'lastValid', coalesce((select jsonb_build_object('at', bot_iso(observed_at), 'snapshot',
      jsonb_build_object('division', raw_division, 'divisionSource', source)) from valid_observation),
      (select jsonb_build_object('at', bot_iso(snapshot_at), 'snapshot',
        jsonb_build_object('division', raw->'division', 'divisionSource', raw->'divisionSource')) from valid_snapshot)),
    'graphics', jsonb_build_object(
      'publishedWithGraphic', (select count(*) from published where graphic_decision->>'outcome' = 'ready'),
      'publishedFallback', (select count(*) from published where graphic_decision->>'outcome' = 'fallback'),
      'publishedTextOnly', (select count(*) from published where graphic_decision->>'outcome' in ('fallback', 'not_applicable')),
      'unrecordedPublished', (select count(*) from published where graphic_decision is null),
      'recentFallbackReasons', coalesce((select jsonb_agg(reason) from (
        select q.graphic_decision->>'reason' as reason from published_tweets t join tweet_queue q on q.id = t.queue_id
        where t.club_id = p->>'club_id' and q.graphic_decision->>'outcome' = 'fallback'
        order by t.published_at desc limit 20) reasons), '[]'::jsonb)
    )
  )
$$;

create function bot_get_division_transitions(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(payload || jsonb_strip_nulls(jsonb_build_object(
    'state', state, 'resolvedAt', bot_iso(resolved_at), 'reason', reason
  )) order by deadline_at desc), '[]'::jsonb)
  from (select * from division_transitions where club_id = p->>'club_id'
    and (state = 'pending' or event_id in (
      select event_id from division_transitions where club_id = p->>'club_id' and state <> 'pending'
      order by resolved_at desc limit 20))) d
$$;

-- The existing snapshot lock also serializes deadline resolution with observation processing.
create function bot_process_snapshot_v122(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_result jsonb;
  d jsonb;
  v_state text;
  v_deadline timestamptz;
  v_count integer := 0;
  v_queued integer := 0;
  n integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('club-snapshot:' || v_club, 0));
  for d in select * from jsonb_array_elements(coalesce(p->'division_resolutions', '[]'::jsonb)) loop
    if d->'event'->>'id' is distinct from d->>'eventId' then raise exception 'division event identity mismatch'; end if;
    select state, deadline_at into v_state, v_deadline from division_transitions
      where club_id = v_club and event_id = d->>'eventId' for update;
    if not found or v_state <> 'pending'
      or (d->>'state' = 'verified' and ((d->>'at')::timestamptz >= v_deadline or clock_timestamp() >= v_deadline)) then
      return jsonb_build_object('saved', false, 'stale', true, 'events', 0, 'queued', 0);
    end if;
  end loop;
  v_result := bot_process_snapshot(p);
  if coalesce((v_result->>'stale')::boolean, false) then return v_result; end if;
  perform bot__record_division_observation(v_club, p->'snapshot');

  for d in select * from jsonb_array_elements(coalesce(p->'division_pending', '[]'::jsonb)) loop
    if d->'event'->>'id' is distinct from d->>'eventId' then raise exception 'division event identity mismatch'; end if;
    if not exists (select 1 from detected_events where id = d->>'eventId') then
      insert into division_transitions (club_id, event_id, state, deadline_at, payload)
      values (v_club, d->>'eventId', 'pending', (d->>'deadlineAt')::timestamptz, d);
    end if;
  end loop;
  for d in select * from jsonb_array_elements(coalesce(p->'division_resolutions', '[]'::jsonb)) loop
    if d->>'state' not in ('verified', 'ambiguous') then raise exception 'invalid division resolution'; end if;
    n := bot__store_event(v_club, d->'event', null, coalesce((p->>'ttl_minutes')::int, 360));
    if n > 0 then v_count := v_count + 1; end if;
    if n = 2 then v_queued := v_queued + 1; end if;
    update division_transitions set state = d->>'state', resolved_at = (d->>'at')::timestamptz,
      reason = nullif(d->>'reason', '')
      where club_id = v_club and event_id = d->>'eventId';
  end loop;
  return v_result || jsonb_build_object('events', (v_result->>'events')::int + v_count,
    'queued', (v_result->>'queued')::int + v_queued);
end $$;

create function bot_expire_division_transitions(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_now timestamptz := (p->>'now')::timestamptz;
  d division_transitions;
  ids jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('club-snapshot:' || v_club, 0));
  for d in select * from division_transitions where club_id = v_club and state = 'pending'
    and (deadline_at <= v_now or coalesce(p->'disabled_directions', '[]'::jsonb) ? (payload->>'direction'))
    order by deadline_at for update loop
    perform bot__store_event(v_club, d.payload->'event', null, 360);
    update division_transitions set state = case when d.deadline_at <= v_now then 'expired' else 'ambiguous' end,
      resolved_at = v_now, reason = case when d.deadline_at <= v_now then 'verification_timeout' else 'graphics_disabled' end
      where club_id = v_club and event_id = d.event_id;
    ids := ids || jsonb_build_array(jsonb_build_object('eventId', d.event_id,
      'state', case when d.deadline_at <= v_now then 'expired' else 'ambiguous' end,
      'reason', case when d.deadline_at <= v_now then 'verification_timeout' else 'graphics_disabled' end));
  end loop;
  return ids;
end $$;

revoke all on function bot_get_division_transitions(jsonb) from public, anon, authenticated;
revoke all on function bot__record_division_observation(text, jsonb) from public, anon, authenticated;
revoke all on function bot_record_division_observation(jsonb) from public, anon, authenticated;
revoke all on function bot_record_graphic_decision(jsonb) from public, anon, authenticated;
revoke all on function bot_division_diagnostics(jsonb) from public, anon, authenticated;
revoke all on function bot_process_snapshot_v122(jsonb) from public, anon, authenticated;
revoke all on function bot_expire_division_transitions(jsonb) from public, anon, authenticated;
grant execute on function bot_get_division_transitions(jsonb) to service_role;
grant execute on function bot__record_division_observation(text, jsonb) to service_role;
grant execute on function bot_record_division_observation(jsonb) to service_role;
grant execute on function bot_record_graphic_decision(jsonb) to service_role;
grant execute on function bot_division_diagnostics(jsonb) to service_role;
grant execute on function bot_process_snapshot_v122(jsonb) to service_role;
grant execute on function bot_expire_division_transitions(jsonb) to service_role;
