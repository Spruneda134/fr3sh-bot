-- EA averages are reported directly, not reconstructed from rounded ratings.
alter table public.player_career_stats
  add column if not exists ea_average_rating numeric,
  add column if not exists ea_man_of_the_match integer;

-- Only values independently agreed by both endpoints and the worker's trusted
-- identity are attributed to a poll. Missing or rejected fields remain null.
create or replace function public.bot__verified_ea_number(
  p_trusted jsonb, p_member jsonb, p_career jsonb, p_key text,
  p_max numeric, p_integer boolean
) returns numeric language sql immutable set search_path='' as $$
  select case
    when jsonb_typeof(p_trusted->p_key) = 'number'
      and jsonb_typeof(p_member->p_key) = 'number'
      and jsonb_typeof(p_career->p_key) = 'number'
      and p_trusted->p_key = p_member->p_key
      and p_trusted->p_key = p_career->p_key
    then case when (p_trusted->>p_key)::numeric between 0 and p_max
      and (not p_integer or trunc((p_trusted->>p_key)::numeric) = (p_trusted->>p_key)::numeric)
      then (p_trusted->>p_key)::numeric end
  end
$$;

create or replace function public.bot__sync_ea_career(p_club text, p_player text)
returns void language plpgsql security definer set search_path='' as $$
declare
  i public.ea_player_identities%rowtype;
  poll record;
  member jsonb;
  career jsonb;
  apps numeric;
  goals numeric;
  assists numeric;
  rating numeric;
  motm numeric;
begin
  select * into i from public.ea_player_identities
    where club_id=p_club and player_id=p_player and active;
  if not found or not exists (
    select 1 from public.players p
    join public.player_match_stats s on s.player_id=p.id
    join public.matches m on m.id=s.match_id and m.club_id=p_club
    where p.id=p_player and p.username=i.gamertag
  ) or (select count(distinct p.id) from public.players p
    join public.player_match_stats s on s.player_id=p.id
    join public.matches m on m.id=s.match_id and m.club_id=p_club
    where lower(p.username)=lower(i.gamertag)) <> 1 then return; end if;

  for poll in
    select p.observed_at, p.member_stats, p.career_stats
    from public.ea_member_polls p
    where p.club_id=p_club and jsonb_typeof(p.errors)='array'
      and jsonb_typeof(p.member_stats)='array'
      and jsonb_typeof(p.career_stats)='array'
      and not exists (select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(p.errors)='array' then p.errors else '[]'::jsonb end) warning
        where warning like 'members/stats:%' or warning like 'members/career/stats:%')
    order by p.observed_at desc, p.id desc
  loop
    if (select count(*) from jsonb_array_elements(poll.member_stats) x
        where lower(x->>'gamertag')=lower(i.gamertag)) <> 1
      or (select count(*) from jsonb_array_elements(poll.career_stats) x
        where lower(x->>'gamertag')=lower(i.gamertag)) <> 1 then continue; end if;
    select x into member from jsonb_array_elements(poll.member_stats) x where x->>'gamertag'=i.gamertag;
    select x into career from jsonb_array_elements(poll.career_stats) x where x->>'gamertag'=i.gamertag;
    apps := public.bot__verified_ea_number(i.trusted,member,career,'appearances',2147483647,true);
    if apps is null then continue; end if;
    goals := public.bot__verified_ea_number(i.trusted,member,career,'goals',2147483647,true);
    assists := public.bot__verified_ea_number(i.trusted,member,career,'assists',2147483647,true);
    rating := public.bot__verified_ea_number(i.trusted,member,career,'averageRating',10,false);
    motm := public.bot__verified_ea_number(i.trusted,member,career,'playerOfTheMatch',2147483647,true);
    insert into public.player_career_stats
      (club_id,player_id,source,matches_played,goals,assists,ea_average_rating,ea_man_of_the_match,tracked_since,as_of)
    values (p_club,p_player,'ea_reported',apps::integer,goals::integer,assists::integer,rating,motm,poll.observed_at,poll.observed_at)
    on conflict (club_id,player_id,source) do update set
      matches_played=excluded.matches_played,goals=excluded.goals,assists=excluded.assists,
      ea_average_rating=excluded.ea_average_rating,ea_man_of_the_match=excluded.ea_man_of_the_match,
      rating_sum=null,rating_known_matches=0,as_of=excluded.as_of
    where public.player_career_stats.as_of < excluded.as_of;
    return;
  end loop;
end
$$;

create or replace function public.bot__sync_ea_career_trigger()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform public.bot__sync_ea_career(new.club_id,new.player_id);
  return new;
end
$$;

create trigger ea_identity_career_sync
after insert or update on public.ea_player_identities
for each row execute function public.bot__sync_ea_career_trigger();

-- Backfill only missing rows with an identifiable, successful observation.
do $$
declare i record;
begin
  for i in
    select e.club_id,e.player_id from public.ea_player_identities e
    where not exists (select 1 from public.player_career_stats s
      where s.club_id=e.club_id and s.player_id=e.player_id and s.source='ea_reported')
  loop
    perform public.bot__sync_ea_career(i.club_id,i.player_id);
  end loop;
end
$$;

revoke all on function public.bot__verified_ea_number(jsonb,jsonb,jsonb,text,numeric,boolean) from public,anon,authenticated;
revoke all on function public.bot__sync_ea_career(text,text) from public,anon,authenticated;
revoke all on function public.bot__sync_ea_career_trigger() from public,anon,authenticated;

-- Keep the existing archive projection but correct its EA snapshot and restrict
-- profile lookup to players associated with this club.
alter function public.public_get_player_profile(text,text,timestamptz,timestamptz)
  rename to public_get_player_profile_v201_internal;
revoke all on function public.public_get_player_profile_v201_internal(text,text,timestamptz,timestamptz) from public,anon,authenticated;

create or replace function public.public_get_player_profile(
  p_player_id text,p_period text default 'all',p_from timestamptz default null,p_to timestamptz default null
) returns jsonb language sql stable security definer set search_path='' as $$
  with club as (
    select id from public.clubs where external_club_id='55725' and platform='common-gen5'
  ), eligible as (
    select p.id from public.players p join club c on true
    where p.id=p_player_id and (
      exists (select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
        where s.player_id=p.id and m.club_id=c.id)
      or exists (select 1 from public.ea_player_identities i where i.club_id=c.id and i.player_id=p.id and i.active)
    )
  ), matches as (
    select s.clean_sheet,s.player_of_the_match,m.completed_at,
      row_number() over(order by m.completed_at desc,m.id desc) rn
    from public.player_match_stats s join public.matches m on m.id=s.match_id join club c on c.id=m.club_id
    where s.player_id=p_player_id
  ), selected as (
    select * from matches m where p_period='all'
      or (p_period='last5' and m.rn<=5) or (p_period='last10' and m.rn<=10)
      or (p_period='custom' and p_from is not null and p_to is not null and p_from<=p_to
        and p_to-p_from<=interval '366 days' and m.completed_at>=p_from and m.completed_at<=p_to)
      or (p_period in ('current_week','previous_week')
        and m.completed_at >= (date_trunc('week',now() at time zone 'America/Chicago')
          - case when p_period='previous_week' then interval '1 week' else interval '0' end) at time zone 'America/Chicago'
        and m.completed_at < (date_trunc('week',now() at time zone 'America/Chicago')
          + case when p_period='current_week' then interval '1 week' else interval '0' end) at time zone 'America/Chicago')
      or (p_period in ('current_month','previous_month')
        and m.completed_at >= (date_trunc('month',now() at time zone 'America/Chicago')
          - case when p_period='previous_month' then interval '1 month' else interval '0' end) at time zone 'America/Chicago'
        and m.completed_at < (date_trunc('month',now() at time zone 'America/Chicago')
          + case when p_period='current_month' then interval '1 month' else interval '0' end) at time zone 'America/Chicago')
  )
  select case when not exists(select 1 from eligible) then null else
    jsonb_set(jsonb_set(
      public.public_get_player_profile_v201_internal(p_player_id,p_period,p_from,p_to),
      '{stats,cleanSheets}',coalesce((select to_jsonb(sum(case when clean_sheet then 1 when not clean_sheet then 0 end)) from selected),'null'::jsonb)),
      '{stats,manOfTheMatch}',coalesce((select to_jsonb(sum(case when player_of_the_match then 1 when not player_of_the_match then 0 end)) from selected),'null'::jsonb))
    || jsonb_build_object('eaReported',(
      select jsonb_strip_nulls(jsonb_build_object(
        'matchesPlayed',s.matches_played,'goals',s.goals,'assists',s.assists,
        'averageRating',s.ea_average_rating,'manOfTheMatch',s.ea_man_of_the_match,
        'goalsPerMatch',round(s.goals::numeric/nullif(s.matches_played,0),2),
        'assistsPerMatch',round(s.assists::numeric/nullif(s.matches_played,0),2),
        'goalContributions',s.goals+s.assists,
        'goalContributionsPerMatch',round((s.goals+s.assists)::numeric/nullif(s.matches_played,0),2),
        'asOf',public.bot_iso(s.as_of),'source','ea_reported',
        'scope','EA member endpoint cumulative totals; cross-club career coverage is not verified.'
      )) from public.player_career_stats s join club c on c.id=s.club_id
      join public.ea_player_identities i on i.club_id=s.club_id and i.player_id=s.player_id and i.active
      join public.players p on p.id=s.player_id and p.username=i.gamertag
      where s.player_id=p_player_id and s.source='ea_reported'
    ))
  end
$$;
revoke all on function public.public_get_player_profile(text,text,timestamptz,timestamptz) from public;
grant execute on function public.public_get_player_profile(text,text,timestamptz,timestamptz) to anon,authenticated;

create or replace function public.public__ea_player_stats(p_club text,p_player text)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'appearances',s.matches_played,'goals',s.goals,'assists',s.assists,
    'averageRating',s.ea_average_rating,'manOfTheMatch',s.ea_man_of_the_match,
    'goalsPerMatch',round(s.goals::numeric/nullif(s.matches_played,0),2),
    'assistsPerMatch',round(s.assists::numeric/nullif(s.matches_played,0),2),
    'goalContributions',s.goals+s.assists,
    'goalContributionsPerMatch',round((s.goals+s.assists)::numeric/nullif(s.matches_played,0),2),
    'source','ea_reported','asOf',public.bot_iso(s.as_of)
  )) from public.player_career_stats s
  join public.ea_player_identities i on i.club_id=s.club_id and i.player_id=s.player_id and i.active
  join public.players p on p.id=s.player_id and p.username=i.gamertag
  where s.club_id=p_club and s.player_id=p_player and s.source='ea_reported'
$$;
revoke all on function public.public__ea_player_stats(text,text) from public,anon,authenticated;

create or replace function public.public_list_players(
  p_limit integer default 100,p_offset integer default 0,p_search text default null
) returns jsonb language sql stable security definer set search_path='' as $$
  with club as (
    select id from public.clubs where external_club_id='55725' and platform='common-gen5'
  ), directory as (
    select p.id,p.username,i.gamertag,i.character_name,i.active,c.id club_id,
      coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      (select count(*) from public.player_match_stats s join public.matches m on m.id=s.match_id
        where s.player_id=p.id and m.club_id=c.id) archive_appearances
    from public.players p cross join club c
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where i.active or exists (
      select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
      where s.player_id=p.id and m.club_id=c.id
    )
  ), filtered as (
    select *,public.public__ea_player_stats(club_id,id) ea from directory
    where p_search is null or name ilike '%'||p_search||'%' or username ilike '%'||p_search||'%'
  ), page as (
    select * from filtered order by name,id
    limit least(greatest(coalesce(p_limit,100),1),250)
    offset least(greatest(coalesce(p_offset,0),0),100000)
  )
  select jsonb_build_object(
    'players',coalesce((select jsonb_agg(
      jsonb_strip_nulls(jsonb_build_object(
        'id',id,'name',name,'preferredName',name,'username',username,'accountName',gamertag,'active',active,
        'archiveAppearances',archive_appearances,
        'archive',(select jsonb_strip_nulls(jsonb_build_object(
          'appearances',count(*),'goals',sum(s.goals),'assists',sum(s.assists),
          'averageRating',round(avg(s.rating),2),
          'goalsPerMatch',round(sum(s.goals)::numeric/nullif(count(*),0),2),
          'assistsPerMatch',round(sum(s.assists)::numeric/nullif(count(*),0),2),
          'manOfTheMatch',sum(case when s.player_of_the_match then 1 when not s.player_of_the_match then 0 end)
        )) from public.player_match_stats s join public.matches m on m.id=s.match_id
          where s.player_id=page.id and m.club_id=page.club_id),
        'eaMatches',ea->'appearances','eaGoals',ea->'goals','eaAssists',ea->'assists',
        'eaAverageRating',ea->'averageRating','eaAsOf',ea->'asOf'
      )) || coalesce(ea,'{}'::jsonb) order by name,id) from page),'[]'::jsonb),
    'total',(select count(*) from filtered),
    'limit',least(greatest(coalesce(p_limit,100),1),250),
    'offset',least(greatest(coalesce(p_offset,0),0),100000)
  )
$$;

alter function public.public_player_comparison(text,text) rename to public_player_comparison_v201_internal;
revoke all on function public.public_player_comparison_v201_internal(text,text) from public,anon,authenticated;

create function public.public_player_comparison(p_player_a text,p_player_b text,p_source text)
returns jsonb language sql stable security definer set search_path='' as $$
  with club as (select id from public.clubs where external_club_id='55725' and platform='common-gen5'),
  members as (
    select p.id,coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,c.id club_id
    from public.players p cross join club c
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where p.id in (p_player_a,p_player_b) and (
      i.active or exists(select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
        where s.player_id=p.id and m.club_id=c.id)
    )
  )
  select case when p_source='archive' then jsonb_build_object(
      'coverage','Club archive match statistics only.',
      'players',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name)
        || coalesce(public.public_get_player_profile(id,'all',null,null)->'stats','{}'::jsonb)
        order by case when id=p_player_a then 0 else 1 end)
        from members),'[]'::jsonb))
    when p_source='ea' then jsonb_build_object(
      'coverage','EA member endpoint cumulative totals; cross-club career coverage is not verified.',
      'players',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name)
        || coalesce(public.public__ea_player_stats(club_id,id),'{}'::jsonb)
        order by case when id=p_player_a then 0 else 1 end)
        from members),'[]'::jsonb))
    else null end
$$;
create function public.public_player_comparison(p_player_a text,p_player_b text)
returns jsonb language sql stable security definer set search_path='' as $$
  select public.public_player_comparison(p_player_a,p_player_b,'ea')
$$;
revoke all on function public.public_player_comparison(text,text,text) from public;
revoke all on function public.public_player_comparison(text,text) from public;
grant execute on function public.public_player_comparison(text,text,text) to anon,authenticated;
grant execute on function public.public_player_comparison(text,text) to anon,authenticated;

alter function public.public_leaderboard(text,text,timestamptz,timestamptz) rename to public_leaderboard_v201_internal;
revoke all on function public.public_leaderboard_v201_internal(text,text,timestamptz,timestamptz) from public,anon,authenticated;

create function public.public_leaderboard(
  p_category text default 'goals',p_period text default 'ea',
  p_from timestamptz default null,p_to timestamptz default null
) returns jsonb language sql stable security definer set search_path='' as $$
  with club as (select id from public.clubs where external_club_id='55725' and platform='common-gen5'),
  players as (
    select p.id,coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      public.public__ea_player_stats(c.id,p.id) stats
    from public.player_career_stats s join club c on c.id=s.club_id
    join public.players p on p.id=s.player_id
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where s.source='ea_reported'
  ), ranked as (
    select *,case p_category
      when 'goals' then (stats->>'goals')::numeric
      when 'assists' then (stats->>'assists')::numeric
      when 'average_rating' then (stats->>'averageRating')::numeric
      when 'man_of_the_match' then (stats->>'manOfTheMatch')::numeric
      else null end value
    from players
    where (stats->>'appearances')::integer >= case when p_category='average_rating' then 2 else 1 end
  ), archived as (
    select p.id,coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      count(*) appearances,sum(s.goals) goals,sum(s.assists) assists,round(avg(s.rating),2) average_rating,
      sum(s.passes) passes,sum(s.pass_attempts) pass_attempts,
      round(sum(s.passes)*100.0/nullif(sum(s.pass_attempts),0),1) pass_accuracy,
      sum(s.tackles) tackles,sum(s.interceptions) interceptions,sum(s.saves) saves,
      sum(case when s.player_of_the_match then 1 when not s.player_of_the_match then 0 end) motm,
      sum(case when s.clean_sheet then 1 when not s.clean_sheet then 0 end) clean_sheets
    from public.player_match_stats s join public.matches m on m.id=s.match_id
    join club c on c.id=m.club_id join public.players p on p.id=s.player_id
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where p_period='all'
      or (p_period='custom' and p_from is not null and p_to is not null and p_from<=p_to
        and p_to-p_from<=interval '366 days' and m.completed_at>=p_from and m.completed_at<=p_to)
      or (p_period in ('current_week','previous_week') and
        m.completed_at >= (date_trunc('week',now() at time zone 'America/Chicago')
          - case when p_period='previous_week' then interval '1 week' else interval '0' end) at time zone 'America/Chicago'
        and m.completed_at < (date_trunc('week',now() at time zone 'America/Chicago')
          + case when p_period='current_week' then interval '1 week' else interval '0' end) at time zone 'America/Chicago')
      or (p_period in ('current_month','previous_month') and
        m.completed_at >= (date_trunc('month',now() at time zone 'America/Chicago')
          - case when p_period='previous_month' then interval '1 month' else interval '0' end) at time zone 'America/Chicago'
        and m.completed_at < (date_trunc('month',now() at time zone 'America/Chicago')
          + case when p_period='current_month' then interval '1 month' else interval '0' end) at time zone 'America/Chicago')
    group by p.id,p.username,i.character_name,i.gamertag
  ), archive_ranked as (
    select *,case p_category when 'goals' then goals when 'assists' then assists
      when 'average_rating' then average_rating when 'passes' then passes
      when 'pass_accuracy' then pass_accuracy when 'tackles' then tackles
      when 'interceptions' then interceptions when 'saves' then saves
      when 'man_of_the_match' then motm when 'clean_sheets' then clean_sheets end value
    from archived where appearances >= case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end
      and (p_category<>'pass_accuracy' or pass_attempts>=20)
  )
  select case when p_period<>'ea' then jsonb_build_object(
      'category',p_category,'period',p_period,'source','Club archive',
      'eligibility',jsonb_build_object('minimumAppearances',case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end,
        'minimumPassAttempts',case when p_category='pass_accuracy' then 20 end),
      'rows',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id',id,'name',name,'appearances',appearances,'goals',goals,'assists',assists,
        'averageRating',average_rating,'passes',passes,'passAttempts',pass_attempts,'passAccuracy',pass_accuracy,
        'tackles',tackles,'interceptions',interceptions,'saves',saves,'manOfTheMatch',motm,'cleanSheets',clean_sheets
      )) order by value desc,name,id) from archive_ranked where value is not null),'[]'::jsonb))
    else jsonb_build_object(
      'category',p_category,'period','ea','source','EA member endpoint cumulative',
      'eligibility',jsonb_build_object('minimumAppearances',case when p_category='average_rating' then 2 else 1 end),
      'rows',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name)||stats
        order by value desc,name,id) from ranked where value is not null),'[]'::jsonb)
    ) end
$$;
revoke all on function public.public_leaderboard(text,text,timestamptz,timestamptz) from public;
grant execute on function public.public_leaderboard(text,text,timestamptz,timestamptz) to anon,authenticated;
create or replace function public.public_leaderboard(p_category text default 'goals')
returns jsonb language sql stable security definer set search_path='' as $$
  select public.public_leaderboard(p_category,'ea',null,null)
$$;

alter function public.public_club_overview() rename to public_club_overview_v201_internal;
revoke all on function public.public_club_overview_v201_internal() from public,anon,authenticated;
create function public.public_club_overview()
returns jsonb language sql stable security definer set search_path='' as $$
  with club as (select id from public.clubs where external_club_id='55725' and platform='common-gen5'),
  ranked as (
    select p.id,coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      s.goals,s.assists,s.ea_average_rating rating,s.matches_played
    from public.player_career_stats s join club c on c.id=s.club_id
    join public.players p on p.id=s.player_id
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where s.source='ea_reported' and s.matches_played>0 and i.active and i.gamertag=p.username
  ), observations as (
    select d.observed_at,d.source,d.valid,
      case when d.raw_division in ('1'::jsonb,'2'::jsonb,'3'::jsonb,'4'::jsonb,'5'::jsonb,'6'::jsonb)
        then (d.raw_division #>> '{}')::integer end raw
    from public.division_observations d join club c on c.id=d.club_id
    where d.source='currentSeasonLeaderboard/search'
  )
  select public.public_club_overview_v201_internal()
    || jsonb_build_object(
      'spotlight',jsonb_build_object(
        'topScorer',(select jsonb_build_object('playerId',id,'name',name,'value',goals) from ranked where goals is not null order by goals desc,name,id limit 1),
        'topAssister',(select jsonb_build_object('playerId',id,'name',name,'value',assists) from ranked where assists is not null order by assists desc,name,id limit 1),
        'highestRating',(select jsonb_build_object('playerId',id,'name',name,'value',rating) from ranked where rating is not null and matches_played>=2 order by rating desc,name,id limit 1)
      ),
      'highestDivision',(select case when min(raw)=1 then 'Elite Division' else 'Division '||(min(raw)-1)::text end
        from observations where valid and raw is not null),
      'division',(select jsonb_strip_nulls(jsonb_build_object(
        'label',case when valid and raw=1 then 'Elite Division' when valid and raw>1 then 'Division '||(raw-1)::text end,
        'division',case when valid and raw>1 then raw-1 end,
        'observedAt',public.bot_iso(observed_at),'source',source
      )) from observations order by observed_at desc limit 1)
    )
$$;
revoke all on function public.public_club_overview() from public;
grant execute on function public.public_club_overview() to anon,authenticated;

create or replace function public.public_preferred_name(p_player_id text)
returns text language sql stable security definer set search_path='' as $$
  select coalesce(nullif(i.character_name,''),i.gamertag,p.username)
  from public.players p
  join public.clubs c on c.external_club_id='55725' and c.platform='common-gen5'
  left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
  where p.id=p_player_id and (i.active or exists(
    select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
    where s.player_id=p.id and m.club_id=c.id
  ))
$$;

-- Only football fields from a finalized ranking are public. A ranked player
-- must have appeared in one of the report's own archived club matches.
create function public.public__report_ranking(p_club text,p_match_ids jsonb,p_ranking jsonb)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'playerId',x.item->>'playerId','name',public.public_preferred_name(x.item->>'playerId'),
    'rank',x.item->'rank','score',x.item->'score'
  ) order by x.ord),'[]'::jsonb)
  from jsonb_array_elements(case when jsonb_typeof(p_ranking)='array' then p_ranking else '[]'::jsonb end)
    with ordinality x(item,ord)
  where x.ord<=250 and jsonb_typeof(x.item->'rank')='number'
    and jsonb_typeof(x.item->'score')='number'
    and (x.item->>'score')::numeric between 0 and 100
    and public.public_preferred_name(x.item->>'playerId') is not null
    and exists (
      select 1 from public.player_match_stats s join public.matches m on m.id=s.match_id
      where m.club_id=p_club and s.player_id=x.item->>'playerId'
        and m.id in (select value from jsonb_array_elements_text(
          case when jsonb_typeof(p_match_ids)='array' then p_match_ids else '[]'::jsonb end))
    )
$$;
revoke all on function public.public__report_ranking(text,jsonb,jsonb) from public,anon,authenticated;

create function public.public__period_reports()
returns table(kind text,period text,start_at timestamptz,end_at timestamptz,match_ids jsonb,ranking jsonb)
language sql stable set search_path='' as $$
  with club as (select id from public.clubs where external_club_id='55725' and platform='common-gen5'),
  reports as (
    select 'session'::text kind,g.id period,g.start_at,g.end_at,g.match_ids,g.club_id,
      case when e.id is not null and not coalesce((jsonb_typeof(e.data->'matchIds')='array'
        and (e.data->'matchIds') @> g.match_ids and g.match_ids @> (e.data->'matchIds')),false) then null
      else coalesce(r.ranking,case when e.status='queued' and e.data->>'performanceModel'='fr3sh-player-v2'
        then e.data->'performance' end) end raw_ranking
    from public.gaming_sessions g join club c on c.id=g.club_id
    left join lateral (
      select p.ranking from public.player_performance_reports p
      where p.club_id=g.club_id and p.report_type='session' and p.session_id=g.id
        and p.finalized_at is not null and p.model_version='fr3sh-player-v2'
      order by p.finalized_at desc,p.id limit 1
    ) r on true
    left join public.detected_events e on e.club_id=g.club_id and e.id='session-recap:'||g.id
      and e.event_type='SESSION_RECAP'
    where not g.active and g.recap_queued and not coalesce(g.coverage_incomplete,false)
      and coalesce(e.data->>'coverageIncomplete','false')='false'
    union all
    select 'weekly',w.week_key::text,w.interval_start_at,w.interval_end_at,w.match_ids,w.club_id,
      case when e.id is null or e.status<>'queued' or not coalesce((jsonb_typeof(e.data->'matchIds')='array'
        and (e.data->'matchIds') @> w.match_ids and w.match_ids @> (e.data->'matchIds')),false) then null
      else coalesce(r.ranking,case when e.status='queued' and e.data->>'performanceModel'='fr3sh-player-v2'
        then e.data->'performance' end) end
    from public.weekly_recap_runs w join club c on c.id=w.club_id
    left join lateral (
      select p.ranking from public.player_performance_reports p
      where p.club_id=w.club_id and p.report_type='weekly' and p.report_period=w.week_key::text
        and p.finalized_at is not null and p.model_version='fr3sh-player-v2'
      order by p.finalized_at desc,p.id limit 1
    ) r on true
    left join public.detected_events e on e.club_id=w.club_id and e.id='weekly-recap:'||w.week_key::text
      and e.event_type='WEEKLY_RECAP'
    where w.status='queued' and coalesce(e.data->>'coverageIncomplete','false')='false'
  )
  select r.kind,r.period,r.start_at,r.end_at,r.match_ids,
    public.public__report_ranking(r.club_id,r.match_ids,r.raw_ranking)
  from reports r
  where jsonb_array_length(case when jsonb_typeof(r.match_ids)='array' then r.match_ids else '[]'::jsonb end)>0
    and not exists (
      select 1 from jsonb_array_elements_text(case when jsonb_typeof(r.match_ids)='array' then r.match_ids else '[]'::jsonb end) ids(id)
      where not exists (select 1 from public.matches m where m.id=ids.id and m.club_id=r.club_id and m.completed
        and (r.kind<>'weekly' or (m.competition_type<>'friendly' and m.completed_at>=r.start_at and m.completed_at<r.end_at)))
    )
    and (select count(*)=count(distinct ids.id)
      from jsonb_array_elements_text(case when jsonb_typeof(r.match_ids)='array' then r.match_ids else '[]'::jsonb end) ids(id))
$$;
revoke all on function public.public__period_reports() from public,anon,authenticated;

create or replace function public.public_reports()
returns jsonb language sql stable security definer set search_path='' as $$
  with reports as (select * from public.public__period_reports())
  select jsonb_build_object(
    'sessions',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),'endAt',public.bot_iso(g.end_at),
      'wins',g.wins,'draws',g.draws,'losses',g.losses,'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,
      'coverageIncomplete',false,
      'manOfTheSession',case when r.ranking->0->>'rank'='1'
        then jsonb_build_object('playerId',r.ranking->0->>'playerId','playerName',r.ranking->0->>'name') end
    )) order by g.start_at desc) from reports r join public.gaming_sessions g on g.id=r.period
      where r.kind='session'),'[]'::jsonb),
    'weekly',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'weekKey',r.period,'intervalStartAt',public.bot_iso(r.start_at),'intervalEndAt',public.bot_iso(r.end_at),
      'matchCount',w.match_count,
      'manOfTheWeek',case when r.ranking->0->>'rank'='1'
        then jsonb_build_object('playerId',r.ranking->0->>'playerId','playerName',r.ranking->0->>'name') end
    )) order by r.start_at desc) from reports r join public.weekly_recap_runs w
      on w.week_key::text=r.period join public.clubs c on c.id=w.club_id
      where r.kind='weekly' and c.external_club_id='55725' and c.platform='common-gen5'),'[]'::jsonb)
  )
$$;

create or replace function public.public_report_detail(p_type text,p_id text)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'type',r.kind,'id',case when r.kind='session' then r.period end,
    'weekKey',case when r.kind='weekly' then r.period end,
    'startAt',public.bot_iso(r.start_at),'endAt',public.bot_iso(r.end_at),
    'startAtChicago',public.bot_iso(r.start_at),'endAtChicago',public.bot_iso(r.end_at),
    'intervalStartChicago',public.bot_iso(r.start_at),'intervalEndChicago',public.bot_iso(r.end_at),
    'matches',count(m.id),'matchCount',count(m.id),
    'wins',count(m.id) filter(where m.result='win'),
    'draws',count(m.id) filter(where m.result='draw'),
    'losses',count(m.id) filter(where m.result='loss'),
    'goalsFor',sum(m.club_score),'goalsAgainst',sum(m.opponent_score),
    'goalDifference',sum(m.club_score)-sum(m.opponent_score),
    'ranking',r.ranking,
    'matchesDetail',coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),'completedAtChicago',public.bot_iso(m.completed_at),
      'opponentName',m.opponent_name,'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result
    ) order by m.completed_at,m.id) filter(where m.id is not null),'[]'::jsonb)
  ))
  from public.public__period_reports() r
  left join public.clubs c on c.external_club_id='55725' and c.platform='common-gen5'
  left join public.matches m on m.club_id=c.id and m.id in (
    select value from jsonb_array_elements_text(case when jsonb_typeof(r.match_ids)='array' then r.match_ids else '[]'::jsonb end))
  where r.kind=p_type and r.period=p_id
  group by r.kind,r.period,r.start_at,r.end_at,r.ranking
$$;

alter function public.public_get_player_profile(text,text,timestamptz,timestamptz)
  rename to public_get_player_profile_v202_internal;
revoke all on function public.public_get_player_profile_v202_internal(text,text,timestamptz,timestamptz) from public,anon,authenticated;
create function public.public_get_player_profile(
  p_player_id text,p_period text default 'all',p_from timestamptz default null,p_to timestamptz default null
) returns jsonb language sql stable security definer set search_path='' as $$
  select case when p.data is null then null else p.data || jsonb_build_object(
    'manOfTheSession',coalesce((select jsonb_agg(jsonb_build_object(
      'period',r.period,'startAt',public.bot_iso(r.start_at),'playerId',p_player_id,'playerName',r.ranking->0->>'name')
      order by r.start_at desc) from public.public__period_reports() r
      where r.kind='session' and r.ranking->0->>'rank'='1' and r.ranking->0->>'playerId'=p_player_id),'[]'::jsonb),
    'manOfTheWeek',coalesce((select jsonb_agg(jsonb_build_object(
      'period',r.period,'intervalStartAt',public.bot_iso(r.start_at),'playerId',p_player_id,'playerName',r.ranking->0->>'name')
      order by r.start_at desc) from public.public__period_reports() r
      where r.kind='weekly' and r.ranking->0->>'rank'='1' and r.ranking->0->>'playerId'=p_player_id),'[]'::jsonb)
  ) end from (select public.public_get_player_profile_v202_internal(p_player_id,p_period,p_from,p_to) data) p
$$;
revoke all on function public.public_get_player_profile(text,text,timestamptz,timestamptz) from public;
grant execute on function public.public_get_player_profile(text,text,timestamptz,timestamptz) to anon,authenticated;

create or replace function public.public_get_player(p_player_id text)
returns jsonb language sql stable security definer set search_path='' as $$
  select public.public_get_player_profile(p_player_id,'all',null,null)
$$;

alter function public.public_club_overview() rename to public_club_overview_v202_internal;
revoke all on function public.public_club_overview_v202_internal() from public,anon,authenticated;
create function public.public_club_overview()
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_set(o.data,'{spotlight}',coalesce(o.data->'spotlight','{}'::jsonb)||jsonb_build_object(
    'manOfTheSession',(select jsonb_build_object('playerId',r.ranking->0->>'playerId','name',r.ranking->0->>'name',
      'period',r.period,'startAt',public.bot_iso(r.start_at)) from public.public__period_reports() r
      where r.kind='session' and r.ranking->0->>'rank'='1' order by r.start_at desc limit 1),
    'manOfTheWeek',(select jsonb_build_object('playerId',r.ranking->0->>'playerId','name',r.ranking->0->>'name',
      'weekKey',r.period) from public.public__period_reports() r
      where r.kind='weekly' and r.ranking->0->>'rank'='1' order by r.start_at desc limit 1)
  )) from (select public.public_club_overview_v202_internal() data) o
$$;
revoke all on function public.public_club_overview() from public;
grant execute on function public.public_club_overview() to anon,authenticated;

alter function public.public_awards(text) rename to public_awards_v201_internal;
revoke all on function public.public_awards_v201_internal(text) from public,anon,authenticated;
create function public.public_awards(p_month text default null)
returns jsonb language sql stable security definer set search_path='' as $$
  with winners as (
    select r.kind,r.ranking->0->>'playerId' player_id,r.ranking->0->>'name' name
    from public.public__period_reports() r
    where r.ranking->0->>'rank'='1'
      and (p_month is null or to_char(r.start_at at time zone 'America/Chicago','YYYY-MM')=p_month)
  ), counts as (
    select kind,player_id,name,count(*) awards from winners group by kind,player_id,name
  ), base as (
    select public.public_awards_v201_internal(p_month) data
  ), named as (
    select jsonb_object_agg(e.key,case
      when e.key in ('motm','goldenBoot','playmaker','defender','goalkeeper')
        and jsonb_typeof(e.val)='array' then
        (select coalesce(jsonb_agg(x.item||jsonb_build_object(
          'playerName',public.public_preferred_name(x.item->>'playerId')
        ) || case when e.key='goalkeeper' then jsonb_build_object(
          'cleanSheets',(select sum(case when s.clean_sheet then 1 when not s.clean_sheet then 0 end)
            from public.player_match_stats s join public.matches m on m.id=s.match_id
            join public.clubs c on c.id=m.club_id
            where c.external_club_id='55725' and c.platform='common-gen5'
              and s.player_id=x.item->>'playerId'
              and (p_month is null or to_char(m.completed_at at time zone 'UTC','YYYY-MM')=p_month))
        ) else '{}'::jsonb end order by x.ord),'[]'::jsonb)
          from jsonb_array_elements(e.val) with ordinality x(item,ord))
      else e.val end) data
    from base cross join lateral jsonb_each(base.data) e(key,val)
  )
  select named.data||jsonb_build_object(
    'manOfTheSession',coalesce((select jsonb_agg(jsonb_build_object('playerId',player_id,'playerName',name,'awards',awards)
      order by awards desc,name,player_id) from counts where kind='session'),'[]'::jsonb),
    'manOfTheWeek',coalesce((select jsonb_agg(jsonb_build_object('playerId',player_id,'playerName',name,'awards',awards)
      order by awards desc,name,player_id) from counts where kind='weekly'),'[]'::jsonb)
  ) from named
$$;
revoke all on function public.public_awards(text) from public;
grant execute on function public.public_awards(text) to anon,authenticated;

alter function public.public_club_chemistry(integer) rename to public_club_chemistry_v201_internal;
revoke all on function public.public_club_chemistry_v201_internal(integer) from public,anon,authenticated;
create function public.public_club_chemistry(p_min_matches integer default 2)
returns jsonb language sql stable security definer set search_path='' as $$
  with data as (select public.public_club_chemistry_v201_internal(
    least(greatest(coalesce(p_min_matches,2),1),100)) value)
  select jsonb_build_object(
    'minimumSharedMatches',value->'minimumSharedMatches',
    'pairs',coalesce((select jsonb_agg(x.item||jsonb_build_object(
      'playerAName',public.public_preferred_name(x.item->>'playerA'),
      'playerBName',public.public_preferred_name(x.item->>'playerB')) order by x.ord)
      from jsonb_array_elements(value->'pairs') with ordinality x(item,ord)
      where public.public_preferred_name(x.item->>'playerA') is not null
        and public.public_preferred_name(x.item->>'playerB') is not null),'[]'::jsonb),
    'withWithout',coalesce((select jsonb_agg(x.item||jsonb_build_object(
      'playerName',public.public_preferred_name(x.item->>'playerId')) order by x.ord)
      from jsonb_array_elements(value->'withWithout') with ordinality x(item,ord)
      where (x.item->>'withMatches')::integer>0
        and public.public_preferred_name(x.item->>'playerId') is not null),'[]'::jsonb),
    'lineups',coalesce((select jsonb_agg(x.item||jsonb_build_object(
      'players',(select coalesce(jsonb_agg(jsonb_build_object(
        'id',p.item->>'id','name',public.public_preferred_name(p.item->>'id')) order by p.ord),'[]'::jsonb)
        from jsonb_array_elements(x.item->'players') with ordinality p(item,ord)
        where public.public_preferred_name(p.item->>'id') is not null)) order by x.ord)
      from jsonb_array_elements(value->'lineups') with ordinality x(item,ord)),'[]'::jsonb)
  ) from data
$$;
revoke all on function public.public_club_chemistry(integer) from public;
grant execute on function public.public_club_chemistry(integer) to anon,authenticated;

grant execute on function public.public_club_overview() to service_role;
grant execute on function public.public_list_matches(integer,integer,text,text,text,timestamptz,timestamptz,text) to service_role;
grant execute on function public.public_get_match(text) to service_role;
grant execute on function public.public_list_players(integer,integer,text) to service_role;
grant execute on function public.public_get_player(text) to service_role;
grant execute on function public.public_get_player_profile(text,text,timestamptz,timestamptz) to service_role;
grant execute on function public.public_preferred_name(text) to service_role;
grant execute on function public.public_player_comparison(text,text) to service_role;
grant execute on function public.public_player_comparison(text,text,text) to service_role;
grant execute on function public.public_leaderboard(text) to service_role;
grant execute on function public.public_leaderboard(text,text,timestamptz,timestamptz) to service_role;
grant execute on function public.public_club_chemistry(integer) to service_role;
grant execute on function public.public_head_to_head(text) to service_role;
grant execute on function public.public_club_records() to service_role;
grant execute on function public.public_awards(text) to service_role;
grant execute on function public.public_reports() to service_role;
grant execute on function public.public_report_detail(text,text) to service_role;
