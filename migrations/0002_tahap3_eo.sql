-- FinStage v10 Tahap 3 Migration:
-- 1. Rekening Bank / E-Wallet Kru di tabel users
-- 2. Setor Balik Sisa Kas PIC (cash_returns)
-- 3. Pagu RAB per Bidang per Event (budgets)

ALTER TABLE users ADD COLUMN bank_nama TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN bank_rekening TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN bank_atas_nama TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS cash_returns (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  tanggal TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  nominal INTEGER NOT NULL CHECK (nominal > 0),
  catatan TEXT NOT NULL DEFAULT '',
  bukti_url TEXT NOT NULL DEFAULT '',
  oleh TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cash_returns_event ON cash_returns(event_id, bidang);

CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  pagu INTEGER NOT NULL CHECK (pagu >= 0),
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE (event_id, bidang)
);
CREATE INDEX IF NOT EXISTS idx_budgets_event ON budgets(event_id);
