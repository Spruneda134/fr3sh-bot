create function bot_get_division_observations(p jsonb) returns jsonb
language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'observedAt', bot_iso(observed_at),
    'source', source,
    'rawDivision', raw_division,
    'valid', valid
  ) order by observed_at desc), '[]'::jsonb)
  from division_observations
  where club_id = p->>'club_id'
    and observed_at >= (p->>'start_at')::timestamptz
    and observed_at <= (p->>'end_at')::timestamptz
$$;

revoke all on function bot_get_division_observations(jsonb) from public, anon, authenticated;
grant execute on function bot_get_division_observations(jsonb) to service_role;
