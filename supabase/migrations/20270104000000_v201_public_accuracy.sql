-- V2.0.1 public accuracy fixes. Additive; public RPCs only.

create or replace function public.public_preferred_name(p_player_id text)
returns text language sql stable security definer set search_path=''
as $$
  select coalesce(
    (select nullif(i.character_name,'') from public.ea_player_identities i
      where i.club_id=(select id from public.clubs where external_club_id='55725' and platform='common-gen5')
        and i.player_id=p_player_id limit 1),
    (select i.gamertag from public.ea_player_identities i
      where i.club_id=(select id from public.clubs where external_club_id='55725' and platform='common-gen5')
        and i.player_id=p_player_id limit 1),
    (select p.username from public.players p where p.id=p_player_id)
  )
$$;

create or replace function public.public_list_players(
  p_limit integer default 100,p_offset integer default 0,p_search text default null
)
returns jsonb language sql stable security definer set search_path=''
as $$
  with club as (
    select id from public.clubs where external_club_id='55725' and platform='common-gen5'
  ),
  directory as (
    select p.id,p.username,i.gamertag,i.character_name,i.active,
      coalesce(nullif(i.character_name,''),i.gamertag,p.username) preferred_name,
      count(s.match_id) appearances,
      sum(s.goals) filter(where s.goals is not null) goals,
      sum(s.assists) filter(where s.assists is not null) assists,
      round(avg(s.rating),2) average_rating,
      sum(s.passes) filter(where s.passes is not null) completed_passes,
      sum(s.pass_attempts) filter(where s.pass_attempts is not null) pass_attempts,
      case when sum(s.pass_attempts)>0
        then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end pass_accuracy,
      sum(s.tackles) filter(where s.tackles is not null) tackles,
      sum(s.interceptions) filter(where s.interceptions is not null) interceptions,
      sum(s.saves) filter(where s.saves is not null) saves,
      sum(case when s.clean_sheet then 1 else 0 end) clean_sheets,
      sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match,
      max(m.raw->'playerPositions'->>p.id) position
    from public.players p
    left join public.ea_player_identities i
      on i.club_id=(select id from club) and i.player_id=p.id
    left join public.player_match_stats s on s.player_id=p.id
    left join public.matches m on m.id=s.match_id
      and m.club_id=(select id from club)
    group by p.id,p.username,i.gamertag,i.character_name,i.active
  ),
  ea as (
    select cs.player_id,cs.matches_played,cs.goals,cs.assists,cs.rating_sum,cs.rating_known_matches,cs.as_of
    from public.player_career_stats cs join club c on c.id=cs.club_id
    where cs.source='ea_reported'
  ),
  filtered as (
    select d.*,ea.matches_played ea_matches,ea.goals ea_goals,ea.assists ea_assists,
      case when ea.rating_known_matches>0 then round(ea.rating_sum/ea.rating_known_matches,2) end ea_average_rating,
      ea.as_of ea_as_of
    from directory d left join ea on ea.player_id=d.id
    where (p_search is null or d.preferred_name ilike '%'||p_search||'%' or d.username ilike '%'||p_search||'%')
      and (d.active=true or d.appearances>0)
  )
  select jsonb_build_object(
    'players',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id',f.id,'name',f.preferred_name,'preferredName',f.preferred_name,
        'accountName',f.gamertag,'username',f.username,'active',f.active,'position',f.position,
        'appearances',f.appearances,'goals',f.goals,'assists',f.assists,
        'goalsPerMatch',case when f.appearances>0 then round(f.goals::numeric/f.appearances,2) end,
        'assistsPerMatch',case when f.appearances>0 then round(f.assists::numeric/f.appearances,2) end,
        'averageRating',f.average_rating,'completedPasses',f.completed_passes,
        'passAttempts',f.pass_attempts,'passAccuracy',f.pass_accuracy,
        'tackles',f.tackles,'interceptions',f.interceptions,'saves',f.saves,
        'cleanSheets',f.clean_sheets,'manOfTheMatch',f.man_of_the_match,
        'eaMatches',f.ea_matches,'eaGoals',f.ea_goals,'eaAssists',f.ea_assists,
        'eaAverageRating',f.ea_average_rating,'eaAsOf',public.bot_iso(f.ea_as_of)
      )) order by f.preferred_name,f.id)
      from (
        select * from filtered
        order by preferred_name,id
        limit least(greatest(coalesce(p_limit,100),1),250)
        offset least(greatest(coalesce(p_offset,0),0),100000)
      ) f
    ),'[]'::jsonb),
    'total',(select count(*)::integer from filtered),
    'limit',least(greatest(coalesce(p_limit,100),1),250),
    'offset',least(greatest(coalesce(p_offset,0),0),100000)
  )
$$;

create or replace function public.public_get_player_profile(
  p_player_id text,p_period text default 'all',p_from timestamptz default null,p_to timestamptz default null
)
returns jsonb language sql stable security definer set search_path=''
as $$
  with club as (
    select id from public.clubs where external_club_id='55725' and platform='common-gen5'
  ), selected as (
    select s.*,m.completed_at,m.raw
    from public.player_match_stats s join public.matches m on m.id=s.match_id join club c on c.id=m.club_id
    where s.player_id=p_player_id
      and (p_period='all'
        or (p_period='last5' and m.id in (
          select m2.id from public.matches m2 join public.player_match_stats s2 on s2.match_id=m2.id
          join club c2 on c2.id=m2.club_id where s2.player_id=p_player_id
          order by m2.completed_at desc limit 5))
        or (p_period='last10' and m.id in (
          select m2.id from public.matches m2 join public.player_match_stats s2 on s2.match_id=m2.id
          join club c2 on c2.id=m2.club_id where s2.player_id=p_player_id
          order by m2.completed_at desc limit 10))
        or (p_period='current_week' and m.completed_at>=date_trunc('week',now() at time zone 'America/Chicago') at time zone 'America/Chicago'
          and m.completed_at<(date_trunc('week',now() at time zone 'America/Chicago')+interval '1 week') at time zone 'America/Chicago')
        or (p_period='previous_week' and m.completed_at>= (date_trunc('week',now() at time zone 'America/Chicago')-interval '1 week') at time zone 'America/Chicago'
          and m.completed_at<(date_trunc('week',now() at time zone 'America/Chicago')) at time zone 'America/Chicago')
        or (p_period='current_month' and m.completed_at>=date_trunc('month',now() at time zone 'America/Chicago') at time zone 'America/Chicago'
          and m.completed_at<(date_trunc('month',now() at time zone 'America/Chicago')+interval '1 month') at time zone 'America/Chicago')
        or (p_period='previous_month' and m.completed_at>= (date_trunc('month',now() at time zone 'America/Chicago')-interval '1 month') at time zone 'America/Chicago'
          and m.completed_at<(date_trunc('month',now() at time zone 'America/Chicago')) at time zone 'America/Chicago')
        or (p_period='custom' and p_from is not null and p_to is not null
          and p_from<=p_to and p_to-p_from<=interval '366 days'
          and m.completed_at>=p_from and m.completed_at<=p_to))
  )
  select jsonb_build_object(
    'player',(select jsonb_strip_nulls(jsonb_build_object(
      'id',p.id,'name',coalesce(nullif(i.character_name,''),i.gamertag,p.username),
      'preferredName',coalesce(nullif(i.character_name,''),i.gamertag,p.username),
      'accountName',coalesce(i.gamertag,p.username),'position',p.position,'active',i.active
    )) from public.players p left join public.ea_player_identities i
      on i.club_id=(select id from club) and i.player_id=p.id where p.id=p_player_id),
    'period',p_period,
    'stats',(select jsonb_strip_nulls(jsonb_build_object(
      'appearances',count(*),'goals',sum(s.goals),'assists',sum(s.assists),
      'goalsPerMatch',round(sum(s.goals)::numeric/nullif(count(*),0),2),
      'assistsPerMatch',round(sum(s.assists)::numeric/nullif(count(*),0),2),
      'averageRating',round(avg(s.rating),2),'completedPasses',sum(s.passes),
      'passAttempts',sum(s.pass_attempts),
      'passAccuracy',case when sum(s.pass_attempts)>0 then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end,
      'shots',sum(s.shots),'tackles',sum(s.tackles),'interceptions',sum(s.interceptions),
      'saves',sum(s.saves),'cleanSheets',sum(case when s.clean_sheet then 1 else 0 end),
      'manOfTheMatch',sum(case when s.player_of_the_match then 1 else 0 end)
    )) from selected s),
    'eaReported',(select jsonb_strip_nulls(jsonb_build_object(
      'matchesPlayed',cs.matches_played,'goals',cs.goals,'assists',cs.assists,
      'ratingKnownMatches',cs.rating_known_matches,
      'averageRating',case when cs.rating_known_matches>0 then round(cs.rating_sum/cs.rating_known_matches,2) end,
      'asOf',public.bot_iso(cs.as_of),
      'scope','EA-reported cumulative totals; historical scope is not implied as a verified career'
    )) from public.player_career_stats cs join club c on c.id=cs.club_id
      where cs.player_id=p_player_id and cs.source='ea_reported'),
    'recent',(select coalesce(jsonb_agg(jsonb_build_object(
      'completedAt',public.bot_iso(r.completed_at),
      'completedAtChicago',to_char(r.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'goals',r.goals,'assists',r.assists,'rating',r.rating,
      'completedPasses',r.passes,'passAttempts',r.pass_attempts,'passAccuracy',r.pass_completion_percentage,
      'tackles',r.tackles,'interceptions',r.interceptions,'saves',r.saves,
      'matchPosition',r.match_position
    ) order by r.completed_at desc),'[]'::jsonb) from (
      select s.completed_at,s.goals,s.assists,s.rating,s.passes,s.pass_attempts,
        s.pass_completion_percentage,s.tackles,s.interceptions,s.saves,
        s.raw->'playerPositions'->>p_player_id match_position
      from selected s order by s.completed_at desc
    ) r),
    'positionDistribution',(select coalesce(jsonb_agg(jsonb_build_object(
      'position',r.position,'matches',r.matches
    )),'[]'::jsonb) from (
      select coalesce(s.raw->'playerPositions'->>p_player_id,'Not recorded') position,count(*) matches
      from selected s group by 1 order by count(*) desc
    ) r),
    'coverage','Archived period statistics only; EA totals are shown separately.'
  )
$$;

create or replace function public.public_club_overview()
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'club',(select jsonb_build_object('name',name,'established',2023,'platform','EA Sports FC 27 Clubs')
      from public.clubs where external_club_id='55725' and platform='common-gen5'),
    'totals',(select jsonb_build_object(
      'matchesPlayed',count(*),'wins',count(*) filter(where result='win'),
      'draws',count(*) filter(where result='draw'),'losses',count(*) filter(where result='loss'),
      'winPercentage',case when count(*)>0 then round(count(*) filter(where result='win')*100.0/count(*),1) end,
      'goalsFor',coalesce(sum(club_score),0),'goalsAgainst',coalesce(sum(opponent_score),0),
      'goalDifference',coalesce(sum(club_score)-sum(opponent_score),0)
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'eaSnapshot',(select jsonb_strip_nulls(jsonb_build_object(
      'matchesPlayed',s.games_played,'wins',s.wins,'draws',s.draws,'losses',s.losses,
      'winPercentage',case when s.games_played>0 then round(s.wins*100.0/s.games_played,1) end,
      'goalsFor',coalesce(s.goals_for,(s.raw->>'goalsFor')::integer,(s.raw->>'goals')::integer),
      'goalsAgainst',coalesce(s.goals_against,(s.raw->>'goalsAgainst')::integer),
      'skillRating',(s.raw->>'skillRating')::numeric,
      'promotions',(s.raw->>'promotions')::integer,
      'relegations',(s.raw->>'relegations')::integer,
      'division',s.division,'season',s.season,'observedAt',public.bot_iso(s.snapshot_at),
      'source',coalesce(s.source,'ea')
    )) from public.club_snapshots s join public.clubs c on c.id=s.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by s.snapshot_at desc limit 1),
    'highestDivision',(select max(s.division) from public.club_snapshots s
      join public.clubs c on c.id=s.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'division',(select jsonb_strip_nulls(jsonb_build_object(
      'division',s.division,'season',s.season,'observedAt',public.bot_iso(s.snapshot_at),'source',s.source
    )) from public.club_snapshots s join public.clubs c on c.id=s.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by s.snapshot_at desc limit 1),
    'latestMatch',(select jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),
      'completedAtChicago',to_char(m.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'opponentName',m.opponent_name,'clubScore',m.club_score,'opponentScore',m.opponent_score,
      'result',m.result,'competitionType',m.competition_type
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by m.completed_at desc limit 1),
    'recentMatches',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'completed_at',public.bot_iso(m.completed_at),
      'completed_at_chicago',to_char(m.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'opponent_name',m.opponent_name,'club_score',m.club_score,'opponent_score',m.opponent_score,
      'result',m.result,'competition_type',m.competition_type
    ) order by m.completed_at desc),'[]'::jsonb) from (
      select m.* from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by m.completed_at desc limit 10
    ) m),
    'latestDataAt',(select public.bot_iso(max(m.completed_at)) from public.matches m
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5')
  )
$$;

create or replace function public.public_get_match(p_match_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'match',(select jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),
      'completedAtChicago',to_char(m.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'opponentName',m.opponent_name,'clubScore',m.club_score,'opponentScore',m.opponent_score,
      'result',m.result,'competitionType',m.competition_type
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id),
    'players',(select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'id',p.id,'name',coalesce(nullif(i.character_name,''),i.gamertag,p.username),
      'preferredName',coalesce(nullif(i.character_name,''),i.gamertag,p.username),
      'accountName',coalesce(i.gamertag,p.username),'matchPosition',m.raw->'playerPositions'->>p.id,
      'goals',s.goals,'assists',s.assists,'rating',s.rating,'shots',s.shots,
      'passAttempts',s.pass_attempts,'completedPasses',s.passes,
      'passAccuracy',s.pass_completion_percentage,'tackles',s.tackles,
      'interceptions',s.interceptions,'saves',s.saves,'cleanSheet',s.clean_sheet,
      'manOfTheMatch',s.player_of_the_match
    ))) ,'[]'::jsonb) from public.player_match_stats s
      join public.matches m on m.id=s.match_id join public.players p on p.id=s.player_id
      join public.clubs c on c.id=m.club_id
      left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id)
  )
$$;

create or replace function public.public_reports()
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'sessions',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),
      'startAtChicago',to_char(g.start_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'endAt',public.bot_iso(g.end_at),
      'endAtChicago',to_char(g.end_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,
      'coverageIncomplete',coalesce(g.coverage_incomplete,false),'matchIds',g.match_ids,
      'ranking',r.ranking,'standings',r.standings,
      'ranking',r.ranking,'standings',r.standings,
      'manOfTheSession',case when coalesce(g.coverage_incomplete,false)=false and r.ranking is not null
        then jsonb_build_object(
          'playerId',r.ranking->0->>'playerId',
          'playerName',coalesce(nullif(i.character_name,''),i.gamertag,p.username,r.ranking->0->>'name')
        ) end
    ) order by coalesce(g.end_at,g.start_at) desc,g.start_at desc),'[]'::jsonb)
    from public.gaming_sessions g join public.clubs c on c.id=g.club_id
      left join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      left join public.players p on p.id=(r.ranking->0->>'playerId')
      left join public.ea_player_identities i on i.club_id=g.club_id and i.player_id=p.id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'weekly',(select coalesce(jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',public.bot_iso(w.interval_start_at),
      'intervalStartChicago',to_char(w.interval_start_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'intervalEndAt',public.bot_iso(w.interval_end_at),
      'intervalEndChicago',to_char(w.interval_end_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
      'status',w.status,'matchCount',w.match_count,'matchIds',w.match_ids,
      'ranking',r.ranking,'standings',r.standings,
      'manOfTheWeek',case when w.status='queued' and r.ranking is not null
        then jsonb_build_object(
          'playerId',r.ranking->0->>'playerId',
          'playerName',coalesce(nullif(i.character_name,''),i.gamertag,p.username,r.ranking->0->>'name')
        ) end
    ) order by w.interval_end_at desc,w.week_key desc),'[]'::jsonb)
    from public.weekly_recap_runs w join public.clubs c on c.id=w.club_id
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      left join public.players p on p.id=(r.ranking->0->>'playerId')
      left join public.ea_player_identities i on i.club_id=w.club_id and i.player_id=p.id
      where c.external_club_id='55725' and c.platform='common-gen5')
  )
$$;
create or replace function public.public_leaderboard(
  p_category text default 'goals',p_period text default 'all',
  p_from timestamptz default null,p_to timestamptz default null
) returns jsonb language sql stable security definer set search_path=''
as $$
  with club as (
    select id from public.clubs where external_club_id='55725' and platform='common-gen5'
  ), ea_rows as (
    select cs.player_id,p.username,
      coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      cs.matches_played appearances,cs.goals,cs.assists,
      case when cs.matches_played>0 then round(cs.goals::numeric/cs.matches_played,2) end goals_per_match,
      case when cs.matches_played>0 then round(cs.assists::numeric/cs.matches_played,2) end assists_per_match,
      case when cs.rating_known_matches>0 then round(cs.rating_sum/cs.rating_known_matches,2) end average_rating
    from public.player_career_stats cs
    join public.players p on p.id=cs.player_id join club c on c.id=cs.club_id
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where cs.source='ea_reported'
      and (p_period='ea' or p_period='all')
  ), archive_rows as (
    select p.id,p.username,
      coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
      count(*) appearances,sum(s.goals) goals,sum(s.assists) assists,
      case when count(*)>0 then round(avg(s.rating),2) end average_rating,
      sum(s.passes) passes,sum(s.pass_attempts) pass_attempts,
      case when sum(s.pass_attempts)>0 then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end pass_accuracy,
      sum(s.tackles) tackles,sum(s.interceptions) interceptions,sum(s.saves) saves,
      sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match,
      sum(case when s.clean_sheet then 1 else 0 end) clean_sheets
    from public.players p join public.player_match_stats s on s.player_id=p.id
    join public.matches m on m.id=s.match_id join club c on c.id=m.club_id
    left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
    where p_period<>'ea'
      and (p_period='all' or p_period='current_week' or p_period='previous_week'
        or p_period='current_month' or p_period='previous_month' or p_period='custom')
      and (p_period='all'
        or (p_period='custom' and p_from is not null and p_to is not null
          and p_from<=p_to and p_to-p_from<=interval '366 days'
          and m.completed_at>=p_from and m.completed_at<=p_to))
    group by p.id,p.username,i.character_name,i.gamertag
  )
  select jsonb_build_object(
    'category',p_category,'period',p_period,'source',case when p_period='ea' then 'EA cumulative' else 'Archive' end,
    'eligibility',jsonb_build_object('minimumAppearances',case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end,
      'minimumPassAttempts',case when p_category='pass_accuracy' then 20 else null end),
    'rows',case when p_period='ea' then coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',r.player_id,'name',r.name,'accountName',r.username,'appearances',r.appearances,
        'goals',r.goals,'assists',r.assists,'goalsPerMatch',r.goals_per_match,
        'assistsPerMatch',r.assists_per_match,'averageRating',r.average_rating
      ) order by r.goals desc,r.name) from ea_rows r
      where r.appearances>=1
    ),'[]'::jsonb) else coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',r.id,'name',r.name,'accountName',r.username,'appearances',r.appearances,
        'goals',r.goals,'assists',r.assists,'goalsPerMatch',round(r.goals::numeric/nullif(r.appearances,0),2),
        'assistsPerMatch',round(r.assists::numeric/nullif(r.appearances,0),2),
        'averageRating',r.average_rating,'passes',r.passes,'passAttempts',r.pass_attempts,
        'passAccuracy',r.pass_accuracy,'tackles',r.tackles,'interceptions',r.interceptions,
        'saves',r.saves,'manOfTheMatch',r.man_of_the_match,'cleanSheets',r.clean_sheets
      ) order by r.goals desc,r.name) from archive_rows r
      where r.appearances>=case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end
        and (p_category<>'pass_accuracy' or r.pass_attempts>=20)
    ),'[]'::jsonb) end
  )
$$;

create or replace function public.public_report_detail(p_type text,p_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select case p_type
    when 'session' then (
      select jsonb_build_object(
        'type','session','id',g.id,
        'startAt',public.bot_iso(g.start_at),
        'endAt',public.bot_iso(g.end_at),
        'startAtChicago',to_char(g.start_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
        'endAtChicago',to_char(g.end_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
        'matches',g.wins+g.draws+g.losses,'wins',g.wins,'draws',g.draws,'losses',g.losses,
        'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,
        'goalDifference',g.goals_for-g.goals_against,
        'coverageIncomplete',coalesce(g.coverage_incomplete,false),'matchIds',g.match_ids,
        'ranking',r.ranking,'standings',r.standings,
        'matchesDetail',(select coalesce(jsonb_agg(jsonb_build_object(
          'id',m.id,'completedAtChicago',to_char(m.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
          'opponentName',m.opponent_name,'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result
        ) order by m.completed_at asc,m.id),'[]'::jsonb)
        from public.matches m
        where m.club_id=g.club_id
          and m.id in (select value::text from jsonb_array_elements_text(coalesce(g.match_ids,'[]'::jsonb))))
      )
      from public.gaming_sessions g
      join public.clubs c on c.id=g.club_id
      left join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      where c.external_club_id='55725' and c.platform='common-gen5' and g.id=p_id
    )
    when 'weekly' then (
      select jsonb_build_object(
        'type','weekly','weekKey',w.week_key,
        'intervalStartChicago',to_char(w.interval_start_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
        'intervalEndChicago',to_char(w.interval_end_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
        'matchCount',w.match_count,'matchIds',w.match_ids,
        'ranking',r.ranking,'standings',r.standings,
        'matchesDetail',(select coalesce(jsonb_agg(jsonb_build_object(
          'id',m.id,'completedAtChicago',to_char(m.completed_at at time zone 'America/Chicago','YYYY-MM-DD"T"HH24:MI:SS-06:00'),
          'opponentName',m.opponent_name,'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result
        ) order by m.completed_at asc,m.id),'[]'::jsonb)
        from public.matches m
        where m.club_id=w.club_id
          and m.id in (select value::text from jsonb_array_elements_text(coalesce(w.match_ids,'[]'::jsonb))))
      )
      from public.weekly_recap_runs w
      join public.clubs c on c.id=w.club_id
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      where c.external_club_id='55725' and c.platform='common-gen5'
        and w.week_key=p_id::date
    )
    else null
  end
$$;

create or replace function public.public_player_comparison(p_player_a text,p_player_b text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'coverage','Archived matches only; EA cumulative totals are not combined.',
    'players',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'name',r.name,'accountName',r.username,'position',r.position,
      'appearances',r.appearances,'goals',r.goals,'assists',r.assists,
      'goalsPerMatch',r.goals_per_match,'assistsPerMatch',r.assists_per_match,
      'averageRating',r.average_rating,'completedPasses',r.completed_passes,
      'passAttempts',r.pass_attempts,'passAccuracy',r.pass_accuracy,
      'tackles',r.tackles,'interceptions',r.interceptions,'saves',r.saves,
      'cleanSheets',r.clean_sheets,'manOfTheMatch',r.man_of_the_match
    )),'[]'::jsonb) from (
      select p.id,p.username,
        coalesce(nullif(i.character_name,''),i.gamertag,p.username) name,
        max(m.raw->'playerPositions'->>p.id) position,count(*) appearances,
        sum(s.goals) goals,sum(s.assists) assists,
        round(sum(s.goals)::numeric/count(*),2) goals_per_match,
        round(sum(s.assists)::numeric/count(*),2) assists_per_match,
        round(avg(s.rating),2) average_rating,sum(s.passes) completed_passes,
        sum(s.pass_attempts) pass_attempts,
        case when sum(s.pass_attempts)>0 then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end pass_accuracy,
        sum(s.tackles) tackles,sum(s.interceptions) interceptions,sum(s.saves) saves,
        sum(case when s.clean_sheet then 1 else 0 end) clean_sheets,
        sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match
      from public.players p join public.player_match_stats s on s.player_id=p.id
      join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
      left join public.ea_player_identities i on i.club_id=c.id and i.player_id=p.id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and p.id in (p_player_a,p_player_b)
      group by p.id,p.username,i.character_name,i.gamertag
      order by p.username
    ) r)
  )
$$;

revoke all on function public.public_preferred_name(text) from public,anon,authenticated;
revoke all on function public.public_list_players(integer,integer,text) from public,anon,authenticated;
revoke all on function public.public_club_overview() from public,anon,authenticated;
revoke all on function public.public_get_match(text) from public,anon,authenticated;
revoke all on function public.public_reports() from public,anon,authenticated;
revoke all on function public.public_leaderboard(text,text,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function public.public_player_comparison(text,text) from public,anon,authenticated;
revoke all on function public.public_report_detail(text,text) from public,anon,authenticated;
revoke all on function public.public_get_player_profile(text,text,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function public.public_leaderboard(text,text,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function public.public_player_comparison(text,text) from public,anon,authenticated;
grant execute on function public.public_preferred_name(text) to anon,authenticated;
grant execute on function public.public_list_players(integer,integer,text) to anon,authenticated;
grant execute on function public.public_club_overview() to anon,authenticated;
grant execute on function public.public_get_match(text) to anon,authenticated;
grant execute on function public.public_reports() to anon,authenticated;
grant execute on function public.public_leaderboard(text,text,timestamptz,timestamptz) to anon,authenticated;
grant execute on function public.public_player_comparison(text,text) to anon,authenticated;
grant execute on function public.public_report_detail(text,text) to anon,authenticated;
grant execute on function public.public_get_player_profile(text,text,timestamptz,timestamptz) to anon,authenticated;
