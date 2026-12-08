\set ON_ERROR_STOP on
\pset pager off
\timing off

\echo '╔══════════════════════════════════════════════════════════════╗'
\echo '║  اختبارات سلوك قاعدة البيانات                                 ║'
\echo '╚══════════════════════════════════════════════════════════════╝'

-- أدوات التحقق
create or replace function t_ok(label text, cond boolean) returns void
language plpgsql as $$
begin
  if cond then raise notice '  ✅ %', label;
  else raise exception '  ❌ FAIL: %', label; end if;
end $$;

-- تنظيف
delete from auth.users;

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ١) التريجر: نقطة مجانية واحدة عند التسجيل'
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111','a@test.sa'),
  ('22222222-2222-2222-2222-222222222222','b@test.sa');

select t_ok('أُنشئ ملفان شخصيان',
  (select count(*) from public.profiles) = 2);
select t_ok('الرصيد الابتدائي = 1',
  (select credits from public.profiles where id='11111111-1111-1111-1111-111111111111') = 1);
select t_ok('سُجّلت المنحة في credit_ledger',
  (select count(*) from public.credit_ledger
    where user_id='11111111-1111-1111-1111-111111111111' and reason='signup_bonus' and delta=1) = 1);

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٢) الخصم'
select t_ok('consume_credit يعيد 0 ويخصم',
  public.consume_credit('11111111-1111-1111-1111-111111111111','vid-1') = 0);
select t_ok('سُجّل الخصم -1 بمرجع الفيديو',
  (select count(*) from public.credit_ledger where ref_id='vid-1' and delta=-1 and reason='generate') = 1);

\echo '   محاولة خصم من رصيد صفر (يجب أن تفشل):'
do $$
begin
  perform public.consume_credit('11111111-1111-1111-1111-111111111111','vid-2');
  raise exception '  ❌ FAIL: الخصم نجح والرصيد صفر!';
exception when sqlstate 'P0001' then
  if sqlerrm like '%INSUFFICIENT_CREDITS%' then raise notice '  ✅ رُفض الخصم عند رصيد صفر';
  else raise; end if;
end $$;

select t_ok('الرصيد لم ينزل تحت الصفر',
  (select credits from public.profiles where id='11111111-1111-1111-1111-111111111111') = 0);

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٣) الإرجاع لا يتكرر (حماية من الإرجاع المزدوج)'
select t_ok('الإرجاع الأول يرفع الرصيد إلى 1',
  public.refund_credit('11111111-1111-1111-1111-111111111111','vid-1') = 1);
select t_ok('الإرجاع الثاني لا يرفعه إلى 2',
  public.refund_credit('11111111-1111-1111-1111-111111111111','vid-1') = 1);
select t_ok('سجل الإرجاع مرة واحدة فقط',
  (select count(*) from public.credit_ledger where ref_id='vid-1' and reason='refund') = 1);

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٤) إضافة النقاط بعد الدفع — idempotent'
select t_ok('أول إضافة: 1 + 40 = 41',
  public.add_credits('11111111-1111-1111-1111-111111111111', 40, 'purchase', 'pay-xyz') = 41);
select t_ok('إعادة نفس الويبهوك لا تضيف مرة ثانية',
  public.add_credits('11111111-1111-1111-1111-111111111111', 40, 'purchase', 'pay-xyz') = 41);
select t_ok('مرجع دفع مختلف يضيف فعلاً',
  public.add_credits('11111111-1111-1111-1111-111111111111', 12, 'purchase', 'pay-abc') = 53);

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٥) RLS: المستخدم يقرأ بياناته فقط'
insert into public.videos (id, user_id, prompt)
values ('aaaaaaaa-0000-0000-0000-000000000001','11111111-1111-1111-1111-111111111111','فيديو أ'),
       ('bbbbbbbb-0000-0000-0000-000000000002','22222222-2222-2222-2222-222222222222','فيديو ب');

set role authenticated;
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

select t_ok('يرى ملفه الشخصي',      (select count(*) from public.profiles) = 1);
select t_ok('لا يرى ملف غيره',       (select count(*) from public.profiles where id='22222222-2222-2222-2222-222222222222') = 0);
select t_ok('يرى فيديوهاته فقط',     (select count(*) from public.videos) = 1);
select t_ok('لا يرى سجل نقاط غيره',  (select count(*) from public.credit_ledger where user_id='22222222-2222-2222-2222-222222222222') = 0);

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٦) 🔒 الاختبار الحاسم: هل يستطيع المستخدم زيادة رصيده؟'
do $$
declare n integer;
begin
  update public.profiles set credits = 99999 where id = auth.uid();
  get diagnostics n = row_count;
  if n = 0 then raise notice '  ✅ UPDATE على الرصيد لم يؤثّر على أي صف (RLS يحجبه)';
  else raise exception '  ❌ FAIL خطير: المستخدم عدّل رصيده! صفوف=%', n; end if;
exception when insufficient_privilege then
  raise notice '  ✅ UPDATE مرفوض بصلاحيات غير كافية';
end $$;

do $$
begin
  insert into public.profiles (id, credits) values (auth.uid(), 500);
  raise exception '  ❌ FAIL خطير: المستخدم أنشأ ملفاً بنقاط!';
exception
  when insufficient_privilege then raise notice '  ✅ INSERT على profiles مرفوض';
  when unique_violation      then raise notice '  ✅ INSERT محجوب (الصف موجود) — لا طريق للتزوير';
end $$;

do $$
begin
  insert into public.credit_ledger (user_id, delta, reason) values (auth.uid(), 9999, 'hack');
  raise exception '  ❌ FAIL: المستخدم كتب في سجل النقاط!';
exception when insufficient_privilege then raise notice '  ✅ الكتابة في credit_ledger مرفوضة';
end $$;

do $$
begin
  insert into public.videos (user_id, prompt) values (auth.uid(), 'تجاوز الخصم');
  raise exception '  ❌ FAIL: المستخدم أنشأ فيديو دون خصم نقطة!';
exception when insufficient_privilege then raise notice '  ✅ إنشاء فيديو من المتصفح مرفوض';
end $$;

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٧) 🔒 هل يستطيع المستخدم مناداة دوال النقاط مباشرة؟'
do $$
declare v integer;
begin
  v := public.add_credits(auth.uid(), 1000, 'purchase', 'forged-' || random());
  raise exception '  ❌ FAIL خطير: نادى add_credits ومنح نفسه نقاطاً! الرصيد=%', v;
exception when insufficient_privilege then raise notice '  ✅ add_credits غير قابلة للمناداة من المستخدم';
end $$;

do $$
begin
  perform public.consume_credit(auth.uid(), 'forged');
  raise exception '  ❌ FAIL: نادى consume_credit مباشرة!';
exception
  when insufficient_privilege then raise notice '  ✅ consume_credit غير قابلة للمناداة من المستخدم';
  when sqlstate 'P0001'       then raise exception '  ❌ FAIL: الدالة نُفّذت فعلاً (الصلاحية لم تُسحب)';
end $$;

-- ───────────────────────────────────────────────────────────────
\echo ''
\echo '── ٨) حفظ المشاريع: تسمية واستعادة مسموحة، تزوير النتائج ممنوع'
do $$
declare n integer;
begin
  update public.videos set project_name = 'إعلان العطر' where id='aaaaaaaa-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n = 1 then raise notice '  ✅ يستطيع تسمية مشروعه';
  else raise exception '  ❌ FAIL: تسمية المشروع محجوبة (n=%)', n; end if;
end $$;

do $$
declare n integer;
begin
  update public.videos set deleted_at = now() where id='aaaaaaaa-0000-0000-0000-000000000001';
  update public.videos set deleted_at = null  where id='aaaaaaaa-0000-0000-0000-000000000001';
  get diagnostics n = row_count;
  if n = 1 then raise notice '  ✅ الحذف الناعم والاستعادة يعملان';
  else raise exception '  ❌ FAIL: الاستعادة محجوبة'; end if;
end $$;

do $$
begin
  update public.videos set video_url = 'https://evil.example/fake.mp4'
   where id='aaaaaaaa-0000-0000-0000-000000000001';
  raise exception '  ❌ FAIL خطير: المستخدم استبدل رابط الفيديو!';
exception when insufficient_privilege then raise notice '  ✅ تعديل video_url مرفوض (صلاحية عمود)';
end $$;

do $$
begin
  update public.videos set status = 'completed' where id='aaaaaaaa-0000-0000-0000-000000000001';
  raise exception '  ❌ FAIL خطير: المستخدم غيّر حالة الفيديو إلى مكتمل!';
exception when insufficient_privilege then raise notice '  ✅ تعديل status مرفوض';
end $$;

do $$
declare n integer;
begin
  update public.videos set project_name = 'سرقة' where id='bbbbbbbb-0000-0000-0000-000000000002';
  get diagnostics n = row_count;
  if n = 0 then raise notice '  ✅ لا يستطيع تسمية مشروع مستخدم آخر';
  else raise exception '  ❌ FAIL خطير: عدّل مشروع غيره!'; end if;
end $$;

reset role;
reset request.jwt.claim.sub;

\echo ''
\echo '══════════ انتهت الاختبارات السلوكية ══════════'
