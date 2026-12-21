# Teknonand Cihaz Analiz

Teknik servis programından ayrı çalışan iPhone USB inceleme programı. Programın yaptıkları:

- Pil sağlığını, parça kontrollerini, IMEI'yi, Find My durumunu ve panic kayıtlarını okur.
- e-Devlet IMEI sorgusunu yapar.
- Raporu **teknik servis programına gönderir**.

## Rapor nereye düşer?

Tarama bitince program, cihazın IMEI veya seri numarasıyla **açık servis kaydı** arar.

- **Eşleşen kayıt varsa:** Rapor o kayda bağlanır. Rapor görseli, kaydın o anki aşamasının görsellerine eklenir:
  - Alındı → Cihaz Kabul
  - Test / Teslime Hazır → Teslime Hazır
  - Diğer aşamalar → İnceleniyor
- **Eşleşen kayıt yoksa:** Rapor "bekleyen" olarak gönderilir. Servis programında **Cihaz Kabul** ekranındaki *Analiz programından gelen raporlar* listesinde görünür. **Forma ekle** deyince model, IMEI ve rapor görseli forma eklenir. Kayıt oluşturulunca rapor o kayda bağlanır.

## Başlatma

`baslat.bat` dosyasını çalıştırın. Masaüstünde **Teknonand Cihaz Analiz** kısayolu da var.

Giriş için servis programındaki personel kullanıcı adı ve şifresi kullanılır.

## Gerekenler

Bu klasör repodaki diğer klasörleri kullanır:

- `../cihaz-tarayici/`: Python tarayıcı ve `.venv`
- `../masaustu/`: tarama köprüsü (`ajan.js`, `preload.js`, `edevlet.js`) ve Electron
- `../cihaz-analiz-ortak.js`: panelle ortak rapor ekranı ve rapor görseli

Program başka bir bilgisayara kurulacaksa reponun tamamı kopyalanmalı. Ayrıca `cihaz-tarayici` kurulumu yapılmalı (`cihaz-tarayici/requirements.txt` ile Python sanal ortamı).
