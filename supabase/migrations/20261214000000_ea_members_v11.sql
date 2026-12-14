-- V1.1: independent EA member snapshots and immutable match-ID/name associations.
-- Stop the old worker before applying this migration. Existing queued copy predates
-- the character-name safeguards and is held for manual review.

alter table tweet_queue add column if not exists public_copy_version smallint not null default 1;
alter table tweet_queue alter column public_copy_version set default 2;
update tweet_queue
set status = 'requires_review', last_error = 'pre-V1.1 public copy requires manual review',
    claimed_by = null, lease_expires_at = null, updated_at = now()
where public_copy_version = 1 and status in ('pending', 'retrying', 'processing');

create table if not exists ea_member_polls (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  observed_at timestamptz not null,
  member_stats jsonb,
  career_stats jsonb,
  errors jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists ea_member_polls_club_idx on ea_member_polls(club_id, id desc);

create table if not exists ea_player_identities (
  club_id text not null references clubs(id) on delete cascade,
  player_id text not null references players(id) on delete cascade,
  gamertag text not null,
  character_name text,
  active boolean not null default true,
  trusted jsonb not null default '{}'::jsonb,
  milestone_basis jsonb not null default '{}'::jsonb,
  watch_targets jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (club_id, player_id)
);
create unique index if not exists ea_player_identities_gamertag_idx
  on ea_player_identities(club_id, lower(gamertag));
alter table ea_member_polls enable row level security;
alter table ea_player_identities enable row level security;

create or replace function bot_get_ea_member_state(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'revision', (select id::text from ea_member_polls where club_id = p->>'club_id' order by id desc limit 1),
    'lastPollAt', (select bot_iso(observed_at) from ea_member_polls where club_id = p->>'club_id' order by id desc limit 1),
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object('playerId', x.id, 'gamertag', x.username))
      from (
        select distinct pl.id, pl.username from players pl
        join player_match_stats ps on ps.player_id = pl.id
        join matches m on m.id = ps.match_id
        where m.club_id = p->>'club_id'
      ) x
    ), '[]'::jsonb),
    'identities', coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'playerId', player_id, 'gamertag', gamertag, 'characterName', character_name, 'active', active,
        'trusted', trusted, 'milestoneBasis', milestone_basis, 'watchTargets', watch_targets
      ))) from ea_player_identities where club_id = p->>'club_id'
    ), '[]'::jsonb)
  )) || jsonb_build_object('revision', (select id::text from ea_member_polls where club_id = p->>'club_id' order by id desc limit 1))
$$;

create or replace function bot_has_event(p jsonb) returns jsonb
language sql stable as $$
  select jsonb_build_object('exists', exists(
    select 1 from detected_events where club_id = p->>'club_id' and id = p->>'event_id'
  ))
$$;

create or replace function bot_process_ea_member_poll(p jsonb) returns jsonb
language plpgsql as $$
declare
  v_club text := p->>'club_id';
  v_latest bigint;
  v_expected bigint := nullif(p->>'expected_revision', '')::bigint;
  i jsonb;
  e jsonb;
  s integer;
  v_events integer := 0;
  v_queued integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('ea-member-poll:' || v_club, 0));
  select max(id) into v_latest from ea_member_polls where club_id = v_club;
  if v_latest is distinct from v_expected then
    return jsonb_build_object('saved', false, 'stale', true, 'events', 0, 'queued', 0);
  end if;
  insert into ea_member_polls (club_id, observed_at, member_stats, career_stats, errors)
  values (v_club, (p->>'at')::timestamptz, nullif(p->'member_stats', 'null'::jsonb),
    nullif(p->'career_stats', 'null'::jsonb), coalesce(p->'errors', '[]'::jsonb));
  for i in select * from jsonb_array_elements(coalesce(p->'identities', '[]'::jsonb)) loop
    if not exists (
      select 1 from player_match_stats ps join matches m on m.id = ps.match_id
      where m.club_id = v_club and ps.player_id = i->>'playerId'
    ) then raise exception 'EA_IDENTITY_PLAYER_NOT_IN_CLUB'; end if;
    if coalesce((i->>'active')::boolean, false) then
      perform 1 from players where id = i->>'playerId' and username = i->>'gamertag' for update;
      if not found then raise exception 'EA_IDENTITY_CHANGED'; end if;
      if (select count(distinct pl.id) from players pl
          join player_match_stats ps on ps.player_id = pl.id
          join matches m on m.id = ps.match_id
          where m.club_id = v_club and lower(pl.username) = lower(i->>'gamertag')) <> 1
      then raise exception 'EA_IDENTITY_AMBIGUOUS'; end if;
    end if;
    insert into ea_player_identities (club_id, player_id, gamertag, character_name, active, trusted, milestone_basis, watch_targets)
    values (v_club, i->>'playerId', i->>'gamertag', nullif(i->>'characterName', ''), coalesce((i->>'active')::boolean, false),
      coalesce(i->'trusted', '{}'::jsonb), coalesce(i->'milestoneBasis', '{}'::jsonb), coalesce(i->'watchTargets', '{}'::jsonb))
    on conflict (club_id, player_id) do update set
      character_name = excluded.character_name, active = excluded.active, trusted = excluded.trusted,
      milestone_basis = excluded.milestone_basis, watch_targets = excluded.watch_targets, updated_at = now()
    where ea_player_identities.gamertag = excluded.gamertag;
    if not found then raise exception 'EA_IDENTITY_CHANGED'; end if;
  end loop;
  for e in select * from jsonb_array_elements(coalesce(p->'events', '[]'::jsonb)) loop
    s := bot__store_event(v_club, e, null, coalesce((p->>'ttl_minutes')::int, 360));
    if s > 0 then v_events := v_events + 1; end if;
    if s = 2 then v_queued := v_queued + 1; end if;
  end loop;
  return jsonb_build_object('saved', true, 'stale', false, 'events', v_events, 'queued', v_queued);
end $$;

revoke all on function bot_get_ea_member_state(jsonb) from public, anon, authenticated;
revoke all on function bot_has_event(jsonb) from public, anon, authenticated;
revoke all on function bot_process_ea_member_poll(jsonb) from public, anon, authenticated;
grant execute on function bot_get_ea_member_state(jsonb) to service_role;
grant execute on function bot_has_event(jsonb) to service_role;
grant execute on function bot_process_ea_member_poll(jsonb) to service_role;
