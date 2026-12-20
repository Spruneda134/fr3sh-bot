# Monitoring

## Operational incidents

The worker automatically evaluates EA failures, Supabase operation failures, final X authorization failures, uncertain X publication outcomes, repeated graphic failures, sustained X rate limits, persistent queue backlogs, persisted match-coverage gaps, weekly coverage suppression/delay and unexpected lock loss. Active incidents are deduplicated by club and fingerprint; repeated observations update an active incident rather than creating duplicate alerts. Recovery requires successful provider work, recovered coverage, cleared queue thresholds or a completed/legitimately suppressed report, as appropriate.

A complete Supabase outage can prevent its own incident and telemetry from being persisted. Review logs and provider status during the outage, then verify recorded state after connectivity returns.

## Supabase request volume and historical metrics

The worker separates operational database calls from instrumented business calls. Internal health, metric, incident and outbox RPCs are not instrumented. The metric dispatcher serializes persistence and evaluation with a maximum of 256 queued items; when it fills, it logs dropped metrics. Recovery lookups are limited to at most one per fingerprint per minute. Metrics and threshold detection based on dropped items are incomplete; investigate repeated queue-full warnings.

An isolated 10-minute worker simulation with default 15-second queue checks, notifications and Healthchecks enabled produced:

| Scenario | Supabase requests per minute | Conditions |
|---|---:|---|
| Inactive club | 27 | Publishing disabled; empty outbox |
| Active polling, unresolved incident | 41.7 | Publishing enabled, empty X queue; one incident email |
| EA outage | 40 | First four minutes after startup, one-minute test polling, including alert processing |

These are observed test averages, not quotas. Real request volume varies with polling mode, queued work, provider retries, feature configuration and reconciliation. Each business request normally adds one metric-persistence RPC. The lock renews every 30 seconds; queue checks run every 15 seconds by default; idle notification claims run every 30 seconds. An alert or recovery adds incident/outbox RPCs and one Resend request. A startup burst and notification processing may temporarily exceed the averages.

The incident-lookup feedback loop in the previous release can inflate historical `supabase` / `rpc.bot_get_incidents` hourly buckets. Do not delete those rows. An authorized operator can identify the affected buckets with a read-only query, replacing the UTC bounds and club ID with the actual deployment interval:

```sql
select bucket_start_at, club_id, service, operation, requests, failed
from api_metric_buckets
where club_id = '<club-id>'
  and service = 'supabase'
  and operation = 'rpc.bot_get_incidents'
  and bucket_start_at >= '<start-utc>'::timestamptz
  and bucket_start_at < '<end-utc>'::timestamptz
order by bucket_start_at;
```

In reports, exclude those identified rows, or mark the entire affected hour as contaminated if using aggregate totals. This is a reporting filter only; it does not change historical data or the match coverage gap. `bot:metrics` returns stored rows unchanged, so apply the exclusion in downstream reporting.

## Resend

Create a Resend account, verify a sending domain, configure `NOTIFICATION_FROM_EMAIL`, and add administrator addresses to `NOTIFICATION_TO_EMAILS`. Notification delivery is opt-in and defaults to disabled.

Use `npm run bot:preview-notifications` for local examples; it makes no provider request. A live test requires `NOTIFICATIONS_ENABLED=true` and `npm run bot:test-notification -- --confirm`, which sends a controlled email. The production worker processes the notification outbox on its own loop, separately from publishing. Temporary failures receive bounded exponential retries with a stable idempotency key. Permanent errors fail; ambiguous outcomes and expired processing leases require manual review rather than unsafe redelivery.

The outbox stores immutable rendered content and recipient addresses for retry. Restrict database access accordingly. The daily limit, cooldown, minimum severity and retry ceiling are controlled by `NOTIFICATION_*` settings. The worker checks an empty outbox every 30 seconds and resumes the 5-second interval while processing items.

## Healthchecks.io

Create a private ping check with a 1-minute period and 3-minute grace period. Set `HEALTHCHECKS_PING_URL` and enable `HEALTHCHECKS_ENABLED=true`. Pause the monitor during planned maintenance according to the provider's maintenance controls.

EA outages do not mean the worker process disappeared. Only the active production lock owner pings. Pings stop when the lock becomes stale/lost, essential poll or queue loops stall, the process is shutting down, or dry-run is enabled. Requests have a 10-second bound. Individual provider outages do not by themselves imply that the worker stopped.
