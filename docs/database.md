# Database and migration

Apply migrations manually in the existing numeric order. The V1.3 migration is:

`supabase/migrations/20261220000000_observability_v130.sql`

It adds worker health, hourly API metric buckets, operational incidents and a notification outbox. It enables RLS and restricts public/authenticated access. It does not rewrite match, event or publication history.

The RPC functions are executable by `service_role`; direct table access and function execution are revoked from `anon` and `authenticated`. Notification payloads (including recipient addresses and rendered content) are omitted from notification diagnostic results.

The migration and RPC behavior are tested by loading all migrations into an isolated PGlite PostgreSQL-compatible database. Tests cover metrics, health, incident upsert/deduplication, notification claim/complete, idempotency and grants. This does not substitute for reviewing the migration against a production backup or a staging Supabase project.

The migration is additive. Do not apply it to production until the deployment window has been approved; see the [deployment steps](deployment.md).
