# Production deployment

Deploy one always-on Node.js 22+ worker process. Multiple replicas are not required; the database lock rejects a second worker, but production orchestration should still keep one active instance.

## Release procedure

1. Build and validate the release in CI or a staging checkout:

   ```powershell
   npm ci
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```

2. Stop the existing worker gracefully and confirm it releases its lock. Preserve the existing database and token-encryption key.
3. Review and apply `supabase/migrations/20261220000000_observability_v130.sql` to the intended Supabase project using the approved migration process. Apply earlier migrations first. Do not apply production migrations without an approved change window and backup.
4. Set the required production variables from [configuration](configuration.md) in the host's secret manager. Do not place secrets in source control or build arguments.
5. Deploy the build artifact and run `npm start` under a process supervisor configured for automatic restart and graceful `SIGTERM`.
6. Confirm the single worker starts, obtains the database lock, and reports health:

   ```powershell
   npm run bot:health
   npm run bot:incidents
   npm run bot:metrics
   npm run bot:check-api
   ```

7. Leave `BOT_ENABLED=false` and `DRY_RUN=true` until X authorization, account permissions, approved graphic previews, queue state and live-publishing approval have been verified. Only an authorized operator should enable live publishing by setting `BOT_ENABLED=true` and `DRY_RUN=false`.
8. Enable Resend and Healthchecks.io only after their credentials, recipients and provider-side checks are configured. Validate notification formatting with `npm run bot:preview-notifications`; that command is offline.

This repository does not include a deployment provider manifest or apply the migration automatically. The deployment host must keep Supabase credentials and the X token-encryption key persistent and confidential.
