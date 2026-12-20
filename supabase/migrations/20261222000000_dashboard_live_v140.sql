-- Fr3sh FC Operations Dashboard V1.4.0 live, read-only projections.
-- This migration is additive. Apply manually after approval.

create table if not exists dashboard_administrators (
  auth_user_id uuid primary key,
  club_id text not null references clubs(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table dashboard_administrators enable row level security;
revoke all on table dashboard_administrators from public, anon, authenticated;

create or replace function dashboard_is_authorized(p_club text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.dashboard_administrators a
    where a.auth_user_id = (select auth.uid()) and a.club_id = p_club
  );
$$;
revoke all on function dashboard_is_authorized(text) from public, anon;
grant execute on function dashboard_is_authorized(text) to authenticated;

create or replace function dashboard_get_overview(p_club text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'club', (select jsonb_build_object('id', c.id, 'name', c.name, 'platform', c.platform) from public.clubs c where c.id=p_club),
    'worker', (select jsonb_strip_nulls(jsonb_build_object(
      'workerId',w.worker_id,'appVersion',w.app_version,'environment',w.environment,
      'startedAt',w.started_at,'lastHeartbeatAt',w.last_heartbeat_at,'state',w.state,
      'pollingMode',w.polling_mode,'publishingEnabled',w.publishing_enabled,'dryRun',w.dry_run,
      'consecutivePollingFailures',w.consecutive_polling_failures,'backoffUntil',w.backoff_until,
      'lastSuccessfulEaPollAt',w.last_successful_ea_poll_at,'lastSuccessfulQueueCycleAt',w.last_successful_queue_cycle_at,
      'lastSuccessfulReconciliationAt',w.last_successful_reconciliation_at,'lastSuccessfulMatchIngestionAt',w.last_successful_match_ingestion_at,
      'lastSuccessfulPublicationAt',w.last_successful_x_publication_at,'subsystemHealth',w.subsystem_health
    )) from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1),
    'division', (select jsonb_strip_nulls(jsonb_build_object(
      'division',cs.raw->>'division','source',cs.raw->>'divisionSource','observedAt',cs.snapshot_at
    )) from public.club_snapshots cs where cs.club_id=p_club order by cs.snapshot_at desc limit 1),
    'publishedTotal',(select count(*) from public.published_tweets t where t.club_id=p_club),
    'publishedToday',(select count(*) from public.published_tweets t where t.club_id=p_club and t.published_at>=date_trunc('day',now())),
    'pendingQueue',(select count(*) from public.tweet_queue q where q.club_id=p_club and q.status in ('pending','processing','retrying','requires_review')),
    'activeIncidents',(select count(*) from public.operational_incidents i where i.club_id=p_club and i.status='active'),
    'archivedMatches',(select count(*) from public.matches m where m.club_id=p_club),
    'lastEaPoll',(select w.last_successful_ea_poll_at from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1),
    'publicationActivity',(select coalesce(jsonb_agg(row_to_json(d) order by d.bucket_day), '[]'::jsonb) from (
      select date_trunc('day',published_at) bucket_day,count(*) posts
      from public.published_tweets where club_id=p_club and published_at>=now()-interval '30 days'
      group by 1
    ) d),
    'recentIncidents',(select coalesce(jsonb_agg(row_to_json(i) order by i.latest_occurrence_at desc),'[]'::jsonb) from (
      select id,title,severity,service,first_occurrence_at,latest_occurrence_at,status,occurrence_count
      from public.operational_incidents where club_id=p_club and status='active' order by latest_occurrence_at desc limit 10
    ) i)
  )
  where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_overview(text) from public, anon;
grant execute on function dashboard_get_overview(text) to authenticated;

create or replace function dashboard_get_health(p_club text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'workerId',w.worker_id,'appVersion',w.app_version,'environment',w.environment,
    'startedAt',w.started_at,'lastHeartbeatAt',w.last_heartbeat_at,'updatedAt',w.updated_at,
    'lastPollingAttemptAt',w.last_polling_attempt_at,'lastSuccessfulEaPollAt',w.last_successful_ea_poll_at,
    'lastSuccessfulQueueCycleAt',w.last_successful_queue_cycle_at,'lastSuccessfulReconciliationAt',w.last_successful_reconciliation_at,
    'lastWeeklyEvaluationAt',w.last_weekly_evaluation_at,'lastSuccessfulMatchIngestionAt',w.last_successful_match_ingestion_at,
    'lastSuccessfulXPublicationAt',w.last_successful_x_publication_at,'pollingMode',w.polling_mode,
    'consecutivePollingFailures',w.consecutive_polling_failures,'backoffUntil',w.backoff_until,
    'publishingEnabled',w.publishing_enabled,'dryRun',w.dry_run,'state',w.state,
    'shutdownAt',w.shutdown_at,'shutdownReason',w.shutdown_reason,'subsystemHealth',w.subsystem_health
  )) order by w.updated_at desc),'[]'::jsonb)
  from public.worker_health w
  where w.club_id=p_club and public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_health(text) from public, anon;
grant execute on function dashboard_get_health(text) to authenticated;

create or replace function dashboard_get_metrics(p_club text,p_start timestamptz,p_end timestamptz,p_include_anomaly boolean default false)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(m) order by m.bucket_start_at,m.service,m.operation),'[]'::jsonb)
  from public.api_metric_buckets m
  where m.club_id=p_club and m.bucket_start_at>=p_start and m.bucket_start_at<=p_end
    and public.dashboard_is_authorized(p_club)
    and (p_include_anomaly or not (
      m.club_id='common-gen5:55725' and m.bucket_start_at='2026-12-20T12:00:00Z'::timestamptz
      and m.service='supabase' and m.operation='rpc.bot_get_incidents'));
$$;
revoke all on function dashboard_get_metrics(text,timestamptz,timestamptz,boolean) from public, anon;
grant execute on function dashboard_get_metrics(text,timestamptz,timestamptz,boolean) to authenticated;

create or replace function dashboard_get_publishing(p_club text,p_status text default null,p_limit integer default 50,p_offset integer default 0)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'items',(select coalesce(jsonb_agg(row_to_json(q) order by q.created_at desc),'[]'::jsonb) from (
      select x.id,x.event_id,x.text,x.priority,x.status,x.attempts,x.next_attempt_at,x.created_at,
        x.expires_at,x.updated_at,x.last_error,x.x_tweet_id,x.graphic_decision,pt.published_at
      from public.tweet_queue x left join public.published_tweets pt on pt.queue_id=x.id
      where x.club_id=p_club and (p_status is null or x.status=p_status)
      order by x.created_at desc limit p_limit offset p_offset
    ) q),
    'total',(select count(*) from public.tweet_queue q where q.club_id=p_club and (p_status is null or q.status=p_status))
  )
  where public.dashboard_is_authorized(p_club)
    and p_limit between 1 and 100 and p_offset>=0;
$$;
revoke all on function dashboard_get_publishing(text,text,integer,integer) from public, anon;
grant execute on function dashboard_get_publishing(text,text,integer,integer) to authenticated;

create or replace function dashboard_get_incidents(p_club text,p_status text default null)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'id',i.id,'fingerprint',i.fingerprint,'category',i.category,'severity',i.severity,'status',i.status,
    'title',i.title,'description',i.description,'service',i.service,'firstOccurrenceAt',i.first_occurrence_at,
    'latestOccurrenceAt',i.latest_occurrence_at,'resolutionAt',i.resolution_at,'occurrenceCount',i.occurrence_count,
    'notificationState',i.notification_state
  )) order by i.latest_occurrence_at desc),'[]'::jsonb)
  from public.operational_incidents i
  where i.club_id=p_club and public.dashboard_is_authorized(p_club)
    and (p_status is null or i.status=p_status);
$$;
revoke all on function dashboard_get_incidents(text,text) from public, anon;
grant execute on function dashboard_get_incidents(text,text) to authenticated;

create or replace function dashboard_get_notifications(p_club text,p_limit integer default 50,p_offset integer default 0)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'items',(select coalesce(jsonb_agg(row_to_json(n) order by n.created_at desc),'[]'::jsonb)
      from (select id,incident_id,notification_type,status,subject,attempt_count,next_attempt_at,
        accepted_at,last_error,created_at,updated_at
        from public.notification_outbox where club_id=p_club
        order by created_at desc limit p_limit offset p_offset) n),
    'total',(select count(*) from public.notification_outbox o where o.club_id=p_club)
  )
  where public.dashboard_is_authorized(p_club) and p_limit between 1 and 100 and p_offset>=0;
$$;
revoke all on function dashboard_get_notifications(text,integer,integer) from public, anon;
grant execute on function dashboard_get_notifications(text,integer,integer) to authenticated;

create or replace function dashboard_get_integrity(p_club text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'archivedMatches',(select count(*) from public.matches m where m.club_id=p_club),
    'baselineMatches',(select count(*) from public.matches m where m.club_id=p_club and m.processing_status='baseline'),
    'processedMatches',(select count(*) from public.matches m where m.club_id=p_club and m.processing_status='processed'),
    'pendingMatches',(select count(*) from public.matches m where m.club_id=p_club and m.processing_status='pending'),
    'sync',(select state from public.sync_reconciliation r where r.club_id=p_club),
    'lastClubRefresh',(select max(s.snapshot_at) from public.club_snapshots s where s.club_id=p_club),
    'lastMemberRefresh',(select max(p.observed_at) from public.ea_member_polls p where p.club_id=p_club),
    'gamingSessions',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'startAt',start_at,'endAt',end_at,'coverageIncomplete',coverage_incomplete,
      'wins',wins,'draws',draws,'losses',losses,'goalsFor',goals_for,'goalsAgainst',goals_against
    ) order by start_at desc),'[]'::jsonb) from public.gaming_sessions g where g.club_id=p_club)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_integrity(text) from public, anon;
grant execute on function dashboard_get_integrity(text) to authenticated;

create or replace function dashboard_get_reports(p_club text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'sessions',coalesce((select jsonb_agg(jsonb_build_object(
      'id',g.id,'startAt',g.start_at,'endAt',g.end_at,'wins',g.wins,'draws',g.draws,'losses',g.losses,
      'goalsFor',g.goals_for,'goalsAgainst',g.goals_against,'coverageIncomplete',g.coverage_incomplete,
      'recapQueued',g.recap_queued
    ) order by g.start_at desc) from public.gaming_sessions g where g.club_id=p_club),'[]'::jsonb),
    'weekly',coalesce((select jsonb_agg(jsonb_build_object(
      'weekKey',w.week_key,'intervalStartAt',w.interval_start_at,'intervalEndAt',w.interval_end_at,
      'scheduledAt',w.scheduled_at,'status',w.status,'reason',w.reason,'matchCount',w.match_count,
      'matchIds',w.match_ids,'lastCheckedAt',w.last_checked_at
    ) order by w.week_key desc) from public.weekly_recap_runs w where w.club_id=p_club),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_reports(text) from public, anon;
grant execute on function dashboard_get_reports(text) to authenticated;

create or replace function dashboard_get_settings(p_club text)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'club',(select jsonb_build_object('id',c.id,'name',c.name,'platform',c.platform) from public.clubs c where c.id=p_club),
    'worker',(select jsonb_strip_nulls(jsonb_build_object(
      'workerId',w.worker_id,'appVersion',w.app_version,'environment',w.environment,
      'pollingMode',w.polling_mode,'publishingEnabled',w.publishing_enabled,'dryRun',w.dry_run
    )) from public.worker_health w where w.club_id=p_club order by w.updated_at desc limit 1)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_settings(text) from public, anon;
grant execute on function dashboard_get_settings(text) to authenticated;
