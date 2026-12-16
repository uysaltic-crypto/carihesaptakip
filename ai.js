// Yapay zeka katmanı (Anthropic Claude). API anahtarı yalnızca ANTHROPIC_API_KEY ortam değişkeninden okunur, hiçbir dosyaya yazılmaz.
const KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.AI_MODEL || 'claude-sonnet-5-5';
const LIMIT = Number(process.env.AI_SAATLIK_LIMIT || 60); // maliyeti sınırlamak için saatlik istek üst sınırı
let istekler = [];
const gun = ts => new Date(ts).toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });

async function cagir(system, content, maxTokens = 1500) {
  if (!KEY) throw new Error('Sunucuda ANTHROPIC_API_KEY tanımlı değil');
  const simdi = Date.now(); istekler = istekler.filter(t => simdi - t < 36e5);
  if (istekler.length >= LIMIT) throw new Error('Saatlik yapay zeka sınırı doldu (' + LIMIT + '). Biraz sonra tekrar deneyin.');
  istekler.push(simdi);
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: Array.isArray(content) && content[0]?.role ? content : [{ role: 'user', content }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Yapay zeka hatası ' + r.status + ': ' + (j.error?.message || 'yanıt okunamadı'));
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
}
function jsonCikar(t) {
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

// ---- Cari takip: serbest soru. Veri (özet) istemciden gelir.
async function sor({ soru, baglam, gecmis }) {
  soru = String(soru || '').trim().slice(0, 1000);
  if (!soru) throw new Error('Soru boş');
  const ham = JSON.stringify(baglam || {});
  if (ham.length > 450000) throw new Error('Gönderilen veri çok büyük');
  const system = 'Sen bir nakliye/süt taşıma firmasının cari hesap asistanısın. Yalnızca verilen JSON verisine dayanarak Türkçe cevap ver; veride olmayan bir şeyi uydurma, bilmiyorsan söyle. "durum" alanı "Alacak" ise cari bize borçlu, "Borç" ise biz cariye borçluyuz. Tutarları 1.234.567,89 TL biçiminde yaz. Kısa ve net ol; liste gerekiyorsa en önemli 10 kalemi ver. Bugünün tarihi: ' + gun(Date.now()) + '.\n\nVERİ:\n' + ham;
  const msgs = [];
  for (const g of (Array.isArray(gecmis) ? gecmis.slice(-6) : [])) if ((g.r === 'user' || g.r === 'assistant') && g.t) msgs.push({ role: g.r, content: String(g.t).slice(0, 3000) });
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  if (msgs.length && msgs[msgs.length - 1].role === 'user') msgs.pop();
  msgs.push({ role: 'user', content: soru });
  return { cevap: await cagir(system, msgs, 1500) };
}

// ---- Fatura / irsaliye fotoğrafı okuma
async function belgeOku({ resim, tip }) {
  if (!/^image\/(jpeg|png|webp|gif)$/.test(tip || '')) throw new Error('Desteklenmeyen resim türü');
  if (!resim || resim.length > 7e6) throw new Error('Resim yok ya da çok büyük');
  const system = 'Sen bir fatura ve sevk irsaliyesi okuyucususun. Fotoğraftaki belgeden bilgileri çıkar. SADECE şu JSON nesnesini döndür, başka metin yazma: {"belge_turu":"irsaliye|fatura|diger","numara":"","tarih":"YYYY-MM-DD","firma":"","plaka":"","sofor":"","urun":"","miktar":"","tutar":null,"kdv":null,"notlar":"","emin":true}. Okuyamadığın alanı boş bırak (tutar/kdv için null). Tutarları sayı olarak yaz (1234.56). Emin değilsen "emin": false yap ve notlara nedenini yaz.';
  const t = await cagir(system, [{ type: 'image', source: { type: 'base64', media_type: tip, data: resim } }, { type: 'text', text: 'Bu belgeyi oku.' }], 800);
  const j = jsonCikar(t);
  return j ? { belge: j } : { belge: null, ham: t };
}

// ---- Planlama: şoför/sefer önerisi
async function planOneri(motor, ayar, tarih) {
  if (!/^\d{4}-\d\d-\d\d$/.test(tarih || '')) throw new Error('tarih gerekli');
  const st = motor.store, t = ayar.tipikGorev, dun = gun(new Date(tarih + 'T12:00:00+03:00') - 864e5);
  const baz = motor.oneri(tarih);
  const sureler = {}; for (const k of t.kalkislar) for (const v of t.varislar) sureler[k + ' → ' + v] = motor.analiz(k, v).toplamSaat + ' saat sürüş';
  const veri = {
    tarih, kalkislar: t.kalkislar, varislar: t.varislar, tahminiSureler: sureler,
    soforler: st.plan.soforler.map(s => ({ ad: s.ad, tip: s.tip, aktif: s.aktif, plaka: s.plaka || '', izinGunleri: (s.izin || []).filter(d => d >= dun).slice(0, 30), belgeSonTarihleri: s.belge || {}, buHaftaSurusSaati: +motor.haftalikSaat(s.ad, tarih).toFixed(1) })),
    dunkuGorevler: st.plan.atamalar[dun] || [], kuralTabanliOneri: baz.gorevler, kuralUyarilari: baz.kontrol.map(k => k.uyarilar),
  };
  const system = 'Sen bir süt taşıma firmasının sefer planlayıcısısın. Verilen tarih için görev ve şoför ataması öner. Kurallar: izinli, pasif veya belgesi (ehliyet/kart/psikoteknik) o tarihte dolmuş şoförü atama; dün görevde olan şoförü atama (11 saat dinlenme gerekir); aynı şoförü aynı gün iki göreve koyma; tek şoför için günlük 9 saati aşan görevlere ikinci şoför (sofor2) ekle; asil şoförleri ve haftalık sürüş saati az olanları öncelikle kullan, yedek şoförü ancak gerekince kullan; plakayı şoförün kayıtlı plakasından al. Sadece verilen listelerdeki yer ve şoför adlarını kullan. Kural tabanlı öneriyi başlangıç olarak kullanabilir, daha iyisini bulabilirsen değiştirebilirsin. SADECE şu JSON nesnesini döndür: {"gorevler":[{"kalkis":"","varis":"","sofor":"","sofor2":"","plaka":"","not":""}],"aciklama":"2-4 cümlelik kısa Türkçe gerekçe"}';
  const j = jsonCikar(await cagir(system, JSON.stringify(veri), 1500));
  if (!j || !Array.isArray(j.gorevler)) throw new Error('Yapay zeka geçerli bir plan döndürmedi, tekrar deneyin');
  const adlar = new Set(st.plan.soforler.map(s => s.ad));
  const gorevler = j.gorevler.slice(0, 6).map(g => ({
    kalkis: t.kalkislar.includes(g.kalkis) ? g.kalkis : t.kalkislar[0], varis: t.varislar.includes(g.varis) ? g.varis : t.varislar[0],
    sofor: adlar.has(g.sofor) ? g.sofor : '', sofor2: adlar.has(g.sofor2) ? g.sofor2 : '', plaka: String(g.plaka || '').slice(0, 20), not: String(g.not || '').slice(0, 200),
  }));
  return { gorevler, kontrol: motor.uyarilar(tarih, gorevler), aciklama: String(j.aciklama || '').slice(0, 800) };
}

// ---- Günlük özet
async function ozet(motor, ayar, live) {
  const st = motor.store, bugun = gun(Date.now()), yarin = gun(Date.now() + 864e5);
  const veri = {
    bugun,
    acikUyarilar: st.olaylar.filter(o => !o.ack).slice(-40).map(o => ({ tur: o.tip, onem: o.sev, zaman: o.ts, plaka: o.plate, sofor: o.sofor, mesaj: o.msg })),
    araclar: Object.values(live).map(v => ({ plaka: v.plate, kontak: v.ignition ? 'açık' : 'kapalı', hizKmS: Math.round(v.speed || 0), yer: motor.durum(v.id).yer || null })),
    bugunPlan: st.plan.atamalar[bugun] || [], yarinPlan: st.plan.atamalar[yarin] || [],
    soforler: st.plan.soforler.filter(s => s.aktif).map(s => ({ ad: s.ad, izinGunleri: (s.izin || []).filter(d => d >= bugun).slice(0, 10), belgeSonTarihleri: s.belge || {} })),
    sonSeferler: st.bacaklar.slice(-15).map(b => ({ plaka: b.plate, sofor: b.sofor, rota: b.rota, sureDk: b.dk, km: b.km, bas: b.bas })),
  };
  const system = 'Sen bir süt taşıma firmasının filo yöneticisi asistanısın. Verilen JSON\'a dayanarak Türkçe, kısa bir günlük durum özeti yaz: önce acil olanlar (hız/süre ihlalleri, süresi dolmuş veya 30 gün içinde dolacak belgeler, yarın için atama eksikleri), sonra araçların genel durumu, sonra dikkat edilecekler. En fazla 10 madde, her madde tek satır. Veride olmayan bir şeyi uydurma. Bugünün tarihi: ' + bugun + '.';
  return { ozet: await cagir(system, JSON.stringify(veri), 1200) };
}
module.exports = { hazir: !!KEY, model: MODEL, sor, belgeOku, planOneri, ozet };
