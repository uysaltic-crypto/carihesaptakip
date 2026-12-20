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
const WA_SECRET = defineSecret("WHATSAPP_APP_SECRET");      // Meta uygulamasının "App Secret" değeri
const AI_KEY = defineSecret("ANTHROPIC_API_KEY");           // Claude API anahtarı (irsaliye numarasını okumak için)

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


// ======================================================================
// Cari program: "Yapay zekayla oku ve cariye işle" düğmesinin çağırdığı fonksiyon
// İstek:  POST <url>?k=AI_BELGE_KEY   gövde (JSON, text/plain olarak): { resim: "<base64>", tip: "image/jpeg" }
// Yanıt:  { belge: { numara, tarih, firma, plaka, sofor, urun, miktar, tutar, notlar, emin } }
// ======================================================================
const AI_BELGE_KEY = defineSecret("AI_BELGE_KEY");           // cari programdaki ⚙ düğmesine yazılacak anahtar
const CORS_ORIGINS = ["https://uysaltic-crypto.github.io", "http://localhost:5500", "http://127.0.0.1:5500", "http://localhost:8080"];

const BELGE_SYSTEM =
  'Sen bir sevk irsaliyesi/fatura okuyucususun. Fotoğraftaki belgeden bilgileri çıkar. SADECE şu JSON nesnesini döndür, başka metin yazma: ' +
  '{"belge_turu":"irsaliye|fatura|diger","numara":"","tarih":"YYYY-MM-DD","firma":"","plaka":"","sofor":"","urun":"","miktar":"","tutar":"","notlar":"","emin":true}. ' +
  '"numara" belgenin irsaliye/seri sıra numarasıdır (genelde sağ üstte, "No" veya "Seri/Sıra No" yanında); vergi no, telefon, plaka, ETTN veya tarih ile KARIŞTIRMA. ' +
  'Numarayı belgede yazdığı gibi, harf eki varsa harfiyle yaz (örn. 32480Ç). "firma" alıcı/gönderici firmadır. "urun" yük/ürün adı veya gidilen yerdir. ' +
  'Okuyamadığın alanı boş bırak. Numaradan emin değilsen veya birden fazla aday varsa "emin": false yap.';

function sameKey(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function readJsonBody(req) {
  let b = req.body;
  if (Buffer.isBuffer(b)) b = b.toString("utf8");
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b && req.rawBody) { try { b = JSON.parse(req.rawBody.toString("utf8")); } catch (e) { b = null; } }
  return b && typeof b === "object" ? b : null;
}

async function belgeCagri(b64, mime, key) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(70000),
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: AI_MODEL, max_tokens: 3000, system: BELGE_SYSTEM,   // düşünme bloğu token'ı yerse cevap boş kalmasın
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mime, data: b64 } },
        { type: "text", text: "Bu belgeyi oku ve yalnızca JSON nesnesini döndür." },
      ] }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Yapay zeka servisi hata verdi (" + r.status + "): " + ((j.error && j.error.message) || ""));
  const text = (j.content || []).filter((x) => x.type === "text").map((x) => x.text).join("\n");
  return { text, stop: j.stop_reason || "", types: (j.content || []).map((x) => x.type).join(",") };
}

async function belgeOku(b64, mime, key) {
  let g = await belgeCagri(b64, mime, key);
  let a = g.text.indexOf("{"), z = g.text.lastIndexOf("}");
  if (a < 0 || z <= a) {   // bir kez daha dene
    console.warn("JSON yok, tekrar deneniyor. stop_reason=" + g.stop + " bloklar=" + g.types + " metin=" + g.text.slice(0, 300));
    g = await belgeCagri(b64, mime, key);
    a = g.text.indexOf("{"); z = g.text.lastIndexOf("}");
  }
  if (a < 0 || z <= a) {
    console.error("JSON yok. stop_reason=" + g.stop + " bloklar=" + g.types + " metin=" + g.text.slice(0, 500));
    throw new Error("Yapay zeka okunabilir bir yanıt vermedi (durum: " + (g.stop || "?") + (g.text ? ", cevap: " + g.text.slice(0, 120).replace(/\s+/g, " ") : ", cevap boş") + ")");
  }
  const text = g.text;
  const o = JSON.parse(text.slice(a, z + 1));
  const s = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  return {
    belge_turu: s(o.belge_turu, 20), numara: s(o.numara, 30),
    tarih: /^\d{4}-\d\d-\d\d$/.test(o.tarih || "") ? o.tarih : "",
    firma: s(o.firma, 120), plaka: s(o.plaka, 20), sofor: s(o.sofor, 80),
    urun: s(o.urun, 120), miktar: s(o.miktar, 40), tutar: s(o.tutar, 30), notlar: s(o.notlar, 200),
    emin: o.emin === true,
  };
}

exports.aiBelge = onRequest(
  { secrets: [AI_BELGE_KEY, AI_KEY], region: "europe-west1", timeoutSeconds: 90, memory: "512MiB", maxInstances: 3 },
  async (req, res) => {
    const origin = req.get("origin") || "";
    if (CORS_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    if (req.method !== "POST") return res.status(405).json({ error: "Yalnızca POST kabul edilir" });

    if (!sameKey(req.query.k || "", AI_BELGE_KEY.value())) return res.status(401).json({ error: "Anahtar hatalı (AI_BELGE_KEY)" });

    const body = readJsonBody(req);
    const b64 = body && typeof body.resim === "string" ? body.resim : "";
    const mime = body && ["image/jpeg", "image/png", "image/webp"].includes(body.tip) ? body.tip : "image/jpeg";
    if (!b64) return res.status(400).json({ error: "Resim gelmedi" });
    if (b64.length > 6.5 * 1024 * 1024) return res.status(413).json({ error: "Resim çok büyük" });

    try {
      const belge = await belgeOku(b64, mime, AI_KEY.value());
      return res.status(200).json({ belge });
    } catch (e) {
      console.error("aiBelge hatası", e.message);
      return res.status(502).json({ error: e.message });
    }
  }
);
