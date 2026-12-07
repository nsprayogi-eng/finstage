-- FinStage v10 P0 Migration:
-- 1. Bersihkan akun uji coba & akun lama (termasuk admin@konser.id, pic.produksi@konser.id, j@finstage.id)
-- 2. Pastikan Super Admin admin@finstage.id tersedia (pertahankan PIN jika sudah ada, atau seed PIN 0123 jika baru)

DELETE FROM sessions WHERE LOWER(email) != 'admin@finstage.id';
DELETE FROM event_members WHERE LOWER(email) != 'admin@finstage.id';
DELETE FROM login_attempts;
DELETE FROM users WHERE LOWER(email) != 'admin@finstage.id';

INSERT OR IGNORE INTO users (
  email,
  nama,
  pin_hash,
  peran,
  bidang,
  aktif,
  created_at,
  updated_at
) VALUES (
  'admin@finstage.id',
  'Super Admin FinStage',
  'pbkdf2$100000$f860fadf71735b8641cc540c7262077a$44e6de5f53f1f19a1627f407f4e07ebf1cfc26d7cbf8a906604bc9a3aeb8cd31',
  'admin',
  'Semua',
  1,
  '2026-12-06T00:00:00.000Z',
  '2026-12-06T00:00:00.000Z'
);

UPDATE users
SET peran = 'admin',
    bidang = 'Semua',
    aktif = 1
WHERE LOWER(email) = 'admin@finstage.id';
