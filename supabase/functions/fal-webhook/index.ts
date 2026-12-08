// ============================================================================
//  fal-webhook — يُنادى من fal.ai عند انتهاء التوليد (لا يُنادى من المتصفح)
//  المسؤولية: حفظ الفيديو في Storage، أو إرجاع النقطة عند الفشل.
//  مهم: اضبط هذه الدالة كـ public (no-verify-jwt) لأن fal لا يملك توكن مستخدم.
//        الحماية تأتي من WEBHOOK_SECRET في رابط الاستدعاء.
// ============================================================================
import { json, adminClient } from "../_shared/common.ts";

Deno.serve(async (req) => {
  const url      = new URL(req.url);
  const videoId  = url.searchParams.get("video_id");
  const token    = url.searchParams.get("token");
  const expected = Deno.env.get("WEBHOOK_SECRET") ?? "";

  // تحقّق من السر — بدونه يستطيع أي شخص تزييف "نجاح" التوليد
  if (!expected || token !== expected) {
    console.warn("fal-webhook: توكن غير صالح");
    return json({ error: "forbidden" }, 403);
  }
  if (!videoId) return json({ error: "video_id مفقود" }, 400);

  const admin = adminClient();

  try {
    const payload = await req.json().catch(() => ({}));
    const status  = String(payload.status ?? "").toUpperCase();

    const { data: video } = await admin
      .from("videos").select("id,user_id,status").eq("id", videoId).single();

    if (!video) return json({ error: "الفيديو غير موجود" }, 404);
    // حماية ضد الاستدعاء المتكرر
    if (video.status === "completed" || video.status === "failed") return json({ ok: true, skipped: true });

    // ---------- فشل ----------
    if (status === "ERROR" || status === "FAILED" || payload.error) {
      const msg = String(payload.error?.message ?? payload.error ?? "فشل التوليد في fal.ai").slice(0, 400);
      await admin.from("videos").update({
        status: "failed", error_message: msg, completed_at: new Date().toISOString(),
      }).eq("id", videoId);
      await admin.rpc("refund_credit", { p_user: video.user_id, p_ref: videoId });
      return json({ ok: true, refunded: true });
    }

    // ---------- نجاح ----------
    const result  = payload.payload ?? payload;
    const falUrl  = result?.video?.url ?? result?.videos?.[0]?.url ?? result?.url ?? null;
    if (!falUrl) throw new Error("لم يصل رابط الفيديو في حمولة fal");

    // انسخ الملف إلى Storage: روابط fal مؤقتة وقد تختفي لاحقاً
    let finalUrl = falUrl;
    try {
      const file = await fetch(falUrl);
      if (file.ok) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const path  = `${video.user_id}/${videoId}.mp4`;
        const up = await admin.storage.from("videos")
          .upload(path, bytes, { contentType: "video/mp4", upsert: true });
        if (!up.error) {
          finalUrl = admin.storage.from("videos").getPublicUrl(path).data.publicUrl;
        }
      }
    } catch (copyErr) {
      console.warn("fal-webhook: تعذّر نسخ الفيديو، سنستخدم رابط fal:", copyErr);
    }

    // سجّل التكلفة الفعلية إن أرسلتها fal (لمراقبة الهامش)
    const cost = payload.metrics?.cost ?? payload.cost ?? null;

    await admin.from("videos").update({
      status: "completed",
      video_url: finalUrl,
      cost_usd: cost,
      completed_at: new Date().toISOString(),
    }).eq("id", videoId);

    return json({ ok: true });

  } catch (err) {
    console.error("fal-webhook:", err);
    // لا نترك العميل خاسراً نقطته بسبب خطأ عندنا
    const { data: v } = await admin.from("videos").select("user_id,status").eq("id", videoId).single();
    if (v && v.status !== "failed" && v.status !== "completed") {
      await admin.from("videos").update({
        status: "failed",
        error_message: String((err as Error).message).slice(0, 400),
        completed_at: new Date().toISOString(),
      }).eq("id", videoId);
      await admin.rpc("refund_credit", { p_user: v.user_id, p_ref: videoId });
    }
    return json({ ok: false }, 500);
  }
});
