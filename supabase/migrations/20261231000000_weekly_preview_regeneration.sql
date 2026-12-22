-- A preview's artwork is private and is bound to the approved event.
alter table public.weekly_report_approval_previews add column graphic_png bytea;

create or replace function public.dashboard_request_weekly_preview(p_club text,p_week_key text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_id uuid; v_week date; v_user uuid := (select auth.uid());
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_week_key !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'INVALID_WEEK'; end if;
  v_week:=p_week_key::date;
  perform 1 from public.weekly_recap_runs w
    where w.club_id=p_club and w.week_key=v_week and w.status='withheld'
      and w.interval_end_at<now() for update;
  if not found then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if exists (select 1 from public.weekly_report_approval_commands c
    where c.club_id=p_club and c.week_key=p_week_key and c.status in ('pending','processing','queued','published'))
    then raise exception 'APPROVAL_ALREADY_ACTIVE'; end if;
  select id into v_id from public.weekly_report_approval_previews
    where club_id=p_club and week_key=v_week and status='requested' order by requested_at desc,id desc limit 1;
  if v_id is null then
    insert into public.weekly_report_approval_previews(club_id,week_key,requested_by,requested_at)
      values(p_club,v_week,v_user,greatest(clock_timestamp(),coalesce(
        (select max(requested_at)+interval '1 microsecond' from public.weekly_report_approval_previews
          where club_id=p_club and week_key=v_week),clock_timestamp()))) returning id into v_id;
  end if;
  return jsonb_build_object('id',v_id,'status','requested');
end $$;

create function public.dashboard_regenerate_weekly_preview(p_club text,p_week_key text)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_week date; v_id uuid;
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_week_key !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'INVALID_WEEK'; end if;
  v_week:=p_week_key::date;
  perform 1 from public.weekly_recap_runs w where w.club_id=p_club and w.week_key=v_week
    and w.status='withheld' and w.interval_end_at<now() for update;
  if not found then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  if exists (select 1 from public.weekly_report_approval_commands c
    where c.club_id=p_club and c.week_key=p_week_key and c.status in ('pending','processing','queued','published'))
    then raise exception 'APPROVAL_ALREADY_ACTIVE'; end if;
  update public.weekly_report_approval_previews set status='rejected',detail='Superseded by a new preview.'
    where club_id=p_club and week_key=v_week and status in ('requested','ready');
  insert into public.weekly_report_approval_previews(club_id,week_key,requested_by,requested_at)
    values(p_club,v_week,v_user,greatest(clock_timestamp(),coalesce(
      (select max(requested_at)+interval '1 microsecond' from public.weekly_report_approval_previews
        where club_id=p_club and week_key=v_week),clock_timestamp()))) returning id into v_id;
  return jsonb_build_object('id',v_id,'status','requested');
end $$;
revoke all on function public.dashboard_regenerate_weekly_preview(text,text) from public,anon,service_role;
grant execute on function public.dashboard_regenerate_weekly_preview(text,text) to authenticated;

-- Serialize confirmation and regeneration on the same report before locking a preview.
create or replace function public.dashboard_confirm_weekly_preview(p_club text,p_preview_id uuid,p_idempotency_key text,p_confirmed boolean)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_user uuid := (select auth.uid()); v_preview public.weekly_report_approval_previews;
  v_report public.weekly_recap_runs; v_issues jsonb; v_id uuid; v_status text; v_week date;
begin
  if v_user is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  if p_confirmed is not true or length(trim(coalesce(p_idempotency_key,'')))<8
    or length(p_idempotency_key)>128 then raise exception 'CONFIRMATION_REQUIRED'; end if;
  select id into v_id from public.weekly_report_approval_commands
    where club_id=p_club and idempotency_key=p_idempotency_key;
  if v_id is not null then
    if not exists(select 1 from public.weekly_report_approval_commands where id=v_id and preview_id=p_preview_id)
      then raise exception 'IDEMPOTENCY_KEY_CONFLICT'; end if;
    select item->>'status' into v_status
      from jsonb_array_elements(public.dashboard_get_weekly_report_approvals(p_club)) item
      where item->>'id'=v_id::text;
    return jsonb_build_object('id',v_id,'status',v_status);
  end if;
  select week_key into v_week from public.weekly_report_approval_previews where id=p_preview_id and club_id=p_club;
  select * into v_report from public.weekly_recap_runs w
    where w.club_id=p_club and w.week_key=v_week and w.status='withheld' and w.interval_end_at<now() for update;
  if not found then raise exception 'REPORT_NOT_ELIGIBLE'; end if;
  select id into v_id from public.weekly_report_approval_commands
    where club_id=p_club and idempotency_key=p_idempotency_key;
  if v_id is not null then
    if not exists(select 1 from public.weekly_report_approval_commands where id=v_id and preview_id=p_preview_id)
      then raise exception 'IDEMPOTENCY_KEY_CONFLICT'; end if;
    select item->>'status' into v_status
      from jsonb_array_elements(public.dashboard_get_weekly_report_approvals(p_club)) item
      where item->>'id'=v_id::text;
    return jsonb_build_object('id',v_id,'status',v_status);
  end if;
  select * into v_preview from public.weekly_report_approval_previews
    where id=p_preview_id and club_id=p_club for update;
  if not found or v_preview.status<>'ready' or v_preview.review is null or v_preview.evidence is null
    or v_preview.graphic_png is null
    or v_preview.review->>'graphicDigest' is distinct from pg_catalog.encode(pg_catalog.sha256(v_preview.graphic_png),'hex')
    then raise exception 'PREVIEW_NOT_READY'; end if;
  if v_preview.evidence is distinct from public.bot_weekly_approval_evidence(p_club,v_preview.week_key,v_preview.review->'timestampPolicy')
    then raise exception 'PREVIEW_STALE'; end if;
  v_issues:=public.bot_weekly_completeness_issues(p_club,v_preview.week_key);
  if jsonb_typeof(v_preview.review->'gaps') is distinct from 'array'
    or jsonb_typeof(v_preview.review->'discrepancies') is distinct from 'array'
    or v_preview.review->'gaps' is distinct from v_issues->'gaps'
    or v_preview.review->'discrepancies' is distinct from v_issues->'discrepancies'
    or (jsonb_array_length(v_preview.review->'gaps')=0 and jsonb_array_length(v_preview.review->'discrepancies')=0)
    then raise exception 'PREVIEW_INVALID'; end if;
  insert into public.weekly_report_approval_commands
    (club_id,week_key,idempotency_key,coverage_reason,coverage_gaps,auth_user_id,preview_id)
  values(p_club,v_preview.week_key::text,p_idempotency_key,
    coalesce(v_report.reason,'historical completeness issues'),v_preview.review->'gaps',v_user,v_preview.id)
  returning id into v_id;
  insert into public.weekly_report_approval_audit(club_id,command_id,auth_user_id,action)
    values(p_club,v_id,v_user,'approved');
  return jsonb_build_object('id',v_id,'status','pending');
end $$;

create or replace function public.bot_finish_weekly_preview(p jsonb)
returns jsonb language plpgsql security definer set search_path=''
as $$
declare v_preview public.weekly_report_approval_previews; v_status text:=p->>'status'; v_graphic bytea;
begin
  perform 1 from public.worker_locks where name='fr3sh-bot-worker'
    and holder=p->>'worker_id' and expires_at>now() for update;
  if not found then raise exception 'WORKER_LOCK_REQUIRED'; end if;
  select * into v_preview from public.weekly_report_approval_previews
    where id=(p->>'preview_id')::uuid and club_id=p->>'club_id' and status='requested' for update;
  if not found then raise exception 'PREVIEW_NOT_PENDING'; end if;
  if v_status not in ('ready','rejected') then raise exception 'INVALID_PREVIEW_STATUS'; end if;
  if v_status='ready' then
    if p->>'evidence' is null or jsonb_typeof(p->'review') is distinct from 'object'
      or jsonb_typeof(p->'review'->'timestampPolicy') is distinct from 'object'
      or p->>'evidence' is distinct from public.bot_weekly_approval_evidence(
        v_preview.club_id,v_preview.week_key,p->'review'->'timestampPolicy')
      then raise exception 'PREVIEW_STALE'; end if;
    if p->>'graphic' is null or length(p->>'graphic')>14000000 then raise exception 'INVALID_PREVIEW_GRAPHIC'; end if;
    v_graphic:=pg_catalog.decode(p->>'graphic','base64');
    if octet_length(v_graphic)>10000000 or substring(v_graphic from 1 for 8)<>pg_catalog.decode('89504e470d0a1a0a','hex')
      or p->'review'->>'graphicDigest' is distinct from pg_catalog.encode(pg_catalog.sha256(v_graphic),'hex')
      or p->'review'->'generatedEvents'->0->'event'->'data'->>'approvedGraphicDigest'
        is distinct from p->'review'->>'graphicDigest'
      then raise exception 'INVALID_PREVIEW_GRAPHIC'; end if;
  end if;
  update public.weekly_report_approval_previews set status=v_status,completed_at=now(),
    evidence=case when v_status='ready' then p->>'evidence' end,
    review=case when v_status='ready' then p->'review' end,
    graphic_png=case when v_status='ready' then v_graphic end,detail=p->>'detail'
    where id=v_preview.id;
  return jsonb_build_object('saved',true);
end $$;

create function public.dashboard_get_weekly_preview_graphic(p_club text,p_preview_id uuid)
returns text language plpgsql stable security definer set search_path=''
as $$
declare v_graphic bytea;
begin
  if (select auth.uid()) is null or not public.dashboard_is_authorized(p_club) then raise exception 'UNAUTHORIZED'; end if;
  select graphic_png into v_graphic from public.weekly_report_approval_previews
    where id=p_preview_id and club_id=p_club and status='ready';
  if v_graphic is null then raise exception 'PREVIEW_GRAPHIC_UNAVAILABLE'; end if;
  return pg_catalog.encode(v_graphic,'base64');
end $$;
revoke all on function public.dashboard_get_weekly_preview_graphic(text,uuid) from public,anon,service_role;
grant execute on function public.dashboard_get_weekly_preview_graphic(text,uuid) to authenticated;
