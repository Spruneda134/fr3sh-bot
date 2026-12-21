# Production deployment

Deploy one always-on Node.js 22+ worker process. Multiple replicas are not required; the database lock permits only one active worker.

During a rolling deployment, the replacement waits up to 180 seconds for the `fr3sh-bot-worker` lock, retrying with backoff from 1 to 10 seconds. It starts no polling, publishing, session-command or notification loops before acquiring the lock. The 120-second lease is normally renewed every 30 seconds; an unresponsive worker's lease can expire naturally. Persistent contention causes a logged startup timeout and exit code 1. Never manually remove or overwrite an unexpired lock to accelerate deployment.

Configure Railway to send SIGTERM and allow enough shutdown grace for the longest in-flight operation and lock release. The old worker stops scheduling new work and continues renewing its lease while operations drain. Configure startup health checks and deployment timeouts to allow at least the 180-second acquisition window plus initialization and request time, and ensure the old deployment is signaled to stop rather than kept running indefinitely. If the host forcibly kills a worker, the replacement may need to wait for lease expiry; ambiguous publications remain subject to the existing review protections. A database outage or a process paused beyond its lease cannot be fenced by the worker lock alone.

For the first rollout from commit `14f18aa204ba2b2b64ac9115bc7e5678aa02e47a`, stop the old worker and wait for its process to exit before starting the replacement: that version does not renew its lease while draining and may release the lock before all lifecycle work finishes. The improved rolling handover applies once the old worker also runs the new version.

## Release procedure

1. Build and validate the release in CI or a staging checkout:

   ```powershell
   npm ci
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```

2. Stop the existing worker gracefully and confirm it releases its lock, or use a rolling deployment with the handover settings above. Preserve the existing database and token-encryption key.
3. Before starting the worker, review and apply the pending migrations through [`20261227000000_v152_worker_state_permissions.sql`](../supabase/migrations/20261227000000_v152_worker_state_permissions.sql) in order using the approved migration process. Confirm the existing `bot_get_state(jsonb)` function owner can read the referenced tables and bypass their RLS, as expected for the protected RPC owner; replacing the function does not change its owner. Do not grant the service role direct access to the protected session tables. Apply production migrations only with an approved change window and backup.
4. Set the required production variables from [configuration](configuration.md) in the host's secret manager. Do not place secrets in source control or build arguments.
5. Deploy the build artifact and run `npm start` under a process supervisor configured for automatic restart and graceful `SIGTERM`.
6. Confirm the single worker starts, obtains the database lock, completes initialization without permission errors, and reports health:

   ```powershell
   npm run bot:health
   npm run bot:incidents
   npm run bot:metrics
   npm run bot:check-api
   ```

7. Leave `BOT_ENABLED=false` and `DRY_RUN=true` until X authorization, account permissions, approved graphic previews, queue state and live-publishing approval have been verified. Only an authorized operator should enable live publishing by setting `BOT_ENABLED=true` and `DRY_RUN=false`.
8. Enable Resend and Healthchecks.io only after their credentials, recipients and provider-side checks are configured. Validate notification formatting with `npm run bot:preview-notifications`; that command is offline.

This repository does not include a deployment provider manifest or apply the migration automatically. The deployment host must keep Supabase credentials and the X token-encryption key persistent and confidential.
