// أدوات مشتركة بين دوال Edge
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.47.10";

export const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

/** عميل بصلاحيات كاملة — يتخطّى RLS. لا يُستخدم إلا داخل الخادم. */
export function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );
}

/** يتحقّق من توكن المستخدم القادم في ترويسة Authorization ويعيد المستخدم. */
export async function requireUser(req: Request) {
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return { user: null, error: "غير مصرّح: لا يوجد توكن" };

  const sb = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false } },
  );
  const { data, error } = await sb.auth.getUser();
  if (error || !data.user) return { user: null, error: "غير مصرّح: جلسة غير صالحة" };
  return { user: data.user, error: null };
}

/**
 * الباقات — المصدر الوحيد للحقيقة.
 * ⚠️ لا تأخذ السعر أو عدد النقاط من المتصفح أبداً. العميل يرسل plan_id فقط.
 * يجب أن تطابق PLANS في index.html.
 */
export const PLANS: Record<string, { name: string; priceHalalas: number; credits: number }> = {
  basic:  { name: "الباقة الأساسية",        priceHalalas: 4900,  credits: 12  },
  pro:    { name: "الباقة الاحترافية",       priceHalalas: 12900, credits: 40  },
  agency: { name: "باقة المتاجر والوكالات",  priceHalalas: 29900, credits: 110 },
};
