# Teknonand Servis — masaüstü uygulaması

Yönetici panelini açar ve panele iPhone USB inceleme özelliğini ekler. Durum
**İnceleniyor** seçildiğinde **📱 Cihazı Tara (USB)** butonu çıkar:

- pil sağlığı / döngü, IMEI 1-2, seri no, iOS, depolama, Find My
- parça doğrulamaları (Face ID, pil) ve parça seri numaraları
- önceki taramayla karşılaştırma (aynı seri no / IMEI daha önce geldiyse)
- e-Devlet IMEI sorgusu (ayrı pencerede, sonuç + ekran görüntüsü)
- ekran durumu personel tarafından seçilir (iOS bu bilgiyi kabloyla vermiyor)

Rapor `device_inspections` tablosuna kaydedilir, görseli İnceleniyor
görsellerine eklenir.

## Servis bilgisayarına kurulum (Windows)

1. **Apple Devices** (Microsoft Store) veya **iTunes** kurun — iPhone sürücüsü bunlarla gelir.
2. **Python 3.11+** ve **Node.js 20+** kurun.
3. Tarayıcı:
   ```
   cd cihaz-tarayici
   python -m venv .venv
   .venv\Scripts\python -m pip install -r requirements.txt
   ```
4. Uygulama: `masaustu\baslat.bat` (ilk açılışta bağımlılıkları kurar).

Telefon ilk takıldığında ekranında **Bu Bilgisayara Güven** onayı verilmelidir.

## Geliştirme

- `npm run yerel` — paneli bu repodaki `yonetici-paneli.html`'den açar.
- `npx electron test-edevlet.js <IMEI>` — e-Devlet sorgusunu tek başına dener.
- `..\cihaz-tarayici\.venv\Scripts\python ..\cihaz-tarayici\tara.py --ham` — okunabilen tüm ham veriyi `cihaz-tarayici/raporlar/` altına döker (yeni iOS / model incelerken).
