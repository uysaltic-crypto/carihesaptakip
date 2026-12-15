// Veri kaynağı katmanı: mock (test) veya Mobiliz.
// Mobiliz token'ı ASLA dosyaya yazılmaz; yalnızca MOBILIZ_TOKEN ortam değişkeninden okunur.
const cfg = {
  provider: process.env.PROVIDER || 'mock',
  baseUrl: process.env.MOBILIZ_URL || 'https://ng.mobiliz.com.tr/su7/api/integrations',
  token: process.env.MOBILIZ_TOKEN || '',
  distDiv: Number(process.env.DIST_DIV || 1),            // mesafe metre geliyorsa DIST_DIV=1000
  lookbackH: Number(process.env.TRIP_LOOKBACK_H || 48),  // seferler son kaç saat için çekilsin
};

const seen = {};
// Mobiliz aynı anda tek istek kabul eder; sunucu istekleri sırayla çağırır.
async function call(path) {
  if (!cfg.token) throw new Error('MOBILIZ_TOKEN tanımlı değil');
  const res = await fetch(cfg.baseUrl + path, { headers: { 'Content-Type': 'application/json', 'Mobiliz-Token': cfg.token } });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.success === false) throw new Error('Mobiliz ' + res.status + ': ' + (body?.message || 'yanıt okunamadı'));
  const rows = Array.isArray(body.result) ? body.result : body.result ? [body.result] : [];
  const k = path.split('?')[0];
  if (!seen[k]) { seen[k] = 1; console.log('Mobiliz örnek kayıt (' + k + '): ' + JSON.stringify(rows[0] ?? null)); } // ilk çağrıda bir kez, kontrol amaçlı
  return rows;
}

const iso = v => { // "2026-12-15T10:00:00+0000" biçimini güvenle çevirir
  const d = new Date(typeof v === 'string' ? v.replace(/([+-]\d\d)(\d\d)$/, '$1:$2') : v);
  return isNaN(d) ? new Date().toISOString() : d.toISOString();
};
const ms = v => { const n = Number(v); return n ? new Date(n < 1e11 ? n * 1000 : n).toISOString() : null; };
const q = d => d.toISOString().slice(0, 19) + '%2B0000';  // Mobiliz: yyyy-MM-ddTHH:mm:ss+0000 ('+' kaçırılmış)

// Araçların son durumu: GET /activity/last
async function mobilizPositions() {
  return (await call('/activity/last')).map(r => ({
    id: String(r.muId ?? r.networkId), plate: r.plate,
    lat: Number(r.latitude), lon: Number(r.longitude), speed: Number(r.speed || 0),
    ignition: r.ignition === 'A', ts: iso(r.dataTime || r.gpsTime),
  }));
}

// Seferler: GET /driver/summary (kontak açma-kapama arası = bir sefer)
async function mobilizTrips() {
  const now = new Date(), from = new Date(now - cfg.lookbackH * 36e5);
  return (await call(`/driver/summary?startTime=${q(from)}&endTime=${q(now)}`)).map(r => {
    const start = ms(r.tripStartTime), end = ms(r.tripEndTime);
    const dist = Number(r.totalTripDistance ?? (r.tripEndDistance - r.tripStartDistance)) || 0;
    return {
      id: `m-${r.muId}-${r.tripId ?? r.tripStartTime}`, src: 'mobiliz', vehicleId: String(r.muId), plate: r.plate,
      start, end, from: null, to: null, km: +(dist / cfg.distDiv).toFixed(2), maxSpeed: null,
      status: end ? 'bitti' : 'devam', driver: [r.driverFirstName, r.driverLastName].filter(Boolean).join(' '),
    };
  }).filter(t => t.start);
}

// Test verisi: araçlar rastgele çalışıp duruyor.
const fleet = [['45 ABC 123', 38.50, 27.95], ['45 DEF 456', 38.62, 27.43], ['35 XY 789', 38.42, 27.14], ['45 KLM 321', 38.74, 28.13]]
  .map(([plate, lat, lon], i) => ({ id: String(i + 1), plate, lat, lon, ignition: false, hdg: Math.random() * 6.28, left: 0 }));
async function mock() {
  return fleet.map(v => {
    if (v.left <= 0) { v.ignition = !v.ignition; v.left = v.ignition ? 6 + Math.floor(Math.random() * 8) : 3 + Math.floor(Math.random() * 4); v.hdg = Math.random() * 6.28; }
    v.left--;
    const speed = v.ignition ? 30 + Math.random() * 60 : 0;
    if (v.ignition) { v.lat += Math.cos(v.hdg) * speed * 0.00012; v.lon += Math.sin(v.hdg) * speed * 0.00012; }
    return { id: v.id, plate: v.plate, lat: v.lat, lon: v.lon, speed: Math.round(speed), ignition: v.ignition, ts: new Date().toISOString() };
  });
}

const live = cfg.provider === 'mobiliz';
module.exports = { name: cfg.provider, getPositions: live ? mobilizPositions : mock, getTrips: live ? mobilizTrips : null };
