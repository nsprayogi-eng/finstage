# Panduan Deploy FinStage v10 (Cloudflare Workers + D1 + R2 + Workers AI)

Proyek ini menyatukan **Frontend PWA (`public/`)** dan **Backend API (`src/`)** dalam satu proyek Cloudflare Worker (*single-origin*) sehingga bebas masalah CORS, lebih cepat, dan mudah dipelihara.

---

## 1. Persyaratan Awal

- Node.js 22+
- Akun Cloudflare (login melalui `npx wrangler login`)

Masuk ke folder proyek lalu pasang dependensi:

```bash
npm install
```

---

## 2. Buat Database Cloudflare D1 & Bucket R2

### A. Buat D1 Database

```bash
npx wrangler d1 create finstage-db
```

Salin nilai **`database_id`** (UUID) yang muncul di terminal, lalu tempelkan ke dalam file `wrangler.jsonc` pada bagian:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "finstage-db",
    "database_id": "<TEMPEL_UUID_DATABASE_ANDA>",
    "migrations_dir": "migrations"
  }
]
```

### B. Buat R2 Bucket (Opsional — Sudah Ada Fallback D1)

Jika akun Cloudflare Anda sudah mengaktifkan R2:

```bash
npx wrangler r2 bucket create finstage-media
```

> **Catatan:** Jika akun Anda belum mengaktifkan R2, cukup beri komentar (`//`) pada blok `"r2_buckets"` di `wrangler.jsonc`. Worker otomatis menyimpan file nota/bukti transfer secara terpecah (`<= 60 KB/chunk`) di D1 dan tetap melayani URL `/files/...` secara normal.

---

## 3. Jalankan Migrasi Skema D1

Perintah berikut otomatis menerapkan kedua skema (`migrations/0001_init.sql` dan `migrations/0002_tahap3_eo.sql`):

Untuk menguji di komputer lokal terlebih dahulu:

```bash
npm run db:migrate:local
```

Untuk menerapkan skema ke database produksi (remote):

```bash
npm run db:migrate:remote
```

---

## 4. Atur Variabel Keamanan di `wrangler.jsonc`

Sesuaikan bagian `"vars"` pada `wrangler.jsonc`:

```jsonc
"vars": {
  "ALLOWED_ORIGINS": "https://finstage-api.baam-entertainment-official.workers.dev",
  "ALLOW_LOCALHOST": "false",
  "SESSION_TTL_SEC": "21600",
  "OCR_MODEL": "@cf/meta/llama-3.2-11b-vision-instruct"
}
```

- **Mode Unified (Disarankan):** Jika Anda deploy frontend & backend sekaligus lewat proyek ini (`npm run deploy`), frontend otomatis memakai endpoint same-origin `/api` (`resolveDefaultApiUrl()` di `public/js/config.js`).
- **Mode Terpisah (Cloudflare Pages + Worker terpisah):** Tambahkan domain Pages Anda ke `ALLOWED_ORIGINS` dipisahkan koma (misal `"https://finstage.pages.dev,https://finstage.baamentertainment.id"`), lalu unggah isi folder `public/` (atau file `finstage-pwa-v10-ready.zip`) ke Cloudflare Pages.

> **Catatan Workers AI Vision (OCR):** Saat pertama kali memanggil model `@cf/meta/llama-3.2-11b-vision-instruct`, Worker sudah dilengkapi pengiriman persetujuan lisensi otomatis (`"prompt": "agree"`). Jika akun belum mendukung atau kuota AI habis, frontend PWA otomatis beralih ke **Tesseract.js** di browser.

---

## 5. Uji Lokal & Deploy ke Produksi

Jalankan pengujian otomatis terlebih dahulu:

```bash
npm run typecheck
npm test
npm run test:fe
```

Menjalankan server lokal untuk simulasi penuh (PWA + D1 + R2 lokal):

```bash
npm run dev
```

Deploy ke Cloudflare Workers:

```bash
npm run deploy
```

---

## 6. Akun Bawaan Setelah Migrasi Awal

Migrasi `migrations/0001_init.sql` otomatis membuat 2 akun awal (PIN sudah di-hash memakai **PBKDF2-SHA256 100.000 iterasi**):

| Peran | Email | PIN Awal | Bidang |
| :--- | :--- | :--- | :--- |
| Admin Kas Induk | `admin@konser.id` | `0123` | `Semua` |
| PIC Bidang | `pic.produksi@konser.id` | `1111` | `Produksi` |

> **PENTING:** Segera masuk sebagai `admin@konser.id` lalu ubah PIN default dan tambah akun kru Anda melalui tab **Akun → Ganti PIN / Kelola Pengguna**.

---

## 7. Ringkasan Fitur EO (Tahap 3)

1. **Batch Reimburs per Kru & Info Rekening (`Akun` & `Reimburs`):** Kru dapat menyimpan nama bank/e-wallet, nomor rekening, dan atas nama; Bendahara melihat ringkasan tagihan pending per kru dan memproses pembayaran sekaligus (`markReimbursedBatch`) dengan 1 foto bukti transfer bersama.
2. **Setor Balik Sisa Kas PIC (`Beranda`):** PIC/Admin mencatat pengembalian tunai sisa Kas PIC ke Kas Induk (`addCashReturn` + bukti foto opsional) dengan saldo event tetap konsisten (`Tunai Kas Induk + Total Sisa Kas PIC = Sisa Fisik Event`).
3. **Pagu Anggaran / RAB per Bidang (`Beranda`):** Admin menetapkan pagu per bidang (`saveBudget`) untuk memantau realisasi + komitmen vs pagu secara langsung.
4. **LPJ PDF + Lampiran Grid Foto Otomatis (`Riwayat & LPJ`):** Cetak LPJ mencakup ringkasan RAB, setor balik, 3 kolom tanda tangan, dan halaman lampiran grid 2 kolom berisi foto nota & bukti transfer (menunggu gambar termuat sebelum dialog cetak).
5. **Audit Trail Viewer Admin (`Riwayat → Jejak Audit Aktivitas`):** Admin dapat menelusuri & mencari jejak aksi kritikal (`audit_logs`) langsung dari aplikasi.
