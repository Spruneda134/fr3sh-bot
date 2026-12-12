create table if not exists clubs (
  id text primary key,
  external_club_id text not null,
  name text not null,
  platform text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (external_club_id, platform)
);

create table if not exists club_snapshots (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  snapshot_at timestamptz not null,
  division integer,
  season integer,
  games_played integer,
  wins integer,
  draws integer,
  losses integer,
  goals_for integer,
  goals_against integer,
  clean_sheets integer,
  raw jsonb not null default '{}'::jsonb
);
create index if not exists club_snapshots_club_time_idx on club_snapshots(club_id, snapshot_at desc);

create table if not exists matches (
  id text primary key,
  club_id text not null references clubs(id) on delete cascade,
  completed_at timestamptz not null,
  opponent_name text not null,
  opponent_id text,
  club_score integer not null,
  opponent_score integer not null,
  result text not null check (result in ('win','draw','loss')),
  competition_type text not null check (competition_type in ('league','playoff','friendly')),
  completed boolean not null default true,
  forfeited_by_club boolean,
  forfeited_by_opponent boolean,
  raw jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (club_id, id)
);
create index if not exists matches_completed_idx on matches(club_id, completed_at desc);

create table if not exists players (
  id text primary key,
  username text not null,
  position text,
  updated_at timestamptz not null default now()
);

create table if not exists player_match_stats (
  match_id text not null references matches(id) on delete cascade,
  player_id text not null references players(id) on delete cascade,
  goals integer not null default 0,
  assists integer not null default 0,
  rating numeric,
  shots integer,
  passes integer,
  pass_completion_percentage numeric,
  tackles integer,
  interceptions integer,
  saves integer,
  clean_sheet boolean,
  player_of_the_match boolean,
  penalty_saves integer,
  primary key (match_id, player_id)
);

create table if not exists gaming_sessions (
  id text primary key,
  club_id text not null references clubs(id) on delete cascade,
  start_at timestamptz not null,
  end_at timestamptz,
  active boolean not null default true,
  match_ids jsonb not null default '[]'::jsonb,
  wins integer not null default 0,
  draws integer not null default 0,
  losses integer not null default 0,
  goals_for integer not null default 0,
  goals_against integer not null default 0,
  clean_sheets integer not null default 0,
  recap_queued boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists club_records (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  record_key text not null,
  record_value numeric not null,
  match_id text references matches(id),
  achieved_at timestamptz,
  unique (club_id, record_key)
);

create table if not exists player_records (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  player_id text not null references players(id) on delete cascade,
  record_key text not null,
  record_value numeric not null,
  match_id text references matches(id),
  achieved_at timestamptz,
  unique (club_id, player_id, record_key)
);

create table if not exists detected_events (
  id text primary key,
  club_id text not null references clubs(id) on delete cascade,
  match_id text references matches(id),
  event_type text not null,
  priority integer not null check (priority between 1 and 4),
  data jsonb not null default '{}'::jsonb,
  status text not null default 'detected',
  created_at timestamptz not null default now()
);
create index if not exists detected_events_club_idx on detected_events(club_id, created_at desc);

create table if not exists tweet_queue (
  id uuid primary key default gen_random_uuid(),
  club_id text not null references clubs(id) on delete cascade,
  event_id text not null references detected_events(id) on delete cascade,
  text text not null,
  priority integer not null check (priority between 1 and 4),
  status text not null check (status in ('pending','processing','published','retrying','failed','skipped','requires_review')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (event_id)
);
create index if not exists tweet_queue_claim_idx on tweet_queue(status, next_attempt_at, priority, created_at);

create table if not exists published_tweets (
  id text primary key,
  club_id text not null references clubs(id) on delete cascade,
  queue_id uuid references tweet_queue(id),
  event_id text references detected_events(id),
  text text not null,
  published_at timestamptz not null default now(),
  unique (text)
);

create table if not exists bot_settings (
  club_id text primary key references clubs(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists bot_state (
  club_id text primary key references clubs(id) on delete cascade,
  activation_at timestamptz not null,
  mode text not null check (mode in ('INACTIVE','PEAK','ACTIVE')),
  last_detected_match_at timestamptz,
  active_session_id text references gaming_sessions(id),
  updated_at timestamptz not null default now()
);

create table if not exists bot_runs (
  id bigserial primary key,
  club_id text not null references clubs(id) on delete cascade,
  started_at timestamptz not null,
  completed_at timestamptz,
  retrieved_count integer not null default 0,
  new_count integer not null default 0,
  event_count integer not null default 0,
  queued_count integer not null default 0,
  outcome text not null,
  error text,
  backoff_until timestamptz
);
