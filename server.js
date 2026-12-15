// Mobiliz Sefer Takip - bağımlılıksız Node (>=18) sunucusu
// Token SADECE ortam değişkeninden okunur: MOBILIZ_TOKEN
// Opsiyonel: APP_PASSWORD (panele şifre), MOBILIZ_BASE, PORT
const http = require('http'), fs = require('fs'), path = require('path');

const BASE = process.env.MOBILIZ_BASE || 'https://ng.mobiliz.com.tr/su7/api/integrations';
const TOKEN = process.env.MOBILIZ_TOKEN;
const PASS = process.env.APP_PASSWORD;
const PORT = process.env.PORT || 3000;
if (!TOKEN) console.warn('UYARI: MOBILIZ_TOKEN tanımlı değil!');

// Mobiliz aynı anda tek istek kabul ediyor -> istekleri sıraya diziyoruz
let chain = Promise.resolve();
function enqueue(fn) {
  const r = chain.then(fn, fn);
  chain = r.catch(() => {});
  return r;
}

const cache = new Map();
async function mobiliz(pathname, params = {}, ttlSec = 0) {
  const qs = Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'); // '+' -> %2B
  const url = `${BASE}${pathname}${qs ? '?' + qs : ''}`;
  const hit = cache.get(url);
  if (hit && Date.now() < hit.exp) return hit.data;
  const data = await enqueue(async () => {
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json', 'Mobiliz-Token': TOKEN } });
    const j = await res.json().catch(() => null);
    if (!res.ok || !j || j.success === false) throw new Error((j && j.message) || `Mobiliz HTTP ${res.status}`);
    return j.result;
  });
  if (ttlSec) cache.set(url, { data, exp: Date.now() + ttlSec * 1000 });
  return data;
}

const routes = {
  '/api/vehicles': () => mobiliz('/vehicles', {}, 600),
  '/api/live': () => mobiliz('/activity/last', {}, 20),
  '/api/trips': (q) => {
    const s = q.get('start'), e = q.get('end');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '') || !/^\d{4}-\d{2}-\d{2}$/.test(e || '')) throw new Error('start/end YYYY-AA-GG olmalı');
    if ((new Date(e) - new Date(s)) / 864e5 > 31) throw new Error('En fazla 31 günlük aralık sorgulanabilir');
    return mobiliz('/driver/summary', {
      muId: q.get('muId') || undefined,
      startTime: `${s}T00:00:00+0300`, endTime: `${e}T23:59:59+0300`
    }, 60);
  }
};

function authorized(req) {
  if (!PASS) return true;
  const h = req.headers.authorization || '';
  const [, b64] = h.split(' ');
  const pw = Buffer.from(b64 || '', 'base64').toString().split(':').slice(1).join(':');
  return pw === PASS;
}

http.createServer(async (req, res) => {
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Sefer Takip"' });
    return res.end('Giriş gerekli');
  }
  const u = new URL(req.url, 'http://x');
  if (routes[u.pathname]) {
    try {
      const data = await routes[u.pathname](u.searchParams);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, result: data }));
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: err.message }));
    }
    return;
  }
  const file = path.join(__dirname, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname).replace(/^(\.\.[\/\\])+/, ''));
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Bulunamadı'); }
    res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
    res.end(buf);
  });
}).listen(PORT, () => console.log('Sefer Takip http://localhost:' + PORT));
