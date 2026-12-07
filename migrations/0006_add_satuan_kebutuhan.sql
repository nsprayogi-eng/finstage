-- FinStage v10 Migration: Tambah kolom satuan pada tabel kebutuhan_pic
ALTER TABLE kebutuhan_pic ADD COLUMN satuan TEXT DEFAULT 'pcs';
