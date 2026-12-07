-- FinStage v10 Revisi Migration: Daftar Kebutuhan & Supervisi PIC

CREATE TABLE IF NOT EXISTS kebutuhan_pic (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  kategori TEXT NOT NULL DEFAULT '',
  nama_item TEXT NOT NULL,
  estimasi_biaya INTEGER NOT NULL DEFAULT 0 CHECK (estimasi_biaya >= 0),
  status TEXT NOT NULL DEFAULT 'LISTED' CHECK (status IN ('LISTED', 'COMPLETE')),
  expense_id TEXT NOT NULL DEFAULT '',
  catatan TEXT NOT NULL DEFAULT '',
  dibuat_oleh TEXT NOT NULL DEFAULT '',
  dibuat TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kebutuhan_event ON kebutuhan_pic(event_id);
CREATE INDEX IF NOT EXISTS idx_kebutuhan_expense ON kebutuhan_pic(expense_id);
