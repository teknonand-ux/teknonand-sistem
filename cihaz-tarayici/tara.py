"""Teknonand cihaz tarayıcı — USB ile bağlı iPhone'dan inceleme bilgilerini okur.

Kullanım:
    python tara.py            -> özet JSON (stdout) + raporlar/<seri>-<zaman>.json
    python tara.py --ham      -> ayrıca okunabilen tüm ham veriyi raporlar/ altına döker
                                 (yeni iOS sürümlerinde hangi alanların geldiğini görmek için)

Gereken: Windows'ta iTunes / Apple Devices (Apple Mobile Device Service), cihazda
"Bu Bilgisayara Güven" onayı.
"""
import asyncio
import json
import sys
from datetime import datetime
from pathlib import Path

from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.diagnostics import DiagnosticsService

import panic as panic_mod

RAPOR_DIR = Path(__file__).parent / "raporlar"

# iOS < 17.4'te MobileGestalt üzerinden okunabilen parça seri numaraları.
PARCA_ANAHTARLARI = {
    "BatterySerialNumber": "Pil",
    "FrontFacingCameraModuleSerialNumber": "Ön kamera",
    "FrontFacingIRCameraModuleSerialNumber": "Face ID IR kamera",
    "FrontFacingIRStructuredLightProjectorModuleSerialNumber": "Face ID projektör",
    "RearFacingCameraModuleSerialNumber": "Arka kamera",
    "RearFacingTelephotoCameraModuleSerialNumber": "Arka tele kamera",
    "RearFacingSuperWideCameraModuleSerialNumber": "Arka geniş açı kamera",
    "CoverglassSerialNumber": "Ekran camı",
    "DisplaySerialNumber": "Ekran",
    "MesaSerialNumber": "Touch ID",
    "BasebandSerialNumber": "Baseband",
    "LynxSerialNumber": "Lynx",
    "JasperSerialNumber": "Jasper (LiDAR)",
    "AmbientLightSensorSerialNumber": "Ortam ışık sensörü",
    "ArcModuleSerialNumber": "Arc modülü",
}


def jsonable(o):
    if isinstance(o, bytes):
        return o.hex()
    if isinstance(o, datetime):
        return o.isoformat()
    if isinstance(o, dict):
        return {str(k): jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [jsonable(v) for v in o]
    return o


async def guvenli(coro, varsayilan=None):
    try:
        return await coro
    except Exception as e:  # noqa: BLE001 — her alan bağımsız, biri patlarsa diğerleri okunsun
        return varsayilan if varsayilan is not None else {"_hata": f"{type(e).__name__}: {e}"}


async def ioreg(diag, *siniflar):
    """Verilen IORegistry sınıflarından ilk bulunanın özelliklerini döndürür (sınıf adı çipe göre değişir)."""
    for s in siniflar:
        try:
            r = await asyncio.wait_for(diag.ioregistry(ioclass=s), 15)
            if r:
                return r
        except Exception:  # noqa: BLE001
            continue
    return {}


def okunur(v):
    return v if isinstance(v, str) and v.strip() and set(v) != {"X"} else None


async def parca_oku(diag):
    """iOS 17.4+ için parça seri numaraları ve cihazın kendi doğrulama sonuçları (IORegistry).

    Gerçek cihazda doğrulandı (iPhone 13, iOS 27.2.1 — Ayarlar'da "Ekran: bilinmeyen parça",
    "Face ID: sorun"): pil doğrulaması Pass, Face ID FDRValidated=false + projektör seri no
    "XXXXXXXX". Ekran için cihaz doğrulama sonucu dışarı vermiyor; sadece Panel_ID okunuyor.
    """
    parcalar, kontroller = {}, {}

    cam = await ioreg(diag, *[f"AppleH{n}CamIn" for n in (13, 16, 15, 14, 12, 11, 10, 9, 17, 18)])
    for anahtar, ad in [
        ("BackCameraModuleSerialNumString", "Arka ana kamera"),
        ("BackSuperWideCameraModuleSerialNumString", "Arka geniş açı kamera"),
        ("BackTeleCameraModuleSerialNumString", "Arka tele kamera"),
        ("FrontCameraModuleSerialNumString", "Ön kamera"),
        ("FrontIRCameraModuleSerialNumString", "Face ID IR kamera"),
        ("FrontIRStructuredLightProjectorSerialNumString", "Face ID projektör"),
    ]:
        if anahtar in cam:
            parcalar[ad] = okunur(cam[anahtar]) or "OKUNAMADI"

    pearl = await ioreg(diag, "ApplePearlSEPDriver")
    if pearl:
        projektor_yok = parcalar.get("Face ID projektör") == "OKUNAMADI"
        sorunlu = pearl.get("FDRValidated") is False or projektor_yok
        kontroller["faceId"] = {
            "ad": "Face ID",
            "durum": "SORUNLU" if sorunlu else "GECTI",
            "aciklama": "Face ID modülü fabrika kaydıyla eşleşmiyor (değişmiş / arızalı olabilir)" if sorunlu else "Doğrulandı",
            "ham": {"FDRValidated": pearl.get("FDRValidated"), "FCClValidationStatus": cam.get("FCClValidationStatus"),
                    "SavageDATFileStatus": cam.get("SavageDATFileStatus")},
        }

    pil_auth = await ioreg(diag, "AppleAuthCPRelay")
    if pil_auth:
        gecti = pil_auth.get("AuthPassed") and pil_auth.get("FdrValidationStatus") == "Pass"
        kontroller["pil"] = {
            "ad": "Pil",
            "durum": "GECTI" if gecti else "SORUNLU",
            "aciklama": "Orijinal, cihazla eşleşmiş" if gecti else "Pil doğrulanamadı (orijinal değil / eşleşmemiş olabilir)",
            "ham": {k: pil_auth.get(k) for k in ("AuthPassed", "FdrValidationStatus", "isTrusted", "authErrorDescription")},
        }

    ekran = await ioreg(diag, "AppleCLCD2", "AppleCLCD")
    if ekran.get("Panel_ID"):
        parcalar["Ekran (panel kimliği)"] = ekran["Panel_ID"]
        kontroller["ekran"] = {
            "ad": "Ekran",
            "durum": "BILINMIYOR",
            "aciklama": "Cihaz bu sonucu dışarı vermiyor — Ayarlar > Genel > Hakkında > Parça ve Servis Geçmişi'nden bakılmalı",
        }

    for siniflar, anahtar, ad in [
        (("AppleHapticsSupportLEAP",), "ModuleSerial", "Titreşim motoru (Taptic)"),
        (("AppleProxHIDEventDriver",), "SerialNumber", "Yakınlık sensörü"),
        (("AppleKrakenBuiltIn",), "IOAccessoryInterfaceModuleSerialNumber", "Şarj soketi modülü"),
        (("AppleANS3CGv2Controller", "AppleANS2CGv2Controller", "AppleANS3Controller"), "Serial Number", "Depolama (NAND)"),
        (("AppleSmartBattery",), "Serial", "Pil"),
    ]:
        val = okunur((await ioreg(diag, *siniflar)).get(anahtar))
        if val:
            parcalar[ad] = val

    nvram = await ioreg(diag, "IODTNVRAM")
    fm_raw = nvram.get("fm-spstatus")
    fm = None
    if fm_raw is not None:
        txt = bytes.fromhex(fm_raw).decode(errors="ignore") if isinstance(fm_raw, str) else (
            fm_raw.decode(errors="ignore") if isinstance(fm_raw, bytes) else str(fm_raw))
        fm = txt.strip("\x00").upper().startswith("YES")
    return parcalar, kontroller, fm


def _gun_once(tarih):
    if not tarih:
        return None
    try:
        t = datetime.fromisoformat(str(tarih)[:19].replace(" ", "T"))
    except ValueError:
        return None
    return (datetime.now() - t).days


def _en_sik(kayitlar):
    say = {}
    for k in kayitlar:
        say[k.get("baslik")] = say.get(k.get("baslik"), 0) + 1
    return max(say, key=say.get)


async def tara(ham: bool):
    lockdown = await create_using_usbmux()
    v = lockdown.all_values
    zaman = datetime.now()

    disk = await guvenli(lockdown.get_value(domain="com.apple.disk_usage"), {})
    fmip = await guvenli(lockdown.get_value(domain="com.apple.fmip"), {})

    rapor = {
        "taramaZamani": zaman.isoformat(timespec="seconds"),
        "cihaz": {
            "ad": v.get("DeviceName"),
            "urunTipi": v.get("ProductType"),         # ör. iPhone14,5
            "modelNo": v.get("ModelNumber"),          # ör. MLPF3
            "bolge": v.get("RegionInfo"),             # ör. TU/A
            "renk": v.get("DeviceColor"),
            "kasaRengi": v.get("DeviceEnclosureColor"),
            "seriNo": v.get("SerialNumber"),
            "imei1": v.get("InternationalMobileEquipmentIdentity"),
            "imei2": v.get("InternationalMobileEquipmentIdentity2"),
            "meid": v.get("MobileEquipmentIdentifier"),
            "iosSurumu": v.get("ProductVersion"),
            "derleme": v.get("BuildVersion"),
            "aktivasyon": v.get("ActivationState"),
            "wifiMac": v.get("WiFiAddress"),
            "bluetoothMac": v.get("BluetoothAddress"),
            "toplamDiskByte": disk.get("TotalDiskCapacity") if isinstance(disk, dict) else None,
            "bosDiskByte": disk.get("AmountDataAvailable") if isinstance(disk, dict) else None,
        },
        "findMy": fmip if fmip else None,
        "pil": None,
        "parcalar": None,
        "kontroller": None,
        "uyarilar": [],
    }

    async with DiagnosticsService(lockdown) as diag:
        bat_raw = await guvenli(diag.get_battery(), {})
        if bat_raw and "_hata" not in bat_raw:
            bd = bat_raw.get("BatteryData") or {}
            tasarim = bat_raw.get("DesignCapacity") or bd.get("DesignCapacity")
            # NominalChargeCapacity / AppleRawMaxCapacity, iOS'un "Maksimum Kapasite" hesabına en yakın değerler
            mevcut = (bat_raw.get("NominalChargeCapacity") or bd.get("NominalChargeCapacity")
                      or bat_raw.get("AppleRawMaxCapacity") or bd.get("FullChargeCapacity"))
            saglik = round(mevcut / tasarim * 100, 1) if tasarim and mevcut else None
            rapor["pil"] = {
                "saglikYuzde": saglik,
                "dongu": bat_raw.get("CycleCount") or bd.get("CycleCount"),
                "tasarimKapasite": tasarim,
                "mevcutKapasite": mevcut,
                "sarjYuzde": bat_raw.get("CurrentCapacity"),
                "sicaklikC": (bat_raw["Temperature"] / 100) if bat_raw.get("Temperature") else None,
                "pilSeri": bat_raw.get("Serial") or bd.get("Serial"),
            }
            if saglik is not None and saglik < 80:
                rapor["uyarilar"].append(f"Pil sağlığı düşük: %{saglik}")
        else:
            rapor["pil"] = bat_raw or None

        rapor["parcalar"], rapor["kontroller"], fm = await parca_oku(diag)
        if fm is not None:
            rapor["findMy"] = {"acik": fm, "kaynak": "NVRAM fm-spstatus"}
        for k in rapor["kontroller"].values():
            if k["durum"] == "SORUNLU":
                rapor["uyarilar"].append(f"{k['ad']}: {k['aciklama']}")

        # iOS < 17.4: MobileGestalt ek seri numaraları da verir
        gestalt = await guvenli(diag.mobilegestalt(list(PARCA_ANAHTARLARI)), None)
        if isinstance(gestalt, dict) and "_hata" not in gestalt:
            for k, val in gestalt.items():
                if val:
                    rapor["parcalar"].setdefault(PARCA_ANAHTARLARI[k], val)

        if ham:
            ham_veri = {
                "lockdown": v,
                "disk": disk,
                "fmip": fmip,
                "battery": bat_raw,
                "gestaltParca": gestalt,
                "diagnosticsAll": await guvenli(diag.info("All")),
                "ioregPowerSource": await guvenli(diag.ioregistry(ioclass="IOPMPowerSource")),
            }

    # panic-full kayıtları (yalnızca okunur, cihazdan silinmez)
    pr = await guvenli(panic_mod.panicleri_oku(lockdown, rapor["cihaz"]["seriNo"]), None)
    if isinstance(pr, dict) and "_hata" not in pr:
        rapor["panic"] = pr
        son30 = [k for k in pr["kayitlar"] if _gun_once(k.get("tarih")) is not None and _gun_once(k.get("tarih")) <= 30]
        if son30:
            rapor["uyarilar"].append(f"Son 30 günde {len(son30)} panic (yeniden başlama) kaydı — en sık: {_en_sik(son30)}")
    else:
        rapor["panic"] = {"_okunamadi": (pr or {}).get("_hata", "bilinmiyor"), "kayitlar": []}

    if rapor["findMy"] and (rapor["findMy"].get("acik") or rapor["findMy"].get("IsAssociated")):
        rapor["uyarilar"].append("Find My (iCloud) AÇIK")
    if rapor["cihaz"]["aktivasyon"] and rapor["cihaz"]["aktivasyon"] != "Activated":
        rapor["uyarilar"].append(f"Aktivasyon durumu: {rapor['cihaz']['aktivasyon']}")

    RAPOR_DIR.mkdir(exist_ok=True)
    ad = f"{rapor['cihaz']['seriNo'] or 'cihaz'}-{zaman:%Y%m%d-%H%M%S}"
    (RAPOR_DIR / f"{ad}.json").write_text(json.dumps(jsonable(rapor), ensure_ascii=False, indent=2), encoding="utf-8")
    if ham:
        (RAPOR_DIR / f"{ad}-HAM.json").write_text(json.dumps(jsonable(ham_veri), ensure_ascii=False, indent=2), encoding="utf-8")

    print(json.dumps(jsonable(rapor), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if "--panic-oku" in sys.argv:
        # masaüstü uygulaması: AI incelemesi için panic dosyasının tam metni
        i = sys.argv.index("--panic-oku")
        try:
            sys.stdout.write(panic_mod.dosya_oku(sys.argv[i + 1], sys.argv[i + 2]))
        except Exception as e:  # noqa: BLE001
            print(json.dumps({"_hata": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
            sys.exit(1)
        sys.exit(0)
    try:
        asyncio.run(tara("--ham" in sys.argv))
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"_hata": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        sys.exit(1)
