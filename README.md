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

Create a Supabase project and apply the migrations below in order with the SQL editor or Supabase CLI. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` using a backend-only `sb_secret_` key. The project requires `@supabase/supabase-js` 2.120.0 or newer for new-format secret API keys. Keep the key only on the worker and never expose it to browser or public services.

The in-memory repository (`MemoryRepository`) is used only by tests, simulations, and the isolated commands (`bot:once`, `bot:dry-run`, `bot:seed`, `bot:simulate`, `bot:preview-tweets`, `bot:inspect-club`, `bot:check-api`). The worker (`npm start`), `bot:status` and `bot:init-baseline` always use `SupabaseRepository`; if `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `CLUB_ID` or `CLUB_PLATFORM` are missing, or the database is unreachable, they fail instead of falling back to memory.

### Persistent storage

Run these migrations **manually**, in order, in the Supabase SQL editor (nothing runs them automatically):

1. `20261212000000_initial_schema.sql`
2. `20261212010000_x_oauth_tokens.sql`
3. `20261212020000_persistent_repository.sql` - adds nullable player stats (missing stats are never stored as 0), match processing status, tweet-queue leases and publish-intent columns, `player_career_stats`, `worker_locks`, RLS, and the `bot_*` functions.
4. `20261212030000_club_achievements.sql` - adds `club_snapshots.anomalies`, goalkeeper clean-sheet columns on `player_career_stats` (backfilled from stored matches), the atomic `bot_process_snapshot` / `bot_get_snapshots` / `bot_get_record_rows` functions, and replaces `bot_complete_match`, `bot__ingest` and `bot_get_career_stats` so records are written in the same transaction as the match. It is additive and does not change existing rows other than the clean-sheet backfill. **Run it before starting a worker that includes achievement detection.**
5. `20261212040000_announcement_policy.sql` - adds `detected_events.suppressed_reason` and `tweet_queue.depends_on_event_id`, widens priority to 1-5, adds the `expired` queue status (old "expired before publication" skipped rows become `expired`), and replaces `bot_process_snapshot`, `bot_complete_match`, `bot_enqueue_event`, `bot_claim_tweet` and `bot_status`. Run it after migration 4.
6. `20261214000000_ea_members_v11.sql` - adds EA member snapshots, identity bindings, polling RPCs and queue-copy versioning. **Stop the old worker and wait for any in-flight publishing to finish before applying.** It places pre-V1.1 pending, retrying and processing posts in `requires_review`. Review their text and publishing status manually before resolving them; never blindly requeue them. Apply before starting V1.1. Do not reset the existing baseline.
7. `20261214010000_sync_reconciliation.sql` - adds persistent reconciliation checkpoints, coverage gaps and session coverage flags. Apply after migration 6 and before starting the updated worker. Stop the old worker and wait for in-flight publishing before applying; do not reset the baseline.
8. `20261214020000_player_debut_evidence.sql` - adds the read-only player appearance evidence RPC. Apply after migration 7 before starting the updated worker.
9. `20261214030000_queue_publication_validation.sql` - adds the claimed-event lookup used for publication-time checks and prevents an empty roster from establishing the debut baseline. Apply after migration 8 before starting a worker with those checks.
10. `20261214040000_reliability_v111.sql` - replaces the member-state reader with a numeric, single-row revision lookup and adds reporting, missing-result detection and reserved-capacity queue claims. Stop the worker and wait for in-flight publishing before applying; then deploy the matching worker. It does not reset or rewrite historical data.
11. `20261217000000_division_transitions_v122.sql` - adds restricted durable division observations and transition state, a nullable queue graphic-decision column and RPCs for atomic snapshot/finalization, deadline expiry and diagnostics. Existing rows are not rewritten or backfilled. The previous worker continues using its original RPCs; it cannot use the new workflow. Apply after migration 10 and before deploying V1.2.2.
12. `20261217010000_session_recap_division_observations.sql` - adds a read-only RPC for session-ending division verification; it adds no tables or columns and changes no historical rows.
13. `20261217020000_v124_weekly_reports.sql` - adds durable weekly report state, a paged half-open archive query and atomic recap/standout enqueueing. Apply manually before deploying the V1.2.4 worker. It does not modify production rows.

### Announcement policy

Thresholds live in `src/config/performance.ts` and can be overridden with `PERFORMANCE_THRESHOLDS` (a JSON object, validated at startup; omitted keys keep defaults). Defaults: hat trick 3+ goals, five-goal 5, extraordinary goalscoring 6+, playmaking 3+ assists, exceptional attack 5+ goals+assists (both must be known), perfect rating 10.0, exceptional rating 9.5+ **with** support, goalkeeping 6+ saves, extraordinary goalkeeping 10+, passing at least 95% on 25+ attempts. Missing statistics are never treated as zero.

Support conditions for an exceptional (9.5+) rating (my choice; edit the config to change): goals+assists of 2+, 5+ saves, 5+ tackles, player of the match, or exceptional passing.

- **Priorities:** competitive match results are claimed before all optional announcements, regardless of their ordinary priority.
- **Volume:** each eligible competitive match gets one result event. Results may remain unpublished because of age, capacity, validation, or uncertain publication outcomes; see `bot:status`. Ordinary individual performances are capped at the two strongest players per match (deterministic ranking). Player debuts, extraordinary goalscoring/goalkeeping, major milestones and club-wide records are exempt. Suppressed events are still stored (with `suppressed_reason`) and their stats and records still update; they are never queued or sent to OpenAI.
- **Ordering:** match-linked announcements carry `depends_on_event_id` pointing at the result event and wait while that result is pending, retrying or processing. If the result fails, expires, is skipped or needs review, dependents are released, so nothing is blocked permanently. This is derived from stored rows and survives restarts.
- **Records:** internal personal and club records continue to be stored, but incomplete historical coverage means record claims are not publicly announced.
- **Milestones:** club goal milestones now include 2,000. Lower thresholds are never announced retroactively.
- **Streaks:** computed per match using only competitive matches up to and including that match, so batches never use later results. A streak needs a known earlier break to be confirmed. Overlapping win and unbeaten streaks are merged into one event.
- **Sessions:** friendlies are excluded unless `POST_FRIENDLY_MATCHES=true`. Session recaps contain team results and goals only. Optional player standouts are separate dependent posts; names, ties and missing statistics are handled conservatively. Promotions/relegations are included only when snapshot-attributable (10-minute grace).
- **Publishing failures:** a 401 triggers one forced token refresh and a single resend; a second 401 or any 403 is permanent: the item is marked `failed` (`auth_required`) and publishing pauses 30 minutes (in memory only) until you run `npm run bot:auth`. Rate limits are honoured; ambiguous outcomes go to `requires_review` and are never retried blindly. `bot:status` reports expired, suppressed, failed and skipped counts.
- **Queued copy:** before a live publication, the worker reloads the claimed event and current identity mappings. It holds obsolete copy versions, known gamertags, changed or unresolved featured-player names, and local player milestone claims for manual review. If the check cannot run, publication does not start. Old producers can insert rows with the current database default copy version, so the version alone is not proof of safe copy. Dry-run leaves the queue untouched.
- `MAX_TWEETS_PER_DAY` is unchanged (default 25; production may be configured to 50). `MATCH_RESULT_DAILY_RESERVE` defaults to 15 and is capped at the configured daily limit: optional posts stop once total publications reach the limit minus the reserve; results can use the entire limit. `MIN_SECONDS_BETWEEN_TWEETS` still applies to every post.
- A processed competitive match with no result event, queue item, or publication is automatically queued if it is still within `MAX_TWEET_AGE_MINUTES` (default six hours). Older results are reported for review, not posted. Existing suppressed, skipped, failed, published, and uncertain items are never automatically recreated or republished. Exactly-once delivery cannot be guaranteed across an ambiguous X response; those outcomes require manual verification.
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

The baseline verifies the club identity, stores the available recent matches as `baseline` plus a club-stats snapshot, and sets the activation time. It creates no events, tweets, milestones, records, promotions or relegations. Only matches completed after activation are announced. Local career totals remain separate from EA member totals. The worker refuses to start without a baseline; existing installations must not reset it for V1.1.

### Player identity and EA snapshots

The worker polls both EA member endpoints every 15 minutes during an active session and every 60 minutes otherwise, configurable through `EA_MEMBER_ACTIVE_POLL_INTERVAL_MINUTES` and `EA_MEMBER_INACTIVE_POLL_INTERVAL_MINUTES`. The older `EA_MEMBER_POLL_INTERVAL_MINUTES`, if set, supplies both intervals unless explicitly overridden. Timestamped member responses and errors are stored separately from local match totals. Original member fields such as `prevGoals` and pro attributes are retained for inspection without assigning them unverified meanings. It binds a member to a stored match player only when their gamertag matches uniquely and exactly; duplicate or changed bindings are withheld. EA `proName` supplies the public character name and changes are persisted. Missing, duplicate or unsafe names suppress player announcements rather than exposing gamertags. An operator can supply `CHARACTER_NAME_OVERRIDES` as a JSON object mapping **match player IDs** to character names, for example `{"123456":"Example Name"}`. Overrides do not authorize an ambiguous or changed identity.

Shared counters must agree between both member endpoints before advancing; missing, contradictory or decreasing counters retain their last trusted values. Raw polls remain stored for inspection. EA totals have **unverified historical scope** and must not be described as lifetime club careers or current-season totals.

### Player appearances

`PLAYER_DEBUT_ANNOUNCEMENTS_ENABLED` defaults to `true`. The first nonempty, consistent member poll silently baselines its roster; anyone already on that roster is never announced retroactively. Matching endpoint rosters cannot independently prove EA returned every member. A later league or playoff appearance is eligible only with an exact, unambiguous active identity and character name, a new member not known to have returned, no earlier archived appearance, and no intervening unresolved coverage gap. Automatic announcements additionally require matching trusted EA appearance counts of one, with no higher trusted count in earlier snapshots. Since EA's historical scope is unverified, these announcements say **first recorded competitive appearance**, not an all-time club debut.

An operator who has independently verified a club debut may optionally set `PLAYER_DEBUT_CONFIRMATIONS` to a JSON object mapping the internal match-player ID to the verified match ID, e.g. `{"123456":"match-id"}`. This allows "debut" wording and does not override the identity, roster, archive, coverage or age safeguards. Set it before processing the match, or afterwards while the match is still within `MAX_TWEET_AGE_MINUTES`; no second post is made if a performance was already queued. Delayed member data can trigger a first-recorded announcement within the same age limit. Match-linked appearances combine any detected individual performance into one announcement, follow the result in the queue, and remain subject to normal publishing limits and deduplication. Uncertain identities and unsupported cases are withheld rather than guessed.

### Synchronization and archive coverage

Every adaptive match poll refreshes club overall statistics; member snapshots use the active/inactive intervals above. `RECONCILIATION_INTERVAL_HOURS` defaults to 6. Reconciliation also runs at startup and after a recorded outage; synchronization timestamps and failure counts persist across restarts. Polls do not overlap within a worker. The worker stops scheduling on a lost or failed lock heartbeat and waits for in-flight work before releasing its lock; database compare-and-swap and queue claims protect against overlap if a lease expires.

The worker compares EA counter changes with competitive matches archived since a trusted observation, not with the club's pre-activation history. Player deltas are diagnostic because their EA scope is unverified. A saturated, non-overlapping recent-match window marks a possible gap. Confirmation requires a settled starting snapshot, a consistent club deficit and a matching observation at least 15 minutes later; an initial snapshot settles only after at least 15 minutes without new matches or counter changes. Missing fields, resets, conflicting competition scopes and lagging counters cannot confirm missing matches. Other counter-only suspicions remain pending rather than being classified as missing. Pending and confirmed gaps persist, break streak history and mark overlapping sessions incomplete. Confirmed gaps are not erased by later cumulative updates; independently verified EA milestones remain available.

`npm run bot:status` reports separate match, club and player health, successful synchronization times, failure reasons, EA and archive counts, discrepancies and unresolved gaps. Reporting coverage counts competitive post-baseline matches and lists unpublished result IDs with reasons; historical baseline matches are excluded. The separate unpublished-announcement list is limited to the 100 most recent. Remaining daily publication capacity includes the configured reserve. Archive coverage remains unverified even when cumulative statistics are synchronized. A reconciliation using stored observations is required before a season report can be marked complete; a stale reconciliation, unresolved discrepancies or overlapping gaps prevents that claim.

### Achievements, milestones and records

Each poll compares the latest EA club statistics with the persisted snapshots, and each new match is checked against stored records. Nothing is derived from the initial baseline: it only seeds the comparison values.

- **Promotions / relegations** are announced only when EA's cumulative `promotions` / `relegations` counter increases (several increases between polls are combined). A division change alone never creates an announcement; the current division is added only when it agrees with the direction. They are not attributed to a match. Event ids: `club-promotion:<total>`, `club-relegation:<total>`, `club-best-division:<division>`.
- **Counter anomalies:** a decreasing, invalid or contradictory counter (e.g. more wins than matches) is stored as an anomaly and never announced. A reset is accepted as the new basis (silently) only after two consecutive identical readings.
- **Club milestones** (matches, wins, goals, promotions; clean sheets when EA provides them) use EA-reported totals and fire on threshold *crossings* (499 -> 501 wins triggers 500). Several crossed in one poll become one event (`club-milestone:wins-500+...`).
- **Player milestones** use EA-reported appearances, goals and assists, at intervals of 100 by default. `EA_APPEARANCE_MILESTONE_INTERVAL`, `EA_GOAL_MILESTONE_INTERVAL` and `EA_ASSIST_MILESTONE_INTERVAL` configure the intervals. The first trusted value per player and metric is silent; later threshold crossings are announced once, without attributing them to a particular match.
- **Watches:** `MILESTONE_WATCH_ENABLED=true` and `MILESTONE_WATCH_DISTANCE=10` announce a player or configured club milestone once when the trusted total is within 10. Changing the distance or disabling watches is optional.
- **Records:** match records are retained internally but not used for public record claims while historical coverage is incomplete.
- **Crash safety:** match records are written in `bot_complete_match`. Club snapshots and EA member snapshots each commit their derived events and queue items atomically, with compare-and-swap protection against concurrent polls.
- **AI/templates:** prompts receive relevant verified history as background, never as match statistics; public numeric claims remain subject to factual validation. EA player milestones and milestone watches use deterministic statements to avoid misleading attribution. Other events fall back to templates when AI output fails validation.

Configuration: `ACHIEVEMENTS_ENABLED` (default `true`) and optional `ACHIEVEMENT_THRESHOLDS`, a JSON partial override, e.g.

```
ACHIEVEMENT_THRESHOLDS={"clubMilestones":{"wins":[100,250,500]},"recordMinimums":{"playerGoals":4}}
```

Unknown keys or invalid numbers fail validation at startup. Defaults live in `src/config/achievements.ts`.

Limitations: EA totals can include activity outside the locally retained matches; their scope and season boundaries remain unverified. An achievement whose claims do not verify is not announced. Match announcements identify league or playoff; no playoff placement, trophy or campaign completion is inferred. AI playoff match drafts cannot claim streaks or repeated playoff results because the available streak may include league matches.

### Verified season calendar

`SEASON_CALENDAR` may contain a JSON array of externally verified, non-overlapping intervals, e.g. `[{"id":"season-label","start":"2026-01-01T00:00:00Z","end":"2026-02-01T00:00:00Z"}]`. The ID is your verified label, not EA's unverified `season_id`. When configured, `bot:status` reports locally calculated league and playoff totals from up to 1,000 stored matches; friendlies are excluded. Results are incomplete unless you explicitly add `coverageVerifiedThrough`, an ISO timestamp asserting that every eligible match from the season start through that instant has been captured without gaps. They also remain incomplete if the query was truncated within the season, reconciliation is not current, or a gap overlaps the season. A calendar date alone does not establish coverage. This report does not feed public announcements.

### Limitations

- A read-only probe on December 14, 2026 returned the same ten league matches for `maxResultCount=10` and `20`; adding `offset=20` did not page the results. Other authorized pagination support is unverified. Unrecoverable matches remain gaps: no match details are invented. Old recovered matches still update the archive, but match announcements expire based on their original completion time.
- A tweet left in `requires_review` needs manual resolution. Check X before marking a genuinely published tweet as published; only requeue reviewed, safe text when it is confirmed not to have been published.
- Interception and forfeit mappings from EA remain unconfirmed. EA's all-time leaderboard returned a clean-sheet count, but its scope relative to overall club totals is unverified.

### OpenAI reasoning models

`OPENAI_MODEL` remains configurable. The existing Chat Completions request uses `temperature=0.9` and a 200-token completion budget by default. To test a reasoning model, explicitly set `OPENAI_REASONING_EFFORT` and `OPENAI_MAX_COMPLETION_TOKENS`; the request then omits temperature and sends `reasoning_effort`. OpenAI documents Chat Completions and `low` reasoning support for [gpt-5.4-mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) and [gpt-5.5](https://developers.openai.com/api/docs/models/gpt-5.5). Evaluate the mini model first for cost and latency, with a larger completion budget (for example 1,000 tokens); compare the flagship only if quality requires it. Confirm account access and measure actual quality, latency, rejection rate and token usage before production. No model or production settings are changed automatically.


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

**Voice.** Club media with football Twitter personality: professional announcements, genuine excitement and occasional dry or self-deprecating humour. The prompt rotates between single-line reactions, `FULL TIME |` announcements, emoji stat lists and commentary.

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

## Full-time match graphic previews

The local graphics renderer uses repository-owned stadium backgrounds, the club crest, and bundled Oswald / Noto Sans variable fonts with Sharp. Full-time results use white floodlights for wins and draws and the existing red floodlights for losses. Both fonts are distributed under the SIL Open Font License 1.1; their license copies are in `src/assets/graphics/fonts`. Rendering is deterministic and does not use OpenAI, Supabase, or X.

Generate ten fixed fixture previews without loading environment configuration:

```
npm run bot:preview-graphics
```

The PNGs are written to the ignored `output/graphics` directory. A read-only live preview can render up to five recent completed eligible matches from the configured provider:

```
npm run bot:preview-graphics -- --live
```

Live preview only reads the provider; it does not start the worker, access the repository, change the queue, or publish/upload anything. Friendlies are included only when `POST_FRIENDLY_MATCHES=true`.

The `GRAPHICS_ENABLED`, `MATCH_RESULT_GRAPHICS_ENABLED`, `SESSION_RECAP_GRAPHICS_ENABLED`, `WEEKLY_RECAP_GRAPHICS_ENABLED`, and `GRAPHICS_FALLBACK_TO_TEXT` settings default to `false`, `true`, `false`, `false`, and `true`.

### Promotion and relegation graphics

`CLUB_PROMOTION` and `CLUB_RELEGATION` announcements can carry a graphic of the verified division move. Factual accuracy takes priority over availability: a graphic is made only for exactly one verified, ordinary, adjacent promotion or relegation. Everything else keeps its existing text-only announcement, even with `GRAPHICS_FALLBACK_TO_TEXT=false`, because an unverified transition is "not applicable", not a rendering failure.

**Division names.** EA's identifiers are offset from the in-game names: raw `1` is the Elite Division, `2` is Division 1, `3` Division 2, `4` Division 3, `5` Division 4 and `6` Division 5 (matching EA's `divisioncrest1`–`divisioncrest6` badges; sources: [fc27-clubs-api](https://github.com/1erkandogan/fc27-clubs-api/blob/main/docs/endpoints.md), [assets](https://1erkandogan.github.io/fc27-clubs-api/assets/)). Raw `7` and any other value are unknown: no name, badge or graphic is produced and no Division 6/7 is invented. Snapshots keep raw values; `src/divisions/divisions.ts` is the only place that converts them, and normalizing an already-normalized division is a no-op. Earlier versions printed raw values as division names ("Division 5" for raw 5, which is Division 4); announcements, fact sheets, validation numbers and `bot:inspect-club` now use the normalized names.

**Division source.** Current division is read from `currentSeasonLeaderboard/search`, matched by exact club ID; promotion and relegation counts remain sourced from `clubs/overallStats`. `bot:inspect-club` compares the all-time leaderboard for diagnostics only. A source disagreement does not make the all-time value a fallback. The current-season value matched Fr3sh FC's in-game Division 2 at one observation, but its timeliness and accuracy are not guaranteed. Missing or unsupported current values are unavailable rather than replaced with a historical value.

The first current-season observation establishes a silent source baseline in the existing snapshot data. Historical values, counters, matches and published events are not rewritten. A legacy snapshot is not trusted as the previous current-season observation for a graphic, even if its raw value is supported.

**Verified transition.** Detection still comes only from the promotion/relegation counters. A verified `divisionTransition` stores observed raw previous and new divisions, counter values and timestamps in the event claim. The graphic uses these immutable values, not the current division at publishing time. It is stored only when all of these hold:

- the counter rose by exactly one and the opposite counter did not rise;
- the previous snapshot is consistent and the destination is a supported division;
- the move is one step (promotion lowers the raw value by one, relegation raises it by one);
- both divisions were actually observed; for EA, both observations must use the current-season source;
- there was no coverage gap, recent failure, recovery or unreconciled match gap since the previous snapshot, and no verified `SEASON_CALENDAR` boundary lies between them.

Several promotions or relegations discovered after an outage, both counters moving, unknown values such as raw `7`, and events without verified transitions stay text-only. A division change by itself never creates an event. EA does not expose a trustworthy season identifier. Without a verified `SEASON_CALENDAR`, even an adjacent counter-correlated change could span an unknown season boundary; the system cannot eliminate that risk.

**Delayed verification.** When live publishing and graphics are enabled for the relevant direction and a single counter increases while the trusted division is unchanged or unavailable, the snapshot and a pending transition are committed together. `DIVISION_TRANSITION_VERIFICATION_MINUTES` is an integer from 1 to 1440, default 30. The original deadline and text-only fallback survive restarts. A later adjacent current-season observation with unchanged counters finalizes one event with the observed transition. An adjacent division observation that precedes the counter may also be correlated within the window, provided no conflicting change, outage or season boundary intervenes. For example, raw 4 / promotions 26, then raw 4 / promotions 27, then raw 3 / promotions 27 produces one Division 3 to Division 2 promotion event.

The deadline task runs independently of EA polling on the queue-check schedule; after a database outage it retries when storage is available. Timeout finalizes the original counter event without a division, using its original detection-based announcement expiry. A further movement, contradiction, season boundary, calendar change, or coverage gap invalidates the transition and finalizes text-only. Other announcements and queue processing continue; disabled direction graphics do not cause a verification delay. This is conservative and may forgo a graphic when the endpoints are delayed or evidence is incomplete.

**Flags.** `PROMOTION_GRAPHICS_ENABLED` and `RELEGATION_GRAPHICS_ENABLED` both default to `false` and are independent. They also require `GRAPHICS_ENABLED=true`, a live (non-dry-run) bot and the `media` scope. Match-result graphics are unaffected.

Both movement directions use `promotion-background.webp`. Promotions have deterministic gold confetti and a restrained warm glow; relegations use a darker, vignetted treatment without confetti or glow. The adjacent division badges and verified transition layout are unchanged.

**Previews.** Ten deterministic fixtures (five promotions, five relegations; visual tests only, not real events) are written to `output/graphics`, whatever the flags say, with no network access, queue or database use:

```
npm run bot:preview-graphics -- --divisions
```

### Session recaps, standouts and weekly reports

Session recaps are team-only and never include individual rankings or performance details. `POST_SESSION_STANDOUTS=false` optionally enables a separate player-standout post, queued behind the recap. Standouts are aggregated over the archived session matches by stable player ID; unresolved identities are withheld, metric ties are represented rather than broken arbitrarily, and copy is revalidated against current identity mappings and archived evidence immediately before publication.

`POST_WEEKLY_RECAPS=true` enables the optional Monday report for the immediately preceding local Monday-to-Monday interval (default `false`). `WEEKLY_RECAP_POST_TIME=12:00` is local time in `TIMEZONE`; `MIN_MATCHES_FOR_WEEKLY_RECAP=1` sets the minimum competitive match count. `POST_WEEKLY_STANDOUTS=true` optionally queues player leaders as a dependent text-only post (default `false`), and `WEEKLY_MIN_RATED_APPEARANCES=5` sets the minimum appearances for rating-based leaders. A weekly report requires a pre-interval baseline, a recent complete reconciliation after the interval, synchronized match/club state, no unresolved synchronization discrepancies, failures, coverage gaps or pending interval matches, and trustworthy match-completion timestamps. Withheld runs are retried during Monday's reporting window; queued or skipped weeks are not regenerated.

`EA_MATCH_TIMESTAMP_SEMANTICS=unverified` is the safe default. Setting it to `completion` explicitly accepts EA timestamps as operational completion times for EA-sourced matches; this is operator confirmation based on empirical observations, **not independent or official verification**. Newly ingested matches retain their source and original EA timestamp. V1.2.3 archive rows have no reliable source metadata: only if the operator has independently established that every source-less historical row is EA should `LEGACY_MATCH_SOURCE=ea` be set (default `unknown`). Known imported, mock or malformed-source rows are never treated as legacy EA. Imported timestamps still require independent verification. Neither flag rewrites old rows or bypasses coverage safeguards. Reporting uses completion timestamps, never ingestion or publication times; the interval is half-open so Monday midnight belongs to the new week. `bot:status` reports both settings and whether EA timestamp policy permits reporting.

The archive records first ingestion, an upper bound for an already-completed match, but does not record a reliable lower completion bound: EA's recent-match list can be truncated or delayed. Therefore a match cannot currently be assigned to a week on observation bounds alone. An unverified competitive match first observed at or after the interval start can affect that interval even when its source timestamp falls outside it; the report is withheld, including at publication-time revalidation. This conservative policy may hold later reports for an extended period. Historical timestamps are never rewritten.

`npm run bot:inspect-match-timestamps` reads the ten latest available EA matches and, if Supabase is configured, reads matching archived timestamps and first-ingestion times. It performs no writes. It reports policy acceptance separately from independent verification; other EA timing fields are shown without assigning them meanings. `npm run bot:preview-recaps` uses offline fixtures and prints all four dated copy types with weighted lengths, including ties, omitted unavailable metrics and a five-appearance weekly fixture. Standouts are at most one text-only post per period and may omit lower-priority categories to fit the limit.

`npm run bot:preview-archived-standouts` reads the latest archived session and the week containing the latest archived match. It prints safe public-name standouts and counts reported, zero and missing assist values, without writing or publishing. The week may be incomplete; this preview does not verify timestamp semantics, archive coverage or publication eligibility and does not require the V1.2.4 migration.

`WEEKLY_RECAP_GRAPHICS_ENABLED=false` independently enables a weekly recap graphic, still gated by `GRAPHICS_ENABLED` and live publishing. The offline preview command is `npm run bot:preview-graphics -- --weekly`; badge fixtures are visual examples only and do not enable unverified production division claims.

### Session recap graphics

Eligible, finalized `SESSION_RECAP` events can attach one 1600 × 1600 session graphic to the existing recap post. No extra post is created. The graphic uses archived session-match statistics, not EA lifetime totals or the latest-ten-match window; its date range uses the configured `TIMEZONE` and the first/last archived match timestamps. Positive goal difference includes a plus sign. The footer shows the normalized division badge only when a clean, supported `currentSeasonLeaderboard/search` observation was recorded at the final session poll boundary, at or after the last archived match, with no pending transition at session end or ambiguous/expired transition detected during the session. Mid-session, historical-best and publication-time divisions are not used. If trustworthy ending evidence is unavailable, the badge area is left empty. The full-width statistics divider remains; there are no separate division-footer dividers.

`SESSION_RECAP_GRAPHICS_ENABLED=false` is independent of the existing recap eligibility settings and defaults off for visual review. Enabling it does not bypass `GRAPHICS_ENABLED`, `POST_SESSION_RECAPS`, `MIN_MATCHES_FOR_SESSION_RECAP`, archive coverage, expiry, or duplicate safeguards. Failures use the existing media upload, alt-text, retry, fallback, and publication-diagnostic flow. Match dates and any verified ending-division evidence are stored with the recap event. The worker calls the session-observation RPC only when both the global graphics flag and session graphics flag are enabled.

Generate eight deterministic session fixtures (including large/zero statistics, unknown division, and month/year date boundaries) plus six dedicated, consistently positioned division-badge previews:

```
npm run bot:preview-graphics -- --sessions
```

The production Docker image already copies the complete backgrounds directory and bundled fonts from the build stage; reference concepts and generated `output/graphics` previews are not runtime assets.

Review the match, division, and session previews before enabling their respective flags. Apply the additive RPC migration before enabling session recap graphics, then enable `GRAPHICS_ENABLED` and the desired independent feature flags. The default remains safe: session recap graphics are disabled, and global `GRAPHICS_ENABLED` still gates all live media.

**Production activation.** After visual and operational review, stop the old worker and wait for in-flight work to finish; apply the required migrations manually in order, set the desired flags and optional schedule, then deploy the matching image (which copies `src/assets/graphics/divisions`). Check `bot:status` before resuming normal operation. Do not initialize a new baseline. Old events, including `club-promotion:26`, are not requeued. To turn graphics off, set their flags to `false`.

`bot:inspect-club` performs read-only primary and all-time lookups; its all-time comparison is not retained as a worker observation. `bot:status` shows persisted current and last valid observations, freshness, pending deadlines and outcomes. Graphic counts include only newly recorded decisions, not independent X attachment readback; older publications are explicitly counted as unrecorded, not assumed to be text-only. Successful technical fallbacks record a reason; an unverified transition remains not applicable and does not invoke technical-failure fallback.

### Publishing graphics to X

When `GRAPHICS_ENABLED=true` and the matching feature flag is enabled, supported match results, verified division transitions, and eligible session recaps are each published as one post: the existing caption with its corresponding PNG attached. Nothing is rendered or uploaded in dry-run, when `BOT_ENABLED=false`, or when global graphics are disabled.

The worker verifies the match against stored match data, renders the graphic, uploads it (`POST /2/media/upload`), sets deterministic alt text (`POST /2/media/metadata`), and only then records the publish intent and creates the post with `media.media_ids`. A failure before that point creates no post. Uploaded media IDs are cached in memory per queue item and reused for retries until close to expiry (a restart simply re-uploads). If the post outcome is uncertain, the item goes to `requires_review` and is never reposted.

- `GRAPHICS_FALLBACK_TO_TEXT=true` (default): if the graphic cannot be prepared, the caption is published as text.
- `GRAPHICS_FALLBACK_TO_TEXT=false`: the post is held and retried with backoff (permanent problems such as a missing scope retry every 30 minutes) and then fails with `graphic_required`; no text-only post is made.
- Setting `GRAPHICS_ENABLED=false` returns immediately to text-only posting. No database migration is required.

Media uploads need the `media` OAuth scope (X treats the older `media.write` as an alias). Existing authorizations lack it, so run `npm run bot:auth` once and confirm with `npm run bot:check-api`, which reports a separate `mediaAuthorization` section. That check only inspects the stored scope; upload access, credits and alt-text submission can only be confirmed by a real upload via `bot:test-graphic`.

### X media requirements

Image upload and alt-text metadata require the `media` scope. X documents image uploads at `POST https://api.x.com/2/media/upload`, then attaching the returned media ID in `media.media_ids` to `POST https://api.x.com/2/tweets`. Its documented image limit is 5 MB; supported formats include JPEG, PNG, GIF, and WebP. If upload processing reports `processing_info`, the bot polls until successful and uses the returned expiration value. Alt text is set through `POST https://api.x.com/2/media/metadata` with a 1,000-character maximum.

Developer access and pay-per-use credits are account-specific. X's published pricing lists post creation at $0.015/request and media metadata at $0.005/request, but does not separately list an upload charge; verify current access and pricing in the developer console. Each graphic post therefore makes an upload, a metadata and a post request.

Official references: [media upload](https://docs.x.com/x-api/media/upload-media), [create post](https://docs.x.com/x-api/posts/create-post), [media limits](https://docs.x.com/x-api/media/introduction), [OAuth scopes](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code#scopes), [media metadata / alt text](https://docs.x.com/x-api/media/create-media-metadata), and [pricing](https://docs.x.com/x-api/getting-started/pricing).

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
- `npm run bot:inspect-club` - read-only EA club, division-source comparison, and match inspection
- `npm run bot:inspect-match-timestamps` - read-only EA match timestamps and optional archived first-ingestion times
- `npm run bot:preview-recaps` - offline fixture copy for session and weekly recaps and standouts
- `npm run bot:preview-graphics` - read-only match fixture graphics; add `-- --live` to preview up to five provider matches, `-- --divisions` for ten promotion/relegation fixtures, `-- --sessions` for session and division-badge recap fixtures, or `-- --weekly` for a weekly recap fixture
- `npm run bot:status` - read-only persisted state and queue/match counts from Supabase
- `npm run bot:simulate` - generate a fixture event preview
- `npm run bot:auth` - authorize the X account once using local OAuth 2.0 PKCE
- `npm run bot:test-tweet` - preview a single live test tweet; add `-- --confirm` to publish it. Requires `BOT_ENABLED=true` and `DRY_RUN=false`, makes one attempt (never retried), and does not start the worker or touch the queue.
- `npm run bot:test-graphic` - render a clearly labeled sample graphic (fixture data, never a real result) to `output/graphics/test-graphic.png` and print the caption, alt text and a readiness checklist; nothing is uploaded. Add `-- --confirm` to upload it and publish exactly one labeled test post (requires `BOT_ENABLED=true`, `DRY_RUN=false`, `GRAPHICS_ENABLED=true` and the `media` scope). One attempt only; an uncertain outcome is reported, never retried. It does not start the worker or touch the queue.

`npm run bot:check-api` reports `pass`, `fail`, or `skipped` separately for Supabase connectivity and required tables, encrypted X token availability and decryption, X token validity/refresh and account identity, and the configured FC data provider. It uses read-only probes and does not process matches or publish tweets. An expiring X access token may be refreshed and the rotated token persisted during the check.
