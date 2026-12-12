-- Announcement policy: five-level priorities, suppressed events, per-match publication ordering and an
-- explicit `expired` queue status. Additive; run after 20261212030000_club_achievements.sql.
-- Safe to re-run.

alter table detected_events add column if not exists suppressed_reason text;
alter table tweet_queue add column if not exists depends_on_event_id text;

do $$
declare c record;
begin
  for c in
    select conrelid::regclass as tbl, conname from pg_constraint
    where contype = 'c'
      and conrelid in ('detected_events'::regclass, 'tweet_queue'::regclass)
      and (pg_get_constraintdef(oid) like '%priority%' or pg_get_constraintdef(oid) like '%status%')
  loop
    execute format('alter table %s drop constraint %I', c.tbl, c.conname);
  end loop;
end $$;

alter table detected_events add constraint detected_events_priority_check check (priority between 1 and 5);
alter table tweet_queue add constraint tweet_queue_priority_check check (priority between 1 and 5);
alter table tweet_queue add constraint tweet_queue_status_check
  check (status in ('pending','processing','published','retrying','failed','skipped','requires_review','expired'));

-- Items that the previous release marked skipped purely because they expired keep their meaning under the new status.
update tweet_queue set status = 'expired' where status = 'skipped' and last_error = 'expired before publication';

create index if not exists tweet_queue_depends_idx on tweet_queue(club_id, event_id, status);

-- Stores one event. Returns 0 for a duplicate, 1 when stored without a queue item (suppressed or text-less),
-- 2 when stored and queued. A suppressed event keeps its reason and never reaches the queue.
create or replace function bot__store_event(p_club text, e jsonb, p_default_match text, p_ttl integer) returns integer
language plpgsql as $$
declare
  n integer;
  v_suppressed text := nullif(e->>'suppressedReason', '');
begin
  insert into detected_events (id, club_id, match_id, event_type, priority, data, status, suppressed_reason)
  values (e->>'id', p_club, coalesce(e->>'matchId', p_default_match), e->>'type', (e->>'priority')::int,
    coalesce(e->'data', '{}'::jsonb), case when v_suppressed is null then 'queued' else 'suppressed' end, v_suppressed)
  on conflict (id) do nothing;
  get diagnostics n = row_count;
  if n = 0 then return 0; end if;
  if v_suppressed is null and nullif(e->>'text', '') is not null then
    insert into tweet_queue (club_id, event_id, text, priority, status, expires_at, depends_on_event_id)
    values (p_club, e->>'id', e->>'text', (e->>'priority')::int, 'pending', now() + make_interval(mins => p_ttl), nullif(e->>'dependsOnEventId', ''))
    on conflict (event_id) do nothing;
    get diagnostics n = row_count;
    if n > 0 then return 2; end if;
  end if;
  return 1;
end $$;

create or replace function bot_process_snapshot(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  snap jsonb := p->'snapshot';
  v_latest bigint;
  v_expected bigint := nullif(p->>'expected_previous_id', '')::bigint;
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  e jsonb;
  s integer;
  v_events integer := 0;
  v_queued integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('club-snapshot:' || v_club, 0));
  select max(id) into v_latest from club_snapshots where club_id = v_club;
  if coalesce((p->>'check_previous')::boolean, false) and v_latest is distinct from v_expected then
    return jsonb_build_object('saved', false, 'stale', true, 'events', 0, 'queued', 0);
  end if;

  insert into club_snapshots (club_id, snapshot_at, division, season, games_played, wins, draws, losses, goals_for, goals_against, clean_sheets, raw, source, baseline, anomalies)
  values (v_club, coalesce((p->>'snapshot_at')::timestamptz, now()), (snap->>'division')::int, (snap->>'season')::int,
    (snap->>'gamesPlayed')::int, (snap->>'wins')::int, (snap->>'draws')::int, (snap->>'losses')::int, (snap->>'goalsFor')::int,
    (snap->>'goalsAgainst')::int, (snap->>'cleanSheets')::int, snap, 'ea', v_latest is null, coalesce(p->'anomalies', '[]'::jsonb));

  for e in select * from jsonb_array_elements(coalesce(p->'events', '[]'::jsonb)) loop
    s := bot__store_event(v_club, e, null, v_ttl);
    if s > 0 then v_events := v_events + 1; end if;
    if s = 2 then v_queued := v_queued + 1; end if;
  end loop;
  return jsonb_build_object('saved', true, 'stale', false, 'events', v_events, 'queued', v_queued);
end $$;

create or replace function bot_complete_match(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_match text := p->>'match_id';
  v_status text;
  v_completed timestamptz;
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  e jsonb;
  r jsonb;
  s integer;
  v_events integer := 0;
  v_queued integer := 0;
begin
  select processing_status, completed_at into v_status, v_completed from matches where id = v_match and club_id = v_club for update;
  if not found then raise exception 'MATCH_NOT_FOUND: %', v_match; end if;
  if v_status <> 'pending' then
    return jsonb_build_object('already', true, 'events', 0, 'queued', 0);
  end if;

  for e in select * from jsonb_array_elements(coalesce(p->'events', '[]'::jsonb)) loop
    s := bot__store_event(v_club, e, v_match, v_ttl);
    if s > 0 then v_events := v_events + 1; end if;
    if s = 2 then v_queued := v_queued + 1; end if;
  end loop;

  for r in select * from jsonb_array_elements(coalesce(p->'records', '[]'::jsonb)) loop
    if r->>'scope' = 'player' then
      insert into player_records (club_id, player_id, record_key, record_value, match_id, achieved_at)
      values (v_club, r->>'player_id', r->>'key', (r->>'value')::numeric, v_match, coalesce((r->>'achieved_at')::timestamptz, v_completed))
      on conflict (club_id, player_id, record_key) do update set record_value = excluded.record_value, match_id = excluded.match_id, achieved_at = excluded.achieved_at
      where player_records.record_value < excluded.record_value;
    else
      insert into club_records (club_id, record_key, record_value, match_id, achieved_at)
      values (v_club, r->>'key', (r->>'value')::numeric, v_match, coalesce((r->>'achieved_at')::timestamptz, v_completed))
      on conflict (club_id, record_key) do update set record_value = excluded.record_value, match_id = excluded.match_id, achieved_at = excluded.achieved_at
      where club_records.record_value < excluded.record_value;
    end if;
  end loop;

  if p->'session' is not null and p->'session' <> 'null'::jsonb then
    perform bot__save_session(v_club, p->'session');
  end if;

  update bot_state set
    last_processed_match_id = v_match,
    last_processed_match_at = v_completed,
    last_detected_match_at = case when p ? 'lastDetectedMatchAt' then (p->>'lastDetectedMatchAt')::timestamptz else last_detected_match_at end,
    updated_at = now()
  where club_id = v_club;

  update matches set processing_status = 'processed', processed_at = now() where id = v_match;
  return jsonb_build_object('already', false, 'events', v_events, 'queued', v_queued);
end $$;

create or replace function bot_enqueue_event(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  e jsonb := (p->'event') || jsonb_build_object('text', p->>'text');
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  s integer;
begin
  s := bot__store_event(v_club, e, null, v_ttl);
  if p->>'session_id' is not null then
    update gaming_sessions set recap_queued = true, updated_at = now() where id = p->>'session_id';
  end if;
  return jsonb_build_object('queued', s = 2);
end $$;

-- A tweet that belongs to a match waits only while the match result tweet can still publish (pending, retrying or
-- processing). A result that was published, failed, expired, skipped or needs review releases the others, so a failed
-- result never blocks them permanently, and ordering survives restarts because it is derived from stored rows.
create or replace function bot_claim_tweet(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_worker text := p->>'worker_id';
  v_lease integer := coalesce((p->>'lease_seconds')::int, 300);
  v_recovered integer;
  q tweet_queue;
begin
  perform pg_advisory_xact_lock(hashtext('claim:' || v_club));

  update tweet_queue set status = 'expired', last_error = 'expired before publication', updated_at = now()
  where club_id = v_club and status in ('pending', 'retrying') and expires_at is not null and expires_at < now();

  update tweet_queue set
    status = case when publish_started_at is null then 'pending' else 'requires_review' end,
    last_error = case when publish_started_at is null
      then 'recovered: worker stopped before publishing started'
      else 'publication outcome unknown after an interrupted worker; verify on X before requeueing' end,
    claimed_by = null, lease_expires_at = null, updated_at = now()
  where club_id = v_club and status = 'processing' and lease_expires_at < now();
  get diagnostics v_recovered = row_count;

  if exists (select 1 from tweet_queue where club_id = v_club and status = 'processing') then
    return jsonb_build_object('item', null, 'blocked', 'publishing_in_progress', 'recovered', v_recovered);
  end if;
  if (select count(*) from published_tweets where club_id = v_club and published_at >= (p->>'day_start')::timestamptz) >= (p->>'max_per_day')::int then
    return jsonb_build_object('item', null, 'blocked', 'daily_limit', 'recovered', v_recovered);
  end if;
  if exists (select 1 from published_tweets where club_id = v_club and published_at > now() - make_interval(secs => coalesce((p->>'min_seconds')::int, 0))) then
    return jsonb_build_object('item', null, 'blocked', 'min_spacing', 'recovered', v_recovered);
  end if;

  select * into q from tweet_queue t
  where t.club_id = v_club and t.status in ('pending', 'retrying') and t.next_attempt_at <= now()
    and (t.depends_on_event_id is null or not exists (
      select 1 from tweet_queue d
      where d.club_id = v_club and d.event_id = t.depends_on_event_id and d.status in ('pending', 'retrying', 'processing')))
  order by t.priority, t.created_at
  limit 1 for update skip locked;
  if not found then
    return jsonb_build_object('item', null, 'recovered', v_recovered);
  end if;

  update tweet_queue set status = 'processing', claimed_by = v_worker, claimed_at = now(),
    lease_expires_at = now() + make_interval(secs => v_lease), publish_started_at = null, updated_at = now()
  where id = q.id;
  return jsonb_build_object('recovered', v_recovered, 'item', jsonb_build_object(
    'id', q.id, 'eventId', q.event_id, 'text', q.text, 'priority', q.priority, 'attempts', q.attempts, 'status', 'processing',
    'dependsOnEventId', q.depends_on_event_id
  ));
end $$;

create or replace function bot_status(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'queue', coalesce((select jsonb_object_agg(status, c) from (select status, count(*) c from tweet_queue where club_id = p->>'club_id' group by status) q), '{}'::jsonb),
    'matches', coalesce((select jsonb_object_agg(processing_status, c) from (select processing_status, count(*) c from matches where club_id = p->>'club_id' group by processing_status) m), '{}'::jsonb),
    'events', (select count(*) from detected_events where club_id = p->>'club_id'),
    'suppressedEvents', (select count(*) from detected_events where club_id = p->>'club_id' and status = 'suppressed'),
    'published', (select count(*) from published_tweets where club_id = p->>'club_id'),
    'lastRun', (select to_jsonb(r) - 'error' from (select outcome, bot_iso(completed_at) as completed_at, new_count, event_count, queued_count from bot_runs where club_id = p->>'club_id' order by id desc limit 1) r)
  )
$$;

-- Repository functions are callable only with the service/secret key (never anon or authenticated).
do $$
declare r record; role_name text;
begin
  for r in
    select pr.oid::regprocedure as sig
    from pg_proc pr join pg_namespace ns on ns.oid = pr.pronamespace
    where ns.nspname = 'public' and (pr.proname like 'bot\_%')
  loop
    execute format('revoke all on function %s from public', r.sig);
    foreach role_name in array array['anon', 'authenticated'] loop
      begin
        execute format('revoke all on function %s from %I', r.sig, role_name);
      exception when undefined_object then null;
      end;
    end loop;
    begin
      execute format('grant execute on function %s to service_role', r.sig);
    exception when undefined_object then null;
    end;
  end loop;
end $$;
