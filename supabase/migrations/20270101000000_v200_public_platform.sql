-- Fr3sh FC V2.0 public analytics projections.
-- Public RPCs are allowlisted and always resolve the fixed Fr3sh FC club.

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
    'latestDataAt',(select public.bot_iso(max(m.completed_at)) from public.matches m
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5')
  )
$$;

create or replace function public.public_list_matches(
  p_limit integer default 25,p_offset integer default 0,p_search text default null,
  p_competition text default null,p_result text default null,p_from timestamptz default null,
  p_to timestamptz default null,p_sort text default 'date_desc'
) returns jsonb language plpgsql stable security definer set search_path=''
as $$
declare v_limit integer:=least(greatest(coalesce(p_limit,25),1),100);
        v_offset integer:=least(greatest(coalesce(p_offset,0),0),100000);
begin
  if p_competition is not null and p_competition not in ('league','playoff','friendly') then raise exception 'INVALID_COMPETITION'; end if;
  if p_result is not null and p_result not in ('win','draw','loss') then raise exception 'INVALID_RESULT'; end if;
  if p_sort not in ('date_desc','date_asc','score_desc') then raise exception 'INVALID_SORT'; end if;
  if p_from is not null and p_to is not null and p_from>=p_to then raise exception 'INVALID_DATE_RANGE'; end if;
  return jsonb_build_object(
    'matches',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),'opponentName',m.opponent_name,
      'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result,'competitionType',m.competition_type
    )),'[]'::jsonb) from (
      select m.* from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
        and (p_search is null or m.opponent_name ilike '%'||p_search||'%')
        and (p_competition is null or m.competition_type=p_competition)
        and (p_result is null or m.result=p_result)
        and (p_from is null or m.completed_at>=p_from)
        and (p_to is null or m.completed_at<=p_to)
      order by case when p_sort='date_desc' then m.completed_at end desc,
               case when p_sort='date_asc' then m.completed_at end asc,
               case when p_sort='score_desc' then m.club_score-m.opponent_score end desc,
               m.id
      limit v_limit offset v_offset
    ) m),
    'total',(select count(*)::integer from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'limit',v_limit,'offset',v_offset
  );
end $$;

create or replace function public.public_get_match(p_match_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'match',(select jsonb_build_object(
      'id',m.id,'completedAt',public.bot_iso(m.completed_at),'opponentName',m.opponent_name,
      'clubScore',m.club_score,'opponentScore',m.opponent_score,'result',m.result,'competitionType',m.competition_type
    ) from public.matches m join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id),
    'players',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',p.id,'name',p.username,'goals',s.goals,'assists',s.assists,'rating',s.rating,
      'shots',s.shots,'passAttempts',s.pass_attempts,'completedPasses',s.passes,
      'passAccuracy',s.pass_completion_percentage,'tackles',s.tackles,
      'interceptions',s.interceptions,'saves',s.saves,'cleanSheet',s.clean_sheet,
      'manOfTheMatch',s.player_of_the_match
    )),'[]'::jsonb) from public.player_match_stats s
      join public.players p on p.id=s.player_id
      join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and m.id=p_match_id)
  )
$$;

create or replace function public.public_list_players(p_limit integer default 100,p_offset integer default 0,p_search text default null)
returns jsonb language plpgsql stable security definer set search_path=''
as $$
declare v_limit integer:=least(greatest(coalesce(p_limit,100),1),250);
        v_offset integer:=least(greatest(coalesce(p_offset,0),0),100000);
begin
  return jsonb_build_object(
    'players',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',p.id,'name',p.username,'appearances',count(*),'goals',sum(s.goals),
      'assists',sum(s.assists),'averageRating',round(avg(s.rating),2),
      'manOfTheMatch',sum(case when s.player_of_the_match then 1 else 0 end)
    )),'[]'::jsonb)
    from public.players p
    join public.player_match_stats s on s.player_id=p.id
    join public.matches m on m.id=s.match_id
    join public.clubs c on c.id=m.club_id
    where c.external_club_id='55725' and c.platform='common-gen5'
      and (p_search is null or p.username ilike '%'||p_search||'%')
    group by p.id,p.username
    order by p.username
    limit v_limit offset v_offset),
    'total',(select count(distinct p.id) from public.players p
      join public.player_match_stats s on s.player_id=p.id
      join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'limit',v_limit,'offset',v_offset
  );
end $$;

create or replace function public.public_get_player(p_player_id text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'player',(select jsonb_build_object('id',p.id,'name',p.username,'position',p.position)
      from public.players p where p.id=p_player_id),
    'stats',(select jsonb_build_object(
      'appearances',count(*),'goals',sum(s.goals),'assists',sum(s.assists),
      'averageRating',round(avg(s.rating),2),
      'completedPasses',sum(s.passes),'tackles',sum(s.tackles),
      'interceptions',sum(s.interceptions),'saves',sum(s.saves),
      'cleanSheets',sum(case when s.clean_sheet then 1 else 0 end),
      'manOfTheMatch',sum(case when s.player_of_the_match then 1 else 0 end)
    ) from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p_player_id),
    'recent',(select coalesce(jsonb_agg(jsonb_build_object(
      'completedAt',public.bot_iso(r.completed_at),'goals',r.goals,'assists',r.assists,'rating',r.rating
    )),'[]'::jsonb) from (
      select s.goals,s.assists,s.rating,m.completed_at
      from public.player_match_stats s join public.matches m on m.id=s.match_id
      join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and s.player_id=p_player_id
      order by m.completed_at desc limit 30
    ) r),
    'coverage','Archived matches only; cumulative EA career totals are not implied.'
  )
$$;

create or replace function public.public_reports()
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'sessions',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',public.bot_iso(g.start_at),'endAt',public.bot_iso(g.end_at),
      'wins',g.wins,'draws',g.draws,'losses',g.losses,'goalsFor',g.goals_for,
      'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete
    )),'[]'::jsonb) from public.gaming_sessions g
      join public.clubs c on c.id=g.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'),
    'weekly',(select coalesce(jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',public.bot_iso(w.interval_start_at),
      'intervalEndAt',public.bot_iso(w.interval_end_at),'status',w.status,'reason',w.reason,
      'matchCount',w.match_count,'matchIds',w.match_ids
    )),'[]'::jsonb) from public.weekly_recap_runs w
      join public.clubs c on c.id=w.club_id
      where c.external_club_id='55725' and c.platform='common-gen5' and w.status='queued')
  )
$$;

create or replace function public.public_leaderboard(p_category text default 'goals')
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'category',p_category,
    'eligibility',jsonb_build_object('minimumAppearances',1,'minimumPassAttempts',null),
    'rows',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',r.id,'name',r.username,'appearances',r.appearances,'goals',r.goals,
      'assists',r.assists,'averageRating',r.average_rating,'passes',r.passes,
      'tackles',r.tackles,'interceptions',r.interceptions,'saves',r.saves,
      'manOfTheMatch',r.man_of_the_match,'cleanSheets',r.clean_sheets
    )),'[]'::jsonb) from (
      select p.id,p.username,count(*) appearances,
        sum(s.goals) goals,sum(s.assists) assists,round(avg(s.rating),2) average_rating,
        sum(s.passes) passes,sum(s.tackles) tackles,sum(s.interceptions) interceptions,
        sum(s.saves) saves,sum(case when s.player_of_the_match then 1 else 0 end) man_of_the_match,
        sum(case when s.clean_sheet then 1 else 0 end) clean_sheets
      from public.players p join public.player_match_stats s on s.player_id=p.id
      join public.matches m on m.id=s.match_id join public.clubs c on c.id=m.club_id
      where c.external_club_id='55725' and c.platform='common-gen5'
      group by p.id,p.username
      order by case p_category
        when 'assists' then sum(s.assists)
        when 'average_rating' then avg(s.rating)
        when 'passes' then sum(s.passes)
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

revoke all on function public.public_club_overview() from public,anon,authenticated;
revoke all on function public.public_list_matches(integer,integer,text,text,text,timestamptz,timestamptz,text) from public,anon,authenticated;
revoke all on function public.public_get_match(text) from public,anon,authenticated;
revoke all on function public.public_list_players(integer,integer,text) from public,anon,authenticated;
revoke all on function public.public_get_player(text) from public,anon,authenticated;
revoke all on function public.public_reports() from public,anon,authenticated;
revoke all on function public.public_leaderboard(text) from public,anon,authenticated;
grant execute on function public.public_club_overview() to anon,authenticated;
grant execute on function public.public_list_matches(integer,integer,text,text,text,timestamptz,timestamptz,text) to anon,authenticated;
grant execute on function public.public_get_match(text) to anon,authenticated;
grant execute on function public.public_list_players(integer,integer,text) to anon,authenticated;
grant execute on function public.public_get_player(text) to anon,authenticated;
grant execute on function public.public_reports() to anon,authenticated;
grant execute on function public.public_leaderboard(text) to anon,authenticated;
