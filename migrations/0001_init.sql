-- FinStage v10 D1 Schema & Seed Migration
-- Tanpa explicit BEGIN/COMMIT agar kompatibel penuh dengan Cloudflare D1 migrations.

CREATE TABLE IF NOT EXISTS users (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  nama TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  peran TEXT NOT NULL CHECK (peran IN ('admin', 'pic')),
  bidang TEXT NOT NULL,
  aktif INTEGER NOT NULL DEFAULT 1 CHECK (aktif IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  expires_at INTEGER NOT NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_email ON sessions(email);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_key TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  nama_event TEXT NOT NULL,
  tanggal_event TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif', 'selesai')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_members (
  event_id TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (event_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  kategori TEXT NOT NULL COLLATE NOCASE,
  aktif TEXT NOT NULL DEFAULT 'ya' CHECK (aktif IN ('ya', 'tidak')),
  UNIQUE (event_id, bidang, kategori)
);
CREATE INDEX IF NOT EXISTS idx_categories_event ON categories(event_id);

CREATE TABLE IF NOT EXISTS modals (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  tanggal TEXT NOT NULL,
  nominal INTEGER NOT NULL CHECK (nominal > 0),
  sumber TEXT NOT NULL,
  catatan TEXT NOT NULL DEFAULT '',
  oleh TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_modals_event ON modals(event_id, tanggal DESC);

CREATE TABLE IF NOT EXISTS allocations (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  tanggal TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  nominal INTEGER NOT NULL CHECK (nominal > 0),
  catatan TEXT NOT NULL DEFAULT '',
  oleh TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allocations_event ON allocations(event_id, bidang);

CREATE TABLE IF NOT EXISTS expenses (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  tanggal TEXT NOT NULL,
  bidang TEXT NOT NULL COLLATE NOCASE,
  kategori TEXT NOT NULL COLLATE NOCASE,
  keterangan TEXT NOT NULL DEFAULT '',
  vendor TEXT NOT NULL DEFAULT '',
  nominal INTEGER NOT NULL CHECK (nominal > 0),
  dibayar_dari TEXT NOT NULL CHECK (dibayar_dari IN ('Kas Induk', 'Kas PIC', 'Pribadi')),
  reimburs TEXT NOT NULL DEFAULT '',
  tgl_reimburs TEXT NOT NULL DEFAULT '',
  bukti_reimburs_url TEXT NOT NULL DEFAULT '',
  nota_url TEXT NOT NULL DEFAULT '',
  oleh TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_expenses_event ON expenses(event_id, tanggal DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_dup ON expenses(event_id, tanggal, bidang, nominal);

CREATE TABLE IF NOT EXISTS media_files (
  file_key TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  storage_backend TEXT NOT NULL CHECK (storage_backend IN ('r2', 'd1')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_chunks (
  file_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_data BLOB NOT NULL,
  PRIMARY KEY (file_key, chunk_index)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_event ON audit_logs(event_id, id DESC);

-- Seed Akun Awal (PBKDF2-SHA256 100.000 iterasi + salt acak 16B)
-- Default admin@konser.id PIN: 0123 | pic.produksi@konser.id PIN: 1111
-- Segera ubah PIN setelah deploy pertama!
INSERT OR IGNORE INTO users (email, nama, pin_hash, peran, bidang, aktif, created_at, updated_at) VALUES
  ('admin@konser.id', 'Bendahara Utama', 'pbkdf2$100000$744a12f15873cb51afd858113ad26a37$a9c34ef7d22b2e6cdddda86c76eb3ab3df11cceaa64d8190e6b8bd3572e8e3c8', 'admin', 'Semua', 1, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z'),
  ('pic.produksi@konser.id', 'PIC Produksi', 'pbkdf2$100000$ee1754fc4c5f697645d7fd115fe16656$a685e5d6cec5569f3cfc57814b1966551af289e1af519153b617d0d19bdf5423', 'pic', 'Produksi', 1, '2026-12-04T00:00:00.000Z', '2026-12-04T00:00:00.000Z');

INSERT OR IGNORE INTO events (event_id, nama_event, tanggal_event, status, created_at) VALUES
  ('EVT-DEFAULT', 'Bam Bim Boom Fest Vol. 2', '2026-11-21', 'aktif', '2026-12-04T00:00:00.000Z');

INSERT OR IGNORE INTO categories (event_id, bidang, kategori, aktif) VALUES
  ('EVT-DEFAULT', 'Produksi', 'Sound System & Lighting', 'ya'),
  ('EVT-DEFAULT', 'Produksi', 'Panggung & Rigging', 'ya'),
  ('EVT-DEFAULT', 'Artis', 'Fee Pengisi Acara', 'ya'),
  ('EVT-DEFAULT', 'Artis', 'Akomodasi & Transportasi', 'ya'),
  ('EVT-DEFAULT', 'Promosi', 'Iklan Media Sosial', 'ya'),
  ('EVT-DEFAULT', 'Promosi', 'Cetak Poster & Tiket', 'ya'),
  ('EVT-DEFAULT', 'Konsumsi', 'Makan Kru & Panitia', 'ya'),
  ('EVT-DEFAULT', 'Keamanan', 'Petugas Keamanan & Izin', 'ya');
