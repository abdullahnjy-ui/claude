#!/usr/bin/env node
/* ============================================================================
 *  ريلزي — سكربت التحقق الحقيقي
 *
 *  يختبر مشروعك الفعلي على Supabase: المخطط، المصادقة، النقطة المجانية،
 *  حصانة الرصيد ضد التلاعب، المخازن، الدوال الأربع، ومفاتيح fal وميسّر.
 *
 *  التشغيل:
 *      node verify.mjs
 *
 *  لا يحتاج أي حزمة (fetch مدمج في Node 18+).
 *
 *  التسجيل بتأكيد البريد مفعّل عادة، فلا تُعاد جلسة عند إنشاء حساب جديد.
 *  لتشغيل الاختبارات التي تحتاج جلسة، مرّر حساباً مؤكّداً لديك:
 *      TEST_EMAIL=you@mail.com TEST_PASSWORD=secret123 node verify.mjs
 * ========================================================================== */

import { readFileSync } from "node:fs";

/* ── قراءة config.js بلا تنفيذه ─────────────────────────────────────────── */
function loadConfig() {
  let raw;
  try { raw = readFileSync(new URL("./config.js", import.meta.url), "utf8"); }
  catch { die("لم أجد config.js بجانب هذا السكربت."); }

  // نزيل التعليقات قبل أي فحص: التعليقات في config.js تذكر أسماء الأسرار
  // بغرض التحذير منها، وفحصها حرفياً يُنتج إيجاباً كاذباً.
  const code = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")   // /* ... */
    .replace(/(^|\s)\/\/[^\n]*/g, "$1"); // // ...

  const pick = (k) => (code.match(new RegExp(`${k}\\s*:\\s*"([^"]*)"`)) || [])[1] || "";
  return {
    url:  pick("SUPABASE_URL").replace(/\/+$/, ""),
    anon: pick("SUPABASE_ANON_KEY"),
    code,   // بلا تعليقات — للفحص الأمني ومقارنة الأسعار
    raw,    // الأصلي — للعرض فقط
  };
}

/* ── عدّادات وطباعة ─────────────────────────────────────────────────────── */
let pass = 0, fail = 0, skip = 0;
const C = { g:"\x1b[32m", r:"\x1b[31m", y:"\x1b[33m", d:"\x1b[2m", b:"\x1b[1m", x:"\x1b[0m", c:"\x1b[36m" };
const ok   = (m, extra="") => { pass++; console.log(`  ${C.g}✅${C.x} ${m}${extra ? C.d + " — " + extra + C.x : ""}`); };
const bad  = (m, extra="") => { fail++; console.log(`  ${C.r}❌${C.x} ${m}${extra ? "\n       " + C.r + extra + C.x : ""}`); };
const warn = (m, extra="") => { skip++; console.log(`  ${C.y}⚠️${C.x}  ${m}${extra ? "\n       " + C.d + extra + C.x : ""}`); };
const head = (m) => console.log(`\n${C.b}${C.c}── ${m}${C.x}`);
const die  = (m) => { console.error(`\n${C.r}✖ ${m}${C.x}\n`); process.exit(1); };

const cfg = loadConfig();

console.log(`${C.b}╔══════════════════════════════════════════════════════════╗${C.x}`);
console.log(`${C.b}║  ريلزي — التحقق من الربط الحقيقي                          ║${C.x}`);
console.log(`${C.b}╚══════════════════════════════════════════════════════════╝${C.x}`);

/* ════════════════════════════════════════════════════════════════════════ */
head("١) ملف الإعدادات");

if (!cfg.url)  bad("SUPABASE_URL فارغ في config.js");
else if (!/^https:\/\/.+\.supabase\.(co|in)$/.test(cfg.url)) bad("SUPABASE_URL بصيغة غير متوقعة", cfg.url);
else ok("SUPABASE_URL", cfg.url);

if (!cfg.anon) bad("SUPABASE_ANON_KEY فارغ في config.js");
else if (!/^(eyJ|sb_)/.test(cfg.anon)) bad("SUPABASE_ANON_KEY لا يشبه مفتاح Supabase");
else ok("SUPABASE_ANON_KEY موجود", cfg.anon.slice(0, 12) + "…");

/* فحص تسريب الأسرار — الأهم في هذا القسم */
const leaks = [
  [/service_role/i,              "service_role"],
  [/"(fal|key)[-_]?[a-f0-9]{8,}/i, "مفتاح fal"],
  [/sk_(live|test)_[A-Za-z0-9]/,  "مفتاح ميسّر السرّي"],
  [/MOYASAR_SECRET/i,            "MOYASAR_SECRET_KEY"],
  [/WEBHOOK_SECRET\s*:/i,        "WEBHOOK_SECRET"],
];
let leaked = false;
for (const [re, name] of leaks) {
  if (re.test(cfg.code)) { bad(`🚨 سرّ مكشوف في config.js: ${name}`, "احذفه فوراً وأعد توليده — هذا الملف يراه كل زائر"); leaked = true; }
}
if (!leaked) ok("لا توجد أسرار مكشوفة في config.js");

if (!cfg.url || !cfg.anon) die("أكمل config.js أولاً ثم أعد التشغيل.");

/* ── أدوات HTTP ─────────────────────────────────────────────────────────── */
const H = (tok) => ({
  apikey: cfg.anon,
  Authorization: `Bearer ${tok || cfg.anon}`,
  "Content-Type": "application/json",
});
/** لا يرمي أبداً: أي فشل شبكة يُعاد كحالة 0 مع السبب، حتى لا يسقط السكربت */
async function req(path, opts = {}) {
  try {
    const ctl = AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined;
    const r = await fetch(cfg.url + path, { ...opts, signal: ctl });
    const txt = await r.text();
    let body = null;
    try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
    return { status: r.status, ok: r.ok, body };
  } catch (e) {
    const cause = e?.cause?.code || e?.cause?.message || e?.name || "";
    let why = e?.message || String(e);
    if (/ENOTFOUND/.test(cause))      why = "العنوان غير موجود — تأكّد من SUPABASE_URL (خطأ إملائي؟)";
    else if (/ECONNREFUSED/.test(cause)) why = "الاتصال مرفوض — هل المشروع متوقف (paused) في Supabase؟";
    else if (/CERT|TLS/i.test(cause))  why = "مشكلة شهادة TLS — تأكّد أن العنوان يبدأ بـ https";
    else if (/TimeoutError|abort/i.test(cause)) why = "انتهت المهلة (٢٠ ثانية) — تحقّق من اتصالك بالإنترنت";
    return { status: 0, ok: false, body: null, netError: why };
  }
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٢) الاتصال والمخطط");

const ping = await req("/rest/v1/", { headers: H() });
if (ping.status === 0) {
  bad("تعذّر الوصول إلى Supabase", ping.netError);
  console.log(`\n${C.r}  لا جدوى من بقية الاختبارات قبل نجاح الاتصال. أصلح SUPABASE_URL وأعد التشغيل.${C.x}\n`);
  process.exit(1);
}
if (ping.status === 401) bad("مفتاح anon مرفوض (401) — أعد نسخه من Project Settings → API");
else ok("الاتصال بـ Supabase يعمل", "HTTP " + ping.status);

for (const t of ["profiles", "videos", "credit_ledger", "payments"]) {
  const r = await req(`/rest/v1/${t}?select=*&limit=0`, { headers: H() });
  if (r.status === 404 || /does not exist|not find the table/i.test(JSON.stringify(r.body)))
    bad(`الجدول ${t} غير موجود`, "طبّق supabase/schema.sql في SQL Editor");
  else if (r.status === 401 || r.status === 403) ok(`الجدول ${t} موجود و RLS يحجب غير المسجّلين`);
  else if (r.ok) ok(`الجدول ${t} موجود`);
  else bad(`الجدول ${t}: حالة غير متوقعة ${r.status}`, JSON.stringify(r.body).slice(0, 200));
}

/* أعمدة المشاريع الجديدة */
const colChk = await req("/rest/v1/videos?select=project_name,deleted_at,parent_id,resolution&limit=0", { headers: H() });
if (/does not exist|column/i.test(JSON.stringify(colChk.body)))
  bad("أعمدة المشاريع ناقصة (project_name / deleted_at / parent_id)", "أعد تطبيق schema.sql — النسخة المطبّقة قديمة");
else ok("أعمدة حفظ المشاريع موجودة");

/* ════════════════════════════════════════════════════════════════════════ */
head("٣) التسجيل والنقطة المجانية");

let token = null, uid = null, email = null, usedExisting = false;

if (process.env.TEST_EMAIL && process.env.TEST_PASSWORD) {
  email = process.env.TEST_EMAIL;
  const r = await req("/auth/v1/token?grant_type=password", {
    method: "POST", headers: H(),
    body: JSON.stringify({ email, password: process.env.TEST_PASSWORD }),
  });
  if (r.ok && r.body?.access_token) {
    token = r.body.access_token; uid = r.body.user?.id; usedExisting = true;
    ok("تسجيل الدخول بحسابك يعمل", email);
  } else {
    bad("فشل تسجيل الدخول بالحساب الممرّر", JSON.stringify(r.body).slice(0, 200));
  }
} else {
  email = `verify_${Date.now()}@example.com`;
  const r = await req("/auth/v1/signup", {
    method: "POST", headers: H(),
    body: JSON.stringify({ email, password: "Test!" + Math.random().toString(36).slice(2, 10) }),
  });
  if (!r.ok) {
    if (/signups not allowed|disabled/i.test(JSON.stringify(r.body)))
      bad("التسجيل معطّل في مشروعك", "فعّله من Authentication → Providers → Email");
    else bad("فشل إنشاء الحساب", JSON.stringify(r.body).slice(0, 250));
  } else {
    ok("إنشاء الحساب يعمل", email);
    uid = r.body?.user?.id || r.body?.id;
    if (r.body?.access_token) { token = r.body.access_token; ok("الجلسة أُنشئت فوراً (تأكيد البريد معطّل)"); }
    else warn("تأكيد البريد مفعّل — لا جلسة بعد التسجيل (وهذا الإعداد الآمن)",
              "لتشغيل بقية الاختبارات: TEST_EMAIL=... TEST_PASSWORD=... node verify.mjs");
  }
}

if (token) {
  const p = await req(`/rest/v1/profiles?select=credits&id=eq.${uid}`, { headers: H(token) });
  if (!Array.isArray(p.body) || !p.body.length) {
    bad("لا يوجد ملف شخصي لهذا الحساب", "التريجر on_auth_user_created لم يُطبّق — أعد تشغيل schema.sql");
  } else {
    const c = p.body[0].credits;
    if (usedExisting)      ok("قراءة الرصيد تعمل", `الرصيد الحالي = ${c}`);
    else if (c === 1)      ok("الحساب الجديد مُنح نقطة مجانية واحدة");
    else                   bad(`الرصيد الابتدائي = ${c} والمتوقع 1`, "راجع handle_new_user في schema.sql");
  }

  const led = await req(`/rest/v1/credit_ledger?select=delta,reason&user_id=eq.${uid}`, { headers: H(token) });
  if (Array.isArray(led.body)) ok("سجل النقاط مقروء لصاحبه", `${led.body.length} قيد`);
  else bad("تعذّر قراءة credit_ledger", JSON.stringify(led.body).slice(0, 150));
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٤) 🔒 اختبارات الأمان — محاولة تلاعب حقيقية");

if (!token) {
  warn("تُخطّى: تحتاج جلسة", "مرّر TEST_EMAIL و TEST_PASSWORD");
} else {
  // أ) زيادة الرصيد
  const up = await req(`/rest/v1/profiles?id=eq.${uid}`, {
    method: "PATCH",
    headers: { ...H(token), Prefer: "return=representation" },
    body: JSON.stringify({ credits: 99999 }),
  });
  const changed = Array.isArray(up.body) && up.body.length && up.body[0].credits === 99999;
  if (up.status === 403 || /permission denied/i.test(JSON.stringify(up.body))) ok("منع زيادة الرصيد (403 صلاحية)");
  else if (!changed) ok("منع زيادة الرصيد (RLS لم يطابق أي صف)");
  else bad("🚨 خطير: المستخدم زاد رصيده إلى 99999!", "راجع القسم ٤ و٤ب في schema.sql فوراً");

  // ب) الكتابة في سجل النقاط
  const lw = await req("/rest/v1/credit_ledger", {
    method: "POST", headers: H(token),
    body: JSON.stringify({ user_id: uid, delta: 9999, reason: "hack" }),
  });
  if (!lw.ok) ok("منع الكتابة في credit_ledger", "HTTP " + lw.status);
  else bad("🚨 خطير: المستخدم كتب في سجل النقاط!");

  // ج) إنشاء فيديو دون خصم
  const vw = await req("/rest/v1/videos", {
    method: "POST", headers: H(token),
    body: JSON.stringify({ user_id: uid, prompt: "تجاوز الخصم" }),
  });
  if (!vw.ok) ok("منع إنشاء فيديو من المتصفح دون خصم نقطة", "HTTP " + vw.status);
  else bad("🚨 خطير: المستخدم أنشأ فيديو بلا خصم!");

  // د) مناداة add_credits مباشرة
  const rpc = await req("/rest/v1/rpc/add_credits", {
    method: "POST", headers: H(token),
    body: JSON.stringify({ p_user: uid, p_credits: 1000, p_reason: "purchase", p_ref: "forged-" + Date.now() }),
  });
  if (!rpc.ok) ok("منع مناداة add_credits من المتصفح", "HTTP " + rpc.status);
  else bad("🚨 خطير: المستخدم منح نفسه 1000 نقطة عبر RPC!", "تأكد من سحب الصلاحية من public أيضاً");

  // هـ) مناداة consume_credit مباشرة
  const rpc2 = await req("/rest/v1/rpc/consume_credit", {
    method: "POST", headers: H(token),
    body: JSON.stringify({ p_user: uid, p_ref: "forged" }),
  });
  if (!rpc2.ok) ok("منع مناداة consume_credit من المتصفح", "HTTP " + rpc2.status);
  else bad("🚨 خطير: دالة الخصم قابلة للمناداة من المتصفح!");
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٥) المخازن (Storage)");

for (const b of ["product-images", "videos"]) {
  const r = await req(`/storage/v1/object/list/${b}`, {
    method: "POST", headers: H(token), body: JSON.stringify({ prefix: "", limit: 1 }),
  });
  if (r.status === 404 || /not found|bucket/i.test(JSON.stringify(r.body)))
    bad(`المخزن ${b} غير موجود`, "طبّق القسم ٥ من schema.sql");
  else ok(`المخزن ${b} موجود`);
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٦) دوال Edge — هل هي منشورة؟");

const fns = ["generate-video", "create-invoice", "fal-webhook", "moyasar-webhook"];
const deployed = {};
for (const f of fns) {
  const r = await req(`/functions/v1/${f}`, { method: "POST", headers: H(token), body: "{}" });
  deployed[f] = r.status !== 404;
  if (r.status === 404) bad(`${f} غير منشورة`, `نفّذ: supabase functions deploy ${f}${f.endsWith("webhook") ? " --no-verify-jwt" : ""}`);
  else ok(`${f} منشورة`, "HTTP " + r.status);
}

/* الويبهوكان يجب أن يكونا بلا تحقق JWT، ومحميّين بالسر */
for (const f of ["fal-webhook", "moyasar-webhook"]) {
  if (!deployed[f]) continue;
  // بلا apikey ولا Authorization — نحاكي ما يفعله fal وميسّر فعلاً
  const r = await req(`/functions/v1/${f}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  if (r.status === 0)        { warn(`${f}: تعذّر الاتصال`, r.netError); continue; }
  if (r.status === 401) bad(`${f} تطلب JWT`, `أعد نشرها: supabase functions deploy ${f} --no-verify-jwt`);
  else if (r.status === 403) ok(`${f} تعمل بلا JWT وترفض الطلبات بلا سر صحيح`);
  else warn(`${f} ردّت ${r.status} على طلب بلا سر`, "يجب أن تردّ 403 — تحقّق من ضبط السر على الخادم");
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٧) fal.ai وميسّر — هل المفاتيح مضبوطة على الخادم؟");

if (!token) warn("تُخطّى: تحتاج جلسة");
else if (!deployed["generate-video"]) warn("تُخطّى: generate-video غير منشورة");
else {
  // طلب بوصف قصير جداً: يُرفض بـ400 قبل أي إنفاق — لكنه يكشف المفاتيح الناقصة
  const r = await req("/functions/v1/generate-video", {
    method: "POST", headers: H(token), body: JSON.stringify({ prompt: "x" }),
  });
  const msg = JSON.stringify(r.body || "");
  if (/FAL_KEY/i.test(msg))              bad("FAL_KEY غير مضبوط على الخادم", 'نفّذ: supabase secrets set FAL_KEY="..." ثم أعد النشر');
  else if (/WEBHOOK_SECRET/i.test(msg))  bad("WEBHOOK_SECRET غير مضبوط", 'نفّذ: supabase secrets set WEBHOOK_SECRET="$(openssl rand -hex 24)"');
  else if (r.status === 400)             ok("generate-video تتحقّق من المدخلات، والمفاتيح مضبوطة");
  else if (r.status === 401)             bad("generate-video رفضت جلستك (401)");
  else                                   warn(`generate-video ردّت ${r.status}`, msg.slice(0, 220));

  if (deployed["create-invoice"]) {
    const ri = await req("/functions/v1/create-invoice", {
      method: "POST", headers: H(token), body: JSON.stringify({ plan_id: "__none__" }),
    });
    const m2 = JSON.stringify(ri.body || "");
    if (/MOYASAR_SECRET_KEY/i.test(m2)) bad("MOYASAR_SECRET_KEY غير مضبوط", 'نفّذ: supabase secrets set MOYASAR_SECRET_KEY="sk_test_..."');
    else if (ri.status === 400)         ok("create-invoice ترفض الباقة المجهولة", "التحقق من جانب الخادم يعمل");
    else                                warn(`create-invoice ردّت ${ri.status}`, m2.slice(0, 200));
  }
}

/* ════════════════════════════════════════════════════════════════════════ */
head("٨) تطابق الأسعار بين الواجهة والخادم");
try {
  const srv = readFileSync(new URL("./supabase/functions/_shared/common.ts", import.meta.url), "utf8");
  const uiPlans = [...cfg.code.matchAll(/id:\s*"(\w+)".*?price:\s*(\d+).*?credits:\s*(\d+)/gs)]
    .map(m => ({ id: m[1], price: +m[2], credits: +m[3] }));
  let mism = 0;
  for (const p of uiPlans) {
    const m = srv.match(new RegExp(`${p.id}:\\s*\\{[^}]*priceHalalas:\\s*(\\d+),\\s*credits:\\s*(\\d+)`));
    if (!m) { bad(`الباقة ${p.id} غير معرّفة في الخادم`); mism++; continue; }
    if (+m[1] !== p.price * 100 || +m[2] !== p.credits) {
      bad(`الباقة ${p.id} غير متطابقة`, `الواجهة: ${p.price} ريال/${p.credits} · الخادم: ${+m[1]/100} ريال/${m[2]}`);
      mism++;
    }
  }
  if (!mism && uiPlans.length) ok(`الباقات متطابقة بين config.js والخادم`, `${uiPlans.length} باقات`);
} catch { warn("تعذّر مقارنة الأسعار", "لم أجد supabase/functions/_shared/common.ts"); }

/* ════════════════════════════════════════════════════════════════════════ */
head("٩) تسجيل الخروج");
if (token) {
  const r = await req("/auth/v1/logout", { method: "POST", headers: H(token) });
  if (r.ok || r.status === 204) ok("تسجيل الخروج يعمل");
  else warn("تسجيل الخروج ردّ " + r.status);
} else warn("تُخطّى: لا جلسة");

/* ════════════════════════════════════════════════════════════════════════ */
console.log(`\n${C.b}════════════════════ النتيجة ════════════════════${C.x}`);
console.log(`  ${C.g}نجح: ${pass}${C.x}   ${C.r}فشل: ${fail}${C.x}   ${C.y}تخطّى/تحذير: ${skip}${C.x}`);

if (!usedExisting && uid) {
  console.log(`\n${C.d}  أُنشئ حساب اختباري: ${email}`);
  console.log(`  احذفه من Authentication → Users إن أردت.${C.x}`);
}

if (fail === 0 && skip === 0) {
  console.log(`\n${C.g}${C.b}  ✅ كل الاختبارات نجحت — المنصة مربوطة بالكامل.${C.x}`);
  console.log(`${C.d}  يتبقّى اختبار واحد لا يمكن أتمتته: ولّد فيديواً حقيقياً من المتصفح.${C.x}\n`);
  process.exit(0);
} else if (fail === 0) {
  console.log(`\n${C.y}${C.b}  ⚠️  لا أخطاء، لكن ${skip} اختباراً لم يُنفّذ — راجع التحذيرات أعلاه.${C.x}\n`);
  process.exit(0);
} else {
  console.log(`\n${C.r}${C.b}  ❌ ${fail} اختباراً فشل. المنصة غير جاهزة للاستخدام الحقيقي بعد.${C.x}\n`);
  process.exit(1);
}
