// Çalıştırma: node server.js   (Node 18+, ek paket gerekmez)
const http = require('http'), fs = require('fs'), path = require('path');
const provider = require('./provider');
const PORT = process.env.PORT || 3000, HOST = process.env.HOST || '127.0.0.1';
const POLL = (process.env.POLL_SEC || (provider.name === 'mobiliz' ? 60 : 5)) * 1000;
const USE_API_TRIPS = provider.getTrips && process.env.TRIP_SOURCE !== 'own'; // TRIP_SOURCE=own: seferleri konumlardan kendimiz üretir
const SYNC_MS = 5 * 60e3;
const IDLE_END = 10 * 60e3; // kontak açık ama 10 dk hareketsizse sefer biter
const DB = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'trips.json'); // Render'da DATA_DIR=/var/data
const AUTH = process.env.PANEL_PASS ? 'Basic ' + Buffer.from((process.env.PANEL_USER || 'admin') + ':' + process.env.PANEL_PASS).toString('base64') : null;
if (!AUTH && HOST !== '127.0.0.1') { console.error('Dışarıya açmak için PANEL_PASS (giriş şifresi) tanımlayın.'); process.exit(1); }
fs.mkdirSync(path.dirname(DB), { recursive: true });
let trips = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : [];
trips.forEach(t => { if (t.status === 'devam' && !t.src) { t.status = 'kesintili'; t.end = t.last?.ts || t.start; delete t.last; delete t.lastMove; } });
const live = {}, open = {}; let error = null;
const save = () => fs.writeFileSync(DB, JSON.stringify(trips, null, 1));
const km = (a, b) => { const r = x => x * Math.PI / 180, h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lon - a.lon) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };

function track(p) {
  live[p.id] = p;
  if (USE_API_TRIPS) return;
  let t = open[p.id];
  const moving = p.ignition && p.speed > 3;
  if (!t && moving) {
    t = { id: Date.now() + '-' + p.id, vehicleId: p.id, plate: p.plate, start: p.ts, end: null, from: [p.lat, p.lon], to: [p.lat, p.lon], km: 0, maxSpeed: p.speed, status: 'devam', driver: '', note: '', lastMove: p.ts, last: p };
    open[p.id] = t; trips.push(t);
  } else if (t) {
    t.km = +(t.km + km(t.last, p)).toFixed(2);
    t.maxSpeed = Math.max(t.maxSpeed, p.speed);
    t.to = [p.lat, p.lon]; t.last = p;
    if (moving) t.lastMove = p.ts;
    if (!p.ignition || new Date(p.ts) - new Date(t.lastMove) > IDLE_END) {
      t.end = p.ts; t.status = 'bitti'; delete t.last; delete t.lastMove; delete open[p.id];
    }
  }
}
function sync(list) {
  for (const m of list) {
    const t = trips.find(x => x.id === m.id);
    if (t) { const d = t.driver, n = t.note; Object.assign(t, m); t.driver = d || m.driver; t.note = n || ''; }
    else trips.push({ ...m, note: '' });
  }
  trips.sort((a, b) => (a.start < b.start ? -1 : 1));
}
let busy = false, lastSync = 0;
async function poll() { // Mobiliz aynı anda tek istek kabul ettiği için istekler sırayla yapılır
  if (busy) return; busy = true;
  try {
    (await provider.getPositions()).forEach(track);
    if (USE_API_TRIPS && Date.now() - lastSync > SYNC_MS) { sync(await provider.getTrips()); lastSync = Date.now(); }
    save(); error = null;
  } catch (e) { error = e.message; console.error(e.message); }
  busy = false;
}
setInterval(poll, POLL); poll();

http.createServer((req, res) => {
  if (AUTH && req.headers.authorization !== AUTH) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Sefer Takibi"' }); return res.end('Giriş gerekli'); }
  const u = new URL(req.url, 'http://x');
  const json = (d, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
  const day = iso => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
  const norm = s => (s || '').replace(/\s/g, '').toLowerCase();
  const list = () => {
    const f = u.searchParams.get('from'), t = u.searchParams.get('to'), pl = norm(u.searchParams.get('plate'));
    return trips.filter(x => (!f || day(x.start) >= f) && (!t || day(x.start) <= t) && (!pl || norm(x.plate).includes(pl)))
      .map(({ last, lastMove, ...r }) => r).reverse();
  };
  if (u.pathname === '/api/live') return json({ provider: provider.name, error, vehicles: Object.values(live) });
  if (u.pathname === '/api/trips') return json(list());
  if (u.pathname === '/api/trips.csv') {
    const rows = [['Plaka', 'Şoför', 'Başlangıç', 'Bitiş', 'Km', 'Maks hız', 'Durum', 'Not']]
      .concat(list().map(t => [t.plate, t.driver, t.start, t.end || '', t.km, t.maxSpeed, t.status, t.note]));
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename=seferler.csv' });
    return res.end('\ufeff' + rows.map(r => r.map(c => '"' + String(c ?? '').replace(/"/g, '""') + '"').join(';')).join('\n'));
  }
  const m = u.pathname.match(/^\/api\/trips\/([\w-]+)$/);
  if (m && req.method === 'PATCH') {
    let b = ''; return req.on('data', c => b += c).on('end', () => {
      const t = trips.find(x => x.id === m[1]); if (!t) return json({ error: 'Sefer bulunamadı' }, 404);
      const { driver, note } = JSON.parse(b || '{}');
      if (driver !== undefined) t.driver = String(driver).slice(0, 80);
      if (note !== undefined) t.note = String(note).slice(0, 300);
      save(); json({ ok: true });
    });
  }
  if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(path.join(__dirname, 'index.html'))); }
  json({ error: 'Bulunamadı' }, 404);
}).listen(PORT, HOST, () => console.log(`Sefer takibi: http://${HOST}:${PORT} (kaynak: ${provider.name})`));
