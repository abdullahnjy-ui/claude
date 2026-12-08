// ============================================================================
//  create-invoice — يُنادى من المتصفح عند اختيار باقة
//  المسؤولية: إنشاء فاتورة في ميسّر (Moyasar) وإرجاع رابط الدفع.
//  ⚠️ السعر وعدد النقاط يُقرآن من الخادم فقط (PLANS) — العميل يرسل plan_id وحده.
// ============================================================================
import { cors, json, adminClient, requireUser, PLANS } from "../_shared/common.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST")    return json({ error: "الطريقة غير مدعومة" }, 405);

  try {
    const { user, error: authErr } = await requireUser(req);
    if (!user) return json({ error: authErr }, 401);

    const body    = await req.json().catch(() => ({}));
    const planId  = String(body.plan_id ?? "");
    const plan    = PLANS[planId];
    if (!plan) return json({ error: "باقة غير معروفة" }, 400);

    const SECRET = Deno.env.get("MOYASAR_SECRET_KEY");
    if (!SECRET) return json({ error: "بوابة الدفع غير مهيّأة: MOYASAR_SECRET_KEY مفقود" }, 500);

    const admin = adminClient();

    // سجّل محاولة الدفع قبل مناداة البوابة
    const { data: pay, error: payErr } = await admin.from("payments").insert({
      user_id: user.id, plan_id: planId,
      credits: plan.credits, amount_halalas: plan.priceHalalas,
      status: "initiated",
    }).select("id").single();
    if (payErr) throw new Error("فشل إنشاء سجل الدفع: " + payErr.message);

    // رابط الرجوع بعد الدفع
    const callbackUrl = String(body.callback_url ?? Deno.env.get("SITE_URL") ?? "");

    // فاتورة ميسّر (المبالغ بالهللات: 49 ريال = 4900)
    const res = await fetch("https://api.moyasar.com/v1/invoices", {
      method: "POST",
      headers: {
        "Authorization": "Basic " + btoa(SECRET + ":"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: plan.priceHalalas,
        currency: "SAR",
        description: `${plan.name} — ${plan.credits} فيديو`,
        callback_url: callbackUrl,
        success_url: callbackUrl,
        back_url: callbackUrl,
        metadata: { user_id: user.id, payment_id: pay.id, plan_id: planId },
      }),
    });

    const inv = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("moyasar invoice error:", res.status, inv);
      await admin.from("payments").update({ status: "failed" }).eq("id", pay.id);
      return json({ error: "تعذّر إنشاء فاتورة الدفع. حاول مرة أخرى." }, 502);
    }

    await admin.from("payments").update({ moyasar_id: inv.id }).eq("id", pay.id);

    return json({ ok: true, url: inv.url, invoice_id: inv.id });

  } catch (err) {
    console.error("create-invoice:", err);
    return json({ error: "خطأ في إنشاء الفاتورة" }, 500);
  }
});
