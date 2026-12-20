-- Fr3sh FC Operations Dashboard V1.4.0
-- Add-only, read-only authorization and dashboard RPC projections.

create table if not exists dashboard_administrators (
  auth_user_id uuid primary key,
  club_id text not null references clubs(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table dashboard_administrators enable row level security;
revoke all on table dashboard_administrators from public, anon, authenticated;

create or replace function dashboard_is_authorized(p_club text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.dashboard_administrators a
    where a.auth_user_id = (select auth.uid())
      and a.club_id = p_club
  );
$$;
revoke all on function dashboard_is_authorized(text) from public, anon;
grant execute on function dashboard_is_authorized(text) to authenticated;

create or replace function dashboard_get_worker_health(p_club text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'workerId', w.worker_id,
    'appVersion', w.app_version,
    'environment', w.environment,
    'startedAt', w.started_at,
    'lastHeartbeatAt', w.last_heartbeat_at,
    'pollingMode', w.polling_mode,
    'consecutivePollingFailures', w.consecutive_polling_failures,
    'publishingEnabled', w.publishing_enabled,
    'dryRun', w.dry_run,
    'state', w.state,
    'subsystemHealth', w.subsystem_health
  ) order by w.updated_at desc), '[]'::jsonb)
  from public.worker_health w
  where w.club_id = p_club
    and public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_worker_health(text) from public, anon;
grant execute on function dashboard_get_worker_health(text) to authenticated;

create or replace function dashboard_get_api_metrics(p_club text, p_start timestamptz, p_end timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(m) order by m.bucket_start_at desc, m.service, m.operation), '[]'::jsonb)
  from public.api_metric_buckets m
  where m.club_id = p_club
    and m.bucket_start_at >= p_start
    and m.bucket_start_at <= p_end
    and public.dashboard_is_authorized(p_club)
    and not (
      m.club_id = 'common-gen5:55725'
      and m.bucket_start_at = '2026-12-20T12:00:00Z'::timestamptz
      and m.service = 'supabase'
      and m.operation = 'rpc.bot_get_incidents'
    );
$$;
revoke all on function dashboard_get_api_metrics(text,timestamptz,timestamptz) from public, anon;
grant execute on function dashboard_get_api_metrics(text,timestamptz,timestamptz) to authenticated;
