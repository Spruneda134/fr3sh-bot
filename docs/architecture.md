# Architecture and runtime lifecycle

The production entry point is `npm start` (`dist/src/index.js`). It requires Supabase, a club identity, an established baseline, and an exclusive database worker lock before scheduling work. Polling, publishing, weekly reporting, notification delivery, lock renewal, and external heartbeat checks are separate loops. The notification processor has its own timer and does not run inside the X publishing queue.

## Provider and persistence flow

1. The polling job requests EA Clubs data, normalizes observations, and reconciles persisted match coverage.
2. The Supabase repository persists state; validated events are prepared as verified copy and enqueued through PostgreSQL RPC functions. OpenAI is optional and uses the existing deterministic template fallback.
3. The publishing loop atomically claims queue work and prepares optional graphics before posting. OAuth refresh, media upload and publication are distinct provider operations. Ambiguous publication outcomes are held for review rather than blindly resent.
4. Operational incidents enqueue immutable notification payloads. A worker loop claims eligible outbox items and sends them via Resend with stable idempotency keys and bounded retries.

## Runtime integration points

- `src/index.ts`: creates production providers, connects metric and operational-event sinks, schedules loops, confirms lock ownership, gates Healthchecks.io, starts notifications, and drains work on shutdown.
- `src/observability/runtime.ts`: creates separate Supabase repositories for business and observability work. The operational repository uses uninstrumented, 10-second-bounded fetch; a serialized dispatcher allows at most 256 queued metrics plus one in flight and logs dropped metrics if full.
- `src/observability/instrument-fetch.ts`: records per-network-attempt metrics for EA, Supabase, X publishing/OAuth, media, OpenAI and Healthchecks. Request labels are fixed operation names; request URLs, headers, credentials and response bodies are not persisted. All internal health, metric, incident and notification RPCs also bypass Supabase instrumentation as defense in depth.
- `src/database/client.ts` and `src/database/factory.ts`: inject the worker's instrumented fetch into the business Supabase client, covering actual RPC/REST attempts including SDK retries and HTTP status/rate-limit responses. The X OAuth token store uses the same fetch.
- `src/observability/incident-manager.ts`: evaluates provider metrics, explicit runtime signals, queue state, coverage state and weekly-report outcomes against configured thresholds. Evaluations for a fingerprint are coordinated; unsuccessful recovery lookups are limited to one per minute per fingerprint.
- `src/observability/notification-processor.ts`: processes the outbox independently, records Resend acceptance, schedules retries and treats expired/ambiguous delivery leases conservatively.
- `src/observability/heartbeat.ts`: sends bounded external pings only in production when not dry-running, with fresh lock ownership and progressing essential loops.

Telemetry writes are best effort. Metric persistence uses additional Supabase requests but cannot trigger another metric or incident evaluation. If the queue is full, metrics and any detection based solely on those dropped metrics may be lost; monitor the warning logs. If the database is completely unavailable, the worker cannot persist its own database incident until storage recovers. Normal backoff, empty queues, inactive periods, successful fallbacks and legitimate no-eligible-match report suppression are not incidents.
