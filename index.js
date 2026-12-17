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
  if (!meta.ok) throw new Error("Medya bilgisi alınamadı: HTTP " + meta.status);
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
