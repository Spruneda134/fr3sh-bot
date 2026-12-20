# Configuration

See the complete, commented variable list and safe defaults in [`.env.example`](../.env.example). Copy it to `.env` only for local development; never commit `.env`.

## Required for the production worker

- `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (service-role key); the worker refuses to use in-memory storage.
- `CLUB_ID` and `CLUB_PLATFORM` to select the persisted club identity.
- `FC_DATA_PROVIDER=ea` plus a valid EA club ID/platform for EA polling.
- `NODE_ENV=production` for production notification/heartbeat integrations.
- A baseline established once with `npm run bot:init-baseline -- --confirm`.

X credentials (`X_CLIENT_ID`, `X_CLIENT_SECRET`) and a stored, encrypted OAuth token (`X_TOKEN_ENCRYPTION_KEY`) are required to publish. The token encryption key must be securely retained across restarts. Media publication also requires the account's media-upload permission. Publishing is disabled by default: live posting requires both `BOT_ENABLED=true` and `DRY_RUN=false`.

## Optional integrations

- OpenAI: `AI_GENERATION_ENABLED=true` and `OPENAI_API_KEY`; deterministic template fallback remains available.
- Resend: set `NOTIFICATIONS_ENABLED=true`, `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL` and comma-separated `NOTIFICATION_TO_EMAILS`. Delivery is production-only and is disabled by default.
- Healthchecks.io: set `HEALTHCHECKS_ENABLED=true` and `HEALTHCHECKS_PING_URL`. Pings are production-only, suppressed in dry-run, and require fresh lock ownership and progressing essential loops.
- `OBSERVABILITY_ENABLED=true` enables metrics and operational incidents; it defaults to true. `METRICS_RETENTION_DAYS` controls metric retention.

Thresholds and limits are configurable in `.env.example`: `INCIDENT_EA_FAILURE_THRESHOLD`, `INCIDENT_GRAPHICS_FAILURE_THRESHOLD`, `INCIDENT_RATE_LIMIT_THRESHOLD`, `INCIDENT_QUEUE_BACKLOG_THRESHOLD`, `INCIDENT_QUEUE_BACKLOG_DURATION_MINUTES`, `INCIDENT_WEEKLY_REPORT_DELAY_MINUTES`, and the `NOTIFICATION_*` settings. Defaults are respectively 3, 3, 3, 20, 15 minutes, 180 minutes, warning severity, 60-minute cooldown, 20 notifications/day and 5 attempts.
