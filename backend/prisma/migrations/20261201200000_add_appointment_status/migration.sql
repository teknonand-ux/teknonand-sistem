-- Randevu ve kargo taleplerini panelden "tamamlandı" veya "iptal edildi" işaretlemek için
CREATE TYPE "AppointmentStatus" AS ENUM ('COMPLETED', 'CANCELLED');
ALTER TABLE "appointments" ADD COLUMN "status" "AppointmentStatus";
ALTER TABLE "appointments" ADD COLUMN "statusAt" TIMESTAMP(3);
