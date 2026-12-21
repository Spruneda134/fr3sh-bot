-- Allow the worker RPC to read protected session commands without granting table access.
create or replace function public.bot_get_state(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare st public.bot_state; ses public.gaming_sessions; boost timestamptz;
begin
  select * into st from public.bot_state where club_id=p->>'club_id';
  if not found then return jsonb_build_object('exists',false); end if;
  select * into ses from public.gaming_sessions where id=st.active_session_id and club_id=st.club_id;
  select coalesce(c.first_processing_at,c.requested_at) into boost from public.gaming_session_commands c
    where c.club_id=st.club_id and c.command_type='start_session' and c.status in ('processing','applied')
      and not exists(select 1 from public.gaming_session_commands e where e.club_id=c.club_id
        and e.command_type in ('end_session_recap','return_to_automatic') and e.status='applied'
        and (e.requested_at,e.id) > (c.requested_at,c.id))
    order by c.requested_at desc,c.id desc limit 1;
  return jsonb_strip_nulls(jsonb_build_object(
    'exists',true,'activationAt',public.bot_iso(st.activation_at),'mode',st.mode,
    'lastDetectedMatchAt',public.bot_iso(st.last_detected_match_at),'pollBoostAt',public.bot_iso(boost),
    'lastProcessedMatchId',st.last_processed_match_id,'lastProcessedMatchAt',public.bot_iso(st.last_processed_match_at),
    'baselineEstablishedAt',public.bot_iso(st.baseline_established_at),'baselineMatchCount',st.baseline_match_count,
    'backoffUntil',public.bot_iso(st.backoff_until),'consecutiveFailures',st.consecutive_failures,
    'session',case when ses.id is null then null else public.bot_session_json(ses) end
  ));
end $$;

revoke all on function public.bot_get_state(jsonb) from public, anon, authenticated;
grant execute on function public.bot_get_state(jsonb) to service_role;
