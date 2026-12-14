-- Read the event associated with a claimed queue item for publication-time validation.
create or replace function bot_get_queued_event(p jsonb) returns jsonb
language sql stable as $$
  select (
    select jsonb_build_object(
      'publicCopyVersion', q.public_copy_version,
      'event', jsonb_strip_nulls(jsonb_build_object(
        'id', e.id, 'type', e.event_type, 'priority', e.priority,
        'matchId', e.match_id, 'data', e.data
      ))
    )
    from tweet_queue q
    join detected_events e on e.id = q.event_id and e.club_id = q.club_id
    where q.club_id = p->>'club_id' and q.id = (p->>'queue_id')::uuid
      and q.status = 'processing' and q.claimed_by = p->>'worker_id'
  )
$$;

revoke all on function bot_get_queued_event(jsonb) from public, anon, authenticated;
grant execute on function bot_get_queued_event(jsonb) to service_role;

-- An empty response cannot establish which existing members must be silently baselined.
create or replace function bot_get_player_debut_evidence(p jsonb) returns jsonb
language sql stable as $$
  with good as (
    select id, observed_at, member_stats, career_stats
    from ea_member_polls
    where club_id = p->>'club_id'
      and jsonb_typeof(member_stats) = 'array'
      and jsonb_typeof(career_stats) = 'array'
      and jsonb_array_length(errors) = 0
      and jsonb_array_length(member_stats) = jsonb_array_length(career_stats)
      and not exists (
        select 1 from jsonb_array_elements(member_stats) m
        where nullif(m->>'gamertag', '') is null
          or (select count(*) from jsonb_array_elements(member_stats) x where x->>'gamertag' = m->>'gamertag') <> 1
          or (select count(*) from jsonb_array_elements(career_stats) c where c->>'gamertag' = m->>'gamertag') <> 1
      )
  ), baseline as (
    select id, observed_at from good where jsonb_array_length(member_stats) > 0 order by id limit 1
  ), latest as (
    select id, observed_at, member_stats from good order by id desc limit 1
  ), first_seen as (
    select id, observed_at from good
    where exists (select 1 from jsonb_array_elements(member_stats) m where m->>'gamertag' = p->>'gamertag')
    order by id limit 1
  ), target as (
    select m.completed_at from matches m
    join player_match_stats ps on ps.match_id = m.id
    where m.club_id = p->>'club_id' and m.id = p->>'match_id'
      and ps.player_id = p->>'player_id' and m.completed and m.competition_type in ('league', 'playoff')
  )
  select jsonb_strip_nulls(jsonb_build_object(
    'baselineAt', (select bot_iso(observed_at) from baseline),
    'firstSeenAt', (select bot_iso(observed_at) from first_seen),
    'latestAt', (select bot_iso(observed_at) from latest),
    'newMember', coalesce((select first_seen.id > baseline.id from first_seen, baseline), false),
    'highestAppearances', (
      select max((m->>'appearances')::numeric)
      from good g, jsonb_array_elements(g.member_stats) m, jsonb_array_elements(g.career_stats) c
      where m->>'gamertag' = p->>'gamertag' and c->>'gamertag' = m->>'gamertag'
        and jsonb_typeof(m->'appearances') = 'number' and c->'appearances' = m->'appearances'
    ),
    'nameCollision', exists (
      select 1 from good g, jsonb_array_elements(g.member_stats) m
      where nullif(p->>'character_name', '') is not null
        and lower(m->>'characterName') = lower(p->>'character_name')
        and m->>'gamertag' <> p->>'gamertag'
    ),
    'present', coalesce((select exists (
      select 1 from jsonb_array_elements(latest.member_stats) m where m->>'gamertag' = p->>'gamertag'
    ) from latest), false),
    'returned', exists (
      select 1 from good g, first_seen f
      where g.id > f.id and not exists (
        select 1 from jsonb_array_elements(g.member_stats) m where m->>'gamertag' = p->>'gamertag'
      )
    ),
    'matchVerified', exists (select 1 from target),
    'performanceQueued', exists (
      select 1 from tweet_queue q where q.club_id = p->>'club_id'
        and q.event_id = 'player-performance:' || (p->>'match_id') || ':' || (p->>'player_id')
    ),
    'previouslyPlayed', exists (
      select 1 from matches m
      join player_match_stats ps on ps.match_id = m.id
      cross join target t
      where m.club_id = p->>'club_id' and ps.player_id = p->>'player_id'
        and m.id <> p->>'match_id' and m.completed_at <= t.completed_at
    )
  ))
$$;
