// whatsapp-irsaliye.js
// Kullanım (server.js içinde, express.json()'dan ÖNCE):
//   app.use(require('./whatsapp-irsaliye'));
// Gerekli paketler: npm i express firebase-admin   (Node 18+)

const express = require('express');
const crypto = require('crypto');
const admin = require('firebase-admin');

const {
  META_VERIFY_TOKEN,      // Meta panelinde webhook doğrulama için kendi belirlediğin kelime
  META_APP_SECRET,        // Meta uygulaması > Ayarlar > Temel > App Secret
  META_ACCESS_TOKEN,      // Kalıcı (system user) erişim token'ı
  PHONE_NUMBER_ID,        // WhatsApp Business telefon numarası ID'si
  ANTHROPIC_API_KEY,
  FIREBASE_SERVICE_ACCOUNT, // Firebase servis hesabı JSON'unun tamamı (tek satır)
  ALLOWED_NUMBERS = '',   // virgülle ayrılmış, ülke kodlu şoför numaraları: 905xxxxxxxxx,905yyyyyyyyy
  CLAUDE_MODEL = 'claude-sonnet-5-5',
} = process.env;

if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
}
const db = admin.firestore();
const allowed = ALLOWED_NUMBERS.split(',').map(s => s.trim()).filter(Boolean);
const GRAPH = 'https://graph.facebook.com/v21.0';

const router = express.Router();

// 1) Meta'nın webhook doğrulaması
router.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === META_VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

// 2) Gelen mesajlar (imza kontrolü için ham gövde gerekir)
router.post('/webhook', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const sig = req.get('x-hub-signature-256') || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', META_APP_SECRET).update(req.body).digest('hex');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return res.sendStatus(401);
  }
  res.sendStatus(200); // Meta'ya hemen cevap ver, işi arkada yap
  handle(JSON.parse(req.body.toString('utf8'))).catch(e => console.error('irsaliye hata:', e));
});

async function handle(body) {
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const names = {};
      for (const c of change.value?.contacts || []) names[c.wa_id] = c.profile?.name || '';

      for (const m of change.value?.messages || []) {
        if (allowed.length && !allowed.includes(m.from)) continue;
        const isImage = m.type === 'image';
        const isPdf = m.type === 'document' && m.document?.mime_type === 'application/pdf';
        if (!isImage && !isPdf) continue;

        const ref = db.collection('gelenIrsaliyeler').doc(m.id);
        if ((await ref.get()).exists) continue; // Meta aynı mesajı tekrar gönderebilir

        const mediaId = isImage ? m.image.id : m.document.id;
        const { buffer, mime } = await downloadMedia(mediaId);
        const okunan = await irsaliyeOku(buffer, mime);

        await ref.set({
          durum: 'bekliyor',               // bekliyor | onaylandi | reddedildi
          gonderen: m.from,
          gonderenAd: names[m.from] || '',
          zaman: admin.firestore.Timestamp.fromMillis(Number(m.timestamp) * 1000),
          okunan,
          mime,
          // Firestore doküman sınırı 1 MB; büyükse görsel yazılmaz
          dosyaBase64: buffer.length < 700 * 1024 ? buffer.toString('base64') : null,
        });

        const no = okunan?.irsaliyeNo ? ` (No: ${okunan.irsaliyeNo})` : '';
        await mesajGonder(m.from, `İrsaliye alındı${no}. Kontrol için ofise düştü.`);
      }
    }
  }
}

async function downloadMedia(id) {
  const auth = { Authorization: `Bearer ${META_ACCESS_TOKEN}` };
  const meta = await (await fetch(`${GRAPH}/${id}`, { headers: auth })).json();
  const r = await fetch(meta.url, { headers: auth });
  return { buffer: Buffer.from(await r.arrayBuffer()), mime: meta.mime_type };
}

async function irsaliyeOku(buffer, mime) {
  const isPdf = mime === 'application/pdf';
  const block = {
    type: isPdf ? 'document' : 'image',
    source: { type: 'base64', media_type: mime, data: buffer.toString('base64') },
  };
  const prompt =
    'Bu bir Türkçe taşıma irsaliyesi fotoğrafı (çoğunlukla el yazısı). Sadece JSON döndür, başka metin yazma. ' +
    'Alanlar: irsaliyeNo, tarih (GG.AA.YYYY), plaka, soforAdi, gonderen (malı teslim eden/firma), alici (teslim alan/firma), ' +
    'mal (cins), miktar, guzergah, guvenilirlik ("yuksek" | "orta" | "dusuk"). ' +
    'Okuyamadığın veya emin olmadığın alanı null yap, tahmin uydurma.';

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 800,
      messages: [{ role: 'user', content: [block, { type: 'text', text: prompt }] }],
    }),
  });
  const data = await r.json();
  const text = (data.content || []).map(c => c.text || '').join('');
  try {
    return JSON.parse(text.replace(/```json|```/g, '').trim());
  } catch {
    return { hata: 'Okunamadı', ham: text.slice(0, 500) };
  }
}

async function mesajGonder(to, text) {
  await fetch(`${GRAPH}/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
  });
}

module.exports = router;
