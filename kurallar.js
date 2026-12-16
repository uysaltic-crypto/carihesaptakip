// Kural motoru: hız ihlali, sürüş/dinlenme süreleri, güzergah süreleri, rota dışı uyarısı, şoför planı.
// Konumlar sunucudan sırayla gelir (push). Tüm veri DATA_DIR altındaki JSON dosyalarında tutulur.
const fs = require('fs'), path = require('path');
const TZ = 'Europe/Istanbul';
const day = ts => new Date(ts).toLocaleDateString('sv-SE', { timeZone: TZ });
const hav = (a, b, c, d) => { const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sa = sn => Math.floor(sn / 3600) + ' sa ' + Math.round(sn % 3600 / 60) + ' dk';
const norm = s => (s || '').replace(/\s/g, '').toLowerCase();
const temiz = (s, n) => String(s ?? '').slice(0, n);
const TARIH = /^\d{4}-\d\d-\d\d$/;
const BELGE = { ehliyet: 'Ehliyet', kart: 'Sürücü kartı', psiko: 'Psikoteknik' };
const belgeTemiz = b => Object.fromEntries(Object.keys(BELGE).map(k => [k, TARIH.test(b?.[k] || '') ? b[k] : '']).filter(([, v]) => v));
const belgeGecerli = (s, tarih) => !Object.values(s.belge || {}).some(d => d < tarih); // süresi dolmuş belgesi olan şoför önerilmez
const belgeUyari = (s, tarih) => {
  const u = [];
  for (const [k, ad] of Object.entries(BELGE)) {
    const d = s.belge?.[k]; if (!d) continue;
    if (d < tarih) u.push(`${s.ad}: ${ad} süresi ${d} tarihinde dolmuş`);
    else { const g = Math.round((new Date(d + 'T12:00:00+03:00') - new Date(tarih + 'T12:00:00+03:00')) / 864e5); if (g <= 30) u.push(`${s.ad}: ${ad} ${g} gün içinde doluyor (${d})`); }
  }
  return u;
};

module.exports = function olustur({ dir, cfg, limitFn }) {
  fs.mkdirSync(dir, { recursive: true });
  const dosya = n => path.join(dir, n + '.json');
  const yukle = (n, d) => { try { return JSON.parse(fs.readFileSync(dosya(n))); } catch { return d; } };
  const store = {
    olaylar: yukle('olaylar', []), bacaklar: yukle('bacaklar', []), surus: yukle('surus', {}),
    koridor: yukle('koridor', { basladi: null, hucreler: [] }), durum: yukle('durum', {}),
    plan: yukle('plan', { soforler: cfg.soforler, atamalar: {} }),
  };
  const hucreler = new Set(store.koridor.hucreler);
  const zamanlayici = {};
  const kaydetSoon = n => { clearTimeout(zamanlayici[n]); zamanlayici[n] = setTimeout(() => {
    if (n === 'koridor') store.koridor.hucreler = [...hucreler];
    try { fs.writeFileSync(dosya(n), JSON.stringify(store[n])); } catch (e) { console.error('Kayıt hatası ' + n + ': ' + e.message); }
  }, 3000); };

  const olay = o => {
    o = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ack: false, ...o };
    store.olaylar.push(o);
    if (store.olaylar.length > 5000) store.olaylar.splice(0, store.olaylar.length - 5000);
    kaydetSoon('olaylar'); return o;
  };

  // ---- şoför eşleme: plan'daki (tarih, plaka) atamasından
  function sofor(vehicleId, plate, ts) {
    const d = store.durum['v' + vehicleId]; // önce araçtan gelen sürücü (Mobiliz: kart/iButton), 12 saat içindeyse
    if (d?.drv && Math.abs(new Date(ts) - new Date(d.drvTs)) < 12 * 36e5) return d.drv;
    const bul = d => (store.plan.atamalar[d] || []).find(a => a.plaka && norm(a.plaka) === norm(plate) && a.sofor);
    const a = bul(day(ts)) || bul(day(new Date(ts) - 864e5));
    return a ? a.sofor : null;
  }

  const S = id => (store.durum['v' + id] ||= { yer: null, yerTs: null, onay: false, durSn: 0, cikis: null, kmAcc: 0, maxV: 0, sapma: 0, sapmaOlay: false, hizOlay: null });

  // ---- yerler ve güzergah süreleri
  const yerBul = p => { let b = null; for (const y of cfg.yerler) { const d = hav(p.lat, p.lon, y.lat, y.lon); if (d <= y.yaricapKm && (!b || d < b.d)) b = { ad: y.ad, d }; } return b?.ad || null; };
  function bacakKaydet(s, p) {
    const dk = Math.round((new Date(s.yerTs) - new Date(s.cikis.ts)) / 6e4);
    if (dk < 10 || dk > 36 * 60) return;
    const b = { id: Date.now().toString(36) + s.cikis.yer.length, vehicleId: p.id, plate: p.plate, sofor: sofor(p.id, p.plate, s.cikis.ts), rota: s.cikis.yer + ' → ' + s.yer, bas: s.cikis.ts, bit: s.yerTs, dk, km: +s.kmAcc.toFixed(1), maxV: s.maxV };
    const oncekiler = store.bacaklar.filter(x => x.rota === b.rota).map(x => x.dk);
    store.bacaklar.push(b);
    if (store.bacaklar.length > 3000) store.bacaklar.shift();
    kaydetSoon('bacaklar');
    const m = med(oncekiler);
    if (oncekiler.length >= 4 && dk > m * cfg.uzunSureOran)
      olay({ tip: 'sure-uzun', sev: 'uyari', vehicleId: p.id, plate: p.plate, sofor: b.sofor, ts: b.bit, lat: p.lat, lon: p.lon, msg: `${b.rota}: ${dk} dk sürdü, olağan süre yaklaşık ${Math.round(m)} dk (${oncekiler.length} sefer ortancası)` });
  }
  function yerler(p, s, prev, dt) {
    if (s.yer && prev && !(prev.ign && prev.hiz > 3)) s.durSn += dt;
    if (s.yer && !s.onay && s.durSn >= cfg.yerMinDk * 60) { // gerçek bir duruş: geçiş değil, ziyaret
      s.onay = true;
      if (s.cikis && s.cikis.yer !== s.yer) bacakKaydet(s, p);
      s.cikis = null;
    }
    const yeni = yerBul(p);
    if (yeni !== s.yer) {
      if (s.yer && s.onay) { s.cikis = { yer: s.yer, ts: (s.durTs && s.durTs >= s.yerTs) ? s.durTs : p.ts }; s.kmAcc = 0; s.maxV = 0; }
      s.yer = yeni; s.yerTs = p.ts; s.onay = false; s.durSn = 0;
    }
  }

  // ---- sürüş ve dinlenme süreleri (AETR / 561 mantığı)
  function surus(p, s, prev, dt) {
    if (!prev) return;
    const c = cfg.sure, hareket = p.ignition && p.speed > 3, bosluk = dt > 300;
    if (bosluk && prev.ign && prev.hiz > 3) return; // hareket halindeyken veri kesildi: süre yazma
    const ad = sofor(p.id, p.plate, p.ts), key = ad || 'Plaka ' + p.plate, tarih = day(p.ts);
    const D = ((store.durum.__s ||= {})[key] ||= { kes: 0, dinlenme: 0, gun: 0, bayrak: {} }), sr = (store.surus[key] ||= {});
    const E = (k, tip, sev, msg) => { if (D.bayrak[k]) return; D.bayrak[k] = 1; olay({ tip, sev, vehicleId: p.id, plate: p.plate, sofor: ad, ts: p.ts, lat: p.lat, lon: p.lon, msg: key + ': ' + msg }); };
    if (hareket && !bosluk) {
      D.kes += dt; D.gun += dt; D.dinlenme = 0; D.son = p.ts; sr[tarih] = (sr[tarih] || 0) + dt;
      if (D.kes >= c.kesintisizUyariSaat * 3600) E('kesU', 'sure', 'uyari', `${sa(D.kes)} kesintisiz sürüş; ${c.kesintisizSinirSaat} saati geçmeden ${c.molaDk} dk mola gerekir`);
      if (D.kes >= c.kesintisizSinirSaat * 3600) E('kes', 'sure', 'ihlal', `${c.kesintisizSinirSaat} saati aşan kesintisiz sürüş (${sa(D.kes)}), ${c.molaDk} dk mola verilmedi`);
      if (D.gun >= c.gunlukUyariSaat * 3600) E('gunU', 'sure', 'uyari', `günlük sürüş ${sa(D.gun)}; ${c.gunlukSinirSaat} saat sınırına yaklaşıyor`);
      if (D.gun >= c.gunlukSinirSaat * 3600) E('gun', 'sure', 'ihlal', `günlük sürüş ${c.gunlukSinirSaat} saati aştı (${sa(D.gun)}); haftada en çok 2 kez ${c.gunlukUzatmaSaat} saate uzatılabilir`);
      if (D.gun >= c.gunlukUzatmaSaat * 3600) E('gun10', 'sure', 'agir', `günlük sürüş ${c.gunlukUzatmaSaat} saati aştı (${sa(D.gun)})`);
      let hf = 0; for (let i = 0; i < 7; i++) hf += sr[day(new Date(p.ts) - i * 864e5)] || 0;
      if (hf >= c.haftalikSinirSaat * 3600) E('hf' + tarih, 'sure', 'ihlal', `7 günlük sürüş ${sa(hf)}; haftalık ${c.haftalikSinirSaat} saat sınırı aşıldı`);
      kaydetSoon('surus');
    } else {
      D.dinlenme += dt;
      if (D.dinlenme >= c.molaDk * 60) { D.kes = 0; D.bayrak.kesU = D.bayrak.kes = 0; }
      if (D.dinlenme >= c.gunlukDinlenmeMinSaat * 3600) { D.gun = 0; D.bayrak.gunU = D.bayrak.gun = D.bayrak.gun10 = 0; }
    }
    for (const k of Object.keys(sr)) if (k < day(new Date(p.ts) - 40 * 864e5)) delete sr[k];
  }

  // ---- rota dışı: geçmiş seferlerden öğrenilen koridor
  const hucre = (lat, lon) => Math.floor(lat / cfg.rota.hucreDerece) + ',' + Math.floor(lon / cfg.rota.hucreDerece);
  const yakinda = (lat, lon, r) => { const h = cfg.rota.hucreDerece, a = Math.floor(lat / h), b = Math.floor(lon / h); for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) if (hucreler.has((a + i) + ',' + (b + j))) return true; return false; };
  const ogreniyor = () => !store.koridor.basladi || Date.now() - new Date(store.koridor.basladi) < cfg.rota.ogrenmeGun * 864e5;
  function rota(p, s, hareket) {
    if (!store.koridor.basladi) { store.koridor.basladi = new Date().toISOString(); kaydetSoon('koridor'); }
    if (!(hareket && p.speed > 10)) return;
    if (ogreniyor()) { const c = hucre(p.lat, p.lon); if (!hucreler.has(c)) { hucreler.add(c); kaydetSoon('koridor'); } return; }
    if (s.yer) { s.sapma = 0; s.sapmaOlay = false; return; }
    const r = Math.ceil(cfg.rota.sapmaKm / (cfg.rota.hucreDerece * 111));
    if (yakinda(p.lat, p.lon, r)) { s.sapma = 0; s.sapmaOlay = false; return; }
    if (++s.sapma >= cfg.rota.ardisikOrnek && !s.sapmaOlay) {
      s.sapmaOlay = true;
      olay({ tip: 'rota-disi', sev: 'uyari', vehicleId: p.id, plate: p.plate, sofor: sofor(p.id, p.plate, p.ts), ts: p.ts, lat: p.lat, lon: p.lon, msg: `${p.plate} bilinen güzergâhın ${cfg.rota.sapmaKm} km'den fazla dışında` });
    }
  }

  // ---- hız ihlali (yol tipine göre limit)
  async function hiz(p, s) {
    const h = cfg.hiz;
    if (!p.ignition || p.speed < h.yerlesim + h.tolerans) { s.hizOlay = null; return; }
    const L = await limitFn(p.lat, p.lon);
    if (p.speed <= L.limit + h.tolerans) { s.hizOlay = null; return; }
    const sev = p.speed - L.limit >= h.agirEsik ? 'agir' : 'uyari';
    const acik = s.hizOlay && store.olaylar.find(o => o.id === s.hizOlay);
    if (acik && new Date(p.ts) - new Date(acik.sonTs) < 180e3) {
      acik.sonTs = p.ts; if (p.speed > acik.maxHiz) { acik.maxHiz = p.speed; acik.lat = p.lat; acik.lon = p.lon; }
      if (sev === 'agir') acik.sev = 'agir';
      acik.msg = `${p.plate} en çok ${acik.maxHiz} km/s (limit ${acik.limit}${acik.limitKaynak === 'tahmini' ? ', tahmini' : ''}${acik.yol ? ', ' + acik.yol : ''})`;
      kaydetSoon('olaylar');
    } else {
      const o = olay({ tip: 'hiz', sev, vehicleId: p.id, plate: p.plate, sofor: sofor(p.id, p.plate, p.ts), ts: p.ts, sonTs: p.ts, lat: p.lat, lon: p.lon, maxHiz: p.speed, limit: L.limit, limitKaynak: L.kaynak, yol: L.yol,
        msg: `${p.plate} en çok ${p.speed} km/s (limit ${L.limit}${L.kaynak === 'tahmini' ? ', tahmini' : ''}${L.yol ? ', ' + L.yol : ''})` });
      s.hizOlay = o.id;
    }
  }

  async function ingest(p) {
    const s = S(p.id), prev = s.son, dt = prev ? (new Date(p.ts) - new Date(prev.ts)) / 1000 : 0;
    if (prev && dt <= 0) return; // aynı kayıt tekrar geldi (araç kontak kapalı)
    const hareket = p.ignition && p.speed > 3;
    if (p.driver) { s.drv = p.driver; s.drvTs = p.ts; }
    if (prev && dt <= 600) s.kmAcc += hav(prev.lat, prev.lon, p.lat, p.lon);
    s.maxV = Math.max(s.maxV, p.speed);
    if (!hareket) s.durTs = p.ts;
    yerler(p, s, prev, dt);
    surus(p, s, prev, dt);
    rota(p, s, hareket);
    s.son = { ts: p.ts, lat: p.lat, lon: p.lon, ign: p.ignition, hiz: p.speed };
    await hiz(p, s);
    kaydetSoon('durum');
  }
  let kuyruk = Promise.resolve();
  const push = p => { kuyruk = kuyruk.then(() => ingest(p)).catch(e => console.error('Kural motoru: ' + e.message)); return kuyruk; };

  // ---- istatistik
  function istatistik() {
    const g = {};
    for (const b of store.bacaklar) (g[b.rota] ||= []).push(b);
    return Object.entries(g).map(([rota, l]) => {
      const dk = l.map(x => x.dk), sf = {};
      for (const x of l) if (x.sofor) (sf[x.sofor] ||= []).push(x.dk);
      return { rota, adet: l.length, medyan: Math.round(med(dk)), min: Math.min(...dk), maks: Math.max(...dk), son: l[l.length - 1].dk,
        soforler: Object.entries(sf).map(([ad, v]) => ({ ad, adet: v.length, ort: Math.round(v.reduce((a, b) => a + b, 0) / v.length) })).sort((a, b) => a.ort - b.ort) };
    }).sort((a, b) => b.adet - a.adet);
  }
  function surucuOzet() {
    const sd = store.durum.__s || {}, bugun = day(Date.now());
    return Object.keys({ ...sd, ...store.surus }).map(ad => {
      const sr = store.surus[ad] || {}; let hf = 0; for (let i = 0; i < 7; i++) hf += sr[day(Date.now() - i * 864e5)] || 0;
      const D = sd[ad] || {};
      return { ad, bugunSn: sr[bugun] || 0, haftaSn: hf, kesintisizSn: D.kes || 0, gunSn: D.gun || 0, son: D.son || null };
    }).sort((a, b) => b.haftaSn - a.haftaSn);
  }

  // ---- planlama
  const yerBilgi = ad => cfg.yerler.find(y => y.ad === ad);
  function bacakSaat(a, b) {
    const st = istatistik().find(x => x.rota === a + ' → ' + b);
    if (st && st.adet >= 2) return { rota: a + ' → ' + b, saat: st.medyan / 60, kaynak: 'gerçek (' + st.adet + ' sefer)' };
    const A = yerBilgi(a), B = yerBilgi(b);
    return { rota: a + ' → ' + b, saat: A && B ? hav(A.lat, A.lon, B.lat, B.lon) * 1.3 / 65 : 0, kaynak: 'tahmin (kuş uçuşu×1,3, 65 km/s)' };
  }
  function analiz(kalkis, varis) {
    const t = cfg.tipikGorev;
    const bacaklar = [[t.baslangic, kalkis], [kalkis, varis], [varis, t.konsantre], [t.konsantre, t.donus]].map(([a, b]) => bacakSaat(a, b));
    const toplam = +bacaklar.reduce((x, b) => x + b.saat, 0).toFixed(1), c = cfg.sure;
    const vardiya = Math.ceil(toplam / c.gunlukSinirSaat);
    return { bacaklar, toplamSaat: toplam, tekSoforSaat: +(toplam + (vardiya - 1) * c.gunlukDinlenmeSaat).toFixed(1), soforGerekli: vardiya > 1 ? 2 : 1,
      not: toplam > c.gunlukSinirSaat ? `Sadece sürüş ${toplam} saat: tek şoförle günlük ${c.gunlukSinirSaat} saati aşar. Çift şoför veya arada ${c.gunlukDinlenmeSaat} saat dinlenmeyle iki güne bölün (tek şoförle yaklaşık ${(toplam + (vardiya - 1) * c.gunlukDinlenmeSaat).toFixed(0)} saat sürer; yükleme/boşaltma hariç).` : 'Tek şoför yeterli (yükleme/boşaltma hariç).' };
  }
  function haftalikSaat(ad, tarih) {
    const sr = store.surus[ad] || {}; let h = 0;
    for (let i = 1; i <= 6; i++) { const d = day(new Date(tarih + 'T12:00:00+03:00') - i * 864e5); h += (sr[d] || 0) / 3600; for (const a of store.plan.atamalar[d] || []) if ((a.sofor === ad || a.sofor2 === ad) && !sr[d]) h += analiz(a.kalkis, a.varis).toplamSaat / (a.sofor2 ? 2 : 1); }
    return h;
  }
  function uyarilar(tarih, gorevler) {
    const dun = day(new Date(tarih + 'T12:00:00+03:00') - 864e5), dunku = new Set();
    for (const a of store.plan.atamalar[dun] || []) { dunku.add(a.sofor); dunku.add(a.sofor2); }
    const kullanilan = {}, bil = Object.fromEntries(store.plan.soforler.map(s => [s.ad, s]));
    return gorevler.map(g => {
      const u = [], an = analiz(g.kalkis, g.varis), sf = [g.sofor, g.sofor2].filter(Boolean);
      if (!sf.length) u.push('Şoför atanmadı');
      if (an.soforGerekli > sf.length && sf.length) u.push('Sürüş ' + an.toplamSaat + ' saat: tek şoför günlük ' + cfg.sure.gunlukSinirSaat + ' saati aşar');
      if (sf.length === 2 && g.sofor === g.sofor2) u.push('Aynı şoför iki kez seçilmiş');
      for (const ad of sf) {
        const s = bil[ad];
        if (!s) u.push(ad + ': şoför listesinde yok'); else { if (!s.aktif) u.push(ad + ' pasif'); if ((s.izin || []).includes(tarih)) u.push(ad + ' o gün izinli'); }
        if (s) u.push(...belgeUyari(s, tarih));
        if (dunku.has(ad)) u.push(ad + ' dün de görevde; ' + cfg.sure.gunlukDinlenmeSaat + ' saat dinlenme sağlanamaz');
        if (kullanilan[ad]) u.push(ad + ' aynı gün iki görevde');
        kullanilan[ad] = 1;
        const D = (store.durum.__s || {})[ad];
        if (D?.son) { const bas = new Date(tarih + 'T05:00:00+03:00'), dinlenme = (bas - new Date(D.son)) / 36e5; if (dinlenme >= 0 && dinlenme < cfg.sure.gunlukDinlenmeMinSaat) u.push(`${ad}: son sürüşten ${dinlenme.toFixed(1)} saat geçmiş, dinlenme yetersiz`); }
        const hf = haftalikSaat(ad, tarih) + an.toplamSaat / (sf.length || 1);
        if (hf > cfg.sure.haftalikSinirSaat) u.push(`${ad}: haftalık sürüş yaklaşık ${hf.toFixed(0)} saate çıkar (sınır ${cfg.sure.haftalikSinirSaat})`);
      }
      return { analiz: an, uyarilar: u };
    });
  }
  function oneri(tarih) {
    const t = cfg.tipikGorev, dun = day(new Date(tarih + 'T12:00:00+03:00') - 864e5);
    const ciftGun = Math.floor(new Date(tarih + 'T12:00:00+03:00') / 864e5) % 2 === 0;
    let gorevler = t.kalkislar.slice(0, 2).map((k, i) => ({ kalkis: k, varis: t.varislar[(i + (ciftGun ? 0 : 1)) % t.varislar.length], sofor: '', sofor2: '', plaka: '', not: '' }));
    const musait = store.plan.soforler.filter(s => s.aktif && belgeGecerli(s, tarih) && !(s.izin || []).includes(tarih)
      && !(store.plan.atamalar[dun] || []).some(a => a.sofor === s.ad || a.sofor2 === s.ad)
      && !((store.durum.__s || {})[s.ad]?.son && (new Date(tarih + 'T05:00:00+03:00') - new Date(store.durum.__s[s.ad].son)) / 36e5 < cfg.sure.gunlukDinlenmeMinSaat))
      .map(s => ({ ad: s.ad, yedek: s.tip === 'yedek', hf: haftalikSaat(s.ad, tarih) }))
      .sort((a, b) => a.yedek - b.yedek || a.hf - b.hf);
    for (const g of gorevler) {
      const an = analiz(g.kalkis, g.varis), k = musait.shift(); if (k) { g.sofor = k.ad; g.plaka = store.plan.soforler.find(x => x.ad === k.ad)?.plaka || ''; }
      if (an.soforGerekli > 1) { const k2 = musait.shift(); if (k2) g.sofor2 = k2.ad; }
    }
    return { gorevler, kontrol: uyarilar(tarih, gorevler) };
  }

  // ---- HTTP uçları (server.js'ten çağrılır; işlediyse true döner)
  function http(req, res, u) {
    const p = u.pathname;
    if (p !== '/planlama' && !/^\/api\/(olaylar|sureler|bacaklar|plan|surucu|ozet|koridor)/.test(p)) return false;
    const gonder = (d, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(d)); };
    const govde = cb => { let b = ''; req.on('data', c => { b += c; if (b.length > 3e5) req.destroy(); }).on('end', () => { let j; try { j = JSON.parse(b || '{}'); } catch { return gonder({ error: 'Geçersiz JSON' }, 400); } cb(j); }); };
    const q = k => u.searchParams.get(k);
    if (p === '/planlama') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.readFileSync(path.join(__dirname, 'planlama.html'))); return true; }
    if (p === '/api/olaylar' && req.method === 'GET') {
      const f = q('from'), t = q('to'), tip = q('tip'), pl = norm(q('plate')), ack = q('ack');
      gonder(store.olaylar.filter(o => (!f || day(o.ts) >= f) && (!t || day(o.ts) <= t) && (!tip || o.tip === tip) && (!pl || norm(o.plate).includes(pl)) && (ack == null || ack === '' || String(+o.ack) === ack)).slice(-500).reverse()); return true;
    }
    if (p === '/api/olaylar/ack' && req.method === 'POST') { govde(b => { let n = 0; for (const o of store.olaylar) if ((b.hepsi || o.id === b.id) && !o.ack) { o.ack = true; n++; } kaydetSoon('olaylar'); gonder({ ok: true, n }); }); return true; }
    if (p === '/api/sureler') { gonder(istatistik()); return true; }
    if (p === '/api/bacaklar') { gonder(store.bacaklar.slice(-100).reverse()); return true; }
    if (p === '/api/surucu') { gonder(surucuOzet()); return true; }
    if (p === '/api/ozet') {
      const acik = store.olaylar.filter(o => !o.ack), say = {}; for (const o of acik) say[o.tip] = (say[o.tip] || 0) + 1;
      gonder({ acik: acik.length, say, bacak: store.bacaklar.length, koridorHucre: hucreler.size, rotaOgreniyor: ogreniyor(), ogrenmeBasladi: store.koridor.basladi, yerler: cfg.yerler }); return true;
    }
    if (p === '/api/koridor/sifirla' && req.method === 'POST') { hucreler.clear(); store.koridor.basladi = new Date().toISOString(); kaydetSoon('koridor'); gonder({ ok: true }); return true; }
    if (p === '/api/plan/oneri') { const t = q('tarih'); if (!/^\d{4}-\d\d-\d\d$/.test(t || '')) { gonder({ error: 'tarih gerekli' }, 400); return true; } gonder(oneri(t)); return true; }
    if (p === '/api/plan/kontrol' && req.method === 'POST') { govde(b => { if (!/^\d{4}-\d\d-\d\d$/.test(b.tarih || '') || !Array.isArray(b.gorevler)) return gonder({ error: 'tarih ve gorevler gerekli' }, 400); gonder(uyarilar(b.tarih, b.gorevler.slice(0, 20))); }); return true; }
    if (p === '/api/plan/cari-senkron' && req.method === 'POST') { // Cari takip programından şoför listesi: yeni olanı ekler, mevcutların tür/izin/aktif ayarına dokunmaz
      govde(b => {
        if (!Array.isArray(b.soforler)) return gonder({ error: 'soforler listesi gerekli' }, 400);
        const nk = s => String(s || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        const gelen = new Map(); for (const x of b.soforler.slice(0, 80)) { const ad = temiz(String(x.ad || '').trim(), 60); if (ad) gelen.set(nk(ad), { ad, plaka: temiz(x.plaka, 20), belge: belgeTemiz(x.belge) }); }
        if (!gelen.size) return gonder({ error: 'Boş liste gönderildi, değişiklik yapılmadı' }, 400);
        let yeni = 0, guncel = 0, pasif = 0, silinen = 0;
        let liste = store.plan.soforler.filter(s => { if (s.kaynak !== 'cari' && /^(Asil|Yedek) Şoför \d+$/.test(s.ad)) { silinen++; return false; } return true; }); // örnek kayıtlar
        for (const s of liste) { const g = gelen.get(nk(s.ad)); if (g) { s.kaynak = 'cari'; if (g.plaka) s.plaka = g.plaka; s.belge = g.belge; gelen.delete(nk(s.ad)); guncel++; } else if (s.kaynak === 'cari' && s.aktif) { s.aktif = false; pasif++; } }
        for (const g of gelen.values()) { liste.push({ ad: g.ad, tip: 'asil', aktif: true, izin: [], plaka: g.plaka, belge: g.belge, kaynak: 'cari' }); yeni++; }
        store.plan = { ...store.plan, soforler: liste.slice(0, 80) }; kaydetSoon('plan');
        gonder({ ok: true, yeni, guncel, pasifYapilan: pasif, silinenOrnek: silinen, toplam: store.plan.soforler.length });
      }); return true;
    }
    if (p === '/api/plan' && req.method === 'GET') { gonder({ ...store.plan, yerler: [...new Set([...cfg.tipikGorev.kalkislar, ...cfg.tipikGorev.varislar])], kalkislar: cfg.tipikGorev.kalkislar, varislar: cfg.tipikGorev.varislar }); return true; }
    if (p === '/api/plan' && req.method === 'PUT') {
      govde(b => {
        const sf = (Array.isArray(b.soforler) ? b.soforler : store.plan.soforler).slice(0, 80).map(s => ({ ad: temiz(s.ad, 60), tip: s.tip === 'yedek' ? 'yedek' : 'asil', aktif: s.aktif !== false, plaka: temiz(s.plaka, 20), kaynak: s.kaynak === 'cari' ? 'cari' : '', belge: belgeTemiz(s.belge), izin: (Array.isArray(s.izin) ? s.izin : []).filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).slice(0, 120) })).filter(s => s.ad);
        const at = {}; for (const [d, l] of Object.entries(b.atamalar || store.plan.atamalar)) if (/^\d{4}-\d\d-\d\d$/.test(d) && Array.isArray(l)) at[d] = l.slice(0, 20).map(a => ({ kalkis: temiz(a.kalkis, 60), varis: temiz(a.varis, 60), sofor: temiz(a.sofor, 60), sofor2: temiz(a.sofor2, 60), plaka: temiz(a.plaka, 20), not: temiz(a.not, 200) }));
        store.plan = { soforler: sf, atamalar: at }; kaydetSoon('plan'); gonder({ ok: true });
      }); return true;
    }
    return false;
  }

  const durum = id => { const s = store.durum['v' + id]; return s ? { yer: s.yer, cikis: s.cikis } : {}; };
  return { push, http, store, istatistik, analiz, oneri, uyarilar, durum, haftalikSaat };
};
