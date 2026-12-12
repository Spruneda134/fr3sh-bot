# Fr3sh FC Autonomous Twitter Bot

A standalone Node.js/TypeScript background worker that polls Clubs match data, detects verified achievements, queues tweets, and publishes them to an authorized Fr3sh FC X account.

## Data availability

FC 27 is not currently in a live, validated API environment. The EA endpoint structure below is community-documented and unverified for FC 27:

- `clubs/search`
- `clubs/matches`
- `clubs/overallStats`
- `members/stats`
- `members/career/stats`

The reported base URL is `https://proclubs.ea.com/api/fc`. Authentication, parameter names, response schemas, and platform identifiers must be verified with an authorized provider. The EA integration returns HTTP 403 as an error and never attempts to bypass access restrictions. Club name searches are not used to guess identity; `CLUB_ID` and `CLUB_PLATFORM` are required.

## Local setup

1. Install Node.js 22 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env`.
4. Use mock mode for local work:

```powershell
FC_DATA_PROVIDER=mock DRY_RUN=true BOT_ENABLED=false npm run bot:once
```

```powershell
npm run bot:dry-run
npm run bot:simulate
npm test
npm run typecheck
npm run build
```

## Supabase

Create a Supabase project and apply `supabase/migrations/20261212000000_initial_schema.sql` with the SQL editor or Supabase CLI. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` using a backend-only `sb_secret_` key. The project requires `@supabase/supabase-js` 2.120.0 or newer for new-format secret API keys. Keep the key only on the worker and never expose it to browser or public services.

The in-memory repository (`MemoryRepository`) is used only by tests, simulations, and the isolated commands (`bot:once`, `bot:dry-run`, `bot:seed`, `bot:simulate`, `bot:preview-tweets`, `bot:inspect-club`, `bot:check-api`). The worker (`npm start`), `bot:status` and `bot:init-baseline` always use `SupabaseRepository`; if `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `CLUB_ID` or `CLUB_PLATFORM` are missing, or the database is unreachable, they fail instead of falling back to memory.

### Persistent storage

Run these migrations **manually**, in order, in the Supabase SQL editor (nothing runs them automatically):

1. `20261212000000_initial_schema.sql`
2. `20261212010000_x_oauth_tokens.sql`
3. `20261212020000_persistent_repository.sql` - adds nullable player stats (missing stats are never stored as 0), match processing status, tweet-queue leases and publish-intent columns, `player_career_stats`, `worker_locks`, RLS, and the `bot_*` functions.
4. `20261212030000_club_achievements.sql` - adds `club_snapshots.anomalies`, goalkeeper clean-sheet columns on `player_career_stats` (backfilled from stored matches), the atomic `bot_process_snapshot` / `bot_get_snapshots` / `bot_get_record_rows` functions, and replaces `bot_complete_match`, `bot__ingest` and `bot_get_career_stats` so records are written in the same transaction as the match. It is additive and does not change existing rows other than the clean-sheet backfill. **Run it before starting a worker that includes achievement detection.**
5. `20261212040000_announcement_policy.sql` - adds `detected_events.suppressed_reason` and `tweet_queue.depends_on_event_id`, widens priority to 1-5, adds the `expired` queue status (old "expired before publication" skipped rows become `expired`), and replaces `bot_process_snapshot`, `bot_complete_match`, `bot_enqueue_event`, `bot_claim_tweet` and `bot_status`. Run it after migration 4.

### Announcement policy

Thresholds live in `src/config/performance.ts` and can be overridden with `PERFORMANCE_THRESHOLDS` (a JSON object, validated at startup; omitted keys keep defaults). Defaults: hat trick 3+ goals, five-goal 5, extraordinary goalscoring 6+, playmaking 3+ assists, exceptional attack 5+ goals+assists (both must be known), perfect rating 10.0, exceptional rating 9.5+ **with** support, goalkeeping 6+ saves, extraordinary goalkeeping 10+, passing at least 95% on 25+ attempts. Missing statistics are never treated as zero.

Support conditions for an exceptional (9.5+) rating (my choice; edit the config to change): goals+assists of 2+, 5+ saves, 5+ tackles, player of the match, or exceptional passing.

- **Priorities:** 1 promotions and major club milestones; 2 match results; 3 individual performances, relegations, records; 4 player milestones and streaks; 5 session recaps.
- **Volume:** every competitive match gets a result tweet. Ordinary individual performances are capped at the two strongest players per match (deterministic ranking). Extraordinary goalscoring/goalkeeping, major milestones and club-wide records are exempt. Suppressed events are still stored (with `suppressed_reason`) and their stats and records still update; they are never queued or sent to OpenAI.
- **Ordering:** match-linked announcements carry `depends_on_event_id` pointing at the result event and wait while that result is pending, retrying or processing. If the result fails, expires, is skipped or needs review, dependents are released, so nothing is blocked permanently. This is derived from stored rows and survives restarts.
- **Records:** *personal best* (a player's own best; never called a record), *club-wide individual record* (goals, assists, contributions, saves) and *club team record* are separate. All are "tracked records" seeded silently from the baseline, since full history is unavailable.
- **Milestones:** club goal milestones now include 2,000. Lower thresholds are never announced retroactively.
- **Streaks:** computed per match using only competitive matches up to and including that match, so batches never use later results. A streak needs a known earlier break to be confirmed. Overlapping win and unbeaten streaks are merged into one event.
- **Sessions:** friendlies are excluded unless `POST_FRIENDLY_MATCHES=true`. Recaps include record, goals, top scorer/assister, best average rating (minimum appearances), exceptional performances, and promotions/relegations only when snapshot-attributable (10-minute grace). Ties and missing stats are stated, not guessed.
- **Publishing failures:** a 401 triggers one forced token refresh and a single resend; a second 401 or any 403 is permanent: the item is marked `failed` (`auth_required`) and publishing pauses 30 minutes (in memory only) until you run `npm run bot:auth`. Rate limits are honoured; ambiguous outcomes go to `requires_review` and are never retried blindly. `bot:status` reports expired, suppressed, failed and skipped counts.
- `MAX_TWEETS_PER_DAY=25` and `MIN_SECONDS_BETWEEN_TWEETS=60` are unchanged.
- **Ranking and extra exemptions:** extraordinary playmaking (`assists.extraordinaryPlaymaking`, 6+) and extraordinary attacking contribution (`attack.extraordinaryContributions`, 8+ known goals+assists) are exempt from the two-player cap. Ordinary performances rank by strength = max(known goals+assists, saves/2), then rating, then number of achievements, then lead achievement type, then username and player id, so playmaking is not ranked below goalscoring.
- **AI result tweets:** ordinary passing percentages are not supplied (only for an exceptional passing achievement). A result tweet must not name players who get their own tweet (`separatelyAnnounced`) but may highlight others (`topPerformers`). `clubGoals` (Fr3sh FC) and `combinedGoals` (both teams) are separate facts, and example jokes from the personality prompt are rejected. The 80-200 weighted character length is a prompt target only; the 280 limit is the enforced one.
- **Polling errors:** failures back off exponentially (2 minutes base, 10 for HTTP 429, capped at 30). If a session timed out during an outage, it is closed and recapped before a new match starts a new session.

Every repository operation is one Postgres function call (`supabase.rpc`), so related writes are atomic and only the secret key can execute them (RLS is enabled and `anon`/`authenticated` are revoked).

- **Match ingestion:** matches are stored `pending` and flipped to `processed` in the same transaction that inserts their events, queue items, session and state. A crash before that commit leaves the match pending (never skipped); a retry cannot duplicate events because event IDs are deterministic and unique.
- **Publishing:** a worker claims one item with a lease, records `publish_started_at`, posts to X, then records the tweet. If the process dies after publishing began, the expired lease moves the item to `requires_review` and it is **never re-posted automatically**. Leases for items that never started return to the queue. Expired items are skipped.
- **Overlap protection:** `worker_locks` allows a single active worker (heartbeat every 30s); claims are additionally serialised in the database.
- **Persisted state:** activation time, last processed/detected match, polling mode, active session, backoff, failure counter, queue, published history and daily limits (counted from `published_tweets`). Timestamps are `timestamptz` (UTC).

### Historical baseline

EA exposes only recent matches, so the club's full history is **not** available. Initialize once before the first start:

```
npm run bot:init-baseline              # dry run: shows what would be stored
npm run bot:init-baseline -- --confirm # writes the baseline to Supabase
```

The baseline verifies the club identity, stores the available recent matches as `baseline` plus a club-stats snapshot, and sets the activation time. It creates no events, tweets, milestones, records, promotions or relegations. Only matches completed after activation are announced. Locally tracked career totals (`bot_tracked`) start at the first ingested match and are kept separate from EA-reported totals (`ea_reported`, currently not populated because EA does not provide them). The worker refuses to start without a baseline.

### Achievements, milestones and records

Each poll compares the latest EA club statistics with the persisted snapshots, and each new match is checked against stored records. Nothing is derived from the initial baseline: it only seeds the comparison values.

- **Promotions / relegations** are announced only when EA's cumulative `promotions` / `relegations` counter increases (several increases between polls are combined). A division change alone never creates an announcement; the current division is added only when it agrees with the direction. They are not attributed to a match. Event ids: `club-promotion:<total>`, `club-relegation:<total>`, `club-best-division:<division>`.
- **Counter anomalies:** a decreasing, invalid or contradictory counter (e.g. more wins than matches) is stored as an anomaly and never announced. A reset is accepted as the new basis (silently) only after two consecutive identical readings.
- **Club milestones** (matches, wins, goals, promotions; clean sheets when EA provides them) use EA-reported totals and fire on threshold *crossings* (499 -> 501 wins triggers 500). Several crossed in one poll become one event (`club-milestone:wins-500+...`).
- **Player milestones** (appearances, goals, assists, goalkeeper clean sheets) use totals tracked by this bot since it started and are always worded as tracked, never as all-time or career totals. A statistic EA did not report for a match never advances a milestone.
- **Records** (biggest victory, heaviest defeat, most goals, highest-scoring match, longest confirmed winning/unbeaten streak, most goals / assists / contributions / saves by a player in a match) are *tracked records*: they are seeded silently from the available history and announced only when a later eligible match strictly beats the stored value and meets the configured minimum. Forfeits and (unless `POST_FRIENDLY_MATCHES`) friendlies are ignored. A streak counts only if an earlier match proves where it started; a streak record that merely extends itself is announced on multiples of 5.
- Player claims join that player's performance tweet, match-level club records join the result tweet, and the rest are combined, so related achievements do not produce redundant tweets.
- **Crash safety:** match records are written in `bot_complete_match` (same transaction as events and queue items). Snapshots, derived events and queue items are written by `bot_process_snapshot`, which takes an advisory lock and refuses to write if a newer snapshot exists. A crash before commit leaves no snapshot, so the next poll re-derives identical, conflict-safe events.
- **AI/templates:** the AI receives structured `facts.achievement` statements and may not decide that an achievement happened; validation rejects promotion/relegation/record/milestone wording without a matching claim, untracked wording for tracked claims, all-time/career wording, missing milestone numbers and numbers not attached to the right claim. Falls back to deterministic templates.

Configuration: `ACHIEVEMENTS_ENABLED` (default `true`) and optional `ACHIEVEMENT_THRESHOLDS`, a JSON partial override, e.g.

```
ACHIEVEMENT_THRESHOLDS={"clubMilestones":{"wins":[100,250,500]},"playerMilestones":{"goals":[10,25]},"recordMinimums":{"playerGoals":4}}
```

Unknown keys or invalid numbers fail validation at startup. Defaults live in `src/config/achievements.ts`.

Limitations: EA does not expose club clean sheets, season, or per-player career totals, so those milestones are unavailable; records and player milestones only cover matches the bot has seen (the baseline's recent matches plus later ones); milestones crossed in friendlies are not announced unless friendlies are enabled; an achievement whose claims do not verify against stored data is dropped rather than announced.

### Limitations

- A tweet left in `requires_review` needs manual resolution (check X, then mark it `published` or set it back to `pending` in `tweet_queue`).
- Interception and forfeit mappings from EA remain unconfirmed, and EA season/club clean-sheet data is unavailable.


## Authorized match data

Options:

- `mock`: built-in development provider.
- `json`: reads `fixtures/matches.json` or `FC_IMPORT_PATH`.
- `ea`: enables only if `CLUB_ID` and `CLUB_PLATFORM` are configured and the EA endpoint confirms access.

JSON fixture shape is documented by `fixtures/matches.json`.

## X setup

Create an X Developer app with OAuth 2.0 Authorization Code Flow with PKCE and user authentication enabled. Set the callback URL to `http://127.0.0.1:8080/callback` (or the matching `X_REDIRECT_URI`), and grant `tweet.read`, `tweet.write`, `users.read`, and `offline.access`. Configure `X_CLIENT_ID`, `X_CLIENT_SECRET` when the app is confidential, and `X_REDIRECT_URI`.

Generate a separate 32-byte encryption key for `X_TOKEN_ENCRYPTION_KEY`:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Keep that key and the Supabase service-role key private and backed up; losing the encryption key makes stored OAuth tokens unusable. Apply the `20261212010000_x_oauth_tokens.sql` migration before authorizing. Then run `npm run bot:auth` locally and visit the printed URL. The command listens only on the configured loopback callback, validates OAuth state, completes PKCE, and stores the access/refresh tokens encrypted in Supabase. The worker refreshes expiring tokens automatically and persists rotated refresh tokens.

Until live credentials and `BOT_ENABLED=true` are explicitly configured, `DRY_RUN=true` prevents real publication.

## Railway deployment

1. Deploy this repository as a persistent worker service, not a web service.
2. Set the environment variables from `.env.example`.
3. Start with `npm start`.
4. Use the Dockerfile or Railway's Node provider.
5. Run exactly one worker; a database lock rejects a second one.
6. Run `npm run bot:init-baseline -- --confirm` once before the first start; enable live publishing only after dry-run checks pass.

The Docker runtime starts `dist/src/index.js`.

## AI tweet generation

Set `OPENAI_API_KEY`, optionally `OPENAI_MODEL` (default `gpt-4o-mini`), and `AI_GENERATION_ENABLED=true`. Otherwise the deterministic templates are used.

**Voice.** Football Twitter run by friends who take the team seriously and enjoy making fun of themselves: short, dry, confident, no praise sign-offs or motivational lines. The prompt rotates between single-line reactions, `FULL TIME |` announcements, emoji stat lists and dry commentary.

**Facts, not context dumps.** The model never sees raw event data or internal IDs. For each event `src/generation/facts.ts` builds a fact sheet from verified matches available at or before that event: the scoreline (club first), derived values (goal difference, total goals, goal contributions, 10.0-rating count), ready-made stat lines, a confirmed streak (only if a breaking match is known), recent results, a verified callback to an earlier big win, and whether the featured player repeated an achievement from the previous match. Missing stats stay missing. If the match or score cannot be tied to the event, the AI is skipped and the template is used.

**Validation** (`src/generation/validation.ts`) rejects a draft and retries (up to 3 requests) when it contains:
- a scoreline that doesn't match the right match, or a number that isn't a verified fact for the player/match being discussed (names such as `GDL 27` are ignored);
- weekdays, dates, "today", seasons, comebacks, late goals, penalties, derbies, titles, records, promotion/relegation, or "high-stakes" framing;
- streak, "again" or "since" claims the history doesn't confirm; a hat-trick without 3+ goals, or hat-trick plus a goal count;
- the banned generic phrases ("incredible performance", "keep the momentum going", ...), more than one hashtag or exclamation mark, @mentions, or emoji outside a stat list;
- text too similar to recent or sibling tweets, or over 280 weighted characters.

After repeated failures (or API errors) the template generator is used.

Preview (read-only; a few OpenAI requests are made, nothing is published or stored):

```
npm run bot:preview-tweets -- --ai
```

The preview shows each tweet's source, weighted length, validation result, rejected drafts, request count and token usage, plus totals.

## Commands

- `npm run dev` - watch mode worker
- `npm run build` - production build
- `npm start` - run built worker
- `npm test` - Vitest suite
- `npm run test:watch` - watch tests
- `npm run lint` - ESLint
- `npm run typecheck` - TypeScript checking
- `npm run bot:once` - one polling cycle
- `npm run bot:dry-run` - preview/execute locally without live publication
- `npm run bot:seed` - load recent matches into isolated memory without events
- `npm run bot:init-baseline` - dry-run plan for the historical baseline (`-- --confirm` writes it to Supabase)
- `npm run bot:check-api` - verify Supabase, X OAuth, and FC data-provider integrations
- `npm run bot:status` - read-only persisted state and queue/match counts from Supabase
- `npm run bot:simulate` - generate a fixture event preview
- `npm run bot:auth` - authorize the X account once using local OAuth 2.0 PKCE
- `npm run bot:test-tweet` - preview a single live test tweet; add `-- --confirm` to publish it. Requires `BOT_ENABLED=true` and `DRY_RUN=false`, makes one attempt (never retried), and does not start the worker or touch the queue.

`npm run bot:check-api` reports `pass`, `fail`, or `skipped` separately for Supabase connectivity and required tables, encrypted X token availability and decryption, X token validity/refresh and account identity, and the configured FC data provider. It uses read-only probes and does not process matches or publish tweets. An expiring X access token may be refreshed and the rotated token persisted during the check.
