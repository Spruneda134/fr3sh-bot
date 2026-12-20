-- Fr3sh FC Operations Dashboard V1.4.1
-- Additive, club-scoped runtime configuration and append-only audit history.

create table if not exists runtime_configuration_overrides (
  club_id text not null references clubs(id) on delete cascade,
  setting_key text not null,
  value jsonb not null,
  updated_revision bigint not null,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (club_id, setting_key)
);

create table if not exists runtime_configuration_revisions (
  club_id text primary key references clubs(id) on delete cascade,
  revision bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists runtime_configuration_applications (
  club_id text not null references clubs(id) on delete cascade,
  revision bigint not null,
  worker_id text not null,
  status text not null check (status in ('applied','rejected','restart_required','worker_unavailable')),
  detail text,
  applied_at timestamptz not null default now(),
  primary key (club_id, revision, worker_id)
);

create table if not exists runtime_configuration_audit (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  revision bigint not null,
  auth_user_id uuid,
  setting_key text not null,
  previous_value jsonb,
  new_value jsonb,
  created_at timestamptz not null default now()
);
create index if not exists runtime_configuration_audit_club_time
  on runtime_configuration_audit(club_id, created_at desc);

alter table runtime_configuration_overrides enable row level security;
alter table runtime_configuration_revisions enable row level security;
alter table runtime_configuration_applications enable row level security;
alter table runtime_configuration_audit enable row level security;

revoke all on runtime_configuration_overrides from public, anon, authenticated;
revoke all on runtime_configuration_revisions from public, anon, authenticated;
revoke all on runtime_configuration_applications from public, anon, authenticated;
revoke all on runtime_configuration_audit from public, anon, authenticated, service_role;

create or replace function bot_get_runtime_configuration(p jsonb)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'revision',coalesce((select r.revision from public.runtime_configuration_revisions r where r.club_id=p->>'club_id'),0),
    'overrides',coalesce((select jsonb_object_agg(o.setting_key,o.value) from public.runtime_configuration_overrides o where o.club_id=p->>'club_id'),'{}'::jsonb)
  );
$$;
revoke all on function bot_get_runtime_configuration(jsonb) from public, anon, authenticated;
grant execute on function bot_get_runtime_configuration(jsonb) to service_role;

create or replace function bot_ack_runtime_configuration(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
begin
  insert into public.runtime_configuration_applications(club_id,revision,worker_id,status,detail)
  values(p->>'club_id',(p->>'revision')::bigint,p->>'worker_id',p->>'status',left(coalesce(p->>'detail',''),500))
  on conflict(club_id,revision,worker_id) do update set status=excluded.status,detail=excluded.detail,applied_at=now();
  return '{"acknowledged":true}'::jsonb;
end $$;
revoke all on function bot_ack_runtime_configuration(jsonb) from public, anon, authenticated;
grant execute on function bot_ack_runtime_configuration(jsonb) to service_role;

create index if not exists notification_outbox_incident_type
  on notification_outbox(club_id,incident_id,notification_type);

create or replace function bot_get_incident(p jsonb)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'id',i.id,'fingerprint',i.fingerprint,'category',i.category,'severity',i.severity,'status',i.status,
    'title',i.title,'description',i.description,'service',i.service,
    'firstOccurrenceAt',public.bot_iso(i.first_occurrence_at),'latestOccurrenceAt',public.bot_iso(i.latest_occurrence_at),
    'resolutionAt',public.bot_iso(i.resolution_at),'occurrenceCount',i.occurrence_count,
    'notificationState',i.notification_state,'diagnostics',i.diagnostics)
  from public.operational_incidents i
  where i.club_id=p->>'club_id'
    and ((p ? 'id' and i.id=(p->>'id')::uuid)
      or (p ? 'fingerprint' and i.fingerprint=p->>'fingerprint' and i.status='active'))
  limit 1
$$;
revoke all on function bot_get_incident(jsonb) from public,anon,authenticated;
grant execute on function bot_get_incident(jsonb) to service_role;

create or replace function bot_enqueue_notification(p jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare v jsonb:=p->'notification'; result uuid; v_incident uuid:=nullif(v->>'incidentId','')::uuid;
begin
  if v_incident is not null and v->>'notificationType' in ('incident','recovery') then
    perform pg_advisory_xact_lock(hashtext('incident-notification:'||(p->>'club_id')||':'||v_incident::text));
    if exists(select 1 from public.notification_outbox
      where club_id=p->>'club_id' and incident_id=v_incident and notification_type=v->>'notificationType') then
      return jsonb_build_object('id',null,'queued',false);
    end if;
  end if;
  insert into public.notification_outbox (
    id,club_id,incident_id,notification_type,status,subject,html_body,text_body,from_email,to_emails,next_attempt_at,
    cooldown_key,idempotency_key
  ) values (
    (v->>'id')::uuid,p->>'club_id',v_incident,v->>'notificationType',
    coalesce(v->>'status','pending'),v->>'subject',v->>'htmlBody',v->>'textBody',v->>'fromEmail',coalesce(v->'toEmails','[]'::jsonb),
    coalesce((v->>'nextAttemptAt')::timestamptz,now()),v->>'cooldownKey',v->>'idempotencyKey'
  ) on conflict (club_id,idempotency_key) do nothing returning id into result;
  return jsonb_build_object('id',result,'queued',result is not null);
end $$;

create or replace function bot_resolve_incident_with_recovery(p jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_id uuid;
begin
  select id into v_id from public.operational_incidents
    where club_id=p->>'club_id' and fingerprint=p->>'fingerprint' and status='active'
      and id=(p->>'incident_id')::uuid for update;
  if v_id is null then return '{"resolved":0}'::jsonb; end if;
  if p->'notification' is not null and p->'notification' <> 'null'::jsonb and exists(
    select 1 from public.notification_outbox where club_id=p->>'club_id' and incident_id=v_id
      and notification_type='incident' and status not in ('failed','requires_review')
  ) then
    if (p->'notification'->>'incidentId')::uuid <> v_id or p->'notification'->>'notificationType' <> 'recovery' then
      raise exception 'INVALID_RECOVERY_NOTIFICATION';
    end if;
    perform public.bot_enqueue_notification(jsonb_build_object('club_id',p->>'club_id','notification',p->'notification'));
  end if;
  update public.operational_incidents set status='resolved',resolution_at=coalesce((p->>'at')::timestamptz,now()),updated_at=now()
    where id=v_id and club_id=p->>'club_id';
  return '{"resolved":1}'::jsonb;
end $$;
revoke all on function bot_resolve_incident_with_recovery(jsonb) from public, anon, authenticated;
grant execute on function bot_resolve_incident_with_recovery(jsonb) to service_role;

create or replace function dashboard_get_controls(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'revision',coalesce((select r.revision from public.runtime_configuration_revisions r where r.club_id=p_club),0),
    'overrides',coalesce((select jsonb_object_agg(o.setting_key,o.value) from public.runtime_configuration_overrides o where o.club_id=p_club),'{}'::jsonb),
    'applications',coalesce((select jsonb_agg(jsonb_build_object(
      'revision',a.revision,'workerId',a.worker_id,'status',a.status,'detail',a.detail,'appliedAt',a.applied_at
    ) order by a.applied_at desc) from (select * from public.runtime_configuration_applications
      where club_id=p_club order by applied_at desc limit 100) a),'[]'::jsonb),
    'audit',coalesce((select jsonb_agg(jsonb_build_object(
      'id',a.id,'revision',a.revision,'authUserId',a.auth_user_id,'settingKey',a.setting_key,
      'previousValue',a.previous_value,'newValue',a.new_value,'createdAt',a.created_at
    ) order by a.created_at desc) from (select * from public.runtime_configuration_audit
      where club_id=p_club order by created_at desc,id desc limit 100) a),'[]'::jsonb)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_controls(text) from public, anon;
grant execute on function dashboard_get_controls(text) to authenticated;

create or replace function dashboard_update_runtime_config(p_club text,p_expected_revision bigint,p_changes jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_revision bigint; k text; v jsonb;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if v_user is null then raise exception 'UNAUTHENTICATED'; end if;
  if jsonb_typeof(p_changes) is distinct from 'object' or p_changes='{}'::jsonb then raise exception 'INVALID_CHANGES'; end if;
  insert into public.runtime_configuration_revisions(club_id,revision) values(p_club,0)
  on conflict(club_id) do nothing;
  select revision into v_revision from public.runtime_configuration_revisions where club_id=p_club for update;
  if v_revision is distinct from p_expected_revision then raise exception 'REVISION_CONFLICT'; end if;

  for k,v in select * from jsonb_each(p_changes) loop
    if k not in (
      'BOT_ENABLED','DRY_RUN','AI_GENERATION_ENABLED','POST_FRIENDLY_MATCHES',
      'POST_SESSION_RECAPS','POST_SESSION_STANDOUTS','POST_WEEKLY_RECAPS','POST_WEEKLY_STANDOUTS',
      'PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED','MILESTONE_WATCH_ENABLED','ACHIEVEMENTS_ENABLED',
      'GRAPHICS_ENABLED','MATCH_RESULT_GRAPHICS_ENABLED','PROMOTION_GRAPHICS_ENABLED',
      'RELEGATION_GRAPHICS_ENABLED','SESSION_RECAP_GRAPHICS_ENABLED','WEEKLY_RECAP_GRAPHICS_ENABLED',
      'GRAPHICS_FALLBACK_TO_TEXT','MAX_TWEETS_PER_DAY','MATCH_RESULT_DAILY_RESERVE',
      'MIN_SECONDS_BETWEEN_TWEETS','QUEUE_CHECK_INTERVAL_SECONDS','MAX_PUBLISH_RETRIES','MAX_TWEET_AGE_MINUTES',
      'INACTIVE_POLL_INTERVAL_MINUTES','PEAK_POLL_INTERVAL_MINUTES','ACTIVE_POLL_INTERVAL_MINUTES',
      'ACTIVE_SESSION_TIMEOUT_MINUTES','MIN_MATCHES_FOR_SESSION_RECAP','MIN_MATCHES_FOR_WEEKLY_RECAP',
      'WEEKLY_MIN_RATED_APPEARANCES','WEEKLY_RECAP_POST_TIME','NOTIFICATIONS_ENABLED',
      'NOTIFICATION_MIN_SEVERITY','NOTIFICATION_COOLDOWN_MINUTES','NOTIFICATION_MAX_EMAILS_PER_DAY',
      'NOTIFICATION_RETRY_MAX_ATTEMPTS','OBSERVABILITY_ENABLED','HEALTHCHECKS_ENABLED',
      'HEALTHCHECKS_INTERVAL_SECONDS','INCIDENT_EA_FAILURE_THRESHOLD','INCIDENT_GRAPHICS_FAILURE_THRESHOLD',
      'INCIDENT_RATE_LIMIT_THRESHOLD','INCIDENT_QUEUE_BACKLOG_THRESHOLD','INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES',
      'INCIDENT_WEEKLY_REPORT_DELAY_MINUTES'
    ) then raise exception 'UNSUPPORTED_SETTING'; end if;
    if k in (
      'BOT_ENABLED','DRY_RUN','AI_GENERATION_ENABLED','POST_FRIENDLY_MATCHES','POST_SESSION_RECAPS',
      'POST_SESSION_STANDOUTS','POST_WEEKLY_RECAPS','POST_WEEKLY_STANDOUTS',
      'PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED','MILESTONE_WATCH_ENABLED','ACHIEVEMENTS_ENABLED',
      'GRAPHICS_ENABLED','MATCH_RESULT_GRAPHICS_ENABLED','PROMOTION_GRAPHICS_ENABLED','RELEGATION_GRAPHICS_ENABLED',
      'SESSION_RECAP_GRAPHICS_ENABLED','WEEKLY_RECAP_GRAPHICS_ENABLED','GRAPHICS_FALLBACK_TO_TEXT',
      'NOTIFICATIONS_ENABLED','OBSERVABILITY_ENABLED','HEALTHCHECKS_ENABLED'
    ) then
      if jsonb_typeof(v) is distinct from 'boolean' then raise exception 'INVALID_SETTING_VALUE'; end if;
    elsif k='WEEKLY_RECAP_POST_TIME' then
      if jsonb_typeof(v) is distinct from 'string' or (v#>>'{}') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
        then raise exception 'INVALID_SETTING_VALUE'; end if;
    elsif k='NOTIFICATION_MIN_SEVERITY' then
      if jsonb_typeof(v) is distinct from 'string' or v#>>'{}' not in ('informational','warning','high','critical')
        then raise exception 'INVALID_SETTING_VALUE'; end if;
    else
      if jsonb_typeof(v) is distinct from 'number' then raise exception 'INVALID_SETTING_VALUE'; end if;
      if (v#>>'{}')::numeric < 0 or (v#>>'{}')::numeric > 1000000
        or (k not in ('MATCH_RESULT_DAILY_RESERVE','MIN_SECONDS_BETWEEN_TWEETS','MAX_PUBLISH_RETRIES',
          'NOTIFICATION_COOLDOWN_MINUTES','NOTIFICATION_RETRY_MAX_ATTEMPTS') and (v#>>'{}')::numeric = 0)
        or (k in ('INACTIVE_POLL_INTERVAL_MINUTES','PEAK_POLL_INTERVAL_MINUTES','ACTIVE_POLL_INTERVAL_MINUTES',
          'QUEUE_CHECK_INTERVAL_SECONDS') and (v#>>'{}')::numeric < 1)
        or (k in ('MAX_TWEETS_PER_DAY','MATCH_RESULT_DAILY_RESERVE','MAX_PUBLISH_RETRIES','MIN_MATCHES_FOR_SESSION_RECAP',
          'MIN_MATCHES_FOR_WEEKLY_RECAP','WEEKLY_MIN_RATED_APPEARANCES','NOTIFICATION_COOLDOWN_MINUTES',
          'NOTIFICATION_MAX_EMAILS_PER_DAY','NOTIFICATION_RETRY_MAX_ATTEMPTS','HEALTHCHECKS_INTERVAL_SECONDS',
          'INCIDENT_EA_FAILURE_THRESHOLD','INCIDENT_GRAPHICS_FAILURE_THRESHOLD','INCIDENT_RATE_LIMIT_THRESHOLD',
          'INCIDENT_QUEUE_BACKLOG_THRESHOLD','INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES','INCIDENT_WEEKLY_REPORT_DELAY_MINUTES')
          and trunc((v#>>'{}')::numeric) <> (v#>>'{}')::numeric)
        then raise exception 'INVALID_SETTING_VALUE'; end if;
    end if;
  end loop;

  v_revision:=v_revision+1;
  update public.runtime_configuration_revisions set revision=v_revision,updated_at=now() where club_id=p_club;

  for k,v in select * from jsonb_each(p_changes) loop
    insert into public.runtime_configuration_audit(club_id,revision,auth_user_id,setting_key,previous_value,new_value)
    select p_club,v_revision,v_user,k,o.value,v
    from (select 1) seed
    left join public.runtime_configuration_overrides o on o.club_id=p_club and o.setting_key=k;
    insert into public.runtime_configuration_overrides(club_id,setting_key,value,updated_revision,updated_by)
    values(p_club,k,v,v_revision,v_user)
    on conflict(club_id,setting_key) do update set value=excluded.value,updated_revision=excluded.updated_revision,
      updated_by=excluded.updated_by,updated_at=now();
  end loop;
  return jsonb_build_object('revision',v_revision,'saved',true);
end $$;
revoke all on function dashboard_update_runtime_config(text,bigint,jsonb) from public, anon;
grant execute on function dashboard_update_runtime_config(text,bigint,jsonb) to authenticated;

create or replace function dashboard_reset_runtime_setting(p_club text,p_expected_revision bigint,p_setting text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_revision bigint; v_old jsonb;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  insert into public.runtime_configuration_revisions(club_id,revision) values(p_club,0)
  on conflict(club_id) do nothing;
  select revision into v_revision from public.runtime_configuration_revisions where club_id=p_club for update;
  if v_revision is distinct from p_expected_revision then raise exception 'REVISION_CONFLICT'; end if;
  select value into v_old from public.runtime_configuration_overrides where club_id=p_club and setting_key=p_setting;
  if not found then raise exception 'SETTING_NOT_SET'; end if;
  v_revision:=v_revision+1;
  update public.runtime_configuration_revisions set revision=v_revision,updated_at=now() where club_id=p_club;
  delete from public.runtime_configuration_overrides where club_id=p_club and setting_key=p_setting;
  insert into public.runtime_configuration_audit(club_id,revision,auth_user_id,setting_key,previous_value,new_value)
  values(p_club,v_revision,v_user,p_setting,v_old,null);
  return jsonb_build_object('revision',v_revision,'reset',true);
end $$;
revoke all on function dashboard_reset_runtime_setting(text,bigint,text) from public, anon;
grant execute on function dashboard_reset_runtime_setting(text,bigint,text) to authenticated;
