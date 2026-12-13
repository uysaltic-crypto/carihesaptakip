// Veri kaynağı katmanı. Mobiliz dokümanı gelince yalnızca bu dosya değişir.
const cfg = {
  provider: process.env.PROVIDER || 'mock',            // mock | mobiliz
  baseUrl: process.env.MOBILIZ_URL || '',               // örn. https://.../api
  positionsPath: process.env.MOBILIZ_POSITIONS_PATH || '/positions',
  token: process.env.MOBILIZ_TOKEN || '',
};

// Mobiliz'in döndürdüğü her aracı ortak formata çevirir.
// TODO: Alan adlarını Mobiliz dokümanına göre düzelt.
function normalize(r) {
  return {
    id: String(r.id ?? r.deviceId),
    plate: r.plate ?? r.plaka,
    lat: Number(r.lat ?? r.latitude),
    lon: Number(r.lon ?? r.longitude),
    speed: Number(r.speed ?? r.hiz ?? 0),
    ignition: Boolean(r.ignition ?? r.kontak),
    ts: new Date(r.time ?? r.timestamp ?? Date.now()).toISOString(),
  };
}

async function mobiliz() {
  // TODO: Kimlik doğrulama yöntemi (Bearer, API key, kullanıcı/şifre) dokümana göre ayarlanacak.
  const res = await fetch(cfg.baseUrl + cfg.positionsPath, { headers: { Authorization: 'Bearer ' + cfg.token } });
  if (!res.ok) throw new Error('Mobiliz yanıtı: ' + res.status);
  const data = await res.json();
  return (Array.isArray(data) ? data : data.data || []).map(normalize);
}

// Test verisi: araçlar rastgele çalışıp duruyor, sefer kayıtları oluşuyor.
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

module.exports = { name: cfg.provider, getPositions: cfg.provider === 'mobiliz' ? mobiliz : mock };
