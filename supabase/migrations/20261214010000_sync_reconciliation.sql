-- Additive synchronization checkpoints. Apply after 20261214000000_ea_members_v11.sql.
create table if not exists sync_reconciliation (
  club_id text primary key references clubs(id) on delete cascade,
  revision bigint not null default 0,
  state jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table sync_reconciliation enable row level security;
alter table gaming_sessions add column if not exists coverage_incomplete boolean not null default false;

create or replace function bot_session_json(g gaming_sessions) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', g.id, 'startAt', bot_iso(g.start_at), 'endAt', bot_iso(g.end_at), 'active', g.active,
    'matchIds', g.match_ids, 'wins', g.wins, 'draws', g.draws, 'losses', g.losses,
    'goalsFor', g.goals_for, 'goalsAgainst', g.goals_against, 'cleanSheets', g.clean_sheets,
    'recapQueued', g.recap_queued, 'coverageIncomplete', g.coverage_incomplete
  ))
$$;

create or replace function bot__save_session(p_club text, s jsonb) returns void
language plpgsql as $$
begin
  insert into gaming_sessions (id, club_id, start_at, end_at, active, match_ids, wins, draws, losses,
    goals_for, goals_against, clean_sheets, recap_queued, coverage_incomplete, updated_at)
  values (s->>'id', p_club, (s->>'startAt')::timestamptz, (s->>'endAt')::timestamptz,
    coalesce((s->>'active')::boolean, true), coalesce(s->'matchIds', '[]'::jsonb),
    coalesce((s->>'wins')::int, 0), coalesce((s->>'draws')::int, 0), coalesce((s->>'losses')::int, 0),
    coalesce((s->>'goalsFor')::int, 0), coalesce((s->>'goalsAgainst')::int, 0), coalesce((s->>'cleanSheets')::int, 0),
    coalesce((s->>'recapQueued')::boolean, false), coalesce((s->>'coverageIncomplete')::boolean, false), now())
  on conflict (id) do update set
    end_at = excluded.end_at, active = excluded.active, match_ids = excluded.match_ids,
    wins = excluded.wins, draws = excluded.draws, losses = excluded.losses,
    goals_for = excluded.goals_for, goals_against = excluded.goals_against, clean_sheets = excluded.clean_sheets,
    recap_queued = gaming_sessions.recap_queued or excluded.recap_queued,
    coverage_incomplete = excluded.coverage_incomplete or exists (
      select 1 from sync_reconciliation sr,
        jsonb_array_elements(coalesce(sr.state->'gaps', '[]'::jsonb)) g
      where sr.club_id = p_club and gaming_sessions.start_at <= (g->>'endAt')::timestamptz
        and coalesce(excluded.end_at, now()) >= (g->>'startAt')::timestamptz
    ), updated_at = now();
  update bot_state set active_session_id = s->>'id', updated_at = now() where club_id = p_club;
end $$;

create or replace function bot_get_sync_state(p jsonb) returns jsonb
language sql stable as $$
  select coalesce((select state || jsonb_build_object('revision', revision)
    from sync_reconciliation where club_id = p->>'club_id'),
    '{"revision":0,"consecutiveFailures":0,"discrepancies":[],"gaps":[]}'::jsonb)
$$;

create or replace function bot_save_sync_state(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_expected bigint := (p->'state'->>'revision')::bigint;
  v_revision bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('sync-reconciliation:' || v_club, 0));
  select revision into v_revision from sync_reconciliation where club_id = v_club;
  if coalesce(v_revision, 0) <> v_expected then return '{"saved":false}'::jsonb; end if;
  insert into sync_reconciliation(club_id, revision, state)
    values (v_club, v_expected + 1, (p->'state') - 'revision')
  on conflict (club_id) do update set revision = excluded.revision, state = excluded.state, updated_at = now();
  update gaming_sessions s set coverage_incomplete = exists (
    select 1 from jsonb_array_elements(coalesce(p->'state'->'gaps', '[]'::jsonb)) g
    where s.start_at <= (g->>'endAt')::timestamptz
      and coalesce(s.end_at, now()) >= (g->>'startAt')::timestamptz
  ) where s.club_id = v_club;
  return '{"saved":true}'::jsonb;
end $$;

create or replace function bot_get_matches_between(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(bot_match_json(m) order by m.completed_at, m.id), '[]'::jsonb)
  from matches m where m.club_id = p->>'club_id'
    and m.completed_at > (p->>'start')::timestamptz and m.completed_at <= (p->>'end')::timestamptz
$$;

revoke all on function bot_get_sync_state(jsonb) from public, anon, authenticated;
revoke all on function bot_save_sync_state(jsonb) from public, anon, authenticated;
revoke all on function bot_get_matches_between(jsonb) from public, anon, authenticated;
grant execute on function bot_get_sync_state(jsonb) to service_role;
grant execute on function bot_save_sync_state(jsonb) to service_role;
grant execute on function bot_get_matches_between(jsonb) to service_role;
