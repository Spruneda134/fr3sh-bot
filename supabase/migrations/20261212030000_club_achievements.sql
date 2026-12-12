-- Club achievements: verified snapshot comparison, tracked records and locally tracked player milestones.
-- Additive only. Previously executed migrations are untouched; functions are replaced with create or replace.
-- Run this migration manually in the Supabase SQL editor after 20261212020000_persistent_repository.sql.

-- ---------------------------------------------------------------------------------------------------
-- Snapshots: remember fields that contradicted the verified history so they are never used as a basis.
-- ---------------------------------------------------------------------------------------------------
alter table club_snapshots add column if not exists anomalies jsonb not null default '[]'::jsonb;

-- ---------------------------------------------------------------------------------------------------
-- Goalkeeper clean sheets in locally tracked career totals (NULL until observed, never zero-filled).
-- ---------------------------------------------------------------------------------------------------
alter table player_career_stats add column if not exists clean_sheets integer;
alter table player_career_stats add column if not exists clean_sheets_known_matches integer not null default 0;

-- Backfill from stored matches (goalkeepers only; EA reports the clean-sheet flag for every player).
update player_career_stats pcs set
  clean_sheets = src.clean_sheets,
  clean_sheets_known_matches = src.known
from (
  select m.club_id, s.player_id,
    sum(case when s.clean_sheet then 1 else 0 end)::int as clean_sheets,
    count(s.clean_sheet)::int as known
  from player_match_stats s
  join matches m on m.id = s.match_id
  join players pl on pl.id = s.player_id
  where lower(coalesce(pl.position, '')) = 'goalkeeper' and s.clean_sheet is not null
  group by m.club_id, s.player_id
) src
where pcs.club_id = src.club_id and pcs.player_id = src.player_id and pcs.source = 'bot_tracked';

-- Ingestion now also tracks goalkeeper clean sheets.
create or replace function bot__ingest(p_club text, p_matches jsonb, p_activation timestamptz, p_force_baseline boolean)
returns jsonb language plpgsql as $$
declare
  m jsonb;
  s jsonb;
  inserted text[] := '{}';
  v_completed timestamptz;
  v_status text;
  v_gk boolean;
  n integer;
begin
  for m in select * from jsonb_array_elements(coalesce(p_matches, '[]'::jsonb)) loop
    v_completed := (m->>'completedAt')::timestamptz;
    v_status := case when p_force_baseline or p_activation is null or v_completed < p_activation then 'baseline' else 'pending' end;
    insert into matches (id, club_id, completed_at, opponent_name, opponent_id, club_score, opponent_score, result, competition_type, completed, forfeited_by_club, forfeited_by_opponent, raw, processing_status)
    values (
      m->>'id', p_club, v_completed, m->>'opponentName', m->>'opponentId', (m->>'clubScore')::int, (m->>'opponentScore')::int,
      m->>'result', m->>'competitionType', coalesce((m->>'completed')::boolean, true),
      (m->>'forfeitedByClub')::boolean, (m->>'forfeitedByOpponent')::boolean, coalesce(m->'raw', '{}'::jsonb), v_status
    )
    on conflict (id) do nothing;
    get diagnostics n = row_count;
    if n = 0 then continue; end if;
    inserted := inserted || (m->>'id');

    for s in select * from jsonb_array_elements(coalesce(m->'playerStats', '[]'::jsonb)) loop
      v_gk := lower(coalesce(s->>'position', '')) = 'goalkeeper' and s->>'cleanSheet' is not null;
      insert into players (id, username, position, updated_at)
      values (s->>'playerId', s->>'username', s->>'position', now())
      on conflict (id) do update set username = excluded.username, position = coalesce(excluded.position, players.position), updated_at = now();

      insert into player_match_stats (match_id, player_id, goals, assists, rating, shots, pass_attempts, passes, pass_completion_percentage, tackle_attempts, tackles, interceptions, saves, goals_conceded, clean_sheet, player_of_the_match, red_cards, seconds_played, penalty_saves)
      values (
        m->>'id', s->>'playerId', (s->>'goals')::int, (s->>'assists')::int, (s->>'rating')::numeric, (s->>'shots')::int,
        (s->>'passAttempts')::int, (s->>'passes')::int, (s->>'passCompletionPercentage')::numeric, (s->>'tackleAttempts')::int,
        (s->>'tackles')::int, (s->>'interceptions')::int, (s->>'saves')::int, (s->>'goalsConceded')::int,
        (s->>'cleanSheet')::boolean, (s->>'playerOfTheMatch')::boolean, (s->>'redCards')::int, (s->>'secondsPlayed')::int,
        (s->>'penaltySaves')::int
      )
      on conflict (match_id, player_id) do nothing;

      insert into player_career_stats (club_id, player_id, source, matches_played, goals, goals_known_matches, assists, assists_known_matches, rating_sum, rating_known_matches, clean_sheets, clean_sheets_known_matches, tracked_since, as_of)
      values (
        p_club, s->>'playerId', 'bot_tracked', 1,
        (s->>'goals')::int, case when s->>'goals' is null then 0 else 1 end,
        (s->>'assists')::int, case when s->>'assists' is null then 0 else 1 end,
        (s->>'rating')::numeric, case when s->>'rating' is null then 0 else 1 end,
        case when v_gk then (case when (s->>'cleanSheet')::boolean then 1 else 0 end) else null end, case when v_gk then 1 else 0 end,
        now(), now()
      )
      on conflict (club_id, player_id, source) do update set
        matches_played = player_career_stats.matches_played + 1,
        goals = case when excluded.goals is null then player_career_stats.goals else coalesce(player_career_stats.goals, 0) + excluded.goals end,
        goals_known_matches = player_career_stats.goals_known_matches + excluded.goals_known_matches,
        assists = case when excluded.assists is null then player_career_stats.assists else coalesce(player_career_stats.assists, 0) + excluded.assists end,
        assists_known_matches = player_career_stats.assists_known_matches + excluded.assists_known_matches,
        rating_sum = case when excluded.rating_sum is null then player_career_stats.rating_sum else coalesce(player_career_stats.rating_sum, 0) + excluded.rating_sum end,
        rating_known_matches = player_career_stats.rating_known_matches + excluded.rating_known_matches,
        clean_sheets = case when excluded.clean_sheets is null then player_career_stats.clean_sheets else coalesce(player_career_stats.clean_sheets, 0) + excluded.clean_sheets end,
        clean_sheets_known_matches = player_career_stats.clean_sheets_known_matches + excluded.clean_sheets_known_matches,
        as_of = now();
    end loop;
  end loop;
  return jsonb_build_object('inserted', to_jsonb(inserted));
end $$;

create or replace function bot_get_career_stats(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'playerId', player_id, 'source', source, 'matchesPlayed', matches_played,
    'goals', goals, 'goalsKnownMatches', goals_known_matches,
    'assists', assists, 'assistsKnownMatches', assists_known_matches,
    'ratingSum', rating_sum, 'ratingKnownMatches', rating_known_matches,
    'cleanSheets', clean_sheets, 'cleanSheetsKnownMatches', clean_sheets_known_matches,
    'trackedSince', bot_iso(tracked_since)
  ))), '[]'::jsonb)
  from player_career_stats where club_id = p->>'club_id'
$$;

-- ---------------------------------------------------------------------------------------------------
-- Snapshots + derived events in one transaction.
-- ---------------------------------------------------------------------------------------------------
create or replace function bot_get_snapshots(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', x.id::text,
    'at', bot_iso(x.snapshot_at),
    'baseline', x.baseline,
    'anomalies', x.anomalies,
    'snapshot', x.raw
  ) order by x.id desc), '[]'::jsonb)
  from (
    select * from club_snapshots where club_id = p->>'club_id' order by id desc limit coalesce((p->>'limit')::int, 5)
  ) x
$$;

-- Stores a verified snapshot together with the events (and queued tweets) derived from it. If a newer snapshot
-- exists than the one the caller evaluated, nothing is written and stale=true is returned. A crash before commit
-- leaves no snapshot, so the next poll re-derives the same events; event ids are deterministic and conflict-safe.
create or replace function bot_process_snapshot(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  snap jsonb := p->'snapshot';
  v_latest bigint;
  v_expected bigint := nullif(p->>'expected_previous_id', '')::bigint;
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  e jsonb;
  n integer;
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
    insert into detected_events (id, club_id, match_id, event_type, priority, data, status)
    values (e->>'id', v_club, e->>'matchId', e->>'type', (e->>'priority')::int, coalesce(e->'data', '{}'::jsonb), 'queued')
    on conflict (id) do nothing;
    get diagnostics n = row_count;
    if n = 0 then continue; end if;
    v_events := v_events + 1;
    if e->>'text' is not null then
      insert into tweet_queue (club_id, event_id, text, priority, status, expires_at)
      values (v_club, e->>'id', e->>'text', (e->>'priority')::int, 'pending', now() + make_interval(mins => v_ttl))
      on conflict (event_id) do nothing;
      get diagnostics n = row_count;
      v_queued := v_queued + n;
    end if;
  end loop;
  return jsonb_build_object('saved', true, 'stale', false, 'events', v_events, 'queued', v_queued);
end $$;

-- ---------------------------------------------------------------------------------------------------
-- Records
-- ---------------------------------------------------------------------------------------------------
create or replace function bot_get_record_rows(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(x), '[]'::jsonb) from (
    select jsonb_strip_nulls(jsonb_build_object('scope', 'club', 'key', record_key, 'value', record_value, 'matchId', match_id)) as x
    from club_records where club_id = p->>'club_id'
    union all
    select jsonb_strip_nulls(jsonb_build_object('scope', 'player', 'playerId', player_id, 'key', record_key, 'value', record_value, 'matchId', match_id))
    from player_records where club_id = p->>'club_id'
  ) rows
$$;

-- Match completion now also stores the records raised by the match in the same transaction.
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
  n integer;
  v_events integer := 0;
  v_queued integer := 0;
begin
  select processing_status, completed_at into v_status, v_completed from matches where id = v_match and club_id = v_club for update;
  if not found then raise exception 'MATCH_NOT_FOUND: %', v_match; end if;
  if v_status <> 'pending' then
    return jsonb_build_object('already', true, 'events', 0, 'queued', 0);
  end if;

  for e in select * from jsonb_array_elements(coalesce(p->'events', '[]'::jsonb)) loop
    insert into detected_events (id, club_id, match_id, event_type, priority, data, status)
    values (e->>'id', v_club, coalesce(e->>'matchId', v_match), e->>'type', (e->>'priority')::int, coalesce(e->'data', '{}'::jsonb), 'queued')
    on conflict (id) do nothing;
    get diagnostics n = row_count;
    if n = 0 then continue; end if;
    v_events := v_events + 1;
    if e->>'text' is not null then
      insert into tweet_queue (club_id, event_id, text, priority, status, expires_at)
      values (v_club, e->>'id', e->>'text', (e->>'priority')::int, 'pending', now() + make_interval(mins => v_ttl))
      on conflict (event_id) do nothing;
      get diagnostics n = row_count;
      v_queued := v_queued + n;
    end if;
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
