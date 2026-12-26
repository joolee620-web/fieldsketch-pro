-- Hashin ERP v7.0 Step 4 — Active Site Names Cloud Sync (public.sites)
-- Target project: https://yzuogbfqqigvzmlzugun.supabase.co (eu-west-1)
-- Safe & Idempotent: NEVER drops or wipes existing tables or rows.
-- Security: authenticated-only own-row RLS (NO service_role in browser).

create table if not exists public.sites (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  site_name text not null check (char_length(trim(site_name)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_sites_user_name
  on public.sites (user_id, site_name);

create index if not exists idx_sites_updated_at
  on public.sites (updated_at desc);

create or replace function public.hashin_touch_sites_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  if new.user_id is null and auth.uid() is not null then
    new.user_id = auth.uid();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sites_updated_at on public.sites;
create trigger trg_sites_updated_at
  before insert or update on public.sites
  for each row execute function public.hashin_touch_sites_updated_at();

grant usage on schema public to authenticated;
grant select, insert, update, delete on table public.sites to authenticated;

alter table public.sites enable row level security;

drop policy if exists "sites_select_own" on public.sites;
create policy "sites_select_own"
  on public.sites for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "sites_insert_own" on public.sites;
create policy "sites_insert_own"
  on public.sites for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "sites_update_own" on public.sites;
create policy "sites_update_own"
  on public.sites for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "sites_delete_own" on public.sites;
create policy "sites_delete_own"
  on public.sites for delete
  to authenticated
  using (auth.uid() = user_id);

-- Optional Realtime publication (idempotent)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'sites'
    ) then
      alter publication supabase_realtime add table public.sites;
    end if;
  end if;
end $$;
