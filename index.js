"use strict";
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const crypto = require("crypto");

initializeApp();

const WA_TOKEN = defineSecret("WHATSAPP_TOKEN");            // kalıcı (sistem kullanıcısı) erişim token'ı
const WA_VERIFY = defineSecret("WHATSAPP_VERIFY_TOKEN");    // webhook doğrulama kelimesi
const WA_SECRET = defineSecret("WHATSAPP_APP_SECRET");      // Meta uygulamasının "App Secret" değeri (imza doğrulaması)
const ANTHROPIC_KEY = defineSecret("ANTHROPIC_API_KEY");    // Anthropic (Claude) API anahtarı
const AI_BELGE_KEY = defineSecret("AI_BELGE_KEY");          // cari programın ⚙ ayarına girilen anahtar (kendiniz belirlersiniz)

const GRAPH = "https://graph.facebook.com/v23.0";
const MAX_BYTES = 15 * 1024 * 1024;

const EXT = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "application/pdf": "pdf",
};

function safeName(s) {
  return String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function validSignature(req, secret) {
  const sig = req.get("x-hub-signature-256") || "";
  if (!sig.startsWith("sha256=") || !req.rawBody) return false;
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  const got = sig.slice(7);
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

async function downloadMedia(mediaId, token) {
  const meta = await fetch(`${GRAPH}/${encodeURIComponent(mediaId)}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!meta.ok) {
  const t = await meta.text().catch(() => "");
  throw new Error("Medya bilgisi alınamadı: HTTP " + meta.status + " " + t.slice(0, 300) + " | token uzunluk: " + String(token).length + ", son4: " + String(token).slice(-4));
}
  const info = await meta.json();
  if (info.file_size && info.file_size > MAX_BYTES) throw new Error("Dosya çok büyük");
  const file = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
  if (!file.ok) throw new Error("Medya indirilemedi: HTTP " + file.status);
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("Dosya çok büyük");
  return { buf, mime: (info.mime_type || file.headers.get("content-type") || "application/octet-stream").split(";")[0] };
}

async function handleMessage(msg, contacts, token) {
  const type = msg.type;
  if (type !== "image" && type !== "document") return "atlandı";
  const media = msg[type];
  if (!media || !media.id) return "atlandı";

  const db = getFirestore();
  const docId = String(msg.id).replace(/[^A-Za-z0-9_-]/g, "_");
  const ref = db.collection("whatsappGelen").doc(docId);
  if ((await ref.get()).exists) return "zaten var";   // Meta aynı mesajı tekrar gönderebilir

  const { buf, mime } = await downloadMedia(media.id, token);
  if (!EXT[mime]) return "desteklenmeyen tür: " + mime;

  const origName = safeName(media.filename) || ("whatsapp-" + docId.slice(-8) + "." + EXT[mime]);
  const path = `whatsapp/${docId}.${EXT[mime]}`;
  await getStorage().bucket().file(path).save(buf, { contentType: mime, resumable: false });

  const contact = (contacts || []).find((c) => c.wa_id === msg.from);
  await ref.set({
    name: origName,
    type: mime,
    path,
    from: msg.from || "",
    fromName: (contact && contact.profile && contact.profile.name) || "",
    caption: media.caption || "",
    sentAt: msg.timestamp ? Number(msg.timestamp) * 1000 : Date.now(),
    receivedAt: FieldValue.serverTimestamp(),
    imported: false,
  });
  return "kaydedildi";
}

exports.whatsappWebhook = onRequest(
  { secrets: [WA_TOKEN, WA_VERIFY, WA_SECRET], region: "europe-west1", timeoutSeconds: 60, memory: "512MiB", maxInstances: 5 },
  async (req, res) => {
    // Meta webhook doğrulaması (panelde "Verify and save" dediğinizde)
    if (req.method === "GET") {
      if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === WA_VERIFY.value()) {
        return res.status(200).send(String(req.query["hub.challenge"] || ""));
      }
      return res.sendStatus(403);
    }
    if (req.method !== "POST") return res.sendStatus(405);

    if (!validSignature(req, WA_SECRET.value())) {
      console.warn("Geçersiz imza, istek reddedildi");
      return res.sendStatus(401);
    }

    const results = [];
    try {
      const body = req.body || {};
      for (const entry of body.entry || []) {
        for (const ch of entry.changes || []) {
          const v = ch.value || {};
          for (const msg of v.messages || []) {
            try {
              results.push(await handleMessage(msg, v.contacts, WA_TOKEN.value()));
            } catch (e) {
              console.error("Mesaj işlenemedi", msg && msg.id, e.message);
              results.push("hata: " + e.message);
            }
          }
        }
      }
    } catch (e) {
      console.error("Webhook hatası", e);
    }
    console.log("Sonuç:", JSON.stringify(results));
    // Meta'ya her durumda 200 döneriz; aksi halde aynı mesajı tekrar tekrar gönderir
    return res.sendStatus(200);
  }
);


// ---------- Yapay zeka ile irsaliye / mazot fişi okuma (cari programdaki "Yapay zekayla oku") ----------
const AI_MODEL = "claude-sonnet-4-6";
const AI_PROMPT =
  "Bu fotoğraf bir irsaliye, akaryakıt/mazot fişi veya araç km sayacı olabilir. Görünenleri oku ve SADECE aşağıdaki JSON'u döndür, başka hiçbir şey yazma:\n" +
  '{"numara":"irsaliye/fiş numarası (yoksa boş)","tarih":"YYYY-MM-DD (yoksa boş)","plaka":"araç plakası (yoksa boş)","sofor":"şoför adı (yoksa boş)",' +
  '"firma":"firma/istasyon adı","urun":"ürün/hizmet cinsi (ör. motorin)","miktar":"litre veya adet; km sayacıysa km değeri (sayı)","tutar":"toplam tutar TL (sayı)",' +
  '"notlar":"önemli diğer bilgi, okunamayan kısımlar","emin":true veya false}\n' +
  "Emin olmadığın alanı boş bırak, tahmin etme. Sayıları Türkçe biçimde değil, düz sayı olarak yaz (ör. 1234.56). Tarihte gün/ay sırasına dikkat et (Türkiye: gg.aa.yyyy). Okuyamıyorsan emin=false yaz.";

exports.aiBelge = onRequest(
  { secrets: [ANTHROPIC_KEY, AI_BELGE_KEY], region: "europe-west1", timeoutSeconds: 120, memory: "512MiB", maxInstances: 5, cors: true },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "Yalnızca POST kabul edilir" });

    const k = String(req.query.k || "");
    const real = AI_BELGE_KEY.value();
    const a = Buffer.from(k), b = Buffer.from(real);
    if (!k || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "Geçersiz anahtar (AI_BELGE_KEY)" });
    }

    try {
      let body = req.body;
      if (typeof body === "string") body = JSON.parse(body);
      if (!body && req.rawBody) body = JSON.parse(req.rawBody.toString("utf8"));
      const resim = body && body.resim;
      const tip = (body && body.tip) || "image/jpeg";
      if (!resim || typeof resim !== "string") return res.status(400).json({ error: "resim yok" });
      if (!/^image\/(jpeg|png|webp)$/.test(tip)) return res.status(400).json({ error: "desteklenmeyen tür" });

      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_KEY.value(), "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: AI_MODEL,
          max_tokens: 600,
          messages: [{ role: "user", content: [
            { type: "image", source: { type: "base64", media_type: tip, data: resim } },
            { type: "text", text: AI_PROMPT },
          ] }],
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error("Anthropic hatası", r.status, JSON.stringify(j).slice(0, 500));
        return res.status(502).json({ error: "Yapay zeka hatası: " + ((j.error && j.error.message) || r.status) });
      }
      const text = (j.content || []).map((c) => c.text || "").join("");
      const m = /\{[\s\S]*\}/.exec(text);
      let belge = {};
      try { belge = m ? JSON.parse(m[0]) : {}; } catch (e) { belge = { notlar: "Yanıt çözümlenemedi", emin: false }; }
      return res.status(200).json({ belge });
    } catch (e) {
      console.error("aiBelge hatası", e);
      return res.status(500).json({ error: "Sunucu hatası: " + e.message });
    }
  }
);
