-- Fr3sh FC Operations Dashboard V1.4.2
-- Cost snapshots, manual expenses, budgets and deduplicated budget alerts.

create table if not exists infrastructure_cost_entries (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  provider text not null check (provider in ('x','openai','railway','supabase','vercel','resend','healthchecks','domain','other')),
  classification text not null check (classification in ('provider_reported','estimated','manual')),
  period_start timestamptz not null,
  period_end timestamptz not null,
  currency text not null default 'USD',
  amount numeric(12,4) not null check (amount>=0),
  usage jsonb not null default '{}'::jsonb,
  source text not null,
  effective_pricing_date timestamptz,
  final_state text not null default 'accrued' check (final_state in ('final','accrued','estimated','manual')),
  updated_at timestamptz not null default now(),
  unique(club_id,provider,classification,period_start,period_end,source)
);

create table if not exists infrastructure_budgets (
  club_id text primary key references clubs(id) on delete cascade,
  monthly_budget numeric(12,4) not null check(monthly_budget>=0),
  warning_threshold numeric(5,2) not null default 75 check(warning_threshold between 0 and 100),
  critical_threshold numeric(5,2) not null default 90 check(critical_threshold between warning_threshold and 100),
  hard_threshold numeric(5,2) not null default 100 check(hard_threshold between critical_threshold and 100),
  updated_revision bigint not null default 0,
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists infrastructure_budget_alerts (
  club_id text not null references clubs(id) on delete cascade,
  period_month date not null,
  threshold text not null check(threshold in ('warning','critical','hard')),
  detected_at timestamptz not null default now(),
  incident_id uuid references operational_incidents(id) on delete set null,
  primary key(club_id,period_month,threshold)
);

create table if not exists infrastructure_provider_budgets (
  club_id text not null references clubs(id) on delete cascade,
  provider text not null,
  monthly_budget numeric(12,4) not null check(monthly_budget>=0),
  warning_threshold numeric(5,2) not null default 75 check(warning_threshold between 0 and 100),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key(club_id,provider)
);

create table if not exists infrastructure_billing_audit (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  auth_user_id uuid,
  action text not null,
  target_id text,
  previous_value jsonb,
  new_value jsonb,
  created_at timestamptz not null default now()
);
create index if not exists infrastructure_billing_audit_club_time
  on infrastructure_billing_audit(club_id,created_at desc);

alter table infrastructure_cost_entries enable row level security;
alter table infrastructure_budgets enable row level security;
alter table infrastructure_budget_alerts enable row level security;
alter table infrastructure_provider_budgets enable row level security;
alter table infrastructure_billing_audit enable row level security;

revoke all on infrastructure_cost_entries from public,anon,authenticated;
revoke all on infrastructure_budgets from public,anon,authenticated;
revoke all on infrastructure_budget_alerts from public,anon,authenticated;
revoke all on infrastructure_provider_budgets from public,anon,authenticated;
revoke all on infrastructure_billing_audit from public,anon,authenticated,service_role;

create or replace function dashboard_validate_manual_expense(p_entry jsonb)
returns void language plpgsql set search_path=''
as $$
begin
  if jsonb_typeof(p_entry) is distinct from 'object'
    or p_entry->>'provider' not in ('x','openai','railway','supabase','vercel','resend','healthchecks','domain','other')
    or p_entry->>'provider' is null
    or jsonb_typeof(p_entry->'amount') is distinct from 'number'
    or jsonb_typeof(p_entry->'periodStart') is distinct from 'string'
    or jsonb_typeof(p_entry->'periodEnd') is distinct from 'string'
    or coalesce(p_entry->>'currency','USD') <> 'USD'
    or length(trim(coalesce(p_entry->>'source','manual administrator entry'))) not between 1 and 200
  then raise exception 'INVALID_EXPENSE'; end if;
  if (p_entry->>'amount')::numeric < 0 or (p_entry->>'amount')::numeric > 99999999
    or not isfinite((p_entry->>'periodStart')::timestamptz)
    or not isfinite((p_entry->>'periodEnd')::timestamptz)
    or (p_entry->>'periodStart')::timestamptz >= (p_entry->>'periodEnd')::timestamptz
  then raise exception 'INVALID_EXPENSE'; end if;
end $$;
revoke all on function dashboard_validate_manual_expense(jsonb) from public,anon,authenticated,service_role;

create or replace function dashboard_get_billing(p_club text)
returns jsonb language sql stable security definer set search_path=''
as $$
  select jsonb_build_object(
    'budget',(select to_jsonb(b)-'club_id'-'updated_by' from public.infrastructure_budgets b where b.club_id=p_club),
    'providerBudgets',coalesce((select jsonb_agg(jsonb_build_object(
      'provider',b.provider,'monthlyBudget',b.monthly_budget,'warningThreshold',b.warning_threshold,
      'updatedAt',b.updated_at
    ) order by b.provider) from public.infrastructure_provider_budgets b where b.club_id=p_club),'[]'::jsonb),
    'entries',(select coalesce(jsonb_agg(jsonb_build_object(
      'id',e.id,'provider',e.provider,'classification',e.classification,'periodStart',e.period_start,
      'periodEnd',e.period_end,'currency',e.currency,'amount',e.amount,'usage',e.usage,'source',e.source,
      'effectivePricingDate',e.effective_pricing_date,'finalState',e.final_state,'updatedAt',e.updated_at
    ) order by e.period_start desc),'[]'::jsonb) from public.infrastructure_cost_entries e where e.club_id=p_club),
    'alerts',(select coalesce(jsonb_agg(jsonb_build_object(
      'periodMonth',a.period_month,'threshold',a.threshold,'detectedAt',a.detected_at,'incidentId',a.incident_id
    ) order by a.detected_at desc),'[]'::jsonb) from public.infrastructure_budget_alerts a where a.club_id=p_club)
  ) where public.dashboard_is_authorized(p_club);
$$;
revoke all on function dashboard_get_billing(text) from public,anon;
grant execute on function dashboard_get_billing(text) to authenticated;

create or replace function dashboard_save_manual_expense(p_club text,p_entry jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_id uuid;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  perform public.dashboard_validate_manual_expense(p_entry);
  insert into public.infrastructure_cost_entries(
    club_id,provider,classification,period_start,period_end,currency,amount,usage,source,effective_pricing_date,final_state
  ) values(
    p_club,(p_entry->>'provider'), 'manual',(p_entry->>'periodStart')::timestamptz,
    (p_entry->>'periodEnd')::timestamptz,coalesce(p_entry->>'currency','USD'),
    (p_entry->>'amount')::numeric,'{}'::jsonb,
    coalesce(p_entry->>'source','manual administrator entry'),null,'manual'
  ) returning id into v_id;
  insert into public.infrastructure_billing_audit(club_id,auth_user_id,action,target_id,new_value)
  select p_club,v_user,'create_manual_expense',v_id::text,to_jsonb(e)
    from public.infrastructure_cost_entries e where e.id=v_id;
  return jsonb_build_object('id',v_id,'saved',true);
end $$;
revoke all on function dashboard_save_manual_expense(text,jsonb) from public,anon;
grant execute on function dashboard_save_manual_expense(text,jsonb) to authenticated;

create or replace function dashboard_set_budget(p_club text,p_budget jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_monthly numeric; v_warning numeric; v_critical numeric; v_hard numeric;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  v_monthly:=(p_budget->>'monthlyBudget')::numeric;
  v_warning:=coalesce((p_budget->>'warningThreshold')::numeric,75);
  v_critical:=coalesce((p_budget->>'criticalThreshold')::numeric,90);
  v_hard:=coalesce((p_budget->>'hardThreshold')::numeric,100);
  if jsonb_typeof(p_budget->'monthlyBudget') is distinct from 'number'
    or v_monthly<0 or v_monthly>99999999 or v_warning<0 or v_critical<v_warning or v_hard<v_critical or v_hard>100 then raise exception 'INVALID_BUDGET'; end if;
  insert into public.infrastructure_budgets(club_id,monthly_budget,warning_threshold,critical_threshold,hard_threshold,updated_by)
  values(p_club,v_monthly,v_warning,v_critical,v_hard,v_user)
  on conflict(club_id) do update set monthly_budget=excluded.monthly_budget,
    warning_threshold=excluded.warning_threshold,critical_threshold=excluded.critical_threshold,
    hard_threshold=excluded.hard_threshold,updated_by=excluded.updated_by,updated_revision=infrastructure_budgets.updated_revision+1,updated_at=now();
  insert into public.infrastructure_billing_audit(club_id,auth_user_id,action,new_value)
  values(p_club,v_user,'set_monthly_budget',p_budget);
  return jsonb_build_object('saved',true);
end $$;
revoke all on function dashboard_set_budget(text,jsonb) from public,anon;
grant execute on function dashboard_set_budget(text,jsonb) to authenticated;

create or replace function dashboard_correct_manual_expense(p_club text,p_id uuid,p_entry jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_old jsonb;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  perform public.dashboard_validate_manual_expense(p_entry);
  select to_jsonb(e) into v_old from public.infrastructure_cost_entries e
    where e.id=p_id and e.club_id=p_club and e.classification='manual' for update;
  if not found then
    raise exception 'EXPENSE_NOT_FOUND';
  end if;
  update public.infrastructure_cost_entries e set
    provider=(p_entry->>'provider'),
    period_start=(p_entry->>'periodStart')::timestamptz,
    period_end=(p_entry->>'periodEnd')::timestamptz,
    currency=coalesce(p_entry->>'currency','USD'),
    amount=(p_entry->>'amount')::numeric,
    usage='{}'::jsonb,
    source=coalesce(p_entry->>'source','manual administrator correction'),
    effective_pricing_date=null,
    final_state='manual',
    updated_at=now()
  where e.id=p_id and e.club_id=p_club;
  insert into public.infrastructure_billing_audit(club_id,auth_user_id,action,target_id,previous_value,new_value)
  select p_club,v_user,'correct_manual_expense',p_id::text,v_old,to_jsonb(e)
    from public.infrastructure_cost_entries e where e.id=p_id;
  return jsonb_build_object('corrected',true);
end $$;
revoke all on function dashboard_correct_manual_expense(text,uuid,jsonb) from public,anon;
grant execute on function dashboard_correct_manual_expense(text,uuid,jsonb) to authenticated;

create or replace function dashboard_set_provider_budget(p_club text,p_provider text,p_budget jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid:=(select auth.uid()); v_amount numeric; v_warning numeric;
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_provider not in ('x','openai','railway','supabase','vercel','resend','healthchecks','domain','other') then
    raise exception 'INVALID_PROVIDER';
  end if;
  v_amount:=(p_budget->>'monthlyBudget')::numeric;
  v_warning:=coalesce((p_budget->>'warningThreshold')::numeric,75);
  if jsonb_typeof(p_budget->'monthlyBudget') is distinct from 'number'
    or v_amount<0 or v_amount>99999999 or v_warning<0 or v_warning>100 then raise exception 'INVALID_PROVIDER_BUDGET'; end if;
  insert into public.infrastructure_provider_budgets(club_id,provider,monthly_budget,warning_threshold,updated_by)
  values(p_club,p_provider,v_amount,v_warning,v_user)
  on conflict(club_id,provider) do update set monthly_budget=excluded.monthly_budget,
    warning_threshold=excluded.warning_threshold,updated_by=excluded.updated_by,updated_at=now();
  insert into public.infrastructure_billing_audit(club_id,auth_user_id,action,target_id,new_value)
  values(p_club,v_user,'set_provider_budget',p_provider,p_budget);
  return jsonb_build_object('saved',true);
end $$;
revoke all on function dashboard_set_provider_budget(text,text,jsonb) from public,anon;
grant execute on function dashboard_set_provider_budget(text,text,jsonb) to authenticated;

create or replace function dashboard_evaluate_budget(p_club text)
returns jsonb language plpgsql security definer set search_path=''
as $$
begin
  if not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  raise exception 'BUDGET_EVALUATION_UNAVAILABLE: cost coverage and overlapping entries cannot yet be reliably reconciled';
end $$;
revoke all on function dashboard_evaluate_budget(text) from public,anon;
grant execute on function dashboard_evaluate_budget(text) to authenticated;
