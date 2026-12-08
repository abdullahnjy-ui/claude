// ============================================================================
//  generate-video — يُنادى من المتصفح
//  المسؤولية: التحقق من المستخدم ← حجز نقطة ← إرسال الطلب لطابور fal.ai
//  ⚠️ FAL_KEY لا يصل إلى المتصفح إطلاقاً. هذه الدالة وحدها تعرفه.
// ============================================================================
import { cors, json, adminClient, requireUser } from "../_shared/common.ts";

// نماذج fal — قابلة للتغيير من متغيرات البيئة بدون تعديل الكود
// (راجع README لجدول التكاليف قبل تغييرها — هي التي تحدّد هامش ربحك)
const MODEL_I2V = Deno.env.get("FAL_MODEL_I2V") ?? "fal-ai/wan/v2.2-a14b/image-to-video/turbo";
const MODEL_T2V = Deno.env.get("FAL_MODEL_T2V") ?? "fal-ai/wan/v2.2-a14b/text-to-video/turbo";
const RESOLUTION = Deno.env.get("FAL_RESOLUTION") ?? "720p";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST")    return json({ error: "الطريقة غير مدعومة" }, 405);

  const admin = adminClient();
  let videoId: string | null = null;
  let userId: string | null = null;

  try {
    // ---- ١) المستخدم ----
    const { user, error: authErr } = await requireUser(req);
    if (!user) return json({ error: authErr }, 401);
    userId = user.id;

    // ---- ٢) المدخلات ----
    const body = await req.json().catch(() => ({}));
    const prompt = String(body.prompt ?? "").trim();
    const imageUrl: string | null = body.image_url ?? null;
    const aspect = body.aspect_ratio === "1:1" ? "1:1" : "9:16";
    const projectName = body.project_name ? String(body.project_name).slice(0, 80) : null;
    const parentId: string | null = body.parent_id ?? null;

    if (prompt.length < 3)   return json({ error: "اكتب وصفاً لحركة الفيديو (٣ أحرف على الأقل)" }, 400);
    if (prompt.length > 600) return json({ error: "الوصف طويل جداً (٦٠٠ حرف كحد أقصى)" }, 400);

    // رابط الصورة يجب أن يكون من مخزن مشروعنا — يمنع تمرير أي رابط خارجي
    if (imageUrl) {
      const ownBucket = `${Deno.env.get("SUPABASE_URL")}/storage/v1/object/public/product-images/`;
      if (!imageUrl.startsWith(ownBucket)) {
        return json({ error: "رابط الصورة غير مقبول — يجب أن يكون مرفوعاً إلى مخزن المنصة" }, 400);
      }
    }

    const FAL_KEY = Deno.env.get("FAL_KEY");
    if (!FAL_KEY) {
      return json({
        error: "خدمة التوليد غير مربوطة: FAL_KEY غير مضبوط على الخادم. " +
               "نفّذ: supabase secrets set FAL_KEY=\"...\" ثم أعد نشر الدالة.",
      }, 503);
    }
    if (!Deno.env.get("WEBHOOK_SECRET")) {
      return json({
        error: "WEBHOOK_SECRET غير مضبوط — بدونه لا يمكن استلام الفيديو بأمان. " +
               "نفّذ: supabase secrets set WEBHOOK_SECRET=\"$(openssl rand -hex 24)\"",
      }, 503);
    }

    const model = imageUrl ? MODEL_I2V : MODEL_T2V;

    // ---- ٣) أنشئ سجل الفيديو (المشروع) ----
    const { data: vid, error: insErr } = await admin.from("videos").insert({
      user_id: userId, prompt, image_url: imageUrl,
      aspect_ratio: aspect, resolution: RESOLUTION, model, status: "queued",
      project_name: projectName, parent_id: parentId,
    }).select("id").single();
    if (insErr) {
      if ((insErr.message || "").match(/column .* does not exist/i)) {
        return json({ error: "مخطط قاعدة البيانات قديم — أعد تطبيق supabase/schema.sql كاملاً." }, 500);
      }
      throw new Error("فشل إنشاء سجل الفيديو: " + insErr.message);
    }
    videoId = vid.id;

    // ---- ٤) احجز النقطة (ذرّياً) قبل أي إنفاق على fal ----
    const { data: left, error: credErr } = await admin.rpc("consume_credit", {
      p_user: userId, p_ref: videoId,
    });
    if (credErr) {
      await admin.from("videos").delete().eq("id", videoId);
      const insufficient = (credErr.message || "").includes("INSUFFICIENT_CREDITS");
      return json(
        { error: insufficient ? "رصيدك صفر — اشترِ باقة لمواصلة التوليد." : "تعذّر خصم النقطة" },
        insufficient ? 402 : 500,
      );
    }

    // ---- ٥) أرسل لطابور fal (غير متزامن — التوليد يأخذ دقائق) ----
    const secret = Deno.env.get("WEBHOOK_SECRET") ?? "";
    const webhookUrl =
      `${Deno.env.get("SUPABASE_URL")}/functions/v1/fal-webhook` +
      `?video_id=${videoId}&token=${encodeURIComponent(secret)}`;

    const input: Record<string, unknown> = { prompt, resolution: RESOLUTION, aspect_ratio: aspect };
    if (imageUrl) input.image_url = imageUrl;

    const falRes = await fetch(
      `https://queue.fal.run/${model}?fal_webhook=${encodeURIComponent(webhookUrl)}`,
      {
        method: "POST",
        headers: { "Authorization": `Key ${FAL_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );

    if (!falRes.ok) {
      const detail = await falRes.text();
      // رسائل صريحة لأشهر أسباب الفشل، بدل "خطأ غير معروف"
      if (falRes.status === 401 || falRes.status === 403) {
        throw new Error("مفتاح FAL_KEY غير صالح أو منتهي — أعد توليده من fal.ai/dashboard/keys.");
      }
      if (falRes.status === 402) {
        throw new Error("رصيد حساب fal.ai نفد — أضف رصيداً من لوحة fal لمواصلة التوليد.");
      }
      if (falRes.status === 404) {
        throw new Error(`النموذج «${model}» غير موجود على fal — صحّح FAL_MODEL_I2V / FAL_MODEL_T2V.`);
      }
      if (falRes.status === 422) {
        throw new Error(`fal رفض المدخلات: ${detail.slice(0, 200)}`);
      }
      if (falRes.status === 429) {
        throw new Error("طلبات كثيرة على fal في وقت واحد — حاول بعد قليل.");
      }
      throw new Error(`fal رفض الطلب (${falRes.status}): ${detail.slice(0, 250)}`);
    }

    const falJson = await falRes.json();
    const requestId = falJson.request_id ?? falJson.requestId;

    await admin.from("videos").update({
      status: "processing", fal_request_id: requestId,
    }).eq("id", videoId);

    return json({ ok: true, video_id: videoId, request_id: requestId, credits_left: left });

  } catch (err) {
    // أي فشل بعد خصم النقطة ⇒ أرجعها فوراً. العميل لا يدفع ثمن خطأ عندنا.
    const reason = String((err as Error)?.message ?? err).slice(0, 400);
    console.error("generate-video:", reason);

    let refunded = false;
    if (videoId && userId) {
      await admin.from("videos").update({
        status: "failed", error_message: reason, completed_at: new Date().toISOString(),
      }).eq("id", videoId);
      const { error: rErr } = await admin.rpc("refund_credit", { p_user: userId, p_ref: videoId });
      refunded = !rErr;
    }

    // السبب الحقيقي يُعرض للمستخدم — لا رسالة نجاح وهمية ولا خطأ مبهم
    return json({
      error: reason + (refunded ? " · أُعيدت نقطتك إلى رصيدك." : ""),
      refunded,
    }, 502);
  }
});
