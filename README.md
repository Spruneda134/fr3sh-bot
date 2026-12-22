# Fr3sh FC | Autonomous Sports Media & Publishing Platform

Fr3sh FC is a portfolio project for reliable sports-media automation. Its TypeScript worker ingests EA Sports FC Clubs data, reconciles match coverage, detects verified events, renders branded graphics, prepares social copy, and publishes through a durable X queue. Operational health, incidents, and email notifications are designed as first-class parts of the runtime rather than an afterthought.

**Live project:** [https://x.com/fr3shfc](https://x.com/fr3shfc)

The design emphasizes safe retries, persistent state, evidence-aware reporting, and clear handling of ambiguous external outcomes. Production credentials and deployments are intentionally not included in this repository.

## Key features

- Adaptive match polling and persistent outage reconciliation
- Deterministic event detection and idempotent match ingestion
- Automated Sharp/Fontkit graphics rendering
- AI-assisted captions with deterministic template fallbacks
- OAuth 2.0 X authentication with encrypted persistent tokens
- Database-backed queue leases, worker locking, retries and review states
- Publication safeguards, rate-limit handling and match coverage checks
- Supabase health, API metrics, incident history and operational notification storage
- Optional Resend operational email notifications
- Optional Healthchecks.io independent worker availability monitoring

## V1.5 manual sessions and expanded analytics

- Manual session command integration is incomplete and disabled; do not deploy this V1.5 work.
- Player standouts add successful passes and aggregate pass accuracy when the archive proves the fields are complete. Interceptions remain withheld because their event-ID meaning is unverified.
- The experimental overall performance award is not production-ready: match-level roles and missing-stat handling require further work and fairness validation.
- New EA ingestions retain each player's position for that match in sanitized match metadata. Earlier archived matches lack this evidence; the player's latest profile position must not be used as a historical substitute. The V1.5 migration exposes the new `matchPosition` field to archive readers.
- The additive migration is `supabase/migrations/20261225000000_v150_manual_sessions_player_analytics.sql`. It is not applied by this repository automatically.

## V1.6.1 weekly reporting

Weekly reports remain automatic at the configured Monday time. Withheld periods are reevaluated in rotation, with a newly due report taking priority. Manual approval is a fallback, not a prerequisite. For a database already on V1.6, the additive migration is `supabase/migrations/20261230000000_v161_weekly_coverage.sql`. Verify migration history first and never rewrite an applied migration. The evidence fingerprint changes: existing previews and unprocessed approvals require fresh review, and already queued approved posts will be held for review rather than published on stale evidence.

An administrator requests a worker-generated preview, reviews the listed gaps, cumulative discrepancies, archived matches, rankings and intended posts, then explicitly confirms that preview. Only classified historical completeness issues can be reviewed; current failures, unclassified discrepancies and invalid match or player data still block approval. The lock-owning worker rechecks the evidence and independently validates the reporting period, reconciliation, timestamps, match minimums and public copy. Changed evidence requires a new preview. Both posts and the graphic disclose incomplete coverage, and the standalone post does not award Man of the Week. Existing dry-run, bot enablement, rate limits and publication safeguards still apply. The recap cannot fall back to text if its graphic is unavailable.

Preview regeneration uses `supabase/migrations/20261231000000_weekly_preview_regeneration.sql` after V1.6.1. The worker renders the actual recap graphic without uploading or publishing it; the dashboard requires a new confirmation after regeneration. The approved graphic is verified again before upload. Existing previews without a graphic must be regenerated. Existing incomplete posts queued with the old disclosure are held for operational review rather than silently rewritten or published; published posts and audit history are unchanged. Public incomplete recaps use "Based on recorded matches."

Persistent historical gaps or discrepancies do not by themselves prove coverage of a later week. The worker records a continuous verified coverage interval only from clean, timestamp-verified successive club-counter comparisons; changing discrepancies, timestamp policy, new gaps or failures break that interval. Later automatic reports can use it only if it spans the entire week and player synchronization is current through the period. The queue checks the proof again before publication. Evidence collection begins with the upgraded worker and does not retroactively certify older weeks. Gap records and cumulative counters are not reset by reporting or approval.

The existing settings `POST_WEEKLY_RECAPS`, `POST_WEEKLY_STANDOUTS`, `GRAPHICS_ENABLED` and `WEEKLY_RECAP_GRAPHICS_ENABLED` must all be enabled to prepare an approval. No new runtime environment variables are required. The worker checks for work approximately once per minute; queue expiry starts when the pair is queued, not at the historical week. A short database table lock protects the evidence-to-queue transaction. Before any deployment, rehearse the migrations, lock contention, real Supabase roles, recovery and paused publication in isolated staging.

## Generated graphic examples

These are real outputs from the local fixture preview commands; they use synthetic fixture data, not live club results.

| Full-time result | Promotion | Relegation |
|---|---|---|
| ![Generated full-time result graphic](docs/images/full-time-result.webp) | ![Generated promotion graphic](docs/images/promotion.webp) | ![Generated relegation graphic](docs/images/relegation.webp) |

| Session recap | Weekly recap |
|---|---|
| ![Generated session recap graphic](docs/images/session-recap.webp) | ![Generated weekly recap graphic](docs/images/weekly-recap.webp) |

## System architecture

```mermaid
flowchart LR
  EA[EA Clubs API] --> Poll[Adaptive poll and reconcile]
  Poll --> DB[(Supabase PostgreSQL)]
  DB --> Detect[Validate facts and detect events]
  Detect --> Copy[Generate verified copy]
  Copy <--> OpenAI[OpenAI, optional; template fallback]
  Copy --> Queue[Durable X publication queue]
  Queue --> Publish[Leased publisher]
  Publish --> X[X publish API]
  Publish --> Media[X media upload API]
  Worker[Locked production worker] --> Health[Worker health and loop progress]
  EA --> Metrics[Provider metrics]
  DB --> Metrics
  X --> Metrics
  Media --> Metrics
  OpenAI --> Metrics
  Resend --> Metrics
  Health --> Incidents[Threshold-based incidents]
  Metrics --> Incidents
  Detect --> Incidents
  Incidents --> Outbox[Independent notification outbox]
  Outbox --> Resend[Resend, optional]
  Worker --> HC[Healthchecks.io, optional]
```

## Data ingestion and event processing

The single lock-owning worker uses a baseline established by the operator, stores match-processing state transactionally, and creates deterministic event IDs. Reconciliation compares persisted observations and coverage before reporting season or weekly state. The bot does not treat EA as proof of complete historical career coverage.

## Reliability and fault tolerance

- Atomic repository operations through Postgres RPC functions
- Database-backed single-worker locking and heartbeat leases
- Queue processing leases with ambiguous-publication review states
- Deterministic deduplication and publication validation
- Missing-data safeguards and coverage-aware reporting
- Adaptive backoff, bounded retries and rate-limit handling
- Persistent health records and incident deduplication
- Durable notification outbox processed independently from X publishing
- Healthchecks pings only while the worker lock is fresh and essential loops are progressing

Exactly-once external X publication is not guaranteed. Ambiguous outcomes require manual verification.

## Monitoring and observability

The production worker records health, hourly API metrics, incidents and notification state in Supabase. Provider metrics cover individual EA, Supabase, X publishing/OAuth, media upload, OpenAI, Resend and Healthchecks.io attempts. Internal operational database work uses a separate uninstrumented client; telemetry persistence is best effort and bounded. If Supabase is completely unavailable, the worker cannot persist its own database outage incident until connectivity returns. See [monitoring](docs/monitoring.md) for request-volume estimates and treatment of the historical incident-lookup metrics.

Automatic detection uses the `INCIDENT_*` settings in `.env.example`. Signals include sustained provider failures or rate limits, X authorization and uncertain-publication outcomes, lock loss, graphics failures, queue backlogs, coverage gaps, and weekly report delays or coverage suppression. Expected backoff, empty queues, normal inactivity, successful fallbacks and weekly reports withheld only for too few eligible matches are not treated as incidents.

Commands:

```powershell
npm run bot:status
npm run bot:health
npm run bot:incidents
npm run bot:metrics
npm run bot:preview-notifications
npm run bot:test-notification
npm run bot:check-api
```

Test notification delivery with `npm run bot:test-notification -- --confirm` only after notifications are configured.

## Technology stack

TypeScript, Node.js 22, PostgreSQL, Supabase, OpenAI, Sharp, Fontkit, X API, OAuth 2.0, Pino, Zod, Vitest, Resend and Healthchecks.io.

## Testing and development

Requirements: Node.js 22+.

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

The production worker requires valid Supabase configuration and an established baseline. Safe local mock validation:

```powershell
$env:FC_DATA_PROVIDER='mock'
$env:DRY_RUN='true'
$env:BOT_ENABLED='false'
npm run bot:once
npm run bot:preview-graphics
npm run bot:preview-recaps
npm test
npm run typecheck
npm run lint
npm run build
```

Unix equivalents:

```bash
cp .env.example .env
npm test
```

## Documentation

- [Database migrations and publishing policy](docs/database.md)
- [Architecture and runtime lifecycle](docs/architecture.md)
- [Configuration and required environment variables](docs/configuration.md)
- [Production deployment](docs/deployment.md)
- [Operations runbook](docs/operations-runbook.md)
- [Monitoring, incidents and notifications](docs/monitoring.md)

## Operations dashboard

The separate [Fr3sh FC Operations & Observability Dashboard](https://github.com/Spruneda134/fr3sh-admin) is intended for Vercel. It reads through dedicated dashboard RPCs and can request club-scoped runtime configuration and billing mutations; it must not receive the bot's service-role credentials.

The V1.4 migrations have been exercised in PGlite, including a database-preserving worker restart and incident/recovery notification deduplication. A production-like isolated Supabase rehearsal with real grants, RLS, concurrency and representative existing data remains a **deployment gate**. Once the unapplied runtime migration is available, the worker reads club-scoped configuration at startup and approximately every 60 seconds. Publishing starts paused until the first successful read. Environment `BOT_ENABLED=false` and `DRY_RUN=true` constrain runtime overrides; changes cannot recall an X request already submitted. Refresh failures retain the previous snapshot, and rejected revisions retain the prior effective state. Constructor-bound dashboard overrides marked `restart_required` are not applied even after restart; configure those values in the worker environment instead.

Automatic budget evaluation and notifications, reconciliation, forecasts and provider billing integrations are deferred to V1.5 and do not gate the frozen V1.4 core. Manual USD expense and budget records are optional; entries can overlap and provider coverage is incomplete, so no complete spending or remaining-budget total is presented. The provisional budget evaluation RPC fails explicitly. Do not apply the V1.4 migrations or deploy until the staging gate and approval are complete. The companion dashboard README contains the migration order, administrator provisioning and conditional coordinated deployment/rollback checklist.

## Known limitations

- EA endpoints are community-documented and may change.
- EA match and player history is incomplete and cannot be treated as a complete club or player career.
- External provider outages cannot make previously unavailable historical data observable.
- Ambiguous X responses require manual verification.

## Author

Developed by **Salvador Pruneda**.
