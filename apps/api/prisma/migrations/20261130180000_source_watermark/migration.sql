-- Tambah kolom sourceWatermark pada tabel jobs untuk menyimpan pengaturan & snapshot credit sumber channel/URL.
ALTER TABLE "jobs" ADD COLUMN "sourceWatermark" JSONB;
