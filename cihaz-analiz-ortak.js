// Teknonand — iPhone USB inceleme raporu, ortak kod.
// Hem yönetici paneli (yonetici-paneli.html) hem ayrı Cihaz Analiz programı
// (analiz-programi/) bu dosyayı yükler; rapor ekranı ve rapor görseli ikisinde aynıdır.
// Sayfa şunları tanımlamalı: esc(), toast(), openLightbox(), companyLogo, currentUserName,
// startInspectionScan(), closeInspection(), saveInspection(), inspAksiyonlariHtml(edevletBekliyor).
// Köprü: window.teknonandAgent (tara / edevletImei / panicMetni).
const RAPOR_LOGO = (typeof window !== 'undefined' && window.RAPOR_LOGO_YOLU) || 'logo.png';

const IPHONE_ADLARI = {
  'iPhone10,1':'iPhone 8','iPhone10,4':'iPhone 8','iPhone10,2':'iPhone 8 Plus','iPhone10,5':'iPhone 8 Plus','iPhone10,3':'iPhone X','iPhone10,6':'iPhone X',
  'iPhone11,2':'iPhone XS','iPhone11,4':'iPhone XS Max','iPhone11,6':'iPhone XS Max','iPhone11,8':'iPhone XR',
  'iPhone12,1':'iPhone 11','iPhone12,3':'iPhone 11 Pro','iPhone12,5':'iPhone 11 Pro Max','iPhone12,8':'iPhone SE (2. nesil)',
  'iPhone13,1':'iPhone 12 mini','iPhone13,2':'iPhone 12','iPhone13,3':'iPhone 12 Pro','iPhone13,4':'iPhone 12 Pro Max',
  'iPhone14,4':'iPhone 13 mini','iPhone14,5':'iPhone 13','iPhone14,2':'iPhone 13 Pro','iPhone14,3':'iPhone 13 Pro Max','iPhone14,6':'iPhone SE (3. nesil)',
  'iPhone14,7':'iPhone 14','iPhone14,8':'iPhone 14 Plus','iPhone15,2':'iPhone 14 Pro','iPhone15,3':'iPhone 14 Pro Max',
  'iPhone15,4':'iPhone 15','iPhone15,5':'iPhone 15 Plus','iPhone16,1':'iPhone 15 Pro','iPhone16,2':'iPhone 15 Pro Max',
  'iPhone17,3':'iPhone 16','iPhone17,4':'iPhone 16 Plus','iPhone17,1':'iPhone 16 Pro','iPhone17,2':'iPhone 16 Pro Max','iPhone17,5':'iPhone 16e',
  'iPhone18,3':'iPhone 17','iPhone18,4':'iPhone 17 Air','iPhone18,1':'iPhone 17 Pro','iPhone18,2':'iPhone 17 Pro Max',
};
const EDEVLET_ETIKET = { KAYITLI:['Kayıtlı','ok'], KAYITSIZ:['Kayıtsız','bad'], KAYIP_CALINTI:['Kayıp / Çalıntı','bad'], BILINMIYOR:['Belirlenemedi','warn'] };
const EKRAN_ETIKET = { KONTROL_EDILMEDI:['Kontrol edilmedi','warn'], ORIJINAL:['Orijinal','ok'], BILINMEYEN_PARCA:['Bilinmeyen parça','bad'] };
const KONTROL_ETIKET = { GECTI:['Orijinal','ok'], SORUNLU:['Sorunlu','bad'], BILINMIYOR:['Belirlenemedi','warn'] };
let insp = null;

function iphoneAdi(c){ return IPHONE_ADLARI[c.urunTipi] || c.urunTipi || 'iPhone'; }
function depolamaMetni(bytes){
  if(!bytes) return null;
  const gb = bytes / 1e9;
  const std = [16,32,64,128,256,512,1024,2048].find(x => gb <= x * 1.02) || Math.round(gb);
  return std >= 1024 ? `${std/1024} TB` : `${std} GB`;
}
function pilRengi(p){ return p == null ? '#5A5C66' : p >= 85 ? '#2E9E6D' : p >= 80 ? '#E8A33D' : '#C1442A'; }
function chipHtml([txt, cls]){ return `<span class="chip ${cls}">${esc(txt)}</span>`; }

function parcaKarsilastir(eski, yeni){
  if(!eski || !yeni) return null;
  return Object.keys(yeni).filter(k => k in eski && String(eski[k]) !== String(yeni[k]))
    .map(k => ({ parca:k, eski:String(eski[k]), yeni:String(yeni[k]) }));
}

// Kayıttaki IMEI/seri no, cihazdan okunanlarla eşleşmiyorsa uyarı (yanlış cihaz / yanlış kayıt)
function imeiUyumsuzMu(kayit, c){
  const k = String(kayit || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if(k.length < 8) return false;
  const adaylar = [c.imei1, c.imei2, c.seriNo, c.meid].filter(Boolean).map(x => String(x).toUpperCase());
  return !adaylar.some(a => a === k || a.startsWith(k) || k.startsWith(a));
}

function inspUyarilar(){
  if(!insp || !insp.rapor) return [];
  const r = insp.rapor, out = [];
  if(r.findMy && r.findMy.acik) out.push('Find My (iCloud) AÇIK — onarım öncesi müşteriden kapatması istenmeli');
  Object.values(r.kontroller || {}).forEach(k => { if(k.durum === 'SORUNLU') out.push(`${k.ad}: ${k.aciklama}`); });
  if(insp.ekran === 'BILINMEYEN_PARCA') out.push('Ekran: bilinmeyen parça (orijinal değil / değişmiş)');
  if(r.pil && r.pil.saglikYuzde != null && r.pil.saglikYuzde < 80) out.push(`Pil sağlığı düşük: %${r.pil.saglikYuzde}`);
  if(insp.degisen && insp.degisen.length) out.push(`Önceki taramaya göre değişen parça: ${insp.degisen.map(x=>x.parca).join(', ')}`);
  if(insp.imeiUyumsuz) out.push('Kayıttaki IMEI/seri no bu cihazla eşleşmiyor — doğru cihaz mı?');
  ['imei1','imei2'].forEach(k => {
    const e = insp.edevlet[k];
    const durum = e && (e.durumManuel || e.durum);
    if(durum === 'KAYITSIZ' || durum === 'KAYIP_CALINTI') out.push(`${k === 'imei1' ? 'IMEI 1' : 'IMEI 2'} e-Devlet: ${EDEVLET_ETIKET[durum][0]}`);
  });
  if(r.cihaz && r.cihaz.aktivasyon && r.cihaz.aktivasyon !== 'Activated') out.push(`Aktivasyon durumu: ${r.cihaz.aktivasyon}`);
  const son30 = ((r.panic && r.panic.kayitlar) || []).filter(k => { const g = panicGunOnce(k.tarih); return g != null && g <= 30; });
  if(son30.length) out.push(`Son 30 günde ${son30.length} panic (kendiliğinden yeniden başlama) — en sık: ${panicEnSik(son30)}`);
  return out;
}


async function inspEdevletSorgula(){
  if(!insp || !insp.rapor) return;
  const c = insp.rapor.cihaz || {};
  const oturum = insp.oturum;
  for(const k of ['imei1','imei2']){
    if(!c[k]) continue;
    insp.edevlet[k] = { yukleniyor:true };
    renderInspection();
    let r;
    try{ r = await window.teknonandAgent.edevletImei(c[k]); }catch(e){ r = { ok:false, hata:e.message }; }
    if(!insp || insp.oturum !== oturum) return;
    insp.edevlet[k] = r || { ok:false, hata:'Yanıt yok' };
    renderInspection();
  }
}

function inspSetEkran(v){ if(insp){ insp.ekran = v; renderInspection(); } }
function inspSetEdevletManuel(k, v){ if(insp && insp.edevlet[k]){ insp.edevlet[k].durumManuel = v; renderInspection(); } }

function renderInspection(){
  const box = document.getElementById('inspBody');
  if(!box || !insp) return;
  if(insp.durum === 'taraniyor'){
    box.innerHTML = `<div class="insp-wait">⏳ Cihaz taranıyor… (10-30 sn)<br><small>Telefonun kilidi açık olsun; "Bu Bilgisayara Güven" sorarsa Güven'e basın.</small></div>`;
    return;
  }
  if(insp.durum === 'hata'){
    box.innerHTML = `<div class="insp-alert">${esc(insp.hata)}</div>
      <div class="insp-actions"><button type="button" class="ghost" onclick="closeInspection()">Vazgeç</button><button type="button" class="primary" style="margin-top:0;" onclick="startInspectionScan()">Tekrar Tara</button></div>`;
    return;
  }
  const r = insp.rapor, c = r.cihaz || {}, p = r.pil || {}, k = r.kontroller || {};
  const uyarilar = inspUyarilar();
  const fm = r.findMy && r.findMy.acik;
  const edRow = (key, label) => {
    if(!c[key]) return '';
    const e = insp.edevlet[key];
    let right = `<span class="chip info">Sorgulanmadı</span>`;
    if(e && e.yukleniyor) right = `<span class="chip info">⏳ Sorgulanıyor…</span>`;
    else if(e && !e.ok) right = `<span class="chip warn">Hata</span><span class="sub">${esc(e.hata||'')}</span>`;
    else if(e && e.ok){
      const durum = e.durumManuel || e.durum;
      right = `${chipHtml(EDEVLET_ETIKET[durum] || EDEVLET_ETIKET.BILINMIYOR)}
        <span class="sub">${esc(e.durumMetni || '')}${e.kaynak ? ' · '+esc(e.kaynak) : ''}</span>
        ${e.ekranGoruntusu ? `<img class="insp-shot" src="${esc(e.ekranGoruntusu)}" onclick="openLightbox(this.src)" title="Büyüt">` : ''}
        <select onchange="inspSetEdevletManuel('${key}', this.value)" title="Otomatik okuma yanlışsa düzeltin">
          ${Object.keys(EDEVLET_ETIKET).map(s=>`<option value="${s}" ${s===durum?'selected':''}>${EDEVLET_ETIKET[s][0]}</option>`).join('')}
        </select>`;
    }
    return `<div class="insp-row"><span class="lbl">${label}<br><small style="font-weight:400; color:var(--ink-soft);">${esc(c[key])}</small></span>${right}</div>`;
  };
  const edevletBekliyor = ['imei1','imei2'].some(x => insp.edevlet[x] && insp.edevlet[x].yukleniyor);
  let karsilastirma = '';
  if(insp.onceki){
    const o = insp.onceki;
    const nerede = o.device ? `${esc(o.device.trackingCode)} · ${new Date(o.createdAt).toLocaleDateString('tr-TR')}` : new Date(o.createdAt).toLocaleDateString('tr-TR');
    karsilastirma = `<div class="insp-row"><span class="lbl">Önceki tarama</span>${
      insp.degisen && insp.degisen.length
        ? `<span class="chip bad">${insp.degisen.length} parça değişmiş</span><span class="sub">${insp.degisen.map(x=>esc(x.parca)).join(', ')} — ${nerede}</span>`
        : `<span class="chip ok">Parçalar aynı</span><span class="sub">${nerede}</span>`}</div>`;
  }
  box.innerHTML = `
    ${uyarilar.length ? `<div class="insp-alert"><b>⚠️ Dikkat</b><ul>${uyarilar.map(u=>`<li>${esc(u)}</li>`).join('')}</ul></div>` : ''}
    <div class="insp-sec"><h4>Cihaz</h4>
      <div style="font-weight:700; font-size:16px; margin-bottom:8px;">${esc(iphoneAdi(c))}${depolamaMetni(c.toplamDiskByte) ? ' · '+depolamaMetni(c.toplamDiskByte) : ''} · iOS ${esc(c.iosSurumu||'-')}</div>
      <div class="insp-grid">
        <div><span>Seri No</span>${esc(c.seriNo||'-')}</div>
        <div><span>Model No</span>${esc([c.modelNo, c.bolge].filter(Boolean).join(' ')||'-')}</div>
        <div><span>Aktivasyon</span>${esc(c.aktivasyon||'-')}</div>
        <div><span>Find My (iCloud)</span>${fm ? '<span class="chip bad">AÇIK</span>' : (r.findMy ? '<span class="chip ok">Kapalı</span>' : '<span class="chip info">Okunamadı</span>')}</div>
      </div>
    </div>
    <div class="insp-sec"><h4>Pil</h4>
      <div class="insp-batt">
        <div class="pct" style="color:${pilRengi(p.saglikYuzde)}">${p.saglikYuzde != null ? '%'+p.saglikYuzde : '-'}</div>
        <div style="flex:1; font-size:13px;">
          ${p.dongu != null ? `${p.dongu} döngü` : ''}${p.mevcutKapasite ? ` · ${p.mevcutKapasite} / ${p.tasarimKapasite} mAh` : ''}
          <div class="insp-bar"><i style="width:${Math.min(100, p.saglikYuzde||0)}%; background:${pilRengi(p.saglikYuzde)}"></i></div>
        </div>
      </div>
    </div>
    <div class="insp-sec"><h4>Parça Kontrolleri</h4>
      <div class="insp-row"><span class="lbl">Face ID</span>${k.faceId ? chipHtml(KONTROL_ETIKET[k.faceId.durum]||KONTROL_ETIKET.BILINMIYOR)+`<span class="sub">${esc(k.faceId.aciklama)}</span>` : '<span class="chip info">Okunamadı</span>'}</div>
      <div class="insp-row"><span class="lbl">Pil</span>${k.pil ? chipHtml(KONTROL_ETIKET[k.pil.durum]||KONTROL_ETIKET.BILINMIYOR)+`<span class="sub">${esc(k.pil.aciklama)}</span>` : '<span class="chip info">Okunamadı</span>'}</div>
      <div class="insp-row"><span class="lbl">Ekran</span>
        <select onchange="inspSetEkran(this.value)">${Object.keys(EKRAN_ETIKET).map(s=>`<option value="${s}" ${s===insp.ekran?'selected':''}>${EKRAN_ETIKET[s][0]}</option>`).join('')}</select>
        <span class="sub">Telefonda Ayarlar › Genel › Hakkında › <b>Parça ve Servis Geçmişi</b>'ne bakın (cihaz bu bilgiyi kabloyla vermiyor)</span>
      </div>
      ${karsilastirma}
      <div class="field" style="margin:8px 0 0;"><label>Parça ve Servis Geçmişi notu (opsiyonel)</label>
        <input id="insp-parca-notu" value="${esc(insp.parcaNotu)}" oninput="insp.parcaNotu=this.value" placeholder="örn. Kamera: bilinmeyen parça">
      </div>
    </div>
    <div class="insp-sec"><h4>IMEI ve e-Devlet Kaydı</h4>
      ${edRow('imei1','IMEI 1')}${edRow('imei2','IMEI 2')}
      <div style="margin-top:8px;"><button type="button" class="ghost" onclick="inspEdevletSorgula()" ${edevletBekliyor?'disabled':''}>🔎 e-Devlet'te Sorgula</button>
      <span style="font-size:11.5px; color:var(--ink-soft); margin-left:8px;">Ayrı pencerede açılır; sorgu bitince kendiliğinden kapanır.</span></div>
    </div>
    <div class="insp-sec"><h4>Panic Kayıtları (Full Panic)</h4>${panicBolumuHtml(r.panic)}</div>
    <details class="insp-sec"><summary style="cursor:pointer; font-size:12px; color:var(--ink-soft);">PARÇA SERİ NUMARALARI</summary>
      <div class="insp-serials" style="margin-top:8px;">${Object.entries(r.parcalar||{}).map(([a,v])=>`<div><b>${esc(a)}:</b> ${esc(v)}</div>`).join('')}</div>
    </details>
    ${inspAksiyonlariHtml(edevletBekliyor)}`;
}

// --- Panic kayıtları (cihaz-tarayici/panic.py okur ve kural tabanlı yorumlar) ---
const PANIC_GUVEN = { yuksek:'yüksek', orta:'orta', dusuk:'düşük' };
function panicSinifi(kat){
  if(['sensor','sep','nand','baseband','kernel','smc'].includes(kat)) return 'bad';
  if(kat === 'bilinmiyor' || kat === 'hata') return 'info';
  return 'warn';
}
function panicTarihParca(t){
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(t || ''));
  return m ? { y:m[1], mo:m[2], d:m[3], h:m[4], mi:m[5] } : null;
}
function panicTarihMetni(t){
  const p = panicTarihParca(t);
  return p ? `${p.d}.${p.mo}.${p.y} ${p.h}:${p.mi}` : (t ? String(t).slice(0, 16) : '-');
}
function panicGunOnce(t){
  const p = panicTarihParca(t);
  if(!p) return null;
  return Math.floor((Date.now() - new Date(`${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}:00`).getTime()) / 86400000);
}
function panicEnSik(kayitlar){
  const say = {};
  kayitlar.forEach(k => { say[k.baslik] = (say[k.baslik] || 0) + 1; });
  const [ad, n] = Object.entries(say).sort((a, b) => b[1] - a[1])[0] || ['-', 0];
  return `${ad} (${n})`;
}
function panicSeriKlasoru(seri){ return String(seri || 'cihaz').replace(/[^A-Za-z0-9_-]/g, '_'); }
// AI yanıtındaki **kalın** ve satır sonlarını güvenli biçimde göster
function mdBasit(s){ return esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>'); }
function aiOzetSatiri(analiz){
  const m = /\*\*Özet:\*\*\s*([^\n]+)/.exec(analiz || '');
  return (m ? m[1] : String(analiz || '').split('\n').find(x => x.trim()) || '').replace(/\*\*/g, '').trim();
}

function panicBolumuHtml(pn){
  pn = pn || { kayitlar: [] };
  if(pn._okunamadi) return `<div class="insp-row"><span class="chip warn">Okunamadı</span><span class="sub">${esc(pn._okunamadi)}</span></div>`;
  const ks = pn.kayitlar || [];
  if(!ks.length) return `<div class="insp-row"><span class="chip ok">Panic kaydı yok</span><span class="sub">Cihaz kendiliğinden yeniden başlama (panic-full) kaydı tutmamış.</span></div>`;
  const gorunen = insp.panicHepsi ? ks : ks.slice(0, 12);
  const son30 = ks.filter(k => { const g = panicGunOnce(k.tarih); return g != null && g <= 30; }).length;
  return `
    <div class="panic-ozet">${pn.toplam > ks.length ? `Cihazda ${pn.toplam} kayıt var, en yeni ${ks.length} tanesi okundu. ` : `${ks.length} kayıt. `}Son 30 gün: <b>${son30}</b> · En sık: <b>${esc(panicEnSik(ks))}</b> · Satıra tıklayıp ayrıntıyı açın.</div>
    ${gorunen.map((k, i) => `
      <div class="panic-row">
        <div class="panic-head" onclick="panicAcKapa(${i})">
          <span class="tarih">${esc(panicTarihMetni(k.tarih))}</span>
          <span class="chip ${panicSinifi(k.kategori)}">${esc(k.baslik || '-')}</span>
          <span class="sub">${esc(k.olasiParca || '')}</span>
          ${k.ai && k.ai.analiz ? '<span class="chip info">AI ✓</span>' : ''}
          <span>${k.acik ? '▴' : '▾'}</span>
        </div>
        ${k.acik ? `<div class="panic-body">
          <code>${esc(k.ozet || '')}</code>
          ${esc(k.aciklama || '')}
          ${(k.eksikSensorler || []).length ? `<div style="margin-top:6px;"><b>Eksik sensörler:</b><ul style="margin:4px 0 0; padding-left:18px;">${k.eksikSensorler.map(e => `<li><b>${esc(e.sensor)}</b> — ${esc(e.parca)}</li>`).join('')}</ul></div>` : ''}
          <div style="margin-top:6px; color:var(--ink-soft); font-size:11.5px;">Kural tabanlı yorum · güven: ${PANIC_GUVEN[k.guven] || '-'}${k.iosSurumu ? ' · ' + esc(k.iosSurumu) : ''} · ${esc(k.dosya || '')}</div>
          <div style="margin-top:8px; display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="ghost" onclick="panicClaudeKopyala(${i})" ${k.ai && k.ai.yukleniyor ? 'disabled' : ''}>${k.ai && k.ai.yukleniyor ? '⏳ Dosya okunuyor…' : '📋 Claude\'a kopyala (dosyanın tamamı)'}</button>
            ${k.ai && k.ai.analiz ? `<button type="button" class="ghost" onclick="panicYanitDuzenle(${i})">✏️ Yanıtı değiştir</button>` : ''}
          </div>
          ${k.ai && k.ai.hata ? `<div class="insp-alert" style="margin:8px 0 0;">${esc(k.ai.hata)}</div>` : ''}
          ${k.ai && k.ai.bilgi ? `<div style="margin-top:8px; font-size:12px; color:var(--ink-soft);">${esc(k.ai.bilgi)}</div>` : ''}
          ${k.ai && k.ai.yanitBekliyor ? `<div style="margin-top:6px;">
            <textarea id="panic-yanit-${i}" rows="6" style="width:100%; box-sizing:border-box;" oninput="panicTaslak(${i}, this.value)" placeholder="Claude'un yanıtını buraya yapıştırın (rapora kaydedilir)">${esc(k.ai.taslak || '')}</textarea>
            <button type="button" class="ghost" style="margin-top:4px;" onclick="panicYanitKaydet(${i})">💾 Yanıtı rapora ekle</button>
          </div>` : ''}
          ${k.ai && k.ai.analiz && !k.ai.yanitBekliyor ? `<div class="ai-analiz">${mdBasit(k.ai.analiz)}</div>` : ''}
        </div>` : ''}
      </div>`).join('')}
    ${ks.length > 12 && !insp.panicHepsi ? `<button type="button" class="ghost" style="margin-top:6px;" onclick="insp.panicHepsi=true; renderInspection();">Tümünü göster (${ks.length})</button>` : ''}`;
}

function panicAcKapa(i){
  const k = insp && insp.rapor && insp.rapor.panic && insp.rapor.panic.kayitlar[i];
  if(!k) return;
  k.acik = !k.acik;
  renderInspection();
}

// API'siz AI incelemesi: panic dosyasının tamamı hazır talimatla panoya kopyalanır,
// claude.ai açılır; personel yapıştırır, gelen yanıtı geri yapıştırıp rapora ekler.
const PANIC_TALIMAT = `Sen iPhone anakart seviyesinde onarım yapan deneyimli bir teknik servis uzmanısın.
Aşağıda bir iPhone'dan alınmış "panic-full" (.ips) kaydının tamamı var. Servis personeline hatanın ne
olduğunu ve hangi parçaya bakmaları gerektiğini Türkçe, sade ve kısa anlat.

Kurallar:
- Yalnızca kayıttaki kanıta dayan. Kanıt zayıfsa açıkça söyle; uydurma parça adı verme.
- "Missing sensor(s)", "no successful checkins from <süreç>", i2c hat numarası ve "Initiated by",
  SEP/SMC/AOP/ANS/baseband ifadeleri, panic'in ilk satırı ve panicked task en önemli ipuçlarıdır.
  Yüklü sürücü listesindeki adlar tek başına kanıt değildir.
- Sensör kodlarının ve i2c hatlarının gösterdiği bant/parça modele göre değişir; model bilgisini dikkate al,
  emin değilsen alternatifleri olasılık sırasıyla yaz.
- Kural tabanlı ön yorum da verildi; katılmıyorsan nedenini belirt.

Yanıt biçimi (başlıklar aynen, her bölüm kısa):
**Özet:** 1-2 cümle, teknik olmayan dille.
**Hata türü:** ...
**Muhtemel arızalı parça(lar):** olasılık sırasıyla madde madde.
**Kanıt:** kayıttan kısa alıntılar (en fazla 3 satır).
**Önerilen kontroller:** servisin yapacağı sıralı adımlar (en fazla 5).
**Güven:** düşük / orta / yüksek — tek cümle gerekçe.`;

async function panoyaKopyala(metin){
  try{ await navigator.clipboard.writeText(metin); return true; }catch(e){ /* eski yöntem */ }
  const ta = document.createElement('textarea');
  ta.value = metin; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try{ ok = document.execCommand('copy'); }catch(e){ ok = false; }
  ta.remove();
  return ok;
}

async function panicClaudeKopyala(i){
  if(!insp || !insp.rapor) return;
  const k = insp.rapor.panic && insp.rapor.panic.kayitlar[i];
  if(!k || (k.ai && k.ai.yukleniyor)) return;
  if(!window.teknonandAgent || typeof window.teknonandAgent.panicMetni !== 'function'){
    k.ai = { hata: 'Masaüstü uygulaması bu özellik için eski — programı kapatıp yeniden açın.' };
    renderInspection(); return;
  }
  const c = insp.rapor.cihaz || {};
  const oturum = insp.oturum;
  const onceki = k.ai && k.ai.analiz ? { analiz: k.ai.analiz, model: k.ai.model, zaman: k.ai.zaman } : {};
  k.ai = { ...onceki, yukleniyor: true };
  renderInspection();
  try{
    const m = await window.teknonandAgent.panicMetni(panicSeriKlasoru(c.seriNo), k.dosya);
    if(!m || !m.ok) throw new Error((m && m.hata) || 'Panic dosyası okunamadı — cihazı yeniden tarayın');
    const metin = [
      PANIC_TALIMAT, '',
      `Cihaz modeli: ${iphoneAdi(c)}`,
      `iOS: ${k.iosSurumu || c.iosSurumu || 'bilinmiyor'}`,
      `Kural tabanlı ön yorum: ${k.baslik || '-'} — ${k.olasiParca || '-'}`, '',
      'panic-full kaydı (tamamı):', '<panic>', m.metin, '</panic>',
    ].join('\n');
    const ok = await panoyaKopyala(metin);
    if(!insp || insp.oturum !== oturum) return;
    if(!ok) throw new Error('Panoya kopyalanamadı');
    window.open('https://claude.ai/new', '_blank');
    k.ai = { ...onceki, yanitBekliyor: true, taslak: onceki.analiz || '',
      bilgi: `Kopyalandı (${Math.round(metin.length/1024)} KB). Açılan Claude sayfasında Ctrl+V ile yapıştırıp gönderin, gelen yanıtı aşağıya yapıştırın.` };
  }catch(e){
    if(!insp || insp.oturum !== oturum) return;
    k.ai = { ...onceki, hata: 'Kopyalanamadı: ' + e.message };
  }
  renderInspection();
}

function panicYanitKaydet(i){
  const k = insp && insp.rapor && insp.rapor.panic && insp.rapor.panic.kayitlar[i];
  const el = document.getElementById('panic-yanit-' + i);
  if(!k || !el) return;
  const v = el.value.trim();
  if(!v){ toast('Önce Claude\'un yanıtını yapıştırın'); return; }
  k.ai = { analiz: v.slice(0, 20000), model: 'claude.ai', zaman: new Date().toISOString() };
  renderInspection();
}

function panicTaslak(i, v){
  const k = insp && insp.rapor && insp.rapor.panic && insp.rapor.panic.kayitlar[i];
  if(k && k.ai) k.ai.taslak = v;
}

function panicYanitDuzenle(i){
  const k = insp && insp.rapor && insp.rapor.panic && insp.rapor.panic.kayitlar[i];
  if(!k || !k.ai) return;
  k.ai = { ...k.ai, yanitBekliyor: true, taslak: k.ai.analiz || '', bilgi: null, hata: null };
  renderInspection();
}

function inspKayitVerisi(){
  const r = insp.rapor;
  const edevlet = {};
  ['imei1','imei2'].forEach(k => {
    const e = insp.edevlet[k];
    if(e && e.ok) edevlet[k] = { imei:e.imei, durum:e.durumManuel || e.durum, otomatikDurum:e.durum, durumMetni:e.durumMetni, kaynak:e.kaynak, markaModel:e.markaModel, sorguZamani:e.sorguZamani };
  });
  return {
    ...r,
    asama: insp.mod === 'kabul' ? 'RECEIVED' : 'DIAGNOSING',
    personel: { ekran: insp.ekran, parcaNotu: (insp.parcaNotu||'').trim() || null, inceleyen: currentUserName },
    edevlet,
    karsilastirma: insp.onceki ? { oncekiId: insp.onceki.id, oncekiTarih: insp.onceki.createdAt, oncekiTakipKodu: insp.onceki.device && insp.onceki.device.trackingCode, degisen: insp.degisen || [] } : null,
    // panic: arayüz durumu (açık/yükleniyor) ve yerel klasör yolu kaydedilmez; AI analizi saklanır
    panic: r.panic ? {
      toplam: r.panic.toplam, okunan: r.panic.okunan, _okunamadi: r.panic._okunamadi,
      kayitlar: (r.panic.kayitlar || []).map(({ acik, ai, ...k }) => ({ ...k, ...(ai && ai.analiz ? { ai: { analiz: ai.analiz, model: ai.model, zaman: ai.zaman } } : {}) })),
    } : null,
    uyarilar: inspUyarilar(),
  };
}

function loadImageEl(src){
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

// Rapor görseli: 1080 px genişlikte JPEG (API istek sınırı 2 MB — durum kaydında
// diğer görsellerle birlikte gönderildiği için ~400 KB altında tutuyoruz).
async function drawInspectionReport(data, d, edevletHam, logosuz = false){
  const W = 1080, P = 48;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = 5000;
  const g = cv.getContext('2d');
  const F = (w, s) => `${w} ${s}px "Segoe UI", Inter, Arial, sans-serif`;
  const C = { ink:'#17181C', soft:'#5A5C66', line:'#DEDCD4', paper:'#F6F5F1', ok:['#E3F4EC','#1F7A52'], bad:['#F9E4DF','#A3361F'], warn:['#FBF0DD','#9A6416'], info:['#EEEDE7','#5A5C66'] };
  const c = data.cihaz || {}, p = data.pil || {}, k = data.kontroller || {};
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, cv.height);

  const wrap = (text, x, y, maxW, lh) => {
    const words = String(text||'').split(/\s+/); let line = '';
    for(const w of words){
      const t = line ? line + ' ' + w : w;
      if(g.measureText(t).width > maxW && line){ g.fillText(line, x, y); y += lh; line = w; }
      else line = t;
    }
    if(line){ g.fillText(line, x, y); y += lh; }
    return y;
  };
  const chip = (txt, kind, x, y) => {
    g.font = F(600, 19);
    const w = g.measureText(txt).width + 28;
    const [bg, fg] = C[kind] || C.info;
    g.fillStyle = bg; g.beginPath(); g.roundRect(x, y - 24, w, 34, 17); g.fill();
    g.fillStyle = fg; g.fillText(txt, x + 14, y);
    return w;
  };
  const section = (title, y) => {
    g.fillStyle = C.soft; g.font = F(700, 17);
    g.fillText(title.toLocaleUpperCase('tr-TR'), P, y);
    g.fillStyle = C.line; g.fillRect(P, y + 12, W - 2*P, 2);
    return y + 48;
  };

  // Başlık
  g.fillStyle = C.ink; g.fillRect(0, 0, W, 132);
  const logo = logosuz ? null : await loadImageEl(companyLogo || RAPOR_LOGO);
  let tx = P;
  if(logo){ const h = 64, w = Math.min(160, logo.width * h / logo.height); g.drawImage(logo, P, 34, w, h); tx = P + w + 20; }
  g.fillStyle = '#fff'; g.font = F(700, 34); g.fillText(data.asama === 'RECEIVED' ? 'Cihaz Kabul Raporu' : 'Cihaz İnceleme Raporu', tx, 76);
  g.font = F(400, 19); g.fillStyle = '#AEB0BC';
  g.fillText(new Date(data.taramaZamani || Date.now()).toLocaleString('tr-TR'), tx, 106);
  g.textAlign = 'right'; g.fillStyle = '#fff'; g.font = F(700, 24); g.fillText(d.trackingCode || '', W - P, 76);
  g.font = F(400, 18); g.fillStyle = '#AEB0BC'; g.fillText(d.customer ? (d.customer.fullName || d.customer.name || '') : '', W - P, 106);
  g.textAlign = 'left';

  let y = 190;
  g.fillStyle = C.ink; g.font = F(700, 36);
  g.fillText(`${iphoneAdi(c)}${depolamaMetni(c.toplamDiskByte) ? ' · ' + depolamaMetni(c.toplamDiskByte) : ''}`, P, y);
  g.font = F(400, 21); g.fillStyle = C.soft;
  g.fillText(`iOS ${c.iosSurumu || '-'} · ${[c.modelNo, c.bolge].filter(Boolean).join(' ')}`, P, y + 34);
  y += 84;

  // Uyarılar
  const uy = data.uyarilar || [];
  if(uy.length){
    g.font = F(400, 20);
    const maxW = W - 2*P - 44, satirlar = [];
    uy.forEach(u => {
      let line = '• ';
      String(u).split(/\s+/).forEach(w => {
        const t = line.trim() === '•' ? line + w : line + ' ' + w;
        if(g.measureText(t).width > maxW && line.trim() !== '•'){ satirlar.push(line); line = '   ' + w; }
        else line = t;
      });
      satirlar.push(line);
    });
    const h = 56 + satirlar.length * 30;
    g.fillStyle = '#F9E4DF'; g.beginPath(); g.roundRect(P, y, W - 2*P, h, 14); g.fill();
    g.fillStyle = '#7E2A18'; g.font = F(700, 21); g.fillText('⚠ Dikkat', P + 22, y + 36);
    g.font = F(400, 20);
    satirlar.forEach((t, i) => g.fillText(t, P + 22, y + 70 + i * 30));
    y += h + 34;
  }

  // Cihaz bilgileri
  y = section('Cihaz Bilgileri', y);
  const info = [
    ['Seri No', c.seriNo], ['IMEI 1', c.imei1], ['IMEI 2', c.imei2],
    ['Aktivasyon', c.aktivasyon], ['Find My (iCloud)', data.findMy ? (data.findMy.acik ? 'AÇIK' : 'Kapalı') : 'Okunamadı'],
  ].filter(x => x[1]);
  info.forEach(([a, v], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = P + col * ((W - 2*P) / 2), yy = y + row * 58;
    g.font = F(400, 17); g.fillStyle = C.soft; g.fillText(a, x, yy);
    g.font = F(600, 22); g.fillStyle = (a.startsWith('Find My') && v === 'AÇIK') ? '#A3361F' : C.ink; g.fillText(String(v), x, yy + 26);
  });
  y += Math.ceil(info.length / 2) * 58 + 24;

  // Pil
  y = section('Pil', y);
  g.font = F(700, 64); g.fillStyle = pilRengi(p.saglikYuzde);
  g.fillText(p.saglikYuzde != null ? `%${p.saglikYuzde}` : '-', P, y + 40);
  const bx = P + 250, bw = W - P - bx;
  g.font = F(400, 21); g.fillStyle = C.ink;
  g.fillText([p.dongu != null ? `${p.dongu} şarj döngüsü` : null, p.mevcutKapasite ? `${p.mevcutKapasite} / ${p.tasarimKapasite} mAh` : null].filter(Boolean).join('  ·  '), bx, y + 6);
  g.fillStyle = '#EEEDE7'; g.beginPath(); g.roundRect(bx, y + 24, bw, 16, 8); g.fill();
  g.fillStyle = pilRengi(p.saglikYuzde); g.beginPath(); g.roundRect(bx, y + 24, Math.max(16, bw * Math.min(100, p.saglikYuzde || 0) / 100), 16, 8); g.fill();
  y += 96;

  // Parça kontrolleri
  y = section('Parça Kontrolleri', y);
  const pRow = (label, etiket, aciklama) => {
    g.font = F(600, 22); g.fillStyle = C.ink; g.fillText(label, P, y);
    const w = chip(etiket[0], etiket[1], P + 230, y);
    g.font = F(400, 18); g.fillStyle = C.soft;
    const ny = wrap(aciklama || '', P + 250 + w, y, W - P - (P + 250 + w), 24);
    y = Math.max(y + 50, ny + 22);
  };
  pRow('Face ID', k.faceId ? (KONTROL_ETIKET[k.faceId.durum] || KONTROL_ETIKET.BILINMIYOR) : ['Okunamadı','info'], k.faceId && k.faceId.aciklama);
  pRow('Pil', k.pil ? (KONTROL_ETIKET[k.pil.durum] || KONTROL_ETIKET.BILINMIYOR) : ['Okunamadı','info'], k.pil && k.pil.aciklama);
  pRow('Ekran', EKRAN_ETIKET[data.personel.ekran] || EKRAN_ETIKET.KONTROL_EDILMEDI, 'Parça ve Servis Geçmişi\'nden personel kontrolü');
  if(data.karsilastirma){
    const dg = data.karsilastirma.degisen || [];
    const ne = `${data.karsilastirma.oncekiTakipKodu || ''} · ${new Date(data.karsilastirma.oncekiTarih).toLocaleDateString('tr-TR')}`;
    pRow('Önceki tarama', dg.length ? [`${dg.length} parça değişmiş`, 'bad'] : ['Parçalar aynı', 'ok'], dg.length ? `${dg.map(x=>x.parca).join(', ')} — ${ne}` : ne);
  }
  if(data.personel.parcaNotu){
    g.font = F(400, 19); g.fillStyle = C.ink;
    y = wrap('Not: ' + data.personel.parcaNotu, P, y, W - 2*P, 26) + 14;
  }
  y += 10;

  // e-Devlet
  const ed = data.edevlet || {};
  if(Object.keys(ed).length){
    y = section('e-Devlet IMEI Kaydı', y);
    for(const key of ['imei1','imei2']){
      const e = ed[key]; if(!e) continue;
      g.font = F(600, 21); g.fillStyle = C.ink; g.fillText(`${key === 'imei1' ? 'IMEI 1' : 'IMEI 2'}  ${e.imei}`, P, y);
      chip((EDEVLET_ETIKET[e.durum] || EDEVLET_ETIKET.BILINMIYOR)[0], (EDEVLET_ETIKET[e.durum] || EDEVLET_ETIKET.BILINMIYOR)[1], W - P - 190, y);
      g.font = F(400, 18); g.fillStyle = C.soft;
      y = wrap([e.durumMetni, e.kaynak].filter(Boolean).join(' · '), P, y + 30, W - 2*P - 200, 24) + 20;
    }
    const shots = [];
    for(const key of ['imei1','imei2']){
      const h = edevletHam && edevletHam[key];
      if(h && h.ok && h.ekranGoruntusu){ const im = await loadImageEl(h.ekranGoruntusu); if(im) shots.push(im); }
    }
    // e-Devlet sonuç tablosunun ekran görüntüleri (masaüstü uygulaması tabloyu kırpar) — alt alta, tam genişlik
    for(const im of shots){
      const sw = Math.min(W - 2*P, im.width * 1.2), sh = im.height * sw / im.width;
      g.drawImage(im, P, y, sw, sh);
      g.strokeStyle = C.line; g.lineWidth = 2; g.strokeRect(P, y, sw, sh);
      y += sh + 16;
    }
    if(shots.length) y += 14;
  }

  // Panic kayıtları
  const pn = data.panic;
  if(pn){
    y = section('Panic Kayıtları (Full Panic)', y);
    const ks = pn.kayitlar || [];
    if(pn._okunamadi){
      chip('Okunamadı', 'warn', P, y); y += 50;
    } else if(!ks.length){
      chip('Panic kaydı yok', 'ok', P, y);
      g.font = F(400, 18); g.fillStyle = C.soft; g.fillText('Cihaz kendiliğinden yeniden başlama kaydı tutmamış', P + 200, y);
      y += 50;
    } else {
      const son30 = ks.filter(k => { const gn = panicGunOnce(k.tarih); return gn != null && gn <= 30; }).length;
      g.font = F(400, 19); g.fillStyle = C.ink;
      y = wrap(`${pn.toplam || ks.length} kayıt · son 30 gün: ${son30} · en sık: ${panicEnSik(ks)}`, P, y, W - 2*P, 26) + 14;
      for(const k of ks.slice(0, 8)){
        g.font = F(600, 18); g.fillStyle = C.soft; g.fillText(panicTarihMetni(k.tarih), P, y);
        const cw = chip(k.baslik || '-', panicSinifi(k.kategori), P + 170, y);
        g.font = F(400, 17); g.fillStyle = C.soft;
        let ny = wrap(k.olasiParca || '', P + 186 + cw, y, W - P - (P + 186 + cw), 22);
        if(k.ai && k.ai.analiz){
          g.font = F(400, 17); g.fillStyle = '#1F3FAE';
          ny = wrap('AI: ' + aiOzetSatiri(k.ai.analiz), P + 170, Math.max(ny, y + 30) + 4, W - P - (P + 170), 22);
        }
        y = Math.max(y + 46, ny + 18);
      }
      if(ks.length > 8){ g.font = F(400, 16); g.fillStyle = C.soft; g.fillText(`… ve ${ks.length - 8} kayıt daha (panelde)`, P, y); y += 30; }
    }
    y += 10;
  }

  // Parça seri numaraları
  const parcalar = Object.entries(data.parcalar || {});
  if(parcalar.length){
    y = section('Parça Seri Numaraları', y);
    g.font = F(400, 17);
    parcalar.forEach(([a, v]) => {
      g.fillStyle = C.soft; g.fillText(a, P, y);
      g.fillStyle = C.ink;
      const s = String(v);
      g.fillText(s.length > 58 ? s.slice(0, 55) + '…' : s, P + 300, y);
      y += 28;
    });
    y += 16;
  }

  // Alt bilgi
  g.fillStyle = C.line; g.fillRect(P, y, W - 2*P, 2); y += 34;
  g.font = F(400, 16); g.fillStyle = C.soft;
  y = wrap(`İnceleyen: ${data.personel.inceleyen || '-'}. Bilgiler cihazdan USB ile okunmuştur; ekran durumu personel tarafından cihazın Parça ve Servis Geçmişi ekranından girilmiştir. e-Devlet sonucu bilgilendirme amaçlıdır.`, P, y, W - 2*P, 22);
  y += 20;

  const out = document.createElement('canvas');
  out.width = W; out.height = Math.ceil(y);
  out.getContext('2d').drawImage(cv, 0, 0);
  let url;
  try{
    url = out.toDataURL('image/jpeg', 0.85);
    if(url.length > 900000) url = out.toDataURL('image/jpeg', 0.7);
  }catch(e){
    // Logo farklı kaynaktan geldiyse canvas "kirlenir" — logosuz tekrar çiz
    if(!logosuz) return drawInspectionReport(data, d, edevletHam, true);
    throw e;
  }
  return url;
}
