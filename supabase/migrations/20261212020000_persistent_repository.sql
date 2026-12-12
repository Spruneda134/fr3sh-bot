-- Persistent repository support: crash-safe match ingestion, atomic queue claiming, publication intent,
-- worker locks, career statistics and nullable (never zero-filled) player statistics.
-- All repository operations are exposed as SECURITY INVOKER functions taking and returning jsonb and are
-- executable only by the service role.

-- ---------------------------------------------------------------------------------------------------
-- Player statistics: a missing statistic must stay NULL, never 0.
-- ---------------------------------------------------------------------------------------------------
alter table player_match_stats alter column goals drop not null;
alter table player_match_stats alter column goals drop default;
alter table player_match_stats alter column assists drop not null;
alter table player_match_stats alter column assists drop default;
alter table player_match_stats add column if not exists pass_attempts integer;
alter table player_match_stats add column if not exists tackle_attempts integer;
alter table player_match_stats add column if not exists goals_conceded integer;
alter table player_match_stats add column if not exists red_cards integer;
alter table player_match_stats add column if not exists seconds_played integer;

-- ---------------------------------------------------------------------------------------------------
-- Match ingestion status: a match stays 'pending' until its events are committed atomically.
-- Rows that already exist are treated as baseline so they can never produce announcements.
-- ---------------------------------------------------------------------------------------------------
alter table matches add column if not exists processing_status text not null default 'baseline'
  check (processing_status in ('pending', 'processed', 'baseline'));
alter table matches alter column processing_status set default 'pending';
alter table matches add column if not exists processed_at timestamptz;
create index if not exists matches_pending_idx on matches(club_id, completed_at) where processing_status = 'pending';

-- ---------------------------------------------------------------------------------------------------
-- Tweet queue: leases, publication intent and recovery metadata.
-- ---------------------------------------------------------------------------------------------------
alter table tweet_queue add column if not exists claimed_by text;
alter table tweet_queue add column if not exists claimed_at timestamptz;
alter table tweet_queue add column if not exists lease_expires_at timestamptz;
alter table tweet_queue add column if not exists publish_started_at timestamptz;
alter table tweet_queue add column if not exists last_error text;
alter table tweet_queue add column if not exists x_tweet_id text;

-- Identical text from different events is legitimate history; duplicates are prevented per event instead.
alter table published_tweets drop constraint if exists published_tweets_text_key;

-- ---------------------------------------------------------------------------------------------------
-- Bot state: restart-safe runtime state.
-- ---------------------------------------------------------------------------------------------------
alter table bot_state add column if not exists last_processed_match_id text;
alter table bot_state add column if not exists last_processed_match_at timestamptz;
alter table bot_state add column if not exists baseline_established_at timestamptz;
alter table bot_state add column if not exists baseline_match_count integer;
alter table bot_state add column if not exists backoff_until timestamptz;
alter table bot_state add column if not exists consecutive_failures integer not null default 0;

alter table club_snapshots add column if not exists source text not null default 'ea';
alter table club_snapshots add column if not exists baseline boolean not null default false;

-- ---------------------------------------------------------------------------------------------------
-- Career statistics. 'ea_reported' totals come from EA; 'bot_tracked' totals only cover matches this
-- bot has stored, so the two are never mixed. A stat total is NULL until it has been observed.
-- ---------------------------------------------------------------------------------------------------
create table if not exists player_career_stats (
  club_id text not null references clubs(id) on delete cascade,
  player_id text not null references players(id) on delete cascade,
  source text not null check (source in ('ea_reported', 'bot_tracked')),
  matches_played integer not null default 0,
  goals integer,
  goals_known_matches integer not null default 0,
  assists integer,
  assists_known_matches integer not null default 0,
  rating_sum numeric,
  rating_known_matches integer not null default 0,
  tracked_since timestamptz not null default now(),
  as_of timestamptz not null default now(),
  primary key (club_id, player_id, source)
);

create table if not exists worker_locks (
  name text primary key,
  holder text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);

-- Tables are only ever accessed with the service/secret key, which bypasses RLS.
alter table clubs enable row level security;
alter table club_snapshots enable row level security;
alter table matches enable row level security;
alter table players enable row level security;
alter table player_match_stats enable row level security;
alter table gaming_sessions enable row level security;
alter table club_records enable row level security;
alter table player_records enable row level security;
alter table detected_events enable row level security;
alter table tweet_queue enable row level security;
alter table published_tweets enable row level security;
alter table bot_settings enable row level security;
alter table bot_state enable row level security;
alter table bot_runs enable row level security;
alter table player_career_stats enable row level security;
alter table worker_locks enable row level security;

-- ---------------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------------
create or replace function bot_iso(ts timestamptz) returns text
language sql immutable as $$
  select to_char(ts at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

create or replace function bot_match_json(m matches) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', m.id,
    'completedAt', bot_iso(m.completed_at),
    'opponentName', m.opponent_name,
    'opponentId', m.opponent_id,
    'clubScore', m.club_score,
    'opponentScore', m.opponent_score,
    'result', m.result,
    'competitionType', m.competition_type,
    'completed', m.completed,
    'forfeitedByClub', m.forfeited_by_club,
    'forfeitedByOpponent', m.forfeited_by_opponent,
    'status', m.processing_status,
    'playerStats', coalesce((
      select jsonb_agg(jsonb_build_object(
        'playerId', s.player_id,
        'username', pl.username,
        'position', pl.position,
        'goals', s.goals,
        'assists', s.assists,
        'rating', s.rating,
        'shots', s.shots,
        'passAttempts', s.pass_attempts,
        'passes', s.passes,
        'passCompletionPercentage', s.pass_completion_percentage,
        'tackleAttempts', s.tackle_attempts,
        'tackles', s.tackles,
        'interceptions', s.interceptions,
        'saves', s.saves,
        'goalsConceded', s.goals_conceded,
        'cleanSheet', s.clean_sheet,
        'playerOfTheMatch', s.player_of_the_match,
        'redCards', s.red_cards,
        'secondsPlayed', s.seconds_played,
        'penaltySaves', s.penalty_saves
      ) order by s.player_id)
      from player_match_stats s join players pl on pl.id = s.player_id
      where s.match_id = m.id
    ), '[]'::jsonb)
  ))
$$;

create or replace function bot_session_json(g gaming_sessions) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', g.id,
    'startAt', bot_iso(g.start_at),
    'endAt', bot_iso(g.end_at),
    'active', g.active,
    'matchIds', g.match_ids,
    'wins', g.wins,
    'draws', g.draws,
    'losses', g.losses,
    'goalsFor', g.goals_for,
    'goalsAgainst', g.goals_against,
    'cleanSheets', g.clean_sheets,
    'recapQueued', g.recap_queued
  ))
$$;

create or replace function bot__save_session(p_club text, s jsonb) returns void
language plpgsql as $$
begin
  insert into gaming_sessions (id, club_id, start_at, end_at, active, match_ids, wins, draws, losses, goals_for, goals_against, clean_sheets, recap_queued, updated_at)
  values (
    s->>'id', p_club, (s->>'startAt')::timestamptz, (s->>'endAt')::timestamptz, coalesce((s->>'active')::boolean, true),
    coalesce(s->'matchIds', '[]'::jsonb), coalesce((s->>'wins')::int, 0), coalesce((s->>'draws')::int, 0), coalesce((s->>'losses')::int, 0),
    coalesce((s->>'goalsFor')::int, 0), coalesce((s->>'goalsAgainst')::int, 0), coalesce((s->>'cleanSheets')::int, 0),
    coalesce((s->>'recapQueued')::boolean, false), now()
  )
  on conflict (id) do update set
    end_at = excluded.end_at,
    active = excluded.active,
    match_ids = excluded.match_ids,
    wins = excluded.wins,
    draws = excluded.draws,
    losses = excluded.losses,
    goals_for = excluded.goals_for,
    goals_against = excluded.goals_against,
    clean_sheets = excluded.clean_sheets,
    recap_queued = gaming_sessions.recap_queued or excluded.recap_queued,
    updated_at = now();
  update bot_state set active_session_id = s->>'id', updated_at = now() where club_id = p_club;
end $$;

-- Idempotent ingestion: only matches that are new are written (with their player statistics and tracked
-- career totals); existing matches are left untouched.
create or replace function bot__ingest(p_club text, p_matches jsonb, p_activation timestamptz, p_force_baseline boolean)
returns jsonb language plpgsql as $$
declare
  m jsonb;
  s jsonb;
  inserted text[] := '{}';
  v_completed timestamptz;
  v_status text;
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

      insert into player_career_stats (club_id, player_id, source, matches_played, goals, goals_known_matches, assists, assists_known_matches, rating_sum, rating_known_matches, tracked_since, as_of)
      values (
        p_club, s->>'playerId', 'bot_tracked', 1,
        (s->>'goals')::int, case when s->>'goals' is null then 0 else 1 end,
        (s->>'assists')::int, case when s->>'assists' is null then 0 else 1 end,
        (s->>'rating')::numeric, case when s->>'rating' is null then 0 else 1 end,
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
        as_of = now();
    end loop;
  end loop;
  return jsonb_build_object('inserted', to_jsonb(inserted));
end $$;

-- ---------------------------------------------------------------------------------------------------
-- Public repository functions (jsonb in / jsonb out)
-- ---------------------------------------------------------------------------------------------------
create or replace function bot_ping(p jsonb) returns jsonb
language sql stable as $$ select jsonb_build_object('ok', true, 'now', bot_iso(now())) $$;

create or replace function bot_ensure_club(p jsonb) returns jsonb
language plpgsql as $$
begin
  insert into clubs (id, external_club_id, name, platform)
  values (p->>'id', p->>'externalClubId', p->>'name', p->>'platform')
  on conflict (id) do update set name = excluded.name, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_get_state(p jsonb) returns jsonb
language plpgsql stable as $$
declare
  st bot_state;
  ses gaming_sessions;
begin
  select * into st from bot_state where club_id = p->>'club_id';
  if not found then return jsonb_build_object('exists', false); end if;
  select * into ses from gaming_sessions where id = st.active_session_id;
  return jsonb_strip_nulls(jsonb_build_object(
    'exists', true,
    'activationAt', bot_iso(st.activation_at),
    'mode', st.mode,
    'lastDetectedMatchAt', bot_iso(st.last_detected_match_at),
    'lastProcessedMatchId', st.last_processed_match_id,
    'lastProcessedMatchAt', bot_iso(st.last_processed_match_at),
    'baselineEstablishedAt', bot_iso(st.baseline_established_at),
    'baselineMatchCount', st.baseline_match_count,
    'backoffUntil', bot_iso(st.backoff_until),
    'consecutiveFailures', st.consecutive_failures,
    'session', case when ses.id is null then null else bot_session_json(ses) end
  ));
end $$;

create or replace function bot_save_state(p jsonb) returns jsonb
language plpgsql as $$
declare
  patch jsonb := coalesce(p->'patch', '{}'::jsonb);
  n integer;
begin
  update bot_state set
    mode = coalesce(patch->>'mode', mode),
    last_detected_match_at = case when patch ? 'lastDetectedMatchAt' then (patch->>'lastDetectedMatchAt')::timestamptz else last_detected_match_at end,
    backoff_until = case when patch ? 'backoffUntil' then (patch->>'backoffUntil')::timestamptz else backoff_until end,
    consecutive_failures = case when patch ? 'consecutiveFailures' then (patch->>'consecutiveFailures')::int else consecutive_failures end,
    updated_at = now()
  where club_id = p->>'club_id';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'BASELINE_REQUIRED: bot_state does not exist'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_save_session(p jsonb) returns jsonb
language plpgsql as $$
begin
  perform bot__save_session(p->>'club_id', p->'session');
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_ingest_matches(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_activation timestamptz;
begin
  select activation_at into v_activation from bot_state where club_id = p->>'club_id';
  if not found then raise exception 'BASELINE_REQUIRED: bot_state does not exist'; end if;
  return bot__ingest(p->>'club_id', p->'matches', v_activation, false);
end $$;

create or replace function bot_initialize_baseline(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_now timestamptz := coalesce((p->>'now')::timestamptz, now());
  v_existing timestamptz;
  v_result jsonb;
  snap jsonb := p->'snapshot';
begin
  select baseline_established_at into v_existing from bot_state where club_id = v_club;
  if v_existing is not null and not coalesce((p->>'force')::boolean, false) then
    return jsonb_build_object('already', true, 'baselineEstablishedAt', bot_iso(v_existing));
  end if;
  v_result := bot__ingest(v_club, p->'matches', null, true);
  if snap is not null and snap <> 'null'::jsonb then
    insert into club_snapshots (club_id, snapshot_at, division, season, games_played, wins, draws, losses, goals_for, goals_against, clean_sheets, raw, source, baseline)
    values (v_club, v_now, (snap->>'division')::int, (snap->>'season')::int, (snap->>'gamesPlayed')::int, (snap->>'wins')::int,
      (snap->>'draws')::int, (snap->>'losses')::int, (snap->>'goalsFor')::int, (snap->>'goalsAgainst')::int, (snap->>'cleanSheets')::int,
      snap, 'ea', true);
  end if;
  insert into bot_state (club_id, activation_at, mode, baseline_established_at, baseline_match_count)
  values (v_club, v_now, 'INACTIVE', v_now, jsonb_array_length(coalesce(p->'matches', '[]'::jsonb)))
  on conflict (club_id) do update set
    activation_at = excluded.activation_at,
    baseline_established_at = excluded.baseline_established_at,
    baseline_match_count = excluded.baseline_match_count,
    updated_at = now();
  return jsonb_build_object('already', false, 'matchesStored', jsonb_array_length(v_result->'inserted'), 'baselineEstablishedAt', bot_iso(v_now));
end $$;

create or replace function bot_list_pending_matches(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(bot_match_json(m) order by m.completed_at, m.id), '[]'::jsonb)
  from matches m where m.club_id = p->>'club_id' and m.processing_status = 'pending'
$$;

create or replace function bot_get_matches(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(bot_match_json(m) order by m.completed_at desc, m.id), '[]'::jsonb)
  from (
    select * from matches where club_id = p->>'club_id' order by completed_at desc limit coalesce((p->>'limit')::int, 200)
  ) m
$$;

-- Commits a match's events, queued tweets, session, and state in ONE transaction, then marks the match
-- processed. A crash before this commit leaves the match pending (never skipped); a retry cannot create
-- duplicate events because event ids are deterministic and inserts are conflict-safe.
create or replace function bot_complete_match(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_match text := p->>'match_id';
  v_status text;
  v_completed timestamptz;
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  e jsonb;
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
  e jsonb := p->'event';
  v_ttl integer := coalesce((p->>'ttl_minutes')::int, 360);
  n integer;
  v_queued boolean := false;
begin
  insert into detected_events (id, club_id, match_id, event_type, priority, data, status)
  values (e->>'id', v_club, e->>'matchId', e->>'type', (e->>'priority')::int, coalesce(e->'data', '{}'::jsonb), 'queued')
  on conflict (id) do nothing;
  get diagnostics n = row_count;
  if n > 0 then
    insert into tweet_queue (club_id, event_id, text, priority, status, expires_at)
    values (v_club, e->>'id', p->>'text', (e->>'priority')::int, 'pending', now() + make_interval(mins => v_ttl))
    on conflict (event_id) do nothing;
    get diagnostics n = row_count;
    v_queued := n > 0;
  end if;
  if p->>'session_id' is not null then
    update gaming_sessions set recap_queued = true, updated_at = now() where id = p->>'session_id';
  end if;
  return jsonb_build_object('queued', v_queued);
end $$;

create or replace function bot_recent_tweets(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(x.text order by x.t desc), '[]'::jsonb)
  from (
    select text, t from (
      select text, published_at as t from published_tweets where club_id = p->>'club_id'
      union all
      select text, created_at as t from tweet_queue where club_id = p->>'club_id' and status in ('pending', 'retrying', 'processing')
    ) u order by t desc limit coalesce((p->>'limit')::int, 8)
  ) x
$$;

-- Serialised claim: expires stale items, recovers abandoned leases (never re-sending a tweet whose
-- publication may have started), enforces one in-flight publication, daily limit and minimum spacing.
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

  update tweet_queue set status = 'skipped', last_error = 'expired before publication', updated_at = now()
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

  select * into q from tweet_queue
  where club_id = v_club and status in ('pending', 'retrying') and next_attempt_at <= now()
  order by priority, created_at
  limit 1 for update skip locked;
  if not found then
    return jsonb_build_object('item', null, 'recovered', v_recovered);
  end if;

  update tweet_queue set status = 'processing', claimed_by = v_worker, claimed_at = now(),
    lease_expires_at = now() + make_interval(secs => v_lease), publish_started_at = null, updated_at = now()
  where id = q.id;
  return jsonb_build_object('recovered', v_recovered, 'item', jsonb_build_object(
    'id', q.id, 'eventId', q.event_id, 'text', q.text, 'priority', q.priority, 'attempts', q.attempts, 'status', 'processing'
  ));
end $$;

create or replace function bot_mark_publish_started(p jsonb) returns jsonb
language plpgsql as $$
declare n integer;
begin
  update tweet_queue set publish_started_at = now(), lease_expires_at = now() + interval '10 minutes', updated_at = now()
  where id = (p->>'queue_id')::uuid and status = 'processing' and claimed_by = p->>'worker_id' and publish_started_at is null;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', n > 0);
end $$;

create or replace function bot_complete_tweet(p jsonb) returns jsonb
language plpgsql as $$
declare q tweet_queue;
begin
  select * into q from tweet_queue where id = (p->>'queue_id')::uuid and status = 'processing' and claimed_by = p->>'worker_id' for update;
  if not found then return jsonb_build_object('ok', false); end if;
  update tweet_queue set status = 'published', x_tweet_id = p->>'tweet_id', attempts = attempts + 1,
    claimed_by = null, lease_expires_at = null, last_error = null, updated_at = now()
  where id = q.id;
  insert into published_tweets (id, club_id, queue_id, event_id, text)
  values (p->>'tweet_id', q.club_id, q.id, q.event_id, q.text)
  on conflict (id) do nothing;
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_fail_tweet(p jsonb) returns jsonb
language plpgsql as $$
declare n integer;
begin
  update tweet_queue set
    status = p->>'status',
    attempts = (p->>'attempts')::int,
    next_attempt_at = coalesce((p->>'next_attempt_at')::timestamptz, next_attempt_at),
    last_error = left(p->>'error', 500),
    claimed_by = null, lease_expires_at = null,
    publish_started_at = case when p->>'status' = 'requires_review' then publish_started_at else null end,
    updated_at = now()
  where id = (p->>'queue_id')::uuid and status = 'processing' and claimed_by = p->>'worker_id';
  get diagnostics n = row_count;
  return jsonb_build_object('ok', n > 0);
end $$;

create or replace function bot_acquire_lock(p jsonb) returns jsonb
language plpgsql as $$
declare n integer;
begin
  insert into worker_locks (name, holder, expires_at)
  values (p->>'name', p->>'holder', now() + make_interval(secs => (p->>'ttl_seconds')::int))
  on conflict (name) do update set holder = excluded.holder, expires_at = excluded.expires_at, updated_at = now()
  where worker_locks.holder = excluded.holder or worker_locks.expires_at < now();
  get diagnostics n = row_count;
  return jsonb_build_object('acquired', n > 0);
end $$;

create or replace function bot_release_lock(p jsonb) returns jsonb
language plpgsql as $$
begin
  delete from worker_locks where name = p->>'name' and holder = p->>'holder';
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_record_run(p jsonb) returns jsonb
language plpgsql as $$
begin
  insert into bot_runs (club_id, started_at, completed_at, retrieved_count, new_count, event_count, queued_count, outcome, error, backoff_until)
  values (
    p->>'club_id', coalesce((p->>'started_at')::timestamptz, now()), coalesce((p->>'completed_at')::timestamptz, now()),
    coalesce((p->>'retrieved')::int, 0), coalesce((p->>'new_matches')::int, 0), coalesce((p->>'events')::int, 0),
    coalesce((p->>'queued')::int, 0), p->>'outcome', left(p->>'error', 500), (p->>'backoff_until')::timestamptz
  );
  return jsonb_build_object('ok', true);
end $$;

create or replace function bot_save_snapshot(p jsonb) returns jsonb
language plpgsql as $$
declare snap jsonb := p->'snapshot';
begin
  insert into club_snapshots (club_id, snapshot_at, division, season, games_played, wins, draws, losses, goals_for, goals_against, clean_sheets, raw, source, baseline)
  values (p->>'club_id', coalesce((p->>'snapshot_at')::timestamptz, now()), (snap->>'division')::int, (snap->>'season')::int,
    (snap->>'gamesPlayed')::int, (snap->>'wins')::int, (snap->>'draws')::int, (snap->>'losses')::int, (snap->>'goalsFor')::int,
    (snap->>'goalsAgainst')::int, (snap->>'cleanSheets')::int, snap, 'ea', false);
  return jsonb_build_object('ok', true);
end $$;

-- Records are only raised, never lowered. Values are tracked locally by this bot.
create or replace function bot_upsert_record(p jsonb) returns jsonb
language plpgsql as $$
declare n integer;
begin
  if p->>'scope' = 'player' then
    insert into player_records (club_id, player_id, record_key, record_value, match_id, achieved_at)
    values (p->>'club_id', p->>'player_id', p->>'key', (p->>'value')::numeric, p->>'match_id', (p->>'achieved_at')::timestamptz)
    on conflict (club_id, player_id, record_key) do update set record_value = excluded.record_value, match_id = excluded.match_id, achieved_at = excluded.achieved_at
    where player_records.record_value < excluded.record_value;
  else
    insert into club_records (club_id, record_key, record_value, match_id, achieved_at)
    values (p->>'club_id', p->>'key', (p->>'value')::numeric, p->>'match_id', (p->>'achieved_at')::timestamptz)
    on conflict (club_id, record_key) do update set record_value = excluded.record_value, match_id = excluded.match_id, achieved_at = excluded.achieved_at
    where club_records.record_value < excluded.record_value;
  end if;
  get diagnostics n = row_count;
  return jsonb_build_object('updated', n > 0);
end $$;

create or replace function bot_get_records(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'club', coalesce((select jsonb_agg(jsonb_build_object('key', record_key, 'value', record_value, 'matchId', match_id)) from club_records where club_id = p->>'club_id'), '[]'::jsonb),
    'players', coalesce((select jsonb_agg(jsonb_build_object('playerId', player_id, 'key', record_key, 'value', record_value, 'matchId', match_id)) from player_records where club_id = p->>'club_id'), '[]'::jsonb)
  )
$$;

create or replace function bot_get_career_stats(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'playerId', player_id, 'source', source, 'matchesPlayed', matches_played,
    'goals', goals, 'goalsKnownMatches', goals_known_matches,
    'assists', assists, 'assistsKnownMatches', assists_known_matches,
    'ratingSum', rating_sum, 'ratingKnownMatches', rating_known_matches,
    'trackedSince', bot_iso(tracked_since)
  ))), '[]'::jsonb)
  from player_career_stats where club_id = p->>'club_id'
$$;

create or replace function bot_status(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'queue', coalesce((select jsonb_object_agg(status, c) from (select status, count(*) c from tweet_queue where club_id = p->>'club_id' group by status) q), '{}'::jsonb),
    'matches', coalesce((select jsonb_object_agg(processing_status, c) from (select processing_status, count(*) c from matches where club_id = p->>'club_id' group by processing_status) m), '{}'::jsonb),
    'events', (select count(*) from detected_events where club_id = p->>'club_id'),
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
