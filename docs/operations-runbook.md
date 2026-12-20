# Operations runbook

## First checks

- Health: run `npm run bot:health`; check lock freshness, worker state, poll/queue progress and backoff.
- Incidents: run `npm run bot:incidents`; inspect category, latest occurrence and resolution state.
- Metrics: run `npm run bot:metrics` (or `npm run bot:metrics -- --7d`) and compare provider failures, latency and rate limits.
- API setup: run `npm run bot:check-api`; verify configuration and provider access without publishing.

## Common incidents

- **EA connectivity:** verify EA provider status and club/platform configuration. Allow adaptive backoff; a successful poll is required to resolve the incident.
- **X authorization:** run `npm run bot:auth` through the controlled operator flow, ensure the token encryption key is unchanged, and verify X account/media scopes with `npm run bot:check-api`.
- **Uncertain X publication:** check the public account timeline before changing or retrying any `requires_review` queue item. Exactly-once publication is not guaranteed.
- **Queue backlog:** inspect eligibility, retry scheduling, age, daily limits and rate limits. Empty queues are normal.
- **Coverage/weekly reporting:** review persisted reconciliation gaps and the weekly report's suppression reason. A report withheld solely because too few eligible matches exist is expected.
- **Notifications:** inspect outbox state and provider acceptance, not merely worker logs. `requires_review` indicates that redelivery could duplicate an email.
- **Database outage:** restore Supabase connectivity before treating incident resolution as confirmed. Operational metrics/incidents cannot be persisted while the database is unavailable.
- **Worker lock loss:** confirm the old process has stopped before restarting; the worker exits rather than risk concurrent publishing.

During planned maintenance, stop the worker gracefully and pause the Healthchecks.io check using the provider's maintenance controls.
