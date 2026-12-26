-- Fr3sh FC V2.0 advanced public analytics projections.
-- Additive only. These functions expose archived, allowlisted football statistics.

create or replace function public.public_get_player(p_player_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'player',(select jsonb_build_object('id',p.id,'name',p.username,'position',p.position)
      from public.players p where p.id=p_player_id),
    'stats',(select jsonb_build_object(
      'appearances',count(*),'goals',sum(s.goals),'assists',sum(s.assists),
      'goalsPerMatch',round(sum(s.goals)::numeric/nullif(count(*),0),2),
      'assistsPerMatch',round(sum(s.assists)::numeric/nullif(count(*),0),2),
      'averageRating',round(avg(s.rating),2),
      'completedPasses',sum(s.passes),'passAttempts',sum(s.pass_attempts),
      'passAccuracy',case when sum(s.pass_attempts)>0
        then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end,
      'shots',sum(s.shots),'tackles',sum(s.tackles),
      'interceptions',sum(s.interceptions),'saves',sum(s.saves),
      'cleanSheets',sum(case when s.clean_sheet then 1 else 0 end),
      'manOfTheMatch',sum(case when s.player_of_the_match then 1 else 0 end)
    ) from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p_player_id),
    'recent',(select coalesce(jsonb_agg(jsonb_build_object(
      'completedAt',public.bot_iso(r.completed_at),'goals',r.goals,'assists',r.assists,'rating',r.rating,
      'completedPasses',r.passes,'passAttempts',r.pass_attempts,'passAccuracy',r.pass_accuracy,
      'tackles',r.tackles,'interceptions',r.interceptions,'saves',r.saves,
      'matchPosition',r.match_position
    )),'[]'::jsonb) from (
      select s.goals,s.assists,s.rating,s.passes,s.pass_attempts,
        s.pass_completion_percentage pass_accuracy,s.tackles,s.interceptions,s.saves,
        m.raw->'playerPositions'->>p_player_id match_position,m.completed_at
      from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p_player_id
      order by m.completed_at desc limit 30
    ) r),
    'positionDistribution',(select coalesce(jsonb_agg(jsonb_build_object(
      'position',r.position,'matches',r.matches
    )),'[]'::jsonb) from (
      select coalesce(m.raw->'playerPositions'->>p_player_id,'Not recorded') position,count(*) matches
      from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p_player_id
      group by 1 order by matches desc
    ) r),
    'coverage','Archived matches only; cumulative EA career totals are not implied.'
  )
$$;

create or replace function public.public_player_comparison(p_player_a text,p_player_b text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'coverage','Archived matches only; no EA career totals are combined.',
    'players',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'name',r.name,'position',r.position,
      'appearances',r.appearances,'goals',r.goals,'assists',r.assists,
      'goalsPerMatch',r.goals_per_match,'assistsPerMatch',r.assists_per_match,
      'averageRating',r.average_rating,'completedPasses',r.completed_passes,
      'passAttempts',r.pass_attempts,'passAccuracy',r.pass_accuracy,
      'shots',r.shots,'tackles',r.tackles,'interceptions',r.interceptions,
      'saves',r.saves,'cleanSheets',r.clean_sheets,'manOfTheMatch',r.man_of_the_match
    )),'[]'::jsonb) from (
      select p.id,p.username name,p.position,count(*) appearances,
        sum(s.goals) goals,sum(s.assists) assists,
        round(sum(s.goals)::numeric/nullif(count(*),0),2) goals_per_match,
        round(sum(s.assists)::numeric/nullif(count(*),0),2) assists_per_match,
        round(avg(s.rating),2) average_rating,sum(s.passes) completed_passes,
        sum(s.pass_attempts) pass_attempts,
        case when sum(s.pass_attempts)>0
          then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end pass_accuracy,
        sum(s.shots) shots,sum(s.tackles) tackles,sum(s.interceptions) interceptions,
        sum(s.saves) saves,sum(case when s.clean_sheet then 1 else 0 end) clean_sheets,
        sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match
      from public.players p
      join public.player_match_stats s on s.player_id=p.id
      join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and p.id in (p_player_a,p_player_b)
      group by p.id,p.username,p.position
      order by p.username
    ) r)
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
          from public.player_match_stats s join public.matches m on m.id=s.match_id
          join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_win_percentage,
        (select round(avg(m.club_score),1) from public.player_match_stats s join public.matches m on m.id=s.match_id
          join public.clubs c on c.id=m.club_id
          where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p.id) with_goals_for,
        (select round(avg(m.opponent_score),1) from public.player_match_stats s join public.matches m on m.id=s.match_id
          join public.clubs c on c.id=m.club_id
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
      'playerIds',r.lineup,'matches',r.matches,'wins',r.wins,'draws',r.draws,'losses',r.losses,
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

create or replace function public.public_head_to_head(p_search text default null)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'opponents',(select coalesce(jsonb_agg(jsonb_build_object(
      'name',r.opponent_name,'matches',r.matches,'wins',r.wins,'draws',r.draws,'losses',r.losses,
      'goalsFor',r.goals_for,'goalsAgainst',r.goals_against,'goalDifference',r.goal_difference,
      'winPercentage',r.win_percentage,'latestMatch',public.bot_iso(r.latest_match)
    )),'[]'::jsonb) from (
      select m.opponent_name,count(*) matches,
        count(*) filter(where m.result='win') wins,count(*) filter(where m.result='draw') draws,
        count(*) filter(where m.result='loss') losses,sum(m.club_score) goals_for,
        sum(m.opponent_score) goals_against,sum(m.club_score)-sum(m.opponent_score) goal_difference,
        round(count(*) filter(where m.result='win')*100.0/count(*),1) win_percentage,max(m.completed_at) latest_match
      from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and (p_search is null or m.opponent_name ilike '%'||p_search||'%')
      group by m.opponent_name
      order by matches desc,m.opponent_name
    ) r)
  )
$$;

create or replace function public.public_club_records()
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'team',(select jsonb_build_object(
      'biggestVictory',(select jsonb_build_object('value',max(club_score-opponent_score),'matchId',(
        select b.id from public.matches b join public.clubs cc on cc.id=b.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by club_score-opponent_score desc,completed_at asc limit 1))
        from public.matches m join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'heaviestDefeat',(select jsonb_build_object('value',max(opponent_score-club_score),'matchId',(
        select b.id from public.matches b join public.clubs cc on cc.id=b.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by opponent_score-club_score desc,completed_at asc limit 1))
        from public.matches m join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'mostGoalsScored',(select jsonb_build_object('value',max(club_score),'matchId',(
        select b.id from public.matches b join public.clubs cc on cc.id=b.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by club_score desc,completed_at asc limit 1))
        from public.matches m join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'highestScoringMatch',(select jsonb_build_object('value',max(club_score+opponent_score),'matchId',(
        select b.id from public.matches b join public.clubs cc on cc.id=b.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by club_score+opponent_score desc,completed_at asc limit 1))
        from public.matches m join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5')
    )),
    'players',(select jsonb_build_object(
      'mostGoalsInMatch',(select jsonb_build_object('value',max(s.goals),'playerId',(
        select p.id from public.player_match_stats x join public.players p on p.id=x.player_id
        join public.matches xm on xm.id=x.match_id join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.goals desc,xm.completed_at asc limit 1),'matchId',(
        select x.match_id from public.player_match_stats x join public.matches xm on xm.id=x.match_id
        join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.goals desc,xm.completed_at asc limit 1))
        from public.player_match_stats s join public.matches m on m.id=s.match_id
        join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'mostAssistsInMatch',(select jsonb_build_object('value',max(s.assists),'playerId',(
        select p.id from public.player_match_stats x join public.players p on p.id=x.player_id
        join public.matches xm on xm.id=x.match_id join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.assists desc,xm.completed_at asc limit 1),'matchId',(
        select x.match_id from public.player_match_stats x join public.matches xm on xm.id=x.match_id
        join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.assists desc,xm.completed_at asc limit 1))
        from public.player_match_stats s join public.matches m on m.id=s.match_id
        join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'mostSavesInMatch',(select jsonb_build_object('value',max(s.saves),'playerId',(
        select p.id from public.player_match_stats x join public.players p on p.id=x.player_id
        join public.matches xm on xm.id=x.match_id join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.saves desc nulls last,xm.completed_at asc limit 1),'matchId',(
        select x.match_id from public.player_match_stats x join public.matches xm on xm.id=x.match_id
        join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.saves desc nulls last,xm.completed_at asc limit 1))
        from public.player_match_stats s join public.matches m on m.id=s.match_id
        join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5'),
      'highestMatchRating',(select jsonb_build_object('value',max(s.rating),'playerId',(
        select p.id from public.player_match_stats x join public.players p on p.id=x.player_id
        join public.matches xm on xm.id=x.match_id join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.rating desc nulls last,xm.completed_at asc limit 1),'matchId',(
        select x.match_id from public.player_match_stats x join public.matches xm on xm.id=x.match_id
        join public.clubs cc on cc.id=xm.club_id
        where cc.external_club_id='55725' and cc.platform='common-gen5'
        order by x.rating desc nulls last,xm.completed_at asc limit 1))
        from public.player_match_stats s join public.matches m on m.id=s.match_id
        join public.clubs c on c.id=m.club_id
        where c.external_club_id='55725' and c.platform='common-gen5')
    )),
    'coverage','Club archive records only. Winning and unbeaten streak qualifiers require verified chronological coverage.'
  )
$$;

create or replace function public.public_awards(p_month text default null)
returns jsonb language sql stable security definer set search_path=''
as $$
  with month_matches as (
    select m.* from public.matches m join public.clubs c on c.id=m.club_id
    where c.external_club_id='55725' and c.platform='common-gen5'
      and (p_month is null or to_char(m.completed_at at time zone 'UTC','YYYY-MM')=p_month)
  )
  select jsonb_build_object(
    'motm',(select coalesce(jsonb_agg(jsonb_build_object(
      'playerId',r.id,'playerName',r.name,'awards',r.awards
    )),'[]'::jsonb) from (
      select p.id,p.username name,count(*) awards from public.players p
      join public.player_match_stats s on s.player_id=p.id join month_matches m on m.id=s.match_id
      where s.player_of_the_match=true group by p.id,p.username order by count(*) desc,p.username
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
    'coverage','These are deterministic archived-match award totals, not manually verified historical titles.'
  )
$$;

create or replace function public.public_get_match(p_match_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'match',(select jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),'opponentName',m.opponent_name,
      'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result,
      'competitionType',m.competition_type,'forfeitedByClub',m.forfeited_by_club,
      'forfeitedByOpponent',m.forfeited_by_opponent
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id),
    'players',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',p.id,'name',p.username,'matchPosition',m.raw->'playerPositions'->>p.id,
      'goals',s.goals,'assists',s.assists,'rating',s.rating,'shots',s.shots,
      'passAttempts',s.pass_attempts,'completedPasses',s.passes,
      'passAccuracy',s.pass_completion_percentage,'tackleAttempts',s.tackle_attempts,
      'tackles',s.tackles,'interceptions',s.interceptions,'saves',s.saves,
      'goalsConceded',s.goals_conceded,'cleanSheet',s.clean_sheet,
      'manOfTheMatch',s.player_of_the_match
    )),'[]'::jsonb) from public.player_match_stats s
      join public.players p on p.id=s.player_id
      join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id)
  )
$$;

create or replace function public.public_leaderboard(p_category text default 'goals')
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'category',p_category,
    'eligibility',jsonb_build_object(
      'minimumAppearances',case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end,
      'minimumPassAttempts',case when p_category='pass_accuracy' then 20 else null end
    ),
    'rows',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'name',r.username,'appearances',r.appearances,'goals',r.goals,
      'assists',r.assists,'averageRating',r.average_rating,'passes',r.passes,
      'passAttempts',r.pass_attempts,'passAccuracy',r.pass_accuracy,
      'tackles',r.tackles,'interceptions',r.interceptions,'saves',r.saves,
      'manOfTheMatch',r.man_of_the_match,'cleanSheets',r.clean_sheets
    )),'[]'::jsonb) from (
      select p.id,p.username,count(*) appearances,
        sum(s.goals) goals,sum(s.assists) assists,round(avg(s.rating),2) average_rating,
        sum(s.passes) passes,sum(s.pass_attempts) pass_attempts,
        case when sum(s.pass_attempts)>0 then round(sum(s.passes)*100.0/sum(s.pass_attempts),1) end pass_accuracy,
        sum(s.tackles) tackles,sum(s.interceptions) interceptions,sum(s.saves) saves,
        sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match,
        sum(case when s.clean_sheet then 1 else 0 end) clean_sheets
      from public.players p join public.player_match_stats s on s.player_id=p.id
      join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      group by p.id,p.username
      having count(*)>=case when p_category in ('average_rating','pass_accuracy') then 2 else 1 end
        and (p_category<>'pass_accuracy' or sum(s.pass_attempts)>=20)
      order by case p_category
        when 'assists' then sum(s.assists)
        when 'average_rating' then avg(s.rating)
        when 'passes' then sum(s.passes)
        when 'pass_accuracy' then sum(s.passes)*1.0/nullif(sum(s.pass_attempts),0)
        when 'tackles' then sum(s.tackles)
        when 'interceptions' then sum(s.interceptions)
        when 'saves' then sum(s.saves)
        when 'man_of_the_match' then sum(case when s.player_of_the_match then 1 else 0 end)
        when 'clean_sheets' then sum(case when s.clean_sheet then 1 else 0 end)
        else sum(s.goals)
      end desc,p.username
      limit 100
    ) r)
  )
$$;

revoke all on function public.public_get_match(text) from public,anon,authenticated;
revoke all on function public.public_get_player(text) from public,anon,authenticated;
revoke all on function public.public_leaderboard(text) from public,anon,authenticated;
revoke all on function public.public_player_comparison(text,text) from public,anon,authenticated;
revoke all on function public.public_club_chemistry(integer) from public,anon,authenticated;
revoke all on function public.public_head_to_head(text) from public,anon,authenticated;
revoke all on function public.public_club_records() from public,anon,authenticated;
revoke all on function public.public_awards(text) from public,anon,authenticated;
grant execute on function public.public_player_comparison(text,text) to anon,authenticated;
grant execute on function public.public_club_chemistry(integer) to anon,authenticated;
grant execute on function public.public_head_to_head(text) to anon,authenticated;
grant execute on function public.public_club_records() to anon,authenticated;
grant execute on function public.public_awards(text) to anon,authenticated;
grant execute on function public.public_get_match(text) to anon,authenticated;
grant execute on function public.public_get_player(text) to anon,authenticated;
grant execute on function public.public_leaderboard(text) to anon,authenticated;
