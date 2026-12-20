-- V1.3.0 observability, incidents and operational notification outbox.

create table if not exists worker_health (
  club_id text not null references clubs(id) on delete cascade,
  worker_id text not null,
  app_version text not null,
  environment text not null,
  started_at timestamptz not null,
  last_heartbeat_at timestamptz not null,
  last_polling_attempt_at timestamptz,
  last_successful_ea_poll_at timestamptz,
  last_successful_queue_cycle_at timestamptz,
  last_successful_reconciliation_at timestamptz,
  last_weekly_evaluation_at timestamptz,
  last_successful_match_ingestion_at timestamptz,
  last_successful_x_publication_at timestamptz,
  polling_mode text check (polling_mode in ('INACTIVE','PEAK','ACTIVE')),
  consecutive_polling_failures integer not null default 0,
  backoff_until timestamptz,
  publishing_enabled boolean not null default false,
  dry_run boolean not null default true,
  state text not null check (state in ('healthy','degraded','unhealthy','starting','stopped','stale','disabled','unknown')),
  shutdown_at timestamptz,
  shutdown_reason text,
  subsystem_health jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (club_id, worker_id)
);

create table if not exists api_metric_buckets (
  club_id text not null references clubs(id) on delete cascade,
  bucket_start_at timestamptz not null,
  service text not null,
  operation text not null,
  requests integer not null default 0,
  successful integer not null default 0,
  failed integer not null default 0,
  rate_limited integer not null default 0,
  timeouts integer not null default 0,
  latency_count integer not null default 0,
  latency_total_ms bigint not null default 0,
  status_2xx integer not null default 0,
  status_4xx integer not null default 0,
  status_5xx integer not null default 0,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  prompt_tokens bigint,
  completion_tokens bigint,
  media_upload_count integer,
  media_upload_succeeded integer,
  media_upload_failed integer,
  updated_at timestamptz not null default now(),
  primary key (club_id, bucket_start_at, service, operation)
);

create table if not exists operational_incidents (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  fingerprint text not null,
  category text not null,
  severity text not null check (severity in ('informational','warning','high','critical')),
  status text not null default 'active' check (status in ('active','resolved')),
  title text not null,
  description text not null,
  service text not null,
  first_occurrence_at timestamptz not null,
  latest_occurrence_at timestamptz not null,
  resolution_at timestamptz,
  occurrence_count integer not null default 1,
  notification_state text not null default 'none' check (notification_state in ('none','pending','sent','suppressed')),
  diagnostics jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists operational_incidents_active_fingerprint
  on operational_incidents (club_id, fingerprint) where status = 'active';
create index if not exists operational_incidents_status_time
  on operational_incidents (club_id, status, latest_occurrence_at desc);

create table if not exists notification_outbox (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  incident_id uuid references operational_incidents(id) on delete set null,
  notification_type text not null check (notification_type in ('incident','recovery','test')),
  status text not null check (status in ('pending','processing','retrying','accepted','failed','requires_review')),
  subject text not null,
  html_body text not null,
  text_body text not null,
  from_email text not null,
  to_emails jsonb not null check (jsonb_typeof(to_emails) = 'array'),
  attempt_count integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  claimed_by text,
  accepted_at timestamptz,
  provider_message_id text,
  last_error text,
  cooldown_key text not null,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists notification_outbox_idempotency on notification_outbox (club_id, idempotency_key);
create index if not exists notification_outbox_claim on notification_outbox (club_id, status, next_attempt_at);

alter table worker_health enable row level security;
alter table api_metric_buckets enable row level security;
alter table operational_incidents enable row level security;
alter table notification_outbox enable row level security;

create or replace function bot_save_worker_health(p jsonb) returns jsonb
language plpgsql as $$
declare v jsonb := p->'health';
begin
  insert into worker_health (
    club_id, worker_id, app_version, environment, started_at, last_heartbeat_at,
    last_polling_attempt_at, last_successful_ea_poll_at, last_successful_queue_cycle_at,
    last_successful_reconciliation_at, last_weekly_evaluation_at, last_successful_match_ingestion_at,
    last_successful_x_publication_at, polling_mode, consecutive_polling_failures, backoff_until,
    publishing_enabled, dry_run, state, shutdown_at, shutdown_reason, subsystem_health, updated_at
  ) values (
    p->>'club_id', v->>'workerId', v->>'appVersion', v->>'environment',
    (v->>'startedAt')::timestamptz, (v->>'lastHeartbeatAt')::timestamptz,
    nullif(v->>'lastPollingAttemptAt','')::timestamptz, nullif(v->>'lastSuccessfulEaPollAt','')::timestamptz,
    nullif(v->>'lastSuccessfulQueueCycleAt','')::timestamptz, nullif(v->>'lastSuccessfulReconciliationAt','')::timestamptz,
    nullif(v->>'lastWeeklyEvaluationAt','')::timestamptz, nullif(v->>'lastSuccessfulMatchIngestionAt','')::timestamptz,
    nullif(v->>'lastSuccessfulXPublicationAt','')::timestamptz, nullif(v->>'pollingMode',''),
    greatest(coalesce((v->>'consecutivePollingFailures')::integer,0),0), nullif(v->>'backoffUntil','')::timestamptz,
    coalesce((v->>'publishingEnabled')::boolean,false), coalesce((v->>'dryRun')::boolean,true),
    coalesce(v->>'state','unknown'), nullif(v->>'shutdownAt','')::timestamptz,
    nullif(v->>'shutdownReason',''), coalesce(v->'subsystemHealth','{}'::jsonb), now()
  )
  on conflict (club_id, worker_id) do update set
    app_version=excluded.app_version, environment=excluded.environment, started_at=excluded.started_at,
    last_heartbeat_at=excluded.last_heartbeat_at, last_polling_attempt_at=excluded.last_polling_attempt_at,
    last_successful_ea_poll_at=excluded.last_successful_ea_poll_at, last_successful_queue_cycle_at=excluded.last_successful_queue_cycle_at,
    last_successful_reconciliation_at=excluded.last_successful_reconciliation_at, last_weekly_evaluation_at=excluded.last_weekly_evaluation_at,
    last_successful_match_ingestion_at=excluded.last_successful_match_ingestion_at, last_successful_x_publication_at=excluded.last_successful_x_publication_at,
    polling_mode=excluded.polling_mode, consecutive_polling_failures=excluded.consecutive_polling_failures,
    backoff_until=excluded.backoff_until, publishing_enabled=excluded.publishing_enabled, dry_run=excluded.dry_run,
    state=excluded.state, shutdown_at=excluded.shutdown_at, shutdown_reason=excluded.shutdown_reason,
    subsystem_health=excluded.subsystem_health, updated_at=now();
  return jsonb_build_object('saved',true);
end $$;

create or replace function bot_get_worker_health(p jsonb) returns jsonb
language sql stable as $$ select coalesce(jsonb_agg(jsonb_build_object(
  'workerId',worker_id,'appVersion',app_version,'environment',environment,'startedAt',bot_iso(started_at),
  'lastHeartbeatAt',bot_iso(last_heartbeat_at),'pollingMode',polling_mode,'consecutivePollingFailures',consecutive_polling_failures,
  'backoffUntil',bot_iso(backoff_until),'publishingEnabled',publishing_enabled,'dryRun',dry_run,'state',state,
  'subsystemHealth',subsystem_health) order by updated_at desc), '[]'::jsonb)
  from worker_health where club_id=p->>'club_id' $$;

create or replace function bot_record_api_metric(p jsonb) returns jsonb
language plpgsql as $$ declare v jsonb:=p->'metric'; b timestamptz:=date_trunc('hour', coalesce((v->>'at')::timestamptz,now()));
begin
  insert into api_metric_buckets (
    club_id,bucket_start_at,service,operation,requests,successful,failed,rate_limited,timeouts,
    latency_count,latency_total_ms,status_2xx,status_4xx,status_5xx,last_success_at,last_failure_at,
    prompt_tokens,completion_tokens,media_upload_count,media_upload_succeeded,media_upload_failed
  ) values (
    p->>'club_id',b,v->>'service',v->>'operation',case when coalesce((v->>'usageOnly')::boolean,false) then 0 else 1 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 when coalesce((v->>'success')::boolean,false) then 1 else 0 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 when coalesce((v->>'success')::boolean,false) then 0 else 1 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 when coalesce((v->>'rateLimited')::boolean,false) then 1 else 0 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 when coalesce((v->>'timeout')::boolean,false) then 1 else 0 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 else 1 end,
    case when coalesce((v->>'usageOnly')::boolean,false) then 0 else coalesce((v->>'latencyMs')::bigint,0) end,
    case when not coalesce((v->>'usageOnly')::boolean,false) and (v->>'status')::integer between 200 and 299 then 1 else 0 end,
    case when not coalesce((v->>'usageOnly')::boolean,false) and (v->>'status')::integer between 400 and 499 then 1 else 0 end,
    case when not coalesce((v->>'usageOnly')::boolean,false) and (v->>'status')::integer between 500 and 599 then 1 else 0 end,
    case when not coalesce((v->>'usageOnly')::boolean,false) and coalesce((v->>'success')::boolean,false) then coalesce((v->>'at')::timestamptz,now()) else null end,
    case when not coalesce((v->>'usageOnly')::boolean,false) and not coalesce((v->>'success')::boolean,false) then coalesce((v->>'at')::timestamptz,now()) else null end,
    (v->>'promptTokens')::bigint,(v->>'completionTokens')::bigint,
    coalesce((v->>'mediaUploadCount')::integer,0),coalesce((v->>'mediaUploadSucceeded')::integer,0),
    coalesce((v->>'mediaUploadFailed')::integer,0)
  )
  on conflict (club_id,bucket_start_at,service,operation) do update set
    requests=api_metric_buckets.requests+excluded.requests,
    successful=api_metric_buckets.successful+excluded.successful,failed=api_metric_buckets.failed+excluded.failed,
    rate_limited=api_metric_buckets.rate_limited+excluded.rate_limited,timeouts=api_metric_buckets.timeouts+excluded.timeouts,
    latency_count=api_metric_buckets.latency_count+excluded.latency_count,latency_total_ms=api_metric_buckets.latency_total_ms+excluded.latency_total_ms,
    status_2xx=api_metric_buckets.status_2xx+excluded.status_2xx,status_4xx=api_metric_buckets.status_4xx+excluded.status_4xx,
    status_5xx=api_metric_buckets.status_5xx+excluded.status_5xx,
    last_success_at=greatest(api_metric_buckets.last_success_at,excluded.last_success_at),
    last_failure_at=greatest(api_metric_buckets.last_failure_at,excluded.last_failure_at),
    prompt_tokens=case when excluded.prompt_tokens is null then api_metric_buckets.prompt_tokens
      when api_metric_buckets.prompt_tokens is null then excluded.prompt_tokens else api_metric_buckets.prompt_tokens+excluded.prompt_tokens end,
    completion_tokens=case when excluded.completion_tokens is null then api_metric_buckets.completion_tokens
      when api_metric_buckets.completion_tokens is null then excluded.completion_tokens else api_metric_buckets.completion_tokens+excluded.completion_tokens end,
    media_upload_count=coalesce(api_metric_buckets.media_upload_count,0)+excluded.media_upload_count,
    media_upload_succeeded=coalesce(api_metric_buckets.media_upload_succeeded,0)+excluded.media_upload_succeeded,
    media_upload_failed=coalesce(api_metric_buckets.media_upload_failed,0)+excluded.media_upload_failed,updated_at=now();
  return jsonb_build_object('recorded',true);
end $$;

create or replace function bot_get_api_metrics(p jsonb) returns jsonb
language sql stable as $$ select coalesce(jsonb_agg(to_jsonb(m) order by m.bucket_start_at desc,m.service,m.operation),'[]'::jsonb)
from api_metric_buckets m where m.club_id=p->>'club_id'
and m.bucket_start_at>=coalesce((p->>'start')::timestamptz,now()-interval '24 hours')
and m.bucket_start_at<=coalesce((p->>'end')::timestamptz,now()) $$;

create or replace function bot_purge_api_metrics(p jsonb) returns jsonb
language plpgsql as $$ declare n integer; begin
  delete from api_metric_buckets where club_id=p->>'club_id'
  and bucket_start_at < (p->>'before')::timestamptz;
  get diagnostics n=row_count; return jsonb_build_object('purged',n);
end $$;

create or replace function bot_upsert_incident(p jsonb) returns jsonb
language plpgsql as $$ declare v jsonb:=p->'incident'; existing operational_incidents; v_id uuid;
begin
  select * into existing from operational_incidents
  where club_id=p->>'club_id' and fingerprint=v->>'fingerprint' and status='active'
  for update;
  if found then
    update operational_incidents set severity=case
      when v->>'severity'='critical' or severity='critical' then 'critical'
      when v->>'severity'='high' or severity='high' then 'high'
      when v->>'severity'='warning' or severity='warning' then 'warning'
      else 'informational' end,
      latest_occurrence_at=coalesce((v->>'at')::timestamptz,now()),
      occurrence_count=occurrence_count+1,title=v->>'title',description=v->>'description',
      service=v->>'service',diagnostics=coalesce(v->'diagnostics','{}'::jsonb),updated_at=now()
    where id=existing.id;
    return jsonb_build_object('id',existing.id,'created',false);
  end if;
  insert into operational_incidents (
    club_id,fingerprint,category,severity,status,title,description,service,
    first_occurrence_at,latest_occurrence_at,occurrence_count,notification_state,diagnostics
  ) values (
    p->>'club_id',v->>'fingerprint',v->>'category',v->>'severity','active',v->>'title',v->>'description',v->>'service',
    coalesce((v->>'at')::timestamptz,now()),coalesce((v->>'at')::timestamptz,now()),1,
    coalesce(v->>'notificationState','none'),coalesce(v->'diagnostics','{}'::jsonb)
  ) returning id into v_id;
  return jsonb_build_object('id',v_id,'created',true);
end $$;

create or replace function bot_resolve_incident(p jsonb) returns jsonb
language plpgsql as $$ declare n integer;
begin
  update operational_incidents set status='resolved',resolution_at=coalesce((p->>'at')::timestamptz,now()),updated_at=now()
  where club_id=p->>'club_id' and fingerprint=p->>'fingerprint' and status='active';
  get diagnostics n=row_count;
  return jsonb_build_object('resolved',n);
end $$;

create or replace function bot_get_incidents(p jsonb) returns jsonb
language sql stable as $$ select coalesce(jsonb_agg(jsonb_build_object(
  'id',id,'fingerprint',fingerprint,'category',category,'severity',severity,'status',status,'title',title,
  'description',description,'service',service,'firstOccurrenceAt',bot_iso(first_occurrence_at),
  'latestOccurrenceAt',bot_iso(latest_occurrence_at),'resolutionAt',bot_iso(resolution_at),
  'occurrenceCount',occurrence_count,'notificationState',notification_state,'diagnostics',diagnostics)
  order by latest_occurrence_at desc),'[]'::jsonb)
  from operational_incidents where club_id=p->>'club_id'
  and (coalesce((p->>'includeResolved')::boolean,false) or status='active') $$;

create or replace function bot_enqueue_notification(p jsonb) returns jsonb
language plpgsql as $$ declare v jsonb:=p->'notification'; result uuid;
begin
  insert into notification_outbox (
    id,club_id,incident_id,notification_type,status,subject,html_body,text_body,from_email,to_emails,next_attempt_at,
    cooldown_key,idempotency_key
  ) values (
    (v->>'id')::uuid,p->>'club_id',nullif(v->>'incidentId','')::uuid,v->>'notificationType',
    coalesce(v->>'status','pending'),v->>'subject',v->>'htmlBody',v->>'textBody',v->>'fromEmail',coalesce(v->'toEmails','[]'::jsonb),
    coalesce((v->>'nextAttemptAt')::timestamptz,now()),v->>'cooldownKey',v->>'idempotencyKey'
  ) on conflict (club_id,idempotency_key) do nothing returning id into result;
  return jsonb_build_object('id',result,'queued',result is not null);
end $$;

create or replace function bot_claim_notification(p jsonb) returns jsonb
language plpgsql as $$ declare n notification_outbox; v_count integer; v_id uuid; v_lease timestamptz;
begin
  perform pg_advisory_xact_lock(hashtext('notification:'||(p->>'club_id')));
  update notification_outbox set status='requires_review',last_error='processing lease expired before provider result',
    lease_expires_at=null,claimed_by=null,updated_at=now()
  where club_id=p->>'club_id' and status='processing' and lease_expires_at<now();
  select count(*) into v_count from notification_outbox
  where club_id=p->>'club_id' and (attempt_count>0 or status='processing')
    and updated_at>=now()-interval '24 hours';
  if v_count >= coalesce((p->>'max_per_day')::int,20) then return '{"item":null}'::jsonb; end if;
  select * into n from notification_outbox q
  where q.club_id=p->>'club_id' and q.status in ('pending','retrying') and q.next_attempt_at<=now()
    and not exists (
      select 1 from notification_outbox prior where prior.club_id=q.club_id
        and prior.cooldown_key=q.cooldown_key and prior.status='accepted'
        and prior.accepted_at>now()-make_interval(mins=>coalesce((p->>'cooldown_minutes')::int,60))
    )
    and (q.notification_type <> 'recovery' or exists (
      select 1 from notification_outbox original where original.incident_id=q.incident_id
        and original.notification_type='incident' and original.status='accepted'
    ))
  order by created_at limit 1 for update skip locked;
  if not found then return '{"item":null}'::jsonb; end if;
  v_lease:=now()+make_interval(secs=>coalesce((p->>'lease_seconds')::int,300));
  update notification_outbox set status='processing',claimed_by=p->>'worker_id',
    lease_expires_at=v_lease,updated_at=now()
  where id=n.id;
  n.status='processing'; n.claimed_by=p->>'worker_id';
  n.lease_expires_at:=v_lease; n.updated_at:=now();
  v_id:=n.id;
  return jsonb_build_object('item',jsonb_build_object(
    'id',v_id,'clubId',n.club_id,'incidentId',n.incident_id,'notificationType',n.notification_type,'status','processing',
    'subject',n.subject,'htmlBody',n.html_body,'textBody',n.text_body,'fromEmail',n.from_email,'toEmails',n.to_emails,
    'attemptCount',n.attempt_count,'nextAttemptAt',bot_iso(n.next_attempt_at),'leaseExpiresAt',bot_iso(n.lease_expires_at),
    'claimedBy',n.claimed_by,'acceptedAt',bot_iso(n.accepted_at),'providerMessageId',n.provider_message_id,
    'lastError',n.last_error,'createdAt',bot_iso(n.created_at),'updatedAt',bot_iso(n.updated_at),
    'cooldownKey',n.cooldown_key,'idempotencyKey',n.idempotency_key
  ));
end $$;

create or replace function bot_complete_notification(p jsonb) returns jsonb
language plpgsql as $$ declare n integer; begin
  update notification_outbox set status='accepted',accepted_at=now(),
    provider_message_id=nullif(p->>'providerMessageId',''),attempt_count=attempt_count+1,
    lease_expires_at=null,claimed_by=null,updated_at=now()
  where club_id=p->>'club_id' and id=(p->>'id')::uuid and status='processing';
  get diagnostics n=row_count; return jsonb_build_object('completed',n);
end $$;

create or replace function bot_fail_notification(p jsonb) returns jsonb
language plpgsql as $$ declare n integer; begin
  update notification_outbox set status=(p->>'status'),
    attempt_count=attempt_count+1,next_attempt_at=coalesce((p->>'nextAttemptAt')::timestamptz,now()),
    last_error=left(p->>'error',2000),lease_expires_at=null,claimed_by=null,updated_at=now()
  where club_id=p->>'club_id' and id=(p->>'id')::uuid and status='processing';
  get diagnostics n=row_count; return jsonb_build_object('failed',n);
end $$;

create or replace function bot_get_notifications(p jsonb) returns jsonb
language sql stable as $$ select coalesce(jsonb_agg(jsonb_build_object(
  'id',id,'incidentId',incident_id,'notificationType',notification_type,'status',status,'subject',subject,
  'attemptCount',attempt_count,'nextAttemptAt',bot_iso(next_attempt_at),'acceptedAt',bot_iso(accepted_at),
  'providerMessageId',provider_message_id,'lastError',last_error,'createdAt',bot_iso(created_at),
  'updatedAt',bot_iso(updated_at)) order by created_at desc),'[]'::jsonb)
  from notification_outbox where club_id=p->>'club_id'
  and created_at>=coalesce((p->>'start')::timestamptz,now()-interval '7 days') $$;

revoke all on worker_health, api_metric_buckets, operational_incidents, notification_outbox from anon, authenticated;
revoke all on function bot_save_worker_health(jsonb), bot_get_worker_health(jsonb),
  bot_record_api_metric(jsonb), bot_get_api_metrics(jsonb), bot_purge_api_metrics(jsonb),
  bot_upsert_incident(jsonb), bot_resolve_incident(jsonb), bot_get_incidents(jsonb),
  bot_enqueue_notification(jsonb), bot_claim_notification(jsonb), bot_complete_notification(jsonb),
  bot_fail_notification(jsonb), bot_get_notifications(jsonb) from public, anon, authenticated;
grant execute on function bot_save_worker_health(jsonb), bot_get_worker_health(jsonb),
  bot_record_api_metric(jsonb), bot_get_api_metrics(jsonb), bot_purge_api_metrics(jsonb),
  bot_upsert_incident(jsonb), bot_resolve_incident(jsonb), bot_get_incidents(jsonb),
  bot_enqueue_notification(jsonb), bot_claim_notification(jsonb), bot_complete_notification(jsonb),
  bot_fail_notification(jsonb), bot_get_notifications(jsonb) to service_role;
