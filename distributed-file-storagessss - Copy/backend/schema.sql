-- ============================================================
-- Distributed File Storage System - Database Schema
-- Run this in the Supabase SQL editor (Project > SQL Editor)
-- ============================================================

create extension if not exists pgcrypto;

-- ------------------------------------------------------------
-- Tables
-- ------------------------------------------------------------

-- A "node" is a simulated storage node. In this project each node
-- maps to one Supabase Storage bucket. You can point these at
-- separate buckets in the same project, or even separate Supabase
-- projects if you want stronger physical separation for the demo.
create table if not exists nodes (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  bucket_name text not null unique,
  status text not null default 'up' check (status in ('up', 'down')),
  simulated_down boolean not null default false, -- true = admin manually killed this node
  last_heartbeat timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists files (
  id uuid primary key default gen_random_uuid(),
  filename text not null,
  size_bytes bigint not null default 0,
  total_chunks int not null,
  status text not null default 'uploading' check (status in ('uploading', 'complete', 'failed')),
  created_at timestamptz not null default now()
);

create table if not exists chunks (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null references files(id) on delete cascade,
  chunk_index int not null,
  checksum text not null,       -- SHA-256 hex digest, computed client-side
  size_bytes int not null,
  created_at timestamptz not null default now(),
  unique (file_id, chunk_index)
);

create table if not exists chunk_locations (
  id uuid primary key default gen_random_uuid(),
  chunk_id uuid not null references chunks(id) on delete cascade,
  node_id uuid not null references nodes(id),
  storage_path text not null,
  status text not null default 'pending' check (status in ('pending', 'healthy', 'missing')),
  created_at timestamptz not null default now(),
  unique (chunk_id, node_id)
);

create index if not exists idx_chunks_file on chunks(file_id);
create index if not exists idx_locations_chunk on chunk_locations(chunk_id);
create index if not exists idx_locations_node on chunk_locations(node_id);

-- ------------------------------------------------------------
-- Seed the 3 simulated nodes
-- Create matching buckets in Storage with these exact names
-- (Dashboard > Storage > New bucket): node-a, node-b, node-c
-- ------------------------------------------------------------
insert into nodes (name, bucket_name) values
  ('Node A', 'node-a'),
  ('Node B', 'node-b'),
  ('Node C', 'node-c')
on conflict (name) do nothing;

-- ------------------------------------------------------------
-- Row Level Security
-- The dashboard reads these tables directly with the anon key,
-- so we allow public SELECT. All writes go through Edge Functions
-- using the service role key, which bypasses RLS, so no public
-- INSERT/UPDATE/DELETE policies are needed.
-- ------------------------------------------------------------
alter table nodes enable row level security;
alter table files enable row level security;
alter table chunks enable row level security;
alter table chunk_locations enable row level security;

create policy "public read nodes" on nodes for select using (true);
create policy "public read files" on files for select using (true);
create policy "public read chunks" on chunks for select using (true);
create policy "public read chunk_locations" on chunk_locations for select using (true);

-- ------------------------------------------------------------
-- Storage policies
-- The browser uploads/downloads chunk bytes directly to/from the
-- node buckets using the anon key, so storage.objects needs
-- policies too. This is intentionally permissive for a class
-- project demo — tighten with auth checks for production use.
-- ------------------------------------------------------------
create policy "anon upload to node buckets" on storage.objects
  for insert with check (bucket_id in ('node-a', 'node-b', 'node-c'));

create policy "anon read node buckets" on storage.objects
  for select using (bucket_id in ('node-a', 'node-b', 'node-c'));

create policy "anon delete node buckets" on storage.objects
  for delete using (bucket_id in ('node-a', 'node-b', 'node-c'));

-- ------------------------------------------------------------
-- Optional: schedule health-check to run automatically every
-- minute using pg_cron + pg_net (both available as Supabase
-- extensions). Replace <PROJECT_REF> and <SERVICE_ROLE_KEY>.
-- You can skip this and just hit "Run health check" manually
-- in the dashboard for your defense demo.
-- ------------------------------------------------------------
-- create extension if not exists pg_cron;
-- create extension if not exists pg_net;
-- select cron.schedule(
--   'health-check-every-minute',
--   '* * * * *',
--   $$
--   select net.http_post(
--     url := 'https://<PROJECT_REF>.supabase.co/functions/v1/health-check',
--     headers := jsonb_build_object(
--       'Authorization', 'Bearer <SERVICE_ROLE_KEY>',
--       'Content-Type', 'application/json'
--     )
--   );
--   $$
-- );
