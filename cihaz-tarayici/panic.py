"""iPhone panic-full kayıtlarını okur ve kural tabanlı yorumlar.

Kayıtlar com.apple.crashreportcopymobile servisinden YALNIZCA OKUNUR — cihazdan
hiçbir dosya silinmez (pymobiledevice3'ün pull(erase=True)/clear() çağrıları
kullanılmaz). Tam dosyalar raporlar/panic/<seriNo>/ altına kaydedilir; masaüstü
uygulaması "AI ile incele" dendiğinde dosyanın tamamını buradan okuyup backend'e
gönderir.

Kurallar servis tecrübesine dayalı ipuçlarıdır, kesin teşhis değildir: aynı
hata farklı modellerde farklı parçayı gösterebilir. Bu yüzden her yorumda
"guven" alanı vardır ve panelde AI incelemesi önerilir.
"""
import json
import re
from datetime import datetime
from pathlib import Path

PANIC_DIR = Path(__file__).parent / "raporlar" / "panic"
EN_FAZLA_DOSYA = 40  # en yeni N panic-full kaydı (tarama süresi uzamasın)

# thermalmonitord "Missing sensor(s): ..." — sensör kodu -> muhtemel parça
EKSIK_SENSOR = {
    "mic1": "Alt mikrofon — şarj soketi bandı (Lightning/USB-C flex)",
    "mic2": "Üst mikrofon — güç tuşu / üst flex bandı (modele göre ön kamera bandı)",
    "mic3": "Arka mikrofon — kamera/flaş bandı (modele göre)",
    "prs0": "Barometre (basınç) sensörü — çoğu modelde şarj soketi bandı",
    "tg0b": "Pil sıcaklık sensörü — pil / pil konnektörü (orijinal olmayan pil sık sebep)",
    "tg0v": "Pil sıcaklık sensörü — pil / pil konnektörü",
    "tg0c": "Pil sıcaklık sensörü — pil / pil konnektörü",
    "tp0z": "Ekran/ön modül sıcaklık sensörü — ekran bandı",
    "tp0b": "Kart üstü sıcaklık sensörü — anakart",
    "tp1b": "Kart üstü sıcaklık sensörü — anakart",
    "tpvc": "Kart üstü sıcaklık sensörü — anakart",
    "ts0b": "Sıcaklık sensörü — anakart",
}

# (regex, kategori, başlık, açıklama, muhtemel parça, güven)
KURALLAR = [
    (r"missing sensor", "sensor", "Eksik sensör (thermalmonitord)",
     "Telefon açılışta bazı sıcaklık/ses sensörlerini bulamadığı için ~3 dakikada bir yeniden başlıyor.",
     "Eksik sensörün bağlı olduğu bant (aşağıda)", "yuksek"),
    (r"no successful checkins from (com\.apple\.)?thermalmonitord", "sensor", "Sensör izleme zaman aşımı",
     "thermalmonitord sensörlerden yanıt alamadı; genellikle bir bant/sensör bağlantısı kopuk.",
     "Sensör bantları (şarj soketi, güç tuşu, pil)", "orta"),
    (r"AppleSEPManager.*panic|SEP panic|sep.*panic", "sep", "Secure Enclave (SEP) hatası",
     "Güvenli işlemci hata verdi. Face ID/Touch ID modülü ya da anakart (SEP) kaynaklı olabilir.",
     "Face ID / Touch ID modülü veya anakart", "orta"),
    (r"SMC PANIC|smc.*assertion|AppleSMC", "smc", "SMC (güç yönetimi) hatası",
     "Sistem yönetim denetleyicisi hata verdi; güç/şarj hattı veya anakart.",
     "Anakart (güç yönetimi), şarj hattı", "orta"),
    (r"ANS2|ANS3|AppleANS|nvme|NAND|apfs.*(error|corrupt)", "nand", "Depolama (NAND) hatası",
     "Depolama birimine erişimde hata. Disk dolu/bozuk yazılım veya NAND arızası.",
     "NAND (depolama) / anakart", "orta"),
    (r"baseband|BBPCI|AppleBasebandPCI|bbpcie", "baseband", "Baseband (modem) hatası",
     "Hücresel modem yanıt vermiyor. Baseband çipi/anakart veya anten hattı.",
     "Baseband (modem) — anakart", "orta"),
    (r"i2c\d*.*(timeout|_checkBusStatus|error|nak)|AppleS\w*I2C", "i2c", "I2C hattı hatası",
     "Anakarttaki bir I2C hattında bir çip/sensör yanıt vermiyor. Hat numarası modele göre farklı parçayı gösterir (kamera, ekran, şarj IC, sensörler).",
     "I2C hattındaki bileşen (modele göre)", "dusuk"),
    (r"AOP PANIC|AppleSPU|aop.*panic", "aop", "AOP (sensör işlemcisi) hatası",
     "Sürekli açık işlemci (ivmeölçer, jiroskop, ortam ışığı, yakınlık) hata verdi.",
     "Sensör bandı veya anakart", "dusuk"),
    (r"AppleH\d+CamIn|\bISP\b|camera", "kamera", "Kamera hatası",
     "Kamera işlemcisi/modülü hata verdi.", "Kamera modülü / bandı", "orta"),
    (r"Pearl|FaceID|AppleH\d+PearlCam", "faceid", "Face ID hatası",
     "Face ID modülü hata verdi.", "Face ID (TrueDepth) modülü", "orta"),
    (r"multitouch|AppleMultitouch|touch", "dokunmatik", "Dokunmatik hatası",
     "Dokunmatik denetleyici yanıt vermiyor.", "Ekran / dokunmatik bandı", "orta"),
    (r"\bDCP\b|AppleCLCD|display|IOMobileFramebuffer", "ekran", "Ekran denetleyici hatası",
     "Ekran denetleyicisi hata verdi.", "Ekran / ekran bandı", "dusuk"),
    (r"AppleBCMWLAN|wlan|wifi|bluetooth|AppleConvergedIPC", "wifi", "Wi-Fi / Bluetooth hatası",
     "Kablosuz çip yanıt vermiyor.", "Wi-Fi/Bluetooth çipi (anakart)", "orta"),
    (r"charger|tristar|hydra|AppleARMPMU|PMU|AppleSN2\d+|power", "sarj", "Şarj / güç hatası",
     "Şarj denetleyicisi veya PMU hata verdi.", "Şarj IC / şarj soketi / PMU", "dusuk"),
    (r"AGX|GPU", "gpu", "GPU hatası", "Grafik işlemcisi hata verdi.", "Anakart (SoC)", "dusuk"),
    (r"WDT|watchdog", "watchdog", "Watchdog zaman aşımı",
     "Bir sistem süreci zamanında yanıt vermedi (aşağıdaki süreç adına bakın).", "Sürece göre değişir", "dusuk"),
    (r"Kernel data abort|Kernel instruction fetch abort|Kernel Trap|bad magic|zone", "kernel", "Çekirdek (kernel) hatası",
     "Bellek erişim hatası. Tek seferlikse yazılım; sık tekrarlıyorsa anakart (RAM/SoC) arızası.",
     "Yazılım veya anakart", "dusuk"),
]

# watchdog'da yanıt vermeyen sürece göre ek ipucu
SUREC_IPUCU = {
    "thermalmonitord": "sensörler",
    "wifid": "Wi-Fi çipi",
    "bluetoothd": "Bluetooth çipi",
    "mediaserverd": "ses/kamera",
    "backboardd": "ekran/dokunmatik",
    "springboard": "yazılım (arayüz)",
    "locationd": "GPS/sensörler",
    "biometrickitd": "Face ID / Touch ID",
}


def _json_parcalari(metin):
    """.ips: 1. satır başlık JSON'u, kalan gövde JSON'u (eski formatta düz metin)."""
    satir1, _, govde = metin.partition("\n")
    try:
        baslik = json.loads(satir1)
    except ValueError:
        baslik = {}
    try:
        govde_json = json.loads(govde) if govde.strip().startswith("{") else {}
    except ValueError:
        govde_json = {}
    return baslik, govde_json


def panic_metni(metin):
    _, g = _json_parcalari(metin)
    return g.get("panicString") or g.get("panic_string") or g.get("description") or metin


def yorumla(metin):
    baslik, govde = _json_parcalari(metin)
    ps = panic_metni(metin)
    ilk = next((s.strip() for s in ps.splitlines() if s.strip()), "")
    ilk = re.sub(r"^panic\(cpu \d+ caller 0x[0-9a-f]+\):\s*", "", ilk, flags=re.I)
    eksik = []
    m = re.search(r"Missing sensor\(s\):\s*([^\n\\]+)", ps, re.I)
    if m:
        for s in re.split(r"[\s,]+", m.group(1).strip()):
            if s:
                eksik.append({"sensor": s, "parca": EKSIK_SENSOR.get(s.lower(), "Bilinmeyen sensör kodu — AI incelemesi önerilir")})
    surec = None
    m = re.search(r"no successful checkins from ([\w.]+)", ps, re.I)
    if m:
        surec = m.group(1).replace("com.apple.", "")

    # ilk satır (asıl panic sebebi) önce, sonra tüm metin
    eslesen = None
    # Sonraki kısım (backtrace, yüklü sürücü listesi) "camera/power/touch" gibi
    # kelimeler içerdiği için yanlış eşleşme üretir — yalnızca baş kısma bakılır.
    bas_kisim = re.split(r"Debugger message:|Kernel Extensions in backtrace|loaded kexts|Panicked task|Backtrace", ps, flags=re.I)[0][:3000]
    for kaynak in (ilk, bas_kisim):
        for rx, kat, bas, acik, parca, guven in KURALLAR:
            if re.search(rx, kaynak, re.I):
                eslesen = (kat, bas, acik, parca, guven)
                break
        if eslesen:
            break
    if eksik:
        eslesen = next((k[1:] for k in KURALLAR if k[1] == "sensor"), eslesen)
    kat, bas, acik, parca, guven = eslesen or ("bilinmiyor", "Tanınmayan panic", "Kural tabanlı yorum bulunamadı — AI ile inceleyin.", "-", "dusuk")
    if eksik:
        parca = "; ".join(f"{e['sensor']}: {e['parca']}" for e in eksik)
    elif kat == "i2c":
        m = re.search(r"(i2c\d+).*?Initiated by:\s*([\w.]+)", bas_kisim, re.I | re.S)
        if m:
            acik += f" Hat: {m.group(1)}, hatayı tetikleyen: {m.group(2)}."
    elif surec and kat == "watchdog":
        ipucu = SUREC_IPUCU.get(surec.lower())
        acik = f"{surec} süreci zamanında yanıt vermedi." + (f" Genellikle {ipucu} ile ilgilidir." if ipucu else "")

    tarih = govde.get("date") or baslik.get("timestamp")
    return {
        "tarih": tarih,
        "iosSurumu": baslik.get("os_version") or govde.get("build"),
        "ozet": ilk[:300],
        "kategori": kat,
        "baslik": bas,
        "aciklama": acik,
        "olasiParca": parca,
        "guven": guven,
        "eksikSensorler": eksik,
        "surec": surec,
    }


def _dosya_tarihi(ad):
    m = re.search(r"(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})", ad)
    if not m:
        return None
    return f"{m.group(1)}T{m.group(2)}:{m.group(3)}:{m.group(4)}"


async def panicleri_oku(lockdown, seri_no):
    """Cihazdaki panic-full kayıtlarını okur (silmez), yorumlar, tam metni diske yazar."""
    from pymobiledevice3.services.crash_reports import CrashReportsManager

    hedef = PANIC_DIR / re.sub(r"[^A-Za-z0-9_-]", "_", seri_no or "cihaz")
    hedef.mkdir(parents=True, exist_ok=True)
    sonuc = []
    async with CrashReportsManager(lockdown) as cr:
        try:
            await cr.flush()  # bekleyen kayıtları klasöre taşır (silme değil)
        except Exception:  # noqa: BLE001
            pass
        dosyalar = [f for f in await cr.ls("/", depth=-1) if "panic-full" in f.rsplit("/", 1)[-1].lower()]
        dosyalar.sort(key=lambda f: _dosya_tarihi(f) or "", reverse=True)
        toplam = len(dosyalar)
        for yol in dosyalar[:EN_FAZLA_DOSYA]:
            ad = yol.rsplit("/", 1)[-1]
            try:
                icerik = (await cr.afc.get_file_contents(yol)).decode("utf-8", errors="replace")
            except Exception as e:  # noqa: BLE001
                sonuc.append({"dosya": ad, "tarih": _dosya_tarihi(ad), "baslik": "Okunamadı", "aciklama": str(e), "kategori": "hata"})
                continue
            (hedef / ad).write_text(icerik, encoding="utf-8")
            y = yorumla(icerik)
            y["tarih"] = y["tarih"] or _dosya_tarihi(ad)
            y["dosya"] = ad
            y["boyut"] = len(icerik)
            sonuc.append(y)
    return {"toplam": toplam, "okunan": len(sonuc), "kayitlar": sonuc, "klasor": str(hedef)}


def dosya_oku(seri_no, dosya):
    """Masaüstü uygulamasının AI incelemesi için tam metni okur (yol dışına çıkılamaz)."""
    if not re.fullmatch(r"[\w.\-]+", dosya or "") or not re.fullmatch(r"[\w\-]+", seri_no or ""):
        raise ValueError("Geçersiz dosya adı")
    yol = PANIC_DIR / seri_no / dosya
    return yol.read_text(encoding="utf-8")


if __name__ == "__main__":
    # Elle deneme: python panic.py <dosya.ips>
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(yorumla(Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")), ensure_ascii=False, indent=2))
