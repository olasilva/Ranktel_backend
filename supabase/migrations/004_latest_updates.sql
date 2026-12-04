create table if not exists public.updates (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  data jsonb not null
);

create index if not exists updates_created_at_idx on public.updates (created_at desc);
alter table public.updates enable row level security;
