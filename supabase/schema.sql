-- ============================================================================
--  ريلزي — مخطط قاعدة البيانات (Supabase / PostgreSQL)
--  شغّل هذا الملف كاملاً مرة واحدة في:  Supabase Dashboard → SQL Editor → New query
--  آمن للتشغيل أكثر من مرة (idempotent).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) الجداول
-- ----------------------------------------------------------------------------

-- ملف المستخدم + رصيد النقاط
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  credits     integer not null default 0 check (credits >= 0),
  total_spent integer not null default 0,          -- إجمالي ما دفعه بالهللات (للتحليلات)
  created_at  timestamptz not null default now()
);

-- الفيديوهات
do $$ begin
  create type public.video_status as enum ('queued','processing','completed','failed');
exception when duplicate_object then null; end $$;

create table if not exists public.videos (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  project_name    text,                            -- اسم المشروع (يعدّله المستخدم)
  status          public.video_status not null default 'queued',
  prompt          text not null,
  image_url       text,
  aspect_ratio    text not null default '9:16',
  resolution      text,
  model           text,
  fal_request_id  text unique,
  video_url       text,
  error_message   text,
  cost_usd        numeric(10,4),                   -- تكلفة فعلية لكل فيديو (لمراقبة الهامش)
  parent_id       uuid references public.videos(id) on delete set null, -- إعادة توليد من مشروع
  deleted_at      timestamptz,                     -- حذف ناعم → قابل للاستعادة
  created_at      timestamptz not null default now(),
  completed_at    timestamptz
);
-- ترحيل آمن لمن طبّق نسخة أقدم من الملف
alter table public.videos add column if not exists project_name text;
alter table public.videos add column if not exists resolution   text;
alter table public.videos add column if not exists parent_id    uuid references public.videos(id) on delete set null;
alter table public.videos add column if not exists deleted_at   timestamptz;

create index if not exists videos_user_created_idx on public.videos (user_id, created_at desc);
create index if not exists videos_fal_req_idx      on public.videos (fal_request_id);
create index if not exists videos_live_idx         on public.videos (user_id, deleted_at);

-- سجل حركة النقاط (تدقيق كامل — لا تحذف منه شيئاً أبداً)
create table if not exists public.credit_ledger (
  id         bigserial primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  delta      integer not null,                     -- +40 شراء ، -1 توليد ، +1 إرجاع
  reason     text   not null,                       -- signup_bonus | purchase | generate | refund | admin
  ref_id     text,                                  -- معرّف الفيديو أو الدفعة
  created_at timestamptz not null default now()
);
create index if not exists ledger_user_idx on public.credit_ledger (user_id, created_at desc);

-- المدفوعات
create table if not exists public.payments (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  plan_id        text    not null,
  credits        integer not null,
  amount_halalas integer not null,                 -- ميسّر يعمل بالهللات: 49 ريال = 4900
  moyasar_id     text unique,
  status         text    not null default 'initiated', -- initiated | paid | failed
  created_at     timestamptz not null default now(),
  paid_at        timestamptz
);
create index if not exists payments_user_idx on public.payments (user_id, created_at desc);


-- ----------------------------------------------------------------------------
-- 2) منح نقطة مجانية واحدة عند التسجيل
-- ----------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, credits)
  values (new.id, new.email, 1)
  on conflict (id) do nothing;

  insert into public.credit_ledger (user_id, delta, reason)
  values (new.id, 1, 'signup_bonus');

  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();


-- ----------------------------------------------------------------------------
-- 3) دوال النقاط — ذرّية (atomic) ولا يمكن استدعاؤها من المتصفح
--    تُستدعى فقط من دوال Edge بمفتاح service_role
-- ----------------------------------------------------------------------------

-- خصم نقطة واحدة. تفشل فوراً إذا كان الرصيد صفراً (لا يمكن تجاوزها بطلبين متزامنين)
create or replace function public.consume_credit(p_user uuid, p_ref text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_left integer;
begin
  update public.profiles
     set credits = credits - 1
   where id = p_user and credits >= 1
  returning credits into v_left;

  if v_left is null then
    raise exception 'INSUFFICIENT_CREDITS' using errcode = 'P0001';
  end if;

  insert into public.credit_ledger (user_id, delta, reason, ref_id)
  values (p_user, -1, 'generate', p_ref);

  return v_left;
end $$;

-- إرجاع النقطة عند فشل التوليد (مرة واحدة فقط لكل فيديو)
create or replace function public.refund_credit(p_user uuid, p_ref text)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_left integer;
begin
  -- حماية ضد الإرجاع المزدوج
  if exists (select 1 from public.credit_ledger
             where ref_id = p_ref and reason = 'refund') then
    select credits into v_left from public.profiles where id = p_user;
    return v_left;
  end if;

  update public.profiles set credits = credits + 1
   where id = p_user returning credits into v_left;

  insert into public.credit_ledger (user_id, delta, reason, ref_id)
  values (p_user, 1, 'refund', p_ref);

  return v_left;
end $$;

-- إضافة نقاط بعد دفع مؤكّد (idempotent: نفس معرّف ميسّر لا يُحتسب مرتين)
create or replace function public.add_credits(
  p_user uuid, p_credits integer, p_reason text, p_ref text
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare v_left integer;
begin
  if p_ref is not null and exists (
    select 1 from public.credit_ledger where ref_id = p_ref and reason = p_reason
  ) then
    select credits into v_left from public.profiles where id = p_user;
    return v_left;
  end if;

  update public.profiles set credits = credits + p_credits
   where id = p_user returning credits into v_left;

  insert into public.credit_ledger (user_id, delta, reason, ref_id)
  values (p_user, p_credits, p_reason, p_ref);

  return v_left;
end $$;

-- امنع استدعاء هذه الدوال من المتصفح.
-- ⚠️ السحب من public ضروري: PostgreSQL يمنح EXECUTE لـ PUBLIC افتراضياً،
--    وسحبها من anon/authenticated وحدهما لا يكفي — تبقى قابلة للمناداة عبر PUBLIC.
revoke all on function public.consume_credit(uuid,text)            from public, anon, authenticated;
revoke all on function public.refund_credit(uuid,text)             from public, anon, authenticated;
revoke all on function public.add_credits(uuid,integer,text,text)  from public, anon, authenticated;
grant  execute on function public.consume_credit(uuid,text)           to service_role;
grant  execute on function public.refund_credit(uuid,text)            to service_role;
grant  execute on function public.add_credits(uuid,integer,text,text) to service_role;


-- ----------------------------------------------------------------------------
-- 4) أمان مستوى الصف (RLS) — هذا أهم جزء في الملف
--    القاعدة: المستخدم يقرأ بياناته فقط، ولا يكتب في رصيده إطلاقاً.
-- ----------------------------------------------------------------------------
alter table public.profiles      enable row level security;
alter table public.videos        enable row level security;
alter table public.credit_ledger enable row level security;
alter table public.payments      enable row level security;

-- profiles: قراءة فقط لصاحبها. لا INSERT ولا UPDATE من العميل
drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select using (auth.uid() = id);

-- videos: قراءة الخاصة به + تعديل محدود جداً (الاسم والحذف الناعم فقط)
drop policy if exists "read own videos" on public.videos;
create policy "read own videos" on public.videos
  for select using (auth.uid() = user_id);

-- يسمح للمستخدم بتسمية مشروعه ونقله للمحذوفات واستعادته — ولا شيء غير ذلك.
-- الحماية الحقيقية هي منح الأعمدة أدناه: حتى داخل هذه السياسة لا يستطيع
-- تعديل video_url أو status أو cost_usd لأن صلاحية العمود غير ممنوحة له.
drop policy if exists "rename or trash own videos" on public.videos;
create policy "rename or trash own videos" on public.videos
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ledger + payments: قراءة فقط
drop policy if exists "read own ledger" on public.credit_ledger;
create policy "read own ledger" on public.credit_ledger
  for select using (auth.uid() = user_id);

drop policy if exists "read own payments" on public.payments;
create policy "read own payments" on public.payments
  for select using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 4ب) صلاحيات الجداول — دفاع ثانٍ مستقل عن RLS
--
--  Supabase تمنح anon/authenticated صلاحيات كاملة على جداول public افتراضياً،
--  وتعتمد على RLS وحدها. ذلك يعمل، لكنه يعني أن سياسة واحدة مكتوبة بالخطأ
--  مستقبلاً تفتح الباب كلّه. لذلك نسحب الصلاحيات صراحةً: حتى لو أُضيفت سياسة
--  متساهلة بعد سنة، لن يستطيع المتصفح الكتابة.
-- ----------------------------------------------------------------------------
revoke insert, update, delete, truncate on public.profiles      from anon, authenticated;
revoke insert, update, delete, truncate on public.credit_ledger from anon, authenticated;
revoke insert, update, delete, truncate on public.payments      from anon, authenticated;
revoke insert, update, delete, truncate on public.videos        from anon, authenticated;

grant select on public.profiles, public.videos, public.credit_ledger, public.payments to authenticated;

-- الاستثناء الوحيد: عمودان فقط من جدول videos يملك المستخدم تعديلهما.
grant update (project_name, deleted_at) on public.videos to authenticated;

-- ⚠️ لا توجد أي سياسة UPDATE على profiles، ولا صلاحية UPDATE عليها.
--    نتيجةً لذلك لا يستطيع أي مستخدم زيادة رصيده من المتصفح، حتى لو عرف
--    مفتاح anon ونادى REST API مباشرة. (مُختبَر في tests/01_behavior.sql)


-- ----------------------------------------------------------------------------
-- 5) تخزين صور المنتجات
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('product-images','product-images', true, 5242880,
        array['image/jpeg','image/png','image/webp'])
on conflict (id) do update
  set public = true,
      file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg','image/png','image/webp'];

-- كل مستخدم يرفع داخل مجلد باسم معرّفه فقط
drop policy if exists "upload own product images" on storage.objects;
create policy "upload own product images" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists "public read product images" on storage.objects;
create policy "public read product images" on storage.objects
  for select using (bucket_id = 'product-images');

drop policy if exists "delete own product images" on storage.objects;
create policy "delete own product images" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'product-images'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

-- مخزن الفيديوهات الناتجة (ننسخها من fal لأن روابط fal مؤقتة)
-- الكتابة تحصل من دالة fal-webhook بمفتاح service_role، لذا لا نحتاج سياسة insert للعميل
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('videos','videos', true, 104857600, array['video/mp4'])
on conflict (id) do update
  set public = true,
      file_size_limit = 104857600,
      allowed_mime_types = array['video/mp4'];

drop policy if exists "public read videos" on storage.objects;
create policy "public read videos" on storage.objects
  for select using (bucket_id = 'videos');


-- ----------------------------------------------------------------------------
-- 6) استعلامات جاهزة لمراقبة أعمالك (شغّلها وقت ما تشاء)
-- ----------------------------------------------------------------------------

-- أ) الهامش الحقيقي: كم دفعت لـ fal مقابل كل ريال دخل؟
--    select
--      (select coalesce(sum(cost_usd),0) from public.videos where status='completed') as fal_cost_usd,
--      (select coalesce(sum(amount_halalas),0)/100.0 from public.payments where status='paid') as revenue_sar;

-- ب) معدل الفشل (كل فشل = تكلفة بلا دخل + عميل غاضب)
--    select status, count(*) from public.videos group by status;

-- ج) المستخدمون الذين استهلكوا النقطة المجانية ولم يشتروا (قمع التحويل)
--    select count(*) from public.profiles p
--    where not exists (select 1 from public.payments y where y.user_id=p.id and y.status='paid')
--      and exists (select 1 from public.videos v where v.user_id=p.id);
