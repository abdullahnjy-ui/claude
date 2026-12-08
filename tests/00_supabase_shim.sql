-- محاكاة بيئة Supabase بالقدر الذي يسمح بتشغيل schema.sql كما هو
-- (هذا الملف للاختبار المحلي فقط — لا يُرفع إلى مشروعك)

create extension if not exists pgcrypto;

do $$ begin create role anon            nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated   nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role    nologin bypassrls; exception when duplicate_object then null; end $$;

create schema if not exists auth;
create schema if not exists storage;

-- auth.users مبسّط
create table if not exists auth.users (
  id         uuid primary key default gen_random_uuid(),
  email      text unique,
  created_at timestamptz default now()
);

-- auth.uid() تقرأ هوية المستخدم من إعداد الجلسة كما تفعل Supabase
create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

-- storage
create table if not exists storage.buckets (
  id text primary key, name text,
  public boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[]
);
create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets(id),
  name text,
  owner uuid
);
create or replace function storage.foldername(name text) returns text[]
language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name,'/'),1)-1]
$$;

grant usage on schema public, auth, storage to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema storage to anon, authenticated, service_role;

-- ⚠️ مهم جداً لصحة الاختبار:
-- Supabase تمنح anon و authenticated صلاحيات كاملة على جداول public افتراضياً،
-- وتعتمد على RLS وحدها للحجب. يجب أن نحاكي ذلك، وإلا نجحت اختباراتنا
-- بسبب غياب الصلاحية لا بسبب RLS — وهو نجاح كاذب لا يمثّل الإنتاج.
alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on functions to anon, authenticated, service_role;
