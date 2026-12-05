-- Выполни один раз в Supabase: SQL Editor
create table if not exists public.telegyou_state (
  id int primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
-- без политик таблицу читает и пишет только сервер с секретным ключом
alter table public.telegyou_state enable row level security;
grant select, insert, update on public.telegyou_state to service_role;
