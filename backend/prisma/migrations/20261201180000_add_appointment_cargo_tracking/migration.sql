-- Web sitesinden gelen kargo taleplerine talep numarası ve müşterinin girdiği takip numarası
ALTER TABLE "appointments" ADD COLUMN "cargoCode" TEXT;
ALTER TABLE "appointments" ADD COLUMN "cargoToken" TEXT;
ALTER TABLE "appointments" ADD COLUMN "cargoTrackingNumber" TEXT;
ALTER TABLE "appointments" ADD COLUMN "cargoTrackingAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "appointments_cargoCode_key" ON "appointments"("cargoCode");
CREATE UNIQUE INDEX "appointments_cargoToken_key" ON "appointments"("cargoToken");
