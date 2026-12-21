// iPhone panic-full dosyasını Claude ile yorumlatır (panelde "AI ile incele").
// Gerekli ortam değişkeni: ANTHROPIC_API_KEY (Railway). Tanımlı değilse uç 503 döner,
// panel kural tabanlı yorumla çalışmaya devam eder.
const AnthropicMod = require('@anthropic-ai/sdk');

const Anthropic = AnthropicMod.default || AnthropicMod;
const MODEL = 'claude-opus-5-5';

let client = null;
function getClient() {
  const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim(); // yapıştırırken kalan boşluk/satır sonu
  if (!apiKey) return null;
  if (!client) client = new Anthropic({ apiKey });
  return client;
}

const SYSTEM = `Sen iPhone anakart seviyesinde onarım yapan deneyimli bir teknik servis uzmanısın.
Sana bir iPhone'dan alınmış "panic-full" (.ips) kaydı verilecek. Görevin, servis personeline
hatanın ne olduğunu ve hangi parçaya bakmaları gerektiğini Türkçe, sade ve kısa anlatmak.

Kurallar:
- Yalnızca kayıttaki kanıta dayan. Kanıt zayıfsa bunu açıkça söyle; uydurma parça adı verme.
- "Missing sensor(s)", "no successful checkins from <süreç>", i2c hat numarası ve "Initiated by",
  SEP/SMC/AOP/ANS/baseband ifadeleri, panic'in ilk satırı ve panicked task en önemli ipuçlarıdır.
  Backtrace'teki yüklü sürücü listesindeki adlar tek başına kanıt değildir.
- Sensör kodlarının ve i2c hatlarının hangi bandı/parçayı gösterdiği modele göre değişir;
  verilen model bilgisini dikkate al, emin değilsen alternatifleri olasılık sırasıyla yaz.
- Kural tabanlı ön yorum da verilecek; ona katılmıyorsan nedenini belirt.

Yanıt biçimi (başlıklar aynen, her bölüm kısa):
**Özet:** 1-2 cümle, teknik olmayan dille.
**Hata türü:** ...
**Muhtemel arızalı parça(lar):** olasılık sırasıyla madde madde.
**Kanıt:** kayıttan kısa alıntılar (en fazla 3 satır).
**Önerilen kontroller:** servisin yapacağı sıralı adımlar (en fazla 5).
**Güven:** düşük / orta / yüksek — tek cümle gerekçe.`;

async function panicAnalizEt({ metin, model, iosSurumu, kuralYorumu }) {
  const c = getClient();
  if (!c) {
    const e = new Error('AI analizi için sunucuda ANTHROPIC_API_KEY tanımlı değil');
    e.status = 503;
    throw e;
  }
  const kullanici = [
    `Cihaz modeli: ${model || 'bilinmiyor'}`,
    `iOS: ${iosSurumu || 'bilinmiyor'}`,
    kuralYorumu ? `Kural tabanlı ön yorum: ${kuralYorumu}` : null,
    '',
    'panic-full kaydı (tamamı):',
    '<panic>',
    metin,
    '</panic>',
  ].filter((x) => x !== null).join('\n');

  let yanit;
  try {
    yanit = await c.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'high' },
      // Güvenlik sınıflandırıcısı reddederse istek sunucu tarafında uygun modelle tekrarlanır
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      messages: [{ role: 'user', content: kullanici }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw Object.assign(new Error('ANTHROPIC_API_KEY geçersiz'), { status: 502 });
    if (err instanceof Anthropic.RateLimitError) throw Object.assign(new Error('AI servisi şu an yoğun, biraz sonra tekrar deneyin'), { status: 429 });
    if (err instanceof Anthropic.BadRequestError) throw Object.assign(new Error(`AI isteği reddedildi: ${err.message}`), { status: 400 });
    if (err instanceof Anthropic.APIError) throw Object.assign(new Error(`AI servisi hatası (${err.status || 'bağlantı'})`), { status: 502 });
    console.error('[panicAnaliz]', err);
    throw Object.assign(new Error('AI servisine bağlanılamadı (API anahtarını kontrol edin)'), { status: 502 });
  }

  if (yanit.stop_reason === 'refusal') {
    throw Object.assign(new Error('AI bu kaydı yorumlamayı reddetti'), { status: 422 });
  }
  const analiz = yanit.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (!analiz) throw Object.assign(new Error('AI boş yanıt döndü'), { status: 502 });
  return {
    analiz,
    model: yanit.model,
    kesik: yanit.stop_reason === 'max_tokens',
    kullanim: { girdi: yanit.usage.input_tokens, cikti: yanit.usage.output_tokens },
  };
}

module.exports = { panicAnalizEt };
