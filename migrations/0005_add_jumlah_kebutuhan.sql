-- FinStage v10 Migration: Tambah kolom jumlah item pada tabel kebutuhan_pic
ALTER TABLE kebutuhan_pic ADD COLUMN jumlah INTEGER DEFAULT 1;
