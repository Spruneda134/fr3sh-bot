create table if not exists x_oauth_tokens (
  id smallint primary key check (id = 1),
  encrypted_tokens text not null,
  updated_at timestamptz not null default now()
);

alter table x_oauth_tokens enable row level security;
revoke all on table x_oauth_tokens from anon, authenticated;
grant all on table x_oauth_tokens to service_role;
