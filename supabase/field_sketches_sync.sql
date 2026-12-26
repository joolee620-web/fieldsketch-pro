-- Hashin ERP v7.0 Step 1 — FieldSketch Pro <-> HASIN_ERP Cloud Sync Schema
-- Target project: https://yzuogbfqqigvzmlzugun.supabase.co (eu-west-1)
-- Usage: Paste entire script into Supabase SQL Editor and click Run (idempotent / safe to re-run)
-- Security: authenticated-only RLS + private Storage bucket 'field-sketches' (NO service_role in browser)

create table if not exists public.field_sketches (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid default auth.uid() references auth.users(id) on delete set null,
  site_name text not null default '',
  trade text not null default '',
  space text not null default '',
  work_date date not null default current_date,
  instruction text not null default '',
  filename text not null default '',
  schema_version text not null default 'fieldsketch-1.0',
  sketch_json jsonb not null default '{}'::jsonb,
  image_path text,
  image_mime text check (image_mime is null or image_mime in ('image/webp', 'image/jpeg', 'image/png')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_field_sketches_work_date
  on public.field_sketches (work_date desc);

create index if not exists idx_field_sketches_site_name
  on public.field_sketches (site_name);

create index if not exists idx_field_sketches_trade
  on public.field_sketches (trade);

create index if not exists idx_field_sketches_owner_id
  on public.field_sketches (owner_id);

create or replace function public.hashin_touch_field_sketches_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  if new.owner_id is null and auth.uid() is not null then
    new.owner_id = auth.uid();
  end if;
  return new;
end;
$$;

drop trigger if exists trg_field_sketches_updated_at on public.field_sketches;
create trigger trg_field_sketches_updated_at
  before insert or update on public.field_sketches
  for each row execute function public.hashin_touch_field_sketches_updated_at();

grant usage on schema public to authenticated;
grant select, insert, update, delete on table public.field_sketches to authenticated;

alter table public.field_sketches enable row level security;

drop policy if exists "field_sketches_select_auth" on public.field_sketches;
create policy "field_sketches_select_auth"
  on public.field_sketches for select
  to authenticated
  using (auth.uid() = owner_id);

drop policy if exists "field_sketches_insert_auth" on public.field_sketches;
create policy "field_sketches_insert_auth"
  on public.field_sketches for insert
  to authenticated
  with check (owner_id is null or auth.uid() = owner_id);

drop policy if exists "field_sketches_update_auth" on public.field_sketches;
create policy "field_sketches_update_auth"
  on public.field_sketches for update
  to authenticated
  using (auth.uid() = owner_id)
  with check (auth.uid() = owner_id);

drop policy if exists "field_sketches_delete_auth" on public.field_sketches;
create policy "field_sketches_delete_auth"
  on public.field_sketches for delete
  to authenticated
  using (auth.uid() = owner_id);

-- Supabase Realtime publication (idempotent)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'field_sketches'
    ) then
      alter publication supabase_realtime add table public.field_sketches;
    end if;
  end if;
end $$;

-- Private Storage bucket: field-sketches (max 5MB, webp/jpeg/png only)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'field-sketches',
  'field-sketches',
  false,
  5242880,
  array['image/webp', 'image/jpeg', 'image/png']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Authenticated-only Storage RLS policies (path prefix: <auth.uid()>/<filename>)
drop policy if exists "field_sketches_storage_select_auth" on storage.objects;
create policy "field_sketches_storage_select_auth"
  on storage.objects for select
  to authenticated
  using (
    bucket_id = 'field-sketches'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "field_sketches_storage_insert_auth" on storage.objects;
create policy "field_sketches_storage_insert_auth"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'field-sketches'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "field_sketches_storage_update_auth" on storage.objects;
create policy "field_sketches_storage_update_auth"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'field-sketches'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'field-sketches'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "field_sketches_storage_delete_auth" on storage.objects;
create policy "field_sketches_storage_delete_auth"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'field-sketches'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
