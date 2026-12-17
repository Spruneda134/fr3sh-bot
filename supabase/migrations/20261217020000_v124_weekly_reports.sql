-- Durable weekly reporting, half-open archived-match paging and atomic recap pairs.

create table if not exists weekly_recap_runs (
  club_id text not null references clubs(id) on delete cascade,
  week_key date not null check (extract(isodow from week_key) = 1),
  interval_start_at timestamptz not null,
  interval_end_at timestamptz not null,
  scheduled_at timestamptz not null,
  status text not null check (status in ('withheld', 'queued', 'skipped')),
  reason text,
  match_count integer not null default 0 check (match_count >= 0),
  match_ids jsonb not null default '[]'::jsonb check (jsonb_typeof(match_ids) = 'array'),
  last_checked_at timestamptz not null,
  primary key (club_id, week_key),
  check (interval_start_at < interval_end_at)
);

alter table weekly_recap_runs enable row level security;

create or replace function bot_get_matches_interval(p jsonb) returns jsonb
language plpgsql stable as $$
declare
  v_start timestamptz := (p->>'start')::timestamptz;
  v_end timestamptz := (p->>'end')::timestamptz;
  v_offset integer := (p->>'offset')::integer;
  v_limit integer := (p->>'limit')::integer;
begin
  if v_start is null or v_end is null or v_start >= v_end or v_offset is null or v_offset < 0
    or v_limit is null or v_limit < 1 or v_limit > 500 then
    raise exception 'INVALID_MATCH_INTERVAL: bounds, offset or limit are invalid';
  end if;
  return (
    with candidates as (
      select m.* from matches m
      where m.club_id = p->>'club_id'
        and m.completed_at >= v_start and m.completed_at < v_end
      order by m.completed_at, m.id
      limit v_limit + 1 offset v_offset
    ), page as (
      select * from candidates order by completed_at, id limit v_limit
    )
    select jsonb_build_object(
      'matches', coalesce((
        select jsonb_agg(
          bot_match_json(m) || jsonb_build_object(
            'completedAtVerified', m.raw->'completedAtVerified' = 'true'::jsonb
          ) || jsonb_strip_nulls(jsonb_build_object(
            'matchSource', case
              when not (m.raw ? 'matchSource') then null
              when m.raw->>'matchSource' in ('ea', 'json', 'mock') then m.raw->>'matchSource'
              else 'unknown'
            end
          )) order by m.completed_at, m.id
        ) from page m
      ), '[]'::jsonb),
      'hasMore', (select count(*) > v_limit from candidates)
    )
  );
end $$;

create or replace function bot_has_unverified_matches_since(p jsonb) returns jsonb
language plpgsql stable as $$
declare
  v_start timestamptz := (p->>'start')::timestamptz;
begin
  if v_start is null then raise exception 'INVALID_OBSERVATION_BOUNDARY'; end if;
  return jsonb_build_object('ambiguous', exists (
    select 1 from matches m
    where m.club_id = p->>'club_id' and m.competition_type in ('league', 'playoff')
      and (not m.completed or m.created_at >= v_start)
      and (
        not m.completed or (
          coalesce(m.raw->'completedAtVerified' = 'true'::jsonb, false) = false
          and (
            p->>'ea_semantics' = 'completion'
            and (m.raw->>'matchSource' = 'ea'
              or (not (m.raw ? 'matchSource') and p->>'legacy_source' = 'ea'))
          ) is not true
        )
      )
  ));
end $$;

create or replace function bot_get_weekly_report(p jsonb) returns jsonb
language sql stable as $$
  select coalesce((
    select jsonb_build_object('exists', true, 'report', jsonb_strip_nulls(jsonb_build_object(
      'weekKey', week_key::text,
      'intervalStartAt', bot_iso(interval_start_at),
      'intervalEndAt', bot_iso(interval_end_at),
      'scheduledAt', bot_iso(scheduled_at),
      'status', status,
      'reason', reason,
      'matchCount', match_count,
      'matchIds', match_ids,
      'lastCheckedAt', bot_iso(last_checked_at)
    ))) from weekly_recap_runs
    where club_id = p->>'club_id' and week_key = (p->>'week_key')::date
  ), '{"exists":false}'::jsonb)
$$;

create or replace function bot_save_weekly_report(p jsonb) returns jsonb
language plpgsql as $$
declare
  r jsonb := p->'report';
  v_status text := r->>'status';
begin
  if v_status is null or v_status not in ('withheld', 'queued', 'skipped')
    or (r->>'matchCount') is null or (r->>'matchCount')::integer < 0
    or jsonb_typeof(coalesce(r->'matchIds', '[]'::jsonb)) <> 'array' then
    raise exception 'INVALID_WEEKLY_REPORT: state is malformed';
  end if;
  insert into weekly_recap_runs (
    club_id, week_key, interval_start_at, interval_end_at, scheduled_at,
    status, reason, match_count, match_ids, last_checked_at
  ) values (
    p->>'club_id', (r->>'weekKey')::date, (r->>'intervalStartAt')::timestamptz,
    (r->>'intervalEndAt')::timestamptz, (r->>'scheduledAt')::timestamptz,
    v_status, nullif(r->>'reason', ''), (r->>'matchCount')::integer,
    coalesce(r->'matchIds', '[]'::jsonb), (r->>'lastCheckedAt')::timestamptz
  )
  on conflict (club_id, week_key) do update set
    interval_start_at = excluded.interval_start_at,
    interval_end_at = excluded.interval_end_at,
    scheduled_at = excluded.scheduled_at,
    status = excluded.status,
    reason = excluded.reason,
    match_count = excluded.match_count,
    match_ids = excluded.match_ids,
    last_checked_at = excluded.last_checked_at
  where weekly_recap_runs.status not in ('queued', 'skipped');
  return jsonb_build_object('saved', true);
end $$;

create or replace function bot_enqueue_event_pair(p jsonb) returns jsonb
language plpgsql as $$
declare
  e jsonb;
  stored integer;
  v_queued integer := 0;
  v_ttl integer := coalesce((p->>'ttl_minutes')::integer, 360);
begin
  if jsonb_typeof(p->'events') is distinct from 'array' then
    raise exception 'INVALID_EVENT_PAIR: expected one or two events';
  end if;
  if jsonb_array_length(p->'events') < 1 or jsonb_array_length(p->'events') > 2 then
    raise exception 'INVALID_EVENT_PAIR: expected one or two events';
  end if;
  if jsonb_array_length(p->'events') = 2
    and (p->'events'->1->>'dependsOnEventId') is distinct from (p->'events'->0->>'id') then
    raise exception 'INVALID_EVENT_PAIR: secondary event must depend on primary event';
  end if;

  for e in select * from jsonb_array_elements(p->'events') loop
    stored := bot__store_event(p->>'club_id', e, null, v_ttl);
    if stored = 2 then
      v_queued := v_queued + 1;
    elsif stored = 0 and nullif(e->>'suppressedReason', '') is null and nullif(e->>'text', '') is not null then
      insert into tweet_queue (club_id, event_id, text, priority, status, expires_at, depends_on_event_id)
      select p->>'club_id', e->>'id', e->>'text', (e->>'priority')::integer, 'pending',
        coalesce((e->>'expiresAt')::timestamptz, now() + make_interval(mins => v_ttl)),
        nullif(e->>'dependsOnEventId', '')
      from detected_events d
      where d.club_id = p->>'club_id' and d.id = e->>'id' and d.suppressed_reason is null
      on conflict (event_id) do nothing;
      get diagnostics stored = row_count;
      v_queued := v_queued + stored;
    end if;
  end loop;

  if p->>'session_id' is not null then
    update gaming_sessions set recap_queued = true, updated_at = now()
    where club_id = p->>'club_id' and id = p->>'session_id';
  end if;
  if p->'weekly_report' is not null and p->'weekly_report' <> 'null'::jsonb then
    perform bot_save_weekly_report(jsonb_build_object('club_id', p->>'club_id', 'report', p->'weekly_report'));
  end if;
  return jsonb_build_object('queued', v_queued);
end $$;

revoke all on function bot_get_matches_interval(jsonb) from public, anon, authenticated;
revoke all on function bot_has_unverified_matches_since(jsonb) from public, anon, authenticated;
revoke all on function bot_get_weekly_report(jsonb) from public, anon, authenticated;
revoke all on function bot_save_weekly_report(jsonb) from public, anon, authenticated;
revoke all on function bot_enqueue_event_pair(jsonb) from public, anon, authenticated;
grant execute on function bot_get_matches_interval(jsonb) to service_role;
grant execute on function bot_has_unverified_matches_since(jsonb) to service_role;
grant execute on function bot_get_weekly_report(jsonb) to service_role;
grant execute on function bot_save_weekly_report(jsonb) to service_role;
grant execute on function bot_enqueue_event_pair(jsonb) to service_role;
