-- V2.0 final public refinements: period filtering, public award winners,
-- EA/archive qualification, and player names for chemistry/lineups.

create or replace function public.public_get_player_profile(
  p_player_id text,
  p_period text default 'all',
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns jsonb language sql stable security definer set search_path=''
as $$
  with club as (
    select id from public.clubs
    where external_club_id='55725' and platform='common-gen5'
  ),
  selected as (
    select s.*,m.completed_at,m.raw
    from public.player_match_stats s
    join public.matches m on m.id=s.match_id
    join club c on c.id=m.club_id
    where s.player_id=p_player_id
      and p_period in ('all','last5','last10','current_week','previous_week','current_month','previous_month','custom')
      and (
        p_period='all'
        or (p_period='last5' and m.id in (
          select m2.id from public.matches m2 join club c2 on c2.id=m2.club_id
          join public.player_match_stats s2 on s2.match_id=m2.id
          where s2.player_id=p_player_id order by m2.completed_at desc limit 5
        ))
        or (p_period='last10' and m.id in (
          select m2.id from public.matches m2 join club c2 on c2.id=m2.club_id
          join public.player_match_stats s2 on s2.match_id=m2.id
          where s2.player_id=p_player_id order by m2.completed_at desc limit 10
        ))
        or (p_period='current_week' and m.completed_at>=date_trunc('week',now()) and m.completed_at<date_trunc('week',now())+interval '1 week')
        or (p_period='previous_week' and m.completed_at>=date_trunc('week',now())-interval '1 week' and m.completed_at<date_trunc('week',now()))
        or (p_period='current_month' and m.completed_at>=date_trunc('month',now()) and m.completed_at<date_trunc('month',now())+interval '1 month')
        or (p_period='previous_month' and m.completed_at>=date_trunc('month',now())-interval '1 month' and m.completed_at<date_trunc('month',now()))
        or (p_period='custom' and p_from is not null and p_to is not null
            and p_to>=p_from and p_to-p_from<=interval '366 days'
            and m.completed_at>=p_from and m.completed_at<=p_to)
      )
  )
  select jsonb_build_object(
    'player',(select jsonb_build_object('id',p.id,'name',p.username,'position',p.position)
      from public.players p where p.id=p_player_id),
    'period',p_period,
    'stats',(select jsonb_build_object(
      'appearances',count(*),'goals',sum(s.goals),'assists',sum(s.assists),
      'goalsPerMatch',round(sum(s.goals)::numeric/nullif(count(*),0),2),
      'assistsPerMatch',round(sum(s.assists)::numeric/nullif(count(*),0),2),
      'averageRating',round(avg(s.rating),2),
      'completedPasses',sum(s.passes),'passAttempts',sum(s.pass_attempts),
      'passAccuracy',case when sum(s.pass_attempts)>0
        then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end,
      'shots',sum(s.shots),'tackles',sum(s.tackles),'interceptions',sum(s.interceptions),
      'saves',sum(s.saves),'cleanSheets',sum(case when s.clean_sheet then 1 else 0 end),
      'manOfTheMatch',sum(case when s.player_of_the_match then 1 else 0 end)
    ) from selected s),
    'eaReported',(select jsonb_strip_nulls(jsonb_build_object(
      'matchesPlayed',cs.matches_played,'goals',cs.goals,'assists',cs.assists,
      'ratingKnownMatches',cs.rating_known_matches,'asOf',public.bot_iso(cs.as_of),
      'scope','EA-reported cumulative totals; historical scope is not implied as a verified career'
    )) from public.player_career_stats cs
      join club c on c.id=cs.club_id
      where cs.player_id=p_player_id and cs.source='ea_reported'),
    'recent',(select coalesce(jsonb_agg(jsonb_build_object(
      'completedAt',public.bot_iso(r.completed_at),'goals',r.goals,'assists',r.assists,
      'rating',r.rating,'completedPasses',r.passes,'passAttempts',r.pass_attempts,
      'passAccuracy',r.pass_completion_percentage,'tackles',r.tackles,
      'interceptions',r.interceptions,'saves',r.saves,'matchPosition',r.match_position
    )),'[]'::jsonb) from (
      select s.goals,s.assists,s.rating,s.passes,s.pass_attempts,
        s.pass_completion_percentage,s.tackles,s.interceptions,s.saves,
        s.raw->'playerPositions'->>p_player_id match_position,s.completed_at
      from selected s order by s.completed_at desc
    ) r),
    'positionDistribution',(select coalesce(jsonb_agg(jsonb_build_object(
      'position',r.position,'matches',r.matches
    )),'[]'::jsonb) from (
      select coalesce(s.raw->'playerPositions'->>p_player_id,'Not recorded') position,count(*) matches
      from selected s group by 1 order by count(*) desc
    ) r),
    'manOfTheSession',(select coalesce(jsonb_agg(jsonb_build_object(
      'period',x.id,'startAt',public.bot_iso(x.start_at),'endAt',public.bot_iso(x.end_at),
      'playerId',x.ranking->0->>'playerId','playerName',x.ranking->0->>'name'
    )),'[]'::jsonb) from (
      select g.id,g.start_at,g.end_at,r.ranking
      from public.gaming_sessions g
      join club c on c.id=g.club_id
      join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      where r.ranking is not null
        and coalesce(g.coverage_incomplete,false)=false
        and r.ranking->0->>'playerId'=p_player_id
      order by g.start_at desc
    ) x),
    'manOfTheWeek',(select coalesce(jsonb_agg(jsonb_build_object(
      'period',x.week_key,'intervalStartAt',public.bot_iso(x.interval_start_at),
      'intervalEndAt',public.bot_iso(x.interval_end_at),
      'playerId',x.ranking->0->>'playerId','playerName',x.ranking->0->>'name'
    )),'[]'::jsonb) from (
      select w.week_key,w.interval_start_at,w.interval_end_at,r.ranking
      from public.weekly_recap_runs w
      join club c on c.id=w.club_id
      join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      where w.status='queued' and r.ranking is not null
        and r.ranking->0->>'playerId'=p_player_id
      order by w.week_key desc
    ) x),
    'coverage','Archived period statistics only; missing values are withheld. EA totals are shown separately.'
  )
$$;


create or replace function public.public_club_chemistry(p_min_matches integer default 2)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'minimumSharedMatches',greatest(coalesce(p_min_matches,2),1),
    'pairs',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerA',r.player_a,'playerAName',pa.username,'playerB',r.player_b,'playerBName',pb.username,
      'matches',r.matches,'wins',r.wins,'draws',r.draws,'losses',r.losses,
      'winPercentage',r.win_percentage,'goalsForPerMatch',r.goals_for_per_match,
      'goalsAgainstPerMatch',r.goals_against_per_match,'goalDifference',r.goal_difference
    )),'[]'::jsonb) from (
      select a.player_id player_a,b.player_id player_b,count(*) matches,
        count(*) filter(where m.result='win') wins,count(*) filter(where m.result='draw') draws,
        count(*) filter(where m.result='loss') losses,
        round(count(*) filter(where m.result='win')*100.0/count(*),1) win_percentage,
        round(avg(m.club_score),1) goals_for_per_match,
        round(avg(m.opponent_score),1) goals_against_per_match,
        sum(m.club_score)-sum(m.opponent_score) goal_difference
      from public.player_match_stats a
      join public.player_match_stats b on b.match_id=a.match_id and a.player_id<b.player_id
      join public.matches m on m.id=a.match_id join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      group by a.player_id,b.player_id
      having count(*)>=greatest(coalesce(p_min_matches,2),1)
      order by count(*) desc,win_percentage desc
    ) r join public.players pa on pa.id=r.player_a join public.players pb on pb.id=r.player_b),
    'withWithout',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.player_id,'playerName',p.username,'withMatches',r.with_matches,
      'withWins',r.with_wins,'withWinPercentage',r.with_win_percentage,
      'withGoalsForPerMatch',r.with_goals_for,'withGoalsAgainstPerMatch',r.with_goals_against,
      'withoutMatches',r.without_matches,'withoutWins',r.without_wins,
      'withoutWinPercentage',r.without_win_percentage,
      'withoutGoalsForPerMatch',r.without_goals_for,'withoutGoalsAgainstPerMatch',r.without_goals_against
    )),'[]'::jsonb) from (
      select p.id player_id,
        (select count(*) from public.player_match_stats s join public.matches m on m.id=s.match_id
          join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_matches,
        (select count(*) from public.player_match_stats s join public.matches m on m.id=s.match_id
          join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id and m.result='win') with_wins,
        (select round(count(*) filter(where m.result='win')*100.0/nullif(count(*),0),1)
          from public.player_match_stats s join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_win_percentage,
        (select round(avg(m.club_score),1) from public.player_match_stats s join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_goals_for,
        (select round(avg(m.opponent_score),1) from public.player_match_stats s join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_goals_against,
        (select count(*) from public.matches m join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5'
            and not exists(select 1 from public.player_match_stats s where s.match_id=m.id and s.player_id=p.id)) without_matches,
        (select count(*) from public.matches m join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and m.result='win'
            and not exists(select 1 from public.player_match_stats s where s.match_id=m.id and s.player_id=p.id)) without_wins,
        (select round(count(*) filter(where m.result='win')*100.0/nullif(count(*),0),1)
          from public.matches m join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5'
            and not exists(select 1 from public.player_match_stats s where s.match_id=m.id and s.player_id=p.id)) without_win_percentage,
        (select round(avg(m.club_score),1) from public.matches m join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5'
            and not exists(select 1 from public.player_match_stats s where s.match_id=m.id and s.player_id=p.id)) without_goals_for,
        (select round(avg(m.opponent_score),1) from public.matches m join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5'
            and not exists(select 1 from public.player_match_stats s where s.match_id=m.id and s.player_id=p.id)) without_goals_against
      from public.players p
      where exists(select 1 from public.player_match_stats s where s.player_id=p.id)
    ) r join public.players p on p.id=r.player_id),
    'lineups',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerIds',r.lineup,'players',(select coalesce(jsonb_agg(jsonb_build_object(
        'id',p.id,'name',p.username
      )),'[]'::jsonb) from public.players p
        where p.id=any(r.lineup)),
      'matches',r.matches,'wins',r.wins,'draws',r.draws,'losses',r.losses,
      'winPercentage',r.win_percentage,'goalsForPerMatch',r.goals_for_per_match,
      'goalsAgainstPerMatch',r.goals_against_per_match
    )),'[]'::jsonb) from (
      select lm.lineup,count(*) matches,
        count(*) filter(where lm.result='win') wins,
        count(*) filter(where lm.result='draw') draws,
        count(*) filter(where lm.result='loss') losses,
        round(count(*) filter(where lm.result='win')*100.0/count(*),1) win_percentage,
        round(avg(lm.club_score),1) goals_for_per_match,
        round(avg(lm.opponent_score),1) goals_against_per_match
      from (
        select m.id,m.result,m.club_score,m.opponent_score,
          (select array_agg(q.player_id order by q.player_id) from (
            select distinct s.player_id from public.player_match_stats s where s.match_id=m.id
          ) q) lineup
        from public.matches m join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'
      ) lm
      where lm.lineup is not null
      group by lm.lineup
      having count(*)>=greatest(coalesce(p_min_matches,2),1)
      order by count(*) desc,win_percentage desc
    ) r)
  )
$$;

create or replace function public.public_reports()
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'sessions',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),'endAt',public.bot_iso(g.end_at),
      'wins',g.wins,'draws',g.draws,'losses',g.losses,'goalsFor',g.goals_for,
      'goalsAgainst',g.goals_against,'coverageIncomplete',coalesce(g.coverage_incomplete,false),
      'manOfTheSession',case when coalesce(g.coverage_incomplete,false)=false
        and r.ranking is not null then jsonb_build_object(
          'playerId',r.ranking->0->>'playerId','playerName',r.ranking->0->>'name'
        ) end
    )),'[]'::jsonb) from public.gaming_sessions g
      join public.clubs c on c.id=g.club_id
      left join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'weekly',(select coalesce(jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',public.bot_iso(w.interval_start_at),
      'intervalEndAt',public.bot_iso(w.interval_end_at),'status',w.status,'reason',w.reason,
      'matchCount',w.match_count,'matchIds',w.match_ids,
      'manOfTheWeek',case when w.status='queued' and r.ranking is not null
        then jsonb_build_object(
          'playerId',r.ranking->0->>'playerId','playerName',r.ranking->0->>'name'
        ) end
    )),'[]'::jsonb) from public.weekly_recap_runs w
      join public.clubs c on c.id=w.club_id
      left join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      where c.external_club_id='55725' and c.platform='common-gen5')
  )
$$;

create or replace function public.public_awards(p_month text default null)
returns jsonb language sql stable security definer set search_path=''
as $$
  with month_matches as (
    select m.* from public.matches m join public.clubs c on c.id=m.club_id
    where c.external_club_id='55725' and c.platform='common-gen5'
      and (p_month is null or to_char(m.completed_at at time zone 'UTC','YYYY-MM')=p_month)
  ),
  session_winners as (
    select r.ranking->0->>'playerId' player_id,r.ranking->0->>'name' name
    from public.gaming_sessions g
    join public.player_performance_reports r
      on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
    join public.clubs c on c.id=g.club_id
    where c.external_club_id='55725' and c.platform='common-gen5'
      and coalesce(g.coverage_incomplete,false)=false and r.ranking is not null
      and (p_month is null or to_char(g.start_at at time zone 'UTC','YYYY-MM')=p_month)
  ),
  week_winners as (
    select r.ranking->0->>'playerId' player_id,r.ranking->0->>'name' name
    from public.weekly_recap_runs w
    join public.player_performance_reports r
      on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
    join public.clubs c on c.id=w.club_id
    where c.external_club_id='55725' and c.platform='common-gen5'
      and w.status='queued' and r.ranking is not null
      and (p_month is null or to_char(w.interval_start_at at time zone 'UTC','YYYY-MM')=p_month)
  )
  select jsonb_build_object(
    'motm',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'awards',r.awards
    )),'[]'::jsonb) from (
      select p.id,p.username name,count(*) awards from public.players p
      join public.player_match_stats s on s.player_id=p.id join month_matches m on m.id=s.match_id
      where s.player_of_the_match=true group by p.id,p.username order by count(*) desc,p.username
    ) r),
    'manOfTheSession',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.player_id,'playerName',r.name,'awards',r.awards
    )),'[]'::jsonb) from (
      select player_id,name,count(*) awards
      from session_winners group by player_id,name order by count(*) desc,name
    ) r),
    'manOfTheWeek',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.player_id,'playerName',r.name,'awards',r.awards
    )),'[]'::jsonb) from (
      select player_id,name,count(*) awards
      from week_winners group by player_id,name order by count(*) desc,name
    ) r),
    'goldenBoot',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'value',r.value
    )),'[]'::jsonb) from (
      select p.id,p.username name,sum(s.goals) value from public.players p
      join public.player_match_stats s on s.player_id=p.id join month_matches m on m.id=s.match_id
      where s.goals is not null group by p.id,p.username order by sum(s.goals) desc,p.username
    ) r),
    'playmaker',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'value',r.value
    )),'[]'::jsonb) from (
      select p.id,p.username name,sum(s.assists) value from public.players p
      join public.player_match_stats s on s.player_id=p.id join month_matches m on m.id=s.match_id
      where s.assists is not null group by p.id,p.username order by sum(s.assists) desc,p.username
    ) r),
    'defender',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'value',r.value
    )),'[]'::jsonb) from (
      select p.id,p.username name,sum(s.tackles) value from public.players p
      join public.player_match_stats s on s.player_id=p.id join month_matches m on m.id=s.match_id
      where s.tackles is not null group by p.id,p.username order by sum(s.tackles) desc,p.username
    ) r),
    'goalkeeper',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'value',r.value,'cleanSheets',r.clean_sheets
    )),'[]'::jsonb) from (
      select p.id,p.username name,sum(s.saves) value,
        sum(case when s.clean_sheet then 1 else 0 end) clean_sheets
      from public.players p join public.player_match_stats s on s.player_id=p.id
      join month_matches m on m.id=s.match_id
      where s.saves is not null group by p.id,p.username
      order by sum(s.saves) desc,p.username
    ) r),
    'coverage','Award totals require persisted, coverage-qualified award or match evidence.'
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
      'gamesPlayed',s.games_played,'wins',s.wins,'draws',s.draws,'losses',s.losses,
      'goalsFor',coalesce((s.raw->>'goalsFor')::integer,s.goals_for),
      'goalsAgainst',coalesce((s.raw->>'goalsAgainst')::integer),
      'skillRating',(s.raw->>'skillRating')::numeric,
      'promotions',(s.raw->>'promotions')::integer,
      'relegations',(s.raw->>'relegations')::integer,
      'observedAt',public.bot_iso(s.snapshot_at)
    )) from public.club_snapshots s join public.clubs c on c.id=s.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by s.snapshot_at desc limit 1),
    'division',(select jsonb_build_object('division',division,'season',season,
      'observedAt',public.bot_iso(snapshot_at),'source',source)
      from public.club_snapshots s join public.clubs c on c.id=s.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by s.snapshot_at desc limit 1),
    'latestMatch',(select jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),'opponentName',m.opponent_name,
      'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result,'competitionType',m.competition_type
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by m.completed_at desc limit 1),
    'recentMatches',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'completed_at',public.bot_iso(m.completed_at),'opponent_name',m.opponent_name,
      'club_score',m.club_score,'opponent_score',m.opponent_score,'result',m.result,'competition_type',m.competition_type
    )),'[]'::jsonb) from (
      select m.* from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      order by m.completed_at desc limit 10
    ) m),
    'spotlight',(select jsonb_build_object(
      'topScorer',(select jsonb_build_object('playerId',p.id,'name',p.username,'value',sum(s.goals))
        from public.players p join public.player_match_stats s on s.player_id=p.id
        join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'
        group by p.id,p.username order by sum(s.goals) desc,p.username limit 1),
      'topAssister',(select jsonb_build_object('playerId',p.id,'name',p.username,'value',sum(s.assists))
        from public.players p join public.player_match_stats s on s.player_id=p.id
        join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'
        group by p.id,p.username order by sum(s.assists) desc,p.username limit 1),
      'highestRating',(select jsonb_build_object('playerId',p.id,'name',p.username,'value',round(avg(s.rating),2))
        from public.players p join public.player_match_stats s on s.player_id=p.id
        join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'
        group by p.id,p.username having count(s.rating)>=2
        order by avg(s.rating) desc,p.username limit 1),
      'manOfTheSession',(select jsonb_build_object(
        'playerId',r.ranking->0->>'playerId','name',r.ranking->0->>'name','period',g.id,
        'startAt',public.bot_iso(g.start_at)
      ) from public.gaming_sessions g join public.player_performance_reports r
        on r.club_id=g.club_id and r.report_type='session' and r.session_id=g.id
      join public.clubs c on c.id=g.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and coalesce(g.coverage_incomplete,false)=false and r.ranking is not null
      order by g.start_at desc limit 1),
      'manOfTheWeek',(select jsonb_build_object(
        'playerId',r.ranking->0->>'playerId','name',r.ranking->0->>'name','weekKey',w.week_key
      ) from public.weekly_recap_runs w join public.player_performance_reports r
        on r.club_id=w.club_id and r.report_type='weekly' and r.report_period=w.week_key::text
      join public.clubs c on c.id=w.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and w.status='queued' and r.ranking is not null
      order by w.week_key desc limit 1)
    )),
    'latestDataAt',(select public.bot_iso(max(m.completed_at)) from public.matches m
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5')
  )
$$;

revoke all on function public.public_get_player_profile(text,text,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function public.public_club_chemistry(integer) from public,anon,authenticated;
revoke all on function public.public_reports() from public,anon,authenticated;
revoke all on function public.public_awards(text) from public,anon,authenticated;
revoke all on function public.public_club_overview() from public,anon,authenticated;

grant execute on function public.public_get_player_profile(text,text,timestamptz,timestamptz) to anon,authenticated;
grant execute on function public.public_club_chemistry(integer) to anon,authenticated;
grant execute on function public.public_reports() to anon,authenticated;
grant execute on function public.public_awards(text) to anon,authenticated;
grant execute on function public.public_club_overview() to anon,authenticated;
