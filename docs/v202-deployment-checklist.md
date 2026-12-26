# V2.0.2 deployment checklist

These are operator instructions, not authorization to deploy. No production SQL has
been run as part of this review. A successful local test is not evidence that the
live Supabase grants, schema, data or worker match the test database.

## Release gates and backup

1. Establish the exact deployed worker and website revisions, database project,
   target club and a change window. Capture the current public, worker and admin
   health and the latest observation time without publishing or sending messages.
2. Obtain a restorable database backup/PITR recovery point and a protected logical
   export covering schema, data, functions, triggers, RLS policies and grants;
   preserve role and Auth configuration separately as supported by Supabase.
   Verify recovery and access on an isolated project, and retain the prior bot and
   website deployment artifacts. Handle backups as sensitive.
3. Restore a representative copy to isolated staging. Rehearse the exact pending
   SQL, actual Supabase roles and authenticated JWTs, the currently deployed worker,
   concurrent poll activity, backfill runtime, locks and the recovery plan. Do not
   use real publishing or notification credentials in staging.
4. Production manual SQL Editor runs may not be recorded in
   `supabase_migrations.schema_migrations`. Compare schema, function definitions,
   privileges and the team's records; the catalog checks below are fingerprints,
   not proof that every statement in an older migration succeeded.

## Read-only pre-migration checks

Run as an authorized database operator. Results may contain private identifiers or
policy definitions; do not post them publicly. Missing relations or functions,
unexpected privileges, or an unexpected definition require investigation before
proceeding.

```sql
select id, external_club_id, platform
from public.clubs where external_club_id = '55725' and platform = 'common-gen5';

select name, to_regclass('public.' || name) as relation
from unnest(array['clubs','players','matches','player_match_stats',
  'player_career_stats','ea_member_polls','ea_player_identities',
  'gaming_sessions','player_performance_reports','weekly_recap_runs']) name;

select table_name, column_name, data_type, is_nullable
from information_schema.columns
where table_schema='public' and table_name in
  ('player_career_stats','ea_member_polls','ea_player_identities')
order by table_name, ordinal_position;

select signature, to_regprocedure(signature) as existing_function
from unnest(array[
  'public.bot_process_ea_member_poll(jsonb)',
  'public.public_get_player_profile(text,text,timestamp with time zone,timestamp with time zone)',
  'public.public_player_comparison(text,text)',
  'public.public_leaderboard(text,text,timestamp with time zone,timestamp with time zone)',
  'public.public_club_overview()',
  'public.public_report_detail(text,text)',
  'public.public_club_chemistry(integer)',
  'public.public_get_player_profile_v201_internal(text,text,timestamp with time zone,timestamp with time zone)',
  'public.bot__sync_ea_career(text,text)']) signature;

select tgname, tgenabled, pg_get_triggerdef(oid)
from pg_trigger
where tgrelid=to_regclass('public.ea_player_identities') and not tgisinternal;

select pg_get_functiondef(to_regprocedure('public.bot_process_ea_member_poll(jsonb)'));
select pg_get_functiondef(to_regprocedure(
  'public.public_get_player_profile(text,text,timestamp with time zone,timestamp with time zone)'));
```

Expect exactly one target club; required relations and public/worker signatures
must exist. Compare definitions to the deployed versions and the migration's
prerequisites. Before V2.0.2, its `ea_identity_career_sync` trigger, two EA columns
and renamed V2.0.2 internals normally do not exist. Any partial V2.0.2 fingerprint
is a stop: its renames and trigger are not safely rerunnable. Verify V2.0.1 and
earlier definitions against the files, not just signatures.

Inventory actual effective grants and RLS (including all overloads):

```sql
select p.oid::regprocedure as function, p.prosecdef as security_definer,
  has_function_privilege('anon',p.oid,'execute') as anon,
  has_function_privilege('authenticated',p.oid,'execute') as authenticated,
  has_function_privilege('service_role',p.oid,'execute') as service_role
from pg_proc p join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public'
order by 1::text;

select c.relname, c.relrowsecurity, c.relforcerowsecurity,
  has_table_privilege('anon',c.oid,'select') as anon_select,
  has_table_privilege('authenticated',c.oid,'select') as authenticated_select
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind in ('r','p','v','m')
order by c.relname;

select tablename, policyname, roles, cmd, qual, with_check
from pg_policies where schemaname='public' order by tablename, policyname;
```

Review the **complete** output against the intended public RPC allowlist, not
just names beginning with `public_`: internal helpers and renamed functions must
not be executable by anonymous or ordinary authenticated users. Review RLS
policies as well as table grants, views, inherited/PUBLIC grants and dashboard
function authorization. Verify using actual anonymous, unauthorized
authenticated, authorized same-club, other-club and service-role sessions on
staging; a SQL Editor owner session does not simulate these permissions. No
anonymous caller may read operational tables or other clubs' private data.

### Trusted observations

This read-only query helps locate identities and matching endpoint observations;
it prints selected football values, not trusted JSON. Names must match the stored
character name, gamertag or username case-insensitively; inspect any unmatched or
ambiguous names privately. It does **not** substitute for rehearsing the actual
migration: the latter also checks field types, numeric bounds, unique
archive-backed identities and the absence of endpoint-failure warnings.

```sql
with wanted(name) as (values ('Ramirez'),('La Bomba'),('Ace'),('Faye'),
  ('E. Sosa'),('S. tetsukabe'),('Coquiling'),('D. Gomez'),('El Doctor'))
select w.name as requested_name, i.character_name, i.active,
  (p.username=i.gamertag) as exact_identity_match,
  exists(select 1 from public.player_match_stats s
    join public.matches m on m.id=s.match_id
    where s.player_id=i.player_id and m.club_id=i.club_id) as has_club_archive,
  i.trusted->>'appearances' as trusted_appearances,
  i.trusted->>'goals' as trusted_goals,
  i.trusted->>'assists' as trusted_assists,
  i.trusted->>'averageRating' as trusted_rating,
  i.trusted->>'playerOfTheMatch' as trusted_motm,
  observation.observed_at, observation.appearances_agree,
  observation.goals_agree, observation.assists_agree,
  observation.rating_agree, observation.motm_agree
from wanted w
left join public.ea_player_identities i on i.club_id=(
  select id from public.clubs where external_club_id='55725' and platform='common-gen5')
  and (lower(i.character_name)=lower(w.name) or lower(i.gamertag)=lower(w.name)
    or exists(select 1 from public.players p0 where p0.id=i.player_id and lower(p0.username)=lower(w.name)))
left join public.players p on p.id=i.player_id
left join lateral (
  select poll.observed_at,
    i.trusted->'appearances'=member.value->'appearances'
      and i.trusted->'appearances'=career.value->'appearances' as appearances_agree,
    i.trusted->'goals'=member.value->'goals'
      and i.trusted->'goals'=career.value->'goals' as goals_agree,
    i.trusted->'assists'=member.value->'assists'
      and i.trusted->'assists'=career.value->'assists' as assists_agree,
    i.trusted->'averageRating'=member.value->'averageRating'
      and i.trusted->'averageRating'=career.value->'averageRating' as rating_agree,
    i.trusted->'playerOfTheMatch'=member.value->'playerOfTheMatch'
      and i.trusted->'playerOfTheMatch'=career.value->'playerOfTheMatch' as motm_agree
  from public.ea_member_polls poll
  cross join lateral jsonb_array_elements(case when jsonb_typeof(poll.member_stats)='array'
    then poll.member_stats else '[]'::jsonb end) member
  cross join lateral jsonb_array_elements(case when jsonb_typeof(poll.career_stats)='array'
    then poll.career_stats else '[]'::jsonb end) career
  where poll.club_id=i.club_id and member.value->>'gamertag'=i.gamertag
    and career.value->>'gamertag'=i.gamertag
  order by poll.observed_at desc,poll.id desc limit 1
) observation on true
order by w.name, i.character_name;
```

Backfill eligibility is a release gate for the nine players. On the staging
copy, run the migration and compare the resulting `ea_reported` rows with these
observations and the five values below. A missing row or field is not zero and
must not be filled from the archive. If a valid, unambiguous identity lacks a
qualifying saved poll, use the existing authorized EA refresh workflow only
after verifying its publication/notification safeguards; repeat the staging
rehearsal. Never force identity merges or edit snapshots to pass the check.
Reference values are a December 26, 2026 snapshot; later observations can be
larger or otherwise differ legitimately:

| Player | Apps | Goals | Assists | Rating | MOTM |
|---|---:|---:|---:|---:|---:|
| Ramirez | 696 | 1108 | 485 | 8.1 | 231 |
| La Bomba | 598 | 415 | 545 | 7.5 | 40 |
| Ace | 501 | 256 | 251 | 7.1 | 23 |
| Faye | 377 | 318 | 212 | 7.2 | 31 |
| E. Sosa | 165 | 31 | 57 | 6.6 | 1 |
| S. tetsukabe | 473 | 15 | 1 | 5.9 | 15 |
| Coquiling | 102 | 0 | 0 | 6.6 | 1 |
| D. Gomez | 85 | 0 | 6 | 7.1 | 2 |
| El Doctor | 24 | 0 | 0 | 6.8 | 0 |

## Migration and post-migration checks

The reported pending file is `20270105000000_v202_ea_cumulative.sql`, **only if**
all prerequisites including `20270104000000_v201_public_accuracy.sql` are
already fully present. If V2.0.1 or an earlier prerequisite is absent or partly
applied, stop and establish the exact ordered recovery plan; do not blindly
rerun historical SQL. In particular V2.0.1 alone does not provide the V2.0.2
public reporting restrictions.

After approval and a successful rehearsal, apply the complete pending file in
one explicit transaction through the SQL Editor (`BEGIN`, a locally appropriate
`SET LOCAL lock_timeout` and `statement_timeout`, file contents, `COMMIT` in one
execution). Confirm the editor's transaction behavior in staging first. On any
error, verify rollback and catalog state; do not blindly rerun partial renames.
The backfill and synchronous identity trigger can hold locks or extend/fail
worker polls. Schedule an appropriate quiet window and monitor worker errors;
non-interruption cannot be guaranteed from local tests.

```sql
select p.username, i.character_name, s.source, s.matches_played, s.goals, s.assists,
  s.ea_average_rating, s.ea_man_of_the_match, s.as_of
from public.player_career_stats s
join public.players p on p.id=s.player_id
left join public.ea_player_identities i on i.club_id=s.club_id and i.player_id=s.player_id
where s.club_id=(select id from public.clubs
  where external_club_id='55725' and platform='common-gen5')
  and s.source in ('ea_reported','bot_tracked')
order by coalesce(i.character_name,p.username), s.source;

select i.character_name,
  profile.payload->'eaReported' as ea_reported,
  profile.payload->'stats' as archive_stats
from public.ea_player_identities i
cross join lateral public.public_get_player_profile(i.player_id,'all',null,null) as profile(payload)
where i.club_id=(select id from public.clubs
  where external_club_id='55725' and platform='common-gen5')
order by i.character_name;
```

Compare all nine rows with qualifying observations, preserve the pre-existing
`bot_tracked` rows, check actual observation timestamps and ensure the sources
are never summed. Repeat the grant/RLS inventory and compare it with the staging
allowlist. Separately test anonymous HTTP calls with the publishable key, not an
owner/service key. Test a known other-club player and match on staging; production
public calls must not reveal their data.

## Deployment and recovery

1. Deploy the validated bot revision first; retain existing environment and
   credentials. Verify lock ownership, health, archive ingestion and the next
   authorized EA refresh, including replacement rather than duplicate totals.
   Do not send notifications or publish as a deployment test.
2. Deploy the validated website revision with the publishable Supabase key and
   both demo flags disabled. Check anonymous overview, squad, profile,
   leaderboards, comparisons and archived period views on desktop/mobile.
   Confirm authenticated admin access, unauthorized rejection, role isolation,
   source labels and no operational or other-club data in public responses.
3. If the website or worker fails, restore its previous deployment artifact.
   Pause publishing through the established emergency procedure before any
   worker rollback and preserve existing restrictions. If the database causes a
   security issue, restrict public RPC/HTTP access immediately through the
   approved incident process; do not restore V2.0.1's less-restricted reporting
   functions to anonymous access.
4. Database recovery requires a DBA-reviewed, rehearsed corrective migration or
   point-in-time restore. A full restore can discard matches and other writes
   collected after the recovery point; reconcile them first. Do not drop columns,
   revert functions or restore a backup blindly while the worker is active.

Unverified current roster members without archive-linked identities, unsupported
EA metrics, cross-club career scope and awards without sufficient finalized
evidence remain intentionally unavailable; they are not deployment blockers
unless the nine-player or security gates above fail.
