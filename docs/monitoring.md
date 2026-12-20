# Monitoring

## Operational incidents

The worker automatically evaluates EA failures, Supabase operation failures, final X authorization failures, uncertain X publication outcomes, repeated graphic failures, sustained X rate limits, persistent queue backlogs, persisted match-coverage gaps, weekly coverage suppression/delay and unexpected lock loss. Active incidents are deduplicated by club and fingerprint; repeated observations update an active incident rather than creating duplicate alerts. Recovery requires successful provider work, recovered coverage, cleared queue thresholds or a completed/legitimately suppressed report, as appropriate.

A complete Supabase outage can prevent its own incident and telemetry from being persisted. Review logs and provider status during the outage, then verify recorded state after connectivity returns.

## Resend

Create a Resend account, verify a sending domain, configure `NOTIFICATION_FROM_EMAIL`, and add administrator addresses to `NOTIFICATION_TO_EMAILS`. Notification delivery is opt-in and defaults to disabled.

Use `npm run bot:preview-notifications` for local examples; it makes no provider request. A live test requires `NOTIFICATIONS_ENABLED=true` and `npm run bot:test-notification -- --confirm`, which sends a controlled email. The production worker processes the notification outbox on its own loop, separately from publishing. Temporary failures receive bounded exponential retries with a stable idempotency key. Permanent errors fail; ambiguous outcomes and expired processing leases require manual review rather than unsafe redelivery.

The outbox stores immutable rendered content and recipient addresses for retry. Restrict database access accordingly. The daily limit, cooldown, minimum severity and retry ceiling are controlled by `NOTIFICATION_*` settings.

## Healthchecks.io

Create a private ping check with a 1-minute period and 3-minute grace period. Set `HEALTHCHECKS_PING_URL` and enable `HEALTHCHECKS_ENABLED=true`. Pause the monitor during planned maintenance according to the provider's maintenance controls.

EA outages do not mean the worker process disappeared. Only the active production lock owner pings. Pings stop when the lock becomes stale/lost, essential poll or queue loops stall, the process is shutting down, or dry-run is enabled. Requests have a 10-second bound. Individual provider outages do not by themselves imply that the worker stopped.
