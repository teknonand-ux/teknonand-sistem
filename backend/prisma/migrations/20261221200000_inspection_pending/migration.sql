-- Ayrı Cihaz Analiz programından gelen raporlar: henüz servis kaydına bağlanmamış olabilir
-- (deviceId boş = Cihaz Kabul'de bekliyor). Bekleyen raporun görseli kayda bağlanana kadar burada durur.
ALTER TABLE "device_inspections" ALTER COLUMN "deviceId" DROP NOT NULL;
ALTER TABLE "device_inspections" ADD COLUMN "reportImage" TEXT;
