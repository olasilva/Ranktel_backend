create table if not exists public.email_otp_challenges (
  email text primary key,
  provider text not null,
  code_hash text,
  mode text not null default 'signin',
  name text,
  phone text,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists email_otp_challenges_expires_at_idx
  on public.email_otp_challenges (expires_at);

grant all privileges on table public.email_otp_challenges to service_role;

alter table public.email_otp_challenges enable row level security;
