// ============================================================================
//  moyasar-webhook — يُنادى من ميسّر عند نجاح الدفع (لا يُنادى من المتصفح)
//  المسؤولية: إضافة النقاط بعد تأكيد الدفع من الخادم.
//  اضبطها كـ public (no-verify-jwt). الحماية: secret_token الذي تضعه في لوحة ميسّر.
//
//  ⚠️ قاعدة لا تُخالف: لا تضف النقاط أبداً من المتصفح بعد العودة من البوابة.
//     أي شخص يستطيع فتح رابط النجاح يدوياً. النقاط تُضاف من هنا فقط.
// ============================================================================
import { json, adminClient, PLANS } from "../_shared/common.ts";

Deno.serve(async (req) => {
  const admin = adminClient();

  try {
    const body     = await req.json().catch(() => ({}));
    const expected = Deno.env.get("MOYASAR_WEBHOOK_SECRET") ?? "";

    // ميسّر يرسل secret_token داخل الحمولة إذا ضبطته في لوحة التحكم
    const provided = body.secret_token
      ?? new URL(req.url).searchParams.get("token")
      ?? "";
    if (!expected || provided !== expected) {
      console.warn("moyasar-webhook: توكن غير صالح");
      return json({ error: "forbidden" }, 403);
    }

    const data   = body.data ?? body;
    const status = String(data.status ?? "").toLowerCase();
    const type   = String(body.type ?? "");

    // نتعامل فقط مع الدفع المكتمل
    const isPaid = status === "paid" || type.includes("paid");
    if (!isPaid) return json({ ok: true, ignored: type || status });

    const meta      = data.metadata ?? {};
    const moyasarId = String(data.id ?? "");
    const paymentId = meta.payment_id ?? null;
    const userId    = meta.user_id ?? null;

    // اعثر على سجل الدفع — بالمعرّف من الـ metadata أو بمعرّف ميسّر
    let q = admin.from("payments").select("id,user_id,plan_id,credits,status,amount_halalas");
    q = paymentId ? q.eq("id", paymentId) : q.eq("moyasar_id", moyasarId);
    const { data: pay } = await q.single();

    if (!pay) { console.error("moyasar-webhook: سجل الدفع غير موجود", { moyasarId, paymentId }); return json({ ok: false }, 404); }
    if (pay.status === "paid") return json({ ok: true, already: true });

    // تحقّق أن المبلغ المدفوع يطابق سعر الباقة عند الخادم
    const plan = PLANS[pay.plan_id];
    const paidAmount = Number(data.amount ?? 0);
    if (plan && paidAmount && paidAmount < plan.priceHalalas) {
      console.error("moyasar-webhook: المبلغ أقل من سعر الباقة", { paidAmount, expected: plan.priceHalalas });
      await admin.from("payments").update({ status: "failed", moyasar_id: moyasarId }).eq("id", pay.id);
      return json({ ok: false, error: "amount_mismatch" }, 400);
    }

    const credits = plan?.credits ?? pay.credits;

    await admin.from("payments").update({
      status: "paid", moyasar_id: moyasarId, paid_at: new Date().toISOString(),
    }).eq("id", pay.id);

    // إضافة النقاط — idempotent: نفس الـ ref لا يُحتسب مرتين
    await admin.rpc("add_credits", {
      p_user: userId ?? pay.user_id,
      p_credits: credits,
      p_reason: "purchase",
      p_ref: pay.id,
    });

    // ملاحظة: إجمالي المصروف لكل مستخدم يُحسب من جدول payments عند الحاجة،
    // فهو المصدر الموثوق ولا داعي لتكراره في profiles.

    console.log("moyasar-webhook: أُضيفت", credits, "نقطة للمستخدم", userId ?? pay.user_id);
    return json({ ok: true, credits_added: credits });

  } catch (err) {
    console.error("moyasar-webhook:", err);
    return json({ ok: false }, 500);
  }
});
