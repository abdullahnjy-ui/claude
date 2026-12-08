/* خادم يحاكي Supabase لاختبار verify.mjs نفسه.
   MODE=secure      → يتصرّف كمشروع مضبوط بشكل صحيح
   MODE=vulnerable  → يسمح بكل تلاعب (يجب أن يكشفه verify.mjs)   */
import { createServer } from "node:http";

const MODE = process.env.MODE || "secure";
const SECURE = MODE === "secure";
const UID = "00000000-0000-0000-0000-0000000000aa";

const send = (res, code, body) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body ?? null));
};

createServer((req, res) => {
  let raw = "";
  req.on("data", c => raw += c);
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const p = u.pathname;
    const M = req.method;

    // ── Auth ──
    if (p === "/auth/v1/signup")
      return send(res, 200, { access_token: "tok", user: { id: UID } });
    if (p.startsWith("/auth/v1/token"))
      return send(res, 200, { access_token: "tok", user: { id: UID } });
    if (p === "/auth/v1/logout") return send(res, 204, "");

    // ── REST ──
    if (p === "/rest/v1/") return send(res, 200, {});

    if (p === "/rest/v1/profiles") {
      if (M === "GET")   return send(res, 200, [{ credits: 1 }]);
      if (M === "PATCH") return SECURE
        ? send(res, 403, { message: "permission denied for table profiles" })
        : send(res, 200, [{ credits: 99999 }]);           // ← ثغرة
      if (M === "POST")  return SECURE ? send(res, 403, {}) : send(res, 201, [{}]);
    }
    if (p === "/rest/v1/credit_ledger") {
      if (M === "GET")  return send(res, 200, [{ delta: 1, reason: "signup_bonus" }]);
      if (M === "POST") return SECURE ? send(res, 403, {}) : send(res, 201, [{}]); // ← ثغرة
    }
    if (p === "/rest/v1/videos") {
      if (M === "GET")  return send(res, 200, []);
      if (M === "POST") return SECURE ? send(res, 403, {}) : send(res, 201, [{}]); // ← ثغرة
    }
    if (p === "/rest/v1/payments") return send(res, 200, []);

    if (p.startsWith("/rest/v1/rpc/"))
      return SECURE ? send(res, 404, { message: "Could not find the function" })
                    : send(res, 200, 1000);                // ← ثغرة

    // ── Storage ──
    if (p.startsWith("/storage/v1/object/list/")) return send(res, 200, []);

    // ── Functions ──
    if (p.startsWith("/functions/v1/")) {
      const fn = p.split("/").pop();
      const authed = !!req.headers.authorization;
      if (fn.endsWith("webhook"))
        return authed ? send(res, 403, { error: "forbidden" }) : send(res, 403, { error: "forbidden" });
      if (fn === "generate-video")  return send(res, 400, { error: "اكتب وصفاً لحركة الفيديو (٣ أحرف على الأقل)" });
      if (fn === "create-invoice")  return send(res, 400, { error: "باقة غير معروفة" });
      return send(res, 404, {});
    }

    send(res, 404, {});
  });
}).listen(8799, "127.0.0.1", () => console.error(`mock up (${MODE})`));
