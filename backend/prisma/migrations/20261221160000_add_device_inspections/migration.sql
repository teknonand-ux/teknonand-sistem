-- iPhone USB inceleme raporları (masaüstü uygulaması / cihaz-tarayici)
CREATE TABLE "device_inspections" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "stage" "DeviceStatus" NOT NULL,
    "serialNumber" TEXT,
    "imei1" TEXT,
    "imei2" TEXT,
    "data" JSONB NOT NULL,
    "createdByEmployeeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "device_inspections_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "device_inspections_deviceId_idx" ON "device_inspections"("deviceId");
CREATE INDEX "device_inspections_serialNumber_idx" ON "device_inspections"("serialNumber");
CREATE INDEX "device_inspections_imei1_idx" ON "device_inspections"("imei1");
ALTER TABLE "device_inspections" ADD CONSTRAINT "device_inspections_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "device_inspections" ADD CONSTRAINT "device_inspections_createdByEmployeeId_fkey" FOREIGN KEY ("createdByEmployeeId") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
