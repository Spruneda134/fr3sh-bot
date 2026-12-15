-- Replace the deployed member reader without altering polls, identities or baselines.
create or replace function bot_get_ea_member_state(p jsonb) returns jsonb
language sql stable as $$
  with latest as (
    select id, observed_at from ea_member_polls
    where club_id = p->>'club_id' order by id desc limit 1
  )
  select jsonb_strip_nulls(jsonb_build_object(
    'lastPollAt', (select bot_iso(observed_at) from latest),
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object('playerId', x.id, 'gamertag', x.username))
      from (select distinct pl.id, pl.username from players pl
        join player_match_stats ps on ps.player_id = pl.id
        join matches m on m.id = ps.match_id where m.club_id = p->>'club_id') x
    ), '[]'::jsonb),
    'identities', coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'playerId', player_id, 'gamertag', gamertag, 'characterName', character_name, 'active', active,
        'trusted', trusted, 'milestoneBasis', milestone_basis, 'watchTargets', watch_targets
      ))) from ea_player_identities where club_id = p->>'club_id'
    ), '[]'::jsonb)
  )) || jsonb_build_object('revision', (select id::text from latest))
$$;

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
    values (p_club, e->>'id', e->>'text', (e->>'priority')::int, 'pending',
      coalesce((e->>'expiresAt')::timestamptz, now() + make_interval(mins => p_ttl)), nullif(e->>'dependsOnEventId', ''))
    on conflict (event_id) do nothing;
    get diagnostics n = row_count;
    if n > 0 then return 2; end if;
  end if;
  return 1;
end $$;

create or replace function bot_list_unreported_matches(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(bot_match_json(m) order by m.completed_at, m.id), '[]'::jsonb)
  from matches m
  where m.club_id = p->>'club_id' and m.processing_status = 'processed'
    and m.completed and m.competition_type in ('league', 'playoff')
    and m.completed_at > (p->>'since')::timestamptz and m.completed_at <= (p->>'through')::timestamptz
    and not exists (select 1 from detected_events e where e.id = 'match-result:' || m.id)
    and not exists (select 1 from tweet_queue q where q.event_id = 'match-result:' || m.id)
    and not exists (select 1 from published_tweets t where t.event_id = 'match-result:' || m.id)
$$;

create or replace function bot_claim_tweet(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_worker text := p->>'worker_id';
  v_lease integer := coalesce((p->>'lease_seconds')::int, 300);
  v_reserve integer := least(greatest(coalesce((p->>'result_reserve')::int, 0), 0), (p->>'max_per_day')::int);
  v_count integer;
  v_recovered integer;
  q tweet_queue;
begin
  perform pg_advisory_xact_lock(hashtext('claim:' || v_club));
  update tweet_queue set status = 'expired', last_error = 'expired before publication', updated_at = now()
  where club_id = v_club and status in ('pending', 'retrying') and expires_at is not null and expires_at <= now();
  update tweet_queue set
    status = case when publish_started_at is null then 'pending' else 'requires_review' end,
    last_error = case when publish_started_at is null
      then 'recovered: worker stopped before publishing started'
      else 'publication outcome unknown after an interrupted worker; verify on X before requeueing' end,
    claimed_by = null, lease_expires_at = null, updated_at = now()
  where club_id = v_club and status = 'processing' and lease_expires_at < now();
  get diagnostics v_recovered = row_count;
  if exists (select 1 from tweet_queue where club_id = v_club and status = 'processing') then
    return jsonb_build_object('blocked', 'publishing_in_progress', 'recovered', v_recovered);
  end if;
  select count(*) into v_count from published_tweets
    where club_id = v_club and published_at >= (p->>'day_start')::timestamptz;
  if v_count >= (p->>'max_per_day')::int then
    return jsonb_build_object('blocked', 'daily_limit', 'recovered', v_recovered);
  end if;
  if exists (select 1 from published_tweets where club_id = v_club
    and published_at > now() - make_interval(secs => coalesce((p->>'min_seconds')::int, 0))) then
    return jsonb_build_object('blocked', 'min_spacing', 'recovered', v_recovered);
  end if;
  select t.* into q from tweet_queue t
  where t.club_id = v_club and t.status in ('pending', 'retrying') and t.next_attempt_at <= now()
    and (v_count < (p->>'max_per_day')::int - v_reserve or t.event_id like 'match-result:%')
    and (t.depends_on_event_id is null or not exists (
      select 1 from tweet_queue d where d.club_id = v_club and d.event_id = t.depends_on_event_id
        and d.status in ('pending', 'retrying', 'processing')))
  order by case when t.event_id like 'match-result:%' then 0 else 1 end, t.priority, t.created_at
  limit 1 for update skip locked;
  if not found then
    return jsonb_build_object('recovered', v_recovered, 'blocked',
      case when v_count >= (p->>'max_per_day')::int - v_reserve
        and exists (select 1 from tweet_queue t where t.club_id = v_club and t.status in ('pending', 'retrying')
          and t.next_attempt_at <= now() and t.event_id not like 'match-result:%') then 'result_reserve' else null end);
  end if;
  update tweet_queue set status = 'processing', claimed_by = v_worker, claimed_at = now(),
    lease_expires_at = now() + make_interval(secs => v_lease), publish_started_at = null, updated_at = now()
  where id = q.id;
  return jsonb_build_object('recovered', v_recovered, 'item', jsonb_build_object(
    'id', q.id, 'eventId', q.event_id, 'text', q.text, 'priority', q.priority, 'attempts', q.attempts, 'status', 'processing',
    'dependsOnEventId', q.depends_on_event_id));
end $$;

create or replace function bot_status(p jsonb) returns jsonb
language sql stable as $$
  with reporting as (
    select m.id, m.completed_at, m.processing_status, e.id as event_id, e.suppressed_reason,
      q.status as queue_status, q.last_error, q.expires_at, q.next_attempt_at, q.attempts,
      exists (select 1 from published_tweets t where t.club_id = m.club_id and t.event_id = 'match-result:' || m.id) as published
    from matches m
    left join detected_events e on e.id = 'match-result:' || m.id and e.club_id = m.club_id
    left join tweet_queue q on q.event_id = 'match-result:' || m.id and q.club_id = m.club_id
    where m.club_id = p->>'club_id' and m.completed and m.competition_type in ('league', 'playoff')
      and m.processing_status <> 'baseline'
  ), today as (
    select count(*) as n from published_tweets
    where club_id = p->>'club_id' and published_at >= (p->>'day_start')::timestamptz
  )
  select jsonb_build_object(
    'queue', coalesce((select jsonb_object_agg(status, c) from (select status, count(*) c from tweet_queue where club_id = p->>'club_id' group by status) q), '{}'::jsonb),
    'matches', coalesce((select jsonb_object_agg(processing_status, c) from (select processing_status, count(*) c from matches where club_id = p->>'club_id' group by processing_status) m), '{}'::jsonb),
    'events', (select count(*) from detected_events where club_id = p->>'club_id'),
    'suppressedEvents', (select count(*) from detected_events where club_id = p->>'club_id' and status = 'suppressed'),
    'published', (select count(*) from published_tweets where club_id = p->>'club_id'),
    'lastRun', (select to_jsonb(r) from (select outcome, bot_iso(completed_at) as completed_at, new_count, event_count, queued_count, error from bot_runs where club_id = p->>'club_id' order by id desc limit 1) r),
    'reporting', jsonb_build_object(
      'eligible', (select count(*) from reporting),
      'published', (select count(*) from reporting where published),
      'unpublishedCount', (select count(*) from reporting where not published),
      'resultEventMissing', (select count(*) from reporting where event_id is null),
      'unpublished', coalesce((select jsonb_agg(jsonb_build_object(
        'matchId', id, 'completedAt', bot_iso(completed_at),
        'queueStatus', queue_status, 'attempts', attempts, 'nextAttemptAt', bot_iso(next_attempt_at),
        'reason', case
          when queue_status in ('pending', 'retrying') and expires_at <= coalesce((p->>'now')::timestamptz, now()) then 'expired before publication'
          when queue_status in ('pending', 'retrying') and p->>'publishing_enabled' = 'false' then 'publishing disabled or dry-run'
          when queue_status in ('pending', 'retrying') and p ? 'day_start' and (select n from today) >= (p->>'max_per_day')::int then 'daily publication limit reached'
          when last_error is not null then last_error
          when queue_status = 'published' then 'published status has no publication record; review required'
          when queue_status is not null then queue_status
          when suppressed_reason is not null then suppressed_reason
          when event_id is not null then 'event has no queue item'
          when processing_status = 'pending' then 'match processing pending'
          when p ? 'max_age_minutes' and completed_at <= (p->>'now')::timestamptz - (p->>'max_age_minutes')::numeric * interval '1 minute' then 'match announcement is too old'
          else 'result event missing' end
      ) order by completed_at desc) from reporting where not published), '[]'::jsonb)
    ),
    'publicationCapacity', case when p ? 'day_start' then jsonb_build_object(
      'limit', (p->>'max_per_day')::int, 'publishedToday', (select n from today),
      'remaining', greatest(0, (p->>'max_per_day')::int - (select n from today)),
      'resultReserve', least((p->>'max_per_day')::int, (p->>'result_reserve')::int)
    ) else null end,
    'unpublishedAnnouncements', coalesce((select jsonb_agg(to_jsonb(x)) from (
      select e.id as "eventId", coalesce(q.status, e.status) as status,
        coalesce(q.last_error, e.suppressed_reason, case when q.id is null then 'event has no queue item' else q.status end) as reason
      from detected_events e left join tweet_queue q on q.club_id = e.club_id and q.event_id = e.id
      where e.club_id = p->>'club_id' and not exists (
        select 1 from published_tweets t where t.club_id = e.club_id and t.event_id = e.id)
      order by e.created_at desc limit 100
    ) x), '[]'::jsonb)
  )
$$;

revoke all on function bot_list_unreported_matches(jsonb) from public, anon, authenticated;
grant execute on function bot_list_unreported_matches(jsonb) to service_role;
