"use strict";
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const crypto = require("crypto");
const { onRequest: onReq } = require("firebase-functions/v2/https");

initializeApp();

const WA_TOKEN = defineSecret("WHATSAPP_TOKEN");            // kalıcı (sistem kullanıcısı) erişim token'ı
const WA_VERIFY = defineSecret("WHATSAPP_VERIFY_TOKEN");    // webhook doğrulama kelimesi
const WA_SECRET = defineSecret("WHATSAPP_APP_SECRET");      // Meta uygulamasının "App Secret" değeri
const AI_KEY = defineSecret("ANTHROPIC_API_KEY");
const AI_BELGE_KEY = defineSecret("AI_BELGE_KEY");           // cari programın yapay zeka okuma adresine erişim anahtarı (kendiniz belirlersiniz)           // Claude API anahtarı (irsaliye numarasını okumak için)

const GRAPH = "https://graph.facebook.com/v23.0";
const AI_MODEL = "claude-sonnet-5-5";
const MAX_BYTES = 15 * 1024 * 1024;
const AI_MAX_BYTES = 4.5 * 1024 * 1024;   // yapay zekaya gönderilecek dosya üst sınırı (base64 sonrası API sınırına takılmasın)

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
  if (!meta.ok) throw new Error("Medya bilgisi alınamadı: HTTP " + meta.status);
  const info = await meta.json();
  if (info.file_size && info.file_size > MAX_BYTES) throw new Error("Dosya çok büyük");
  const file = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
  if (!file.ok) throw new Error("Medya indirilemedi: HTTP " + file.status);
  const buf = Buffer.from(await file.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("Dosya çok büyük");
  return { buf, mime: (info.mime_type || file.headers.get("content-type") || "application/octet-stream").split(";")[0] };
}

// ---- Yapay zeka: irsaliye üzerindeki numarayı (ve yardımcı bilgileri) oku. Hata olursa null döner, akış bozulmaz.
const AI_SYSTEM =
  'Sen bir sevk irsaliyesi okuyucususun. Fotoğraf/PDF içindeki belgeden bilgileri çıkar. SADECE şu JSON nesnesini döndür, başka metin yazma: ' +
  '{"belge_turu":"irsaliye|fatura|diger","numara":"","tarih":"YYYY-MM-DD","firma":"","plaka":"","emin":true}. ' +
  '"numara" belgenin irsaliye/seri sıra numarasıdır (genelde belgenin sağ üstünde, "No" veya "Seri/Sıra No" yanında). ' +
  'Vergi numarası, telefon, plaka, ETTN veya tarih ile KARIŞTIRMA. Numarayı belgede yazdığı gibi, harf eki varsa harfiyle birlikte yaz (örn. 32480Ç). ' +
  'Okuyamadığın alanı boş bırak. Numaradan emin değilsen veya birden fazla aday varsa "emin": false yap.';

async function aiOku(buf, mime, key) {
  if (!key || buf.length > AI_MAX_BYTES) return null;
  try {
    const block = mime === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: mime, data: buf.toString("base64") } }
      : { type: "image", source: { type: "base64", media_type: mime, data: buf.toString("base64") } };
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(40000),
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: AI_MODEL, max_tokens: 500, system: AI_SYSTEM,
        messages: [{ role: "user", content: [block, { type: "text", text: "Bu irsaliyenin numarasını oku." }] }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.warn("Yapay zeka hatası", r.status, j.error && j.error.message); return null; }
    const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const a = text.indexOf("{"), b = text.lastIndexOf("}");
    if (a < 0 || b <= a) return null;
    const o = JSON.parse(text.slice(a, b + 1));
    return {
      belge_turu: String(o.belge_turu || "").slice(0, 20),
      numara: String(o.numara || "").trim().slice(0, 30),
      tarih: /^\d{4}-\d\d-\d\d$/.test(o.tarih || "") ? o.tarih : "",
      firma: String(o.firma || "").slice(0, 120),
      plaka: String(o.plaka || "").slice(0, 20),
      emin: o.emin === true,
    };
  } catch (e) {
    console.warn("Yapay zeka okuma başarısız", e.message);
    return null;
  }
}

async function handleMessage(msg, contacts, token, aiKey) {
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

  const ai = await aiOku(buf, mime, aiKey);   // kayıt yazılmadan önce okunur; cari program kaydı tek seferde, numarayla birlikte alır

  const contact = (contacts || []).find((c) => c.wa_id === msg.from);
  const rec = {
    name: origName,
    type: mime,
    path,
    from: msg.from || "",
    fromName: (contact && contact.profile && contact.profile.name) || "",
    caption: media.caption || "",
    sentAt: msg.timestamp ? Number(msg.timestamp) * 1000 : Date.now(),
    receivedAt: FieldValue.serverTimestamp(),
    imported: false,
  };
  if (ai) rec.ai = ai;
  await ref.set(rec);
  return "kaydedildi" + (ai ? " (no: " + (ai.numara || "okunamadı") + (ai.emin ? "" : ", emin değil") + ")" : " (yapay zeka yok)");
}

exports.whatsappWebhook = onRequest(
  { secrets: [WA_TOKEN, WA_VERIFY, WA_SECRET, AI_KEY], region: "europe-west1", timeoutSeconds: 120, memory: "512MiB", maxInstances: 5 },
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
              results.push(await handleMessage(msg, v.contacts, WA_TOKEN.value(), AI_KEY.value()));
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

// ---- Cari program (tarayıcı) için: fotoğraftan irsaliye bilgilerini oku
const BELGE_SYSTEM =
  'Sen bir sevk irsaliyesi okuyucususun. Fotoğraftaki belgeden bilgileri çıkar. SADECE şu JSON nesnesini döndür, başka metin yazma: ' +
  '{"belge_turu":"irsaliye|fatura|diger","numara":"","tarih":"YYYY-MM-DD","firma":"","plaka":"","sofor":"","urun":"","miktar":"","tutar":"","kdv":"","notlar":"","emin":true}. ' +
  '"numara" belgenin irsaliye/seri sıra numarasıdır (genelde sağ üstte, "No" veya "Seri/Sıra No" yanında). ' +
  'Vergi numarası, telefon, plaka, ETTN veya tarih ile KARIŞTIRMA. Numarayı belgede yazdığı gibi, harf eki varsa harfiyle yaz (örn. 32480Ç). ' +
  '"firma" malın gönderildiği/alıcı firmadır. "urun" yüklenen malın veya güzergahın kısa adıdır. Okuyamadığın alanı boş bırak. ' +
  'Numaradan emin değilsen veya birden fazla aday varsa "emin": false yap.';

exports.aiBelge = onReq(
  { secrets: [AI_KEY, AI_BELGE_KEY], region: "europe-west1", timeoutSeconds: 90, memory: "512MiB", maxInstances: 3, cors: true },
  async (req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    if (req.method !== "POST") return res.status(405).json({ error: "POST gerekli" });
    if (String(req.query.k || "") !== AI_BELGE_KEY.value()) return res.status(401).json({ error: "Anahtar yanlış" });
    try {
      let body = req.body;
      if (!body || typeof body === "string" || Buffer.isBuffer(body)) body = JSON.parse(req.rawBody.toString("utf8"));
      const tip = ["image/jpeg", "image/png", "image/webp"].includes(body.tip) ? body.tip : "image/jpeg";
      if (!body.resim || String(body.resim).length > 9 * 1024 * 1024) return res.status(400).json({ error: "Resim yok veya çok büyük" });
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(60000),
        headers: { "content-type": "application/json", "x-api-key": AI_KEY.value(), "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: AI_MODEL, max_tokens: 700, system: BELGE_SYSTEM,
          messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: tip, data: body.resim } }, { type: "text", text: "Bu belgeyi oku." }] }],
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: "Yapay zeka hatası " + r.status + ": " + ((j.error && j.error.message) || "") });
      const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      const a = text.indexOf("{"), z = text.lastIndexOf("}");
      if (a < 0 || z <= a) return res.status(502).json({ error: "Okunamadı" });
      const o = JSON.parse(text.slice(a, z + 1));
      const t = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
      return res.json({ belge: {
        belge_turu: t(o.belge_turu, 20), numara: t(o.numara, 30), tarih: /^\d{4}-\d\d-\d\d$/.test(o.tarih || "") ? o.tarih : "",
        firma: t(o.firma, 120), plaka: t(o.plaka, 20), sofor: t(o.sofor, 80), urun: t(o.urun, 120), miktar: t(o.miktar, 40),
        tutar: t(o.tutar, 30), kdv: t(o.kdv, 20), notlar: t(o.notlar, 200), emin: o.emin === true } });
    } catch (e) {
      console.warn("aiBelge hatası", e.message);
      return res.status(500).json({ error: e.message });
    }
  }
);
