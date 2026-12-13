import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AVATAR_ASSETS,
  SUPER_ADMIN_EMAIL,
  computeDashboardMetrics,
  formatThousands,
  isSuperAdminUser,
  parseNominal,
  readAvatarChoice,
  resolveDefaultApiUrl,
  resolveUserAvatar,
  rp,
  sanitizePinDigits,
  writeAvatarChoice
} from '../public/js/config.js';
import { classifyApiError } from '../public/js/api.js';
import { processSyncBatch } from '../public/js/offline-db.js';
import { buildHash, parseHash } from '../public/js/router.js';
import { parseReceiptText } from '../public/js/ocr.js';
import {
  buildCsvContent,
  buildLpjPrintHtml,
  buildNeedsCsvContent,
  buildXlsxBytes,
  sanitizeSpreadsheetCell
} from '../public/js/export.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`PASS: ${name}`);
  passed++;
}
async function testAsync(name, fn) {
  await fn();
  console.log(`PASS: ${name}`);
  passed++;
}

/* ==================== TEST 1: OCR parseReceiptText ==================== */
test('OCR: nominal berdesimal ,00 tidak membengkak 100x', () => {
  const r1 = parseReceiptText('TOKO MAJU JAYA\nTOTAL Rp 150.000,00');
  assert.equal(r1.nominal, 150000);
  assert.equal(r1.vendor, 'TOKO MAJU JAYA');

  const r2 = parseReceiptText('KAFE SENJA\nTOTAL BAYAR 75,000.00');
  assert.equal(r2.nominal, 75000);

  const r3 = parseReceiptText('WARUNG SOUND\nTOTAL Rp 1.250.000,-');
  assert.equal(r3.nominal, 1250000);
});

test('OCR: prioritas GRAND TOTAL mengabaikan SUB TOTAL, TUNAI, KEMBALI', () => {
  const receipt = [
    'TOKO AUDIO BAAM',
    'SUB TOTAL 100.000',
    'PPN 11.000',
    'GRAND TOTAL 111.000,00',
    'TUNAI 150.000',
    'KEMBALI 39.000'
  ].join('\n');
  const r = parseReceiptText(receipt);
  assert.equal(r.nominal, 111000);
});

test('OCR: validasi tanggal ketat menolak bulan > 12 dan dukung bulan teks ID', () => {
  assert.equal(parseReceiptText('Tanggal: 25/12/2026').tanggal, '2026-12-25');
  assert.equal(parseReceiptText('Tanggal: 12/25/2026').tanggal, '');
  assert.equal(parseReceiptText('Tanggal: 31/02/2026').tanggal, '');
  assert.equal(parseReceiptText('04 Des 2026').tanggal, '2026-12-04');
  assert.equal(parseReceiptText('2026-11-21').tanggal, '2026-11-21');
});

/* ==================== TEST 2: OFFLINE SYNC & ERROR CLASSIFIER ==================== */
await testAsync('Offline Sync: HTTP 500 transient tidak menghapus item dan menghentikan loop', async () => {
  const cls = classifyApiError({ httpStatus: 500, data: { ok: false, error: 'D1 overload' } });
  assert.equal(cls.isTransient, true);
  assert.equal(cls.isValidationError, false);

  const items = [
    { qid: 1, status: 'pending', payload: { client_id: 'A' } },
    { qid: 2, status: 'pending', payload: { client_id: 'B' } }
  ];
  const removed = [];
  const updated = [];
  const res = await processSyncBatch(items, {
    sendFn: async () => {
      const err = new Error('Server error 500');
      err.isTransient = true;
      throw err;
    },
    removeFn: async (qid) => removed.push(qid),
    updateFn: async (it) => updated.push(it)
  });
  assert.equal(res.synced, 0);
  assert.equal(res.stoppedByNetwork, true);
  assert.deepEqual(removed, []);
  assert.deepEqual(updated, []);
});

await testAsync('Offline Sync: SESSION_EXPIRED tidak menghapus item dan menghentikan loop', async () => {
  const cls = classifyApiError({ httpStatus: 200, data: { ok: false, code: 'SESSION_EXPIRED' } });
  assert.equal(cls.isSessionExpired, true);
  assert.equal(cls.isTransient, false);

  const items = [{ qid: 10, status: 'pending', payload: { client_id: 'X' } }];
  const removed = [];
  const res = await processSyncBatch(items, {
    sendFn: async () => {
      const err = new Error('Sesi habis');
      err.isSessionExpired = true;
      throw err;
    },
    removeFn: async (qid) => removed.push(qid),
    updateFn: async () => {}
  });
  assert.equal(res.stoppedBySession, true);
  assert.deepEqual(removed, []);
});

await testAsync('Offline Sync: error validasi menandai failed tanpa hapus lalu lanjut item valid', async () => {
  const items = [
    { qid: 1, status: 'pending', payload: { client_id: 'BAD' } },
    { qid: 2, status: 'pending', payload: { client_id: 'GOOD' } }
  ];
  const removed = [];
  const updated = [];
  const res = await processSyncBatch(items, {
    sendFn: async (payload) => {
      if (payload.client_id === 'BAD') {
        const err = new Error('Kategori tidak valid');
        err.isValidationError = true;
        throw err;
      }
      return { ok: true };
    },
    removeFn: async (qid) => removed.push(qid),
    updateFn: async (it) => updated.push(it)
  });

  assert.equal(res.failed, 1);
  assert.equal(res.synced, 1);
  assert.deepEqual(removed, [2]);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].qid, 1);
  assert.equal(updated[0].status, 'failed');
  assert.equal(updated[0].lastError, 'Kategori tidak valid');
});

/* ==================== TEST 3: FORMULA INJECTION & VALID XLSX ==================== */
test('Export: sanitasi formula injection CSV & OOXML .xlsx valid', () => {
  assert.equal(sanitizeSpreadsheetCell('=CMD|"/C calc"!A0'), "'=CMD|\"/C calc\"!A0");
  assert.equal(sanitizeSpreadsheetCell('- Kabel 2m'), "'- Kabel 2m");
  assert.equal(sanitizeSpreadsheetCell('+6281234'), "'+6281234");
  assert.equal(sanitizeSpreadsheetCell('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(sanitizeSpreadsheetCell('Kabel XLR'), 'Kabel XLR');

  const sampleRows = [
    {
      tanggal: '2026-12-04',
      bidang: 'Produksi',
      kategori: 'Sound System',
      vendor: '=EVIL()',
      keterangan: '- Kabel jack 2m',
      dibayar_dari: 'Pribadi',
      reimburs: 'Belum',
      tgl_reimburs: '',
      nominal: 150000,
      nota_url: 'https://example.com/nota.jpg',
      bukti_reimburs_url: '',
      oleh: 'Andi (andi@konser.id)'
    }
  ];
  const dash = {
    isAdmin: true,
    totalModal: 10000000,
    totalBelanjaRiil: 0,
    sisaEvent: 10000000,
    belumReimburs: 150000,
    sisaKasInduk: 10000000
  };

  const csv = buildCsvContent({
    rows: sampleRows,
    eventName: 'Bam Fest & Co',
    eventId: 'EVT-1',
    user: { nama: 'Bendahara', peran: 'admin' },
    dashboard: dash,
    exportDate: '2026-12-04'
  });
  assert.ok(csv.startsWith('\uFEFF'));
  assert.ok(csv.includes('"\'=EVIL()"'));
  assert.ok(csv.includes('"\'- Kabel jack 2m"'));

  const xlsxBytes = buildXlsxBytes({
    rows: sampleRows,
    eventName: 'Bam Fest & Co',
    eventId: 'EVT-1',
    user: { nama: 'Bendahara', peran: 'admin' },
    dashboard: dash,
    exportDate: '2026-12-04'
  });
  assert.ok(xlsxBytes instanceof Uint8Array);
  assert.equal(xlsxBytes[0], 0x50);
  assert.equal(xlsxBytes[1], 0x4b);
  assert.equal(xlsxBytes[2], 0x03);
  assert.equal(xlsxBytes[3], 0x04);
  fs.writeFileSync('/tmp/test_finstage_export.xlsx', xlsxBytes);

  const dashWithRab = {
    ...dash,
    totalSetorBalik: 500000,
    totalRab: 2000000,
    rabList: [
      {
        bidang: 'Produksi',
        pagu: 2000000,
        terpakai: 0,
        belumReimburs: 150000,
        realisasi: 150000,
        sisa: 1850000,
        persen: 8
      }
    ]
  };
  const rowsWithBukti = [
    {
      ...sampleRows[0],
      bukti_reimburs_url: 'https://example.com/tf.jpg',
      tgl_reimburs: '2026-12-05'
    }
  ];

  const lpj = buildLpjPrintHtml({
    rows: rowsWithBukti,
    eventName: 'Bam Fest & Co',
    eventId: 'EVT-1',
    user: { nama: 'Bendahara', peran: 'admin' },
    dashboard: dashWithRab,
    exportDate: '2026-12-04'
  });
  assert.ok(lpj.includes('sig-grid'));
  assert.ok(lpj.includes('Ketua Pelaksana'));
  assert.ok(lpj.includes('Ringkasan Pagu Anggaran (RAB vs Realisasi)'));
  assert.ok(lpj.includes('page-break'));
  assert.ok(lpj.includes('photo-grid'));
  assert.ok(lpj.includes('photo-card'));
  assert.ok(lpj.includes('Lampiran Foto Nota'));
  assert.ok(lpj.includes('https://example.com/nota.jpg'));
  assert.ok(lpj.includes('https://example.com/tf.jpg'));

  const lpjNoPhoto = buildLpjPrintHtml({
    rows: rowsWithBukti,
    eventName: 'Bam Fest & Co',
    eventId: 'EVT-1',
    user: { nama: 'Bendahara', peran: 'admin' },
    dashboard: dashWithRab,
    exportDate: '2026-12-04',
    includePhotos: false
  });
  assert.equal(lpjNoPhoto.includes('photo-grid'), false);
  assert.equal(lpjNoPhoto.includes('page-break'), false);
});

/* ==================== TEST 4: DASHBOARD NET BALANCE & DEFISIT ==================== */
test('Dashboard Metrics: Admin memperhitungkan belumReimburs, totalSetorBalik, & totalRab', () => {
  const m = computeDashboardMetrics({
    isAdmin: true,
    totalModal: 10000000,
    totalSetorBalik: 500000,
    totalRab: 6000000,
    totalBelanjaRiil: 0,
    sisaEvent: 10000000,
    belumReimburs: 8500000,
    sisaKasInduk: 10500000
  });
  assert.equal(m.sisaBersih, 1500000);
  assert.equal(m.totalSetorBalik, 500000);
  assert.equal(m.totalRab, 6000000);
  assert.equal(m.persen, 85);
  assert.equal(m.persenTersisa, 15);
  assert.equal(m.peringatanKritis, true);
});

test('Dashboard Metrics: PIC setor balik penuh membuat sisaPic 0 tanpa memicu peringatan kritis', () => {
  const m = computeDashboardMetrics({
    isAdmin: false,
    danaDiterima: 2000000,
    terpakaiPic: 1500000,
    disetorBalik: 500000,
    belumReimburs: 0
  });
  assert.equal(m.sisaPic, 0);
  assert.equal(m.disetorBalik, 500000);
  assert.equal(m.persen, 100);
  assert.equal(m.persenTersisa, 0);
  assert.equal(m.peringatanKritis, false);
});

test('Dashboard Metrics: PIC defisit atau danaDiterima 0 dengan belanja > 0 tetap HP Kritis 100%', () => {
  const m = computeDashboardMetrics({
    isAdmin: false,
    danaDiterima: 0,
    terpakaiPic: 200000,
    sisaPic: -200000,
    belumReimburs: 0
  });
  assert.equal(m.persen, 100);
  assert.equal(m.persenTersisa, 0);
  assert.equal(m.peringatanKritis, true);
  assert.equal(rp(-200000), '-Rp 200.000');
  assert.equal(parseNominal('1.500.000'), 1500000);
  assert.equal(formatThousands('1500000'), '1.500.000');
});

/* ==================== TEST 5: HASH ROUTER ==================== */
test('Hash Router: parseHash dan buildHash round-trip dengan benar', () => {
  assert.deepEqual(parseHash('#/e/EVT-2026/reimburs'), {
    view: 'event',
    eventId: 'EVT-2026',
    tab: 'reimburs'
  });
  const built = buildHash({ view: 'event', eventId: 'EVT 1', tab: 'riwayat' });
  assert.equal(built, '#/e/EVT%201/riwayat');
  assert.deepEqual(parseHash(built), {
    view: 'event',
    eventId: 'EVT 1',
    tab: 'riwayat'
  });
  assert.deepEqual(parseHash('#/events'), { view: 'events' });
  assert.deepEqual(parseHash('#/login'), { view: 'login' });
  assert.deepEqual(parseHash(''), { view: 'root' });
});

/* ==================== TEST 6: STATIC INTEGRITY AUDIT ==================== */
test('Static Integrity: APP_SHELL, manifest icons, dan seluruh DOM ID cocok', () => {
  const swText = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  const shellMatch = swText.match(/const APP_SHELL = \[([\s\S]*?)\];/);
  assert.ok(shellMatch, 'APP_SHELL tidak ditemukan di sw.js');
  const shellItems = [...shellMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(shellItems.length >= 10);
  for (const rel of shellItems) {
    const cleanRel = rel === './' ? 'index.html' : rel.replace(/^\.\//, '');
    const full = path.join(PUBLIC_DIR, cleanRel);
    assert.ok(fs.existsSync(full), `Asset APP_SHELL hilang: ${rel}`);
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.start_url, './');
  for (const icon of manifest.icons) {
    const iconPath = path.join(PUBLIC_DIR, icon.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(iconPath), `Icon manifest hilang: ${icon.src}`);
  }

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.equal(/\son(click|change|submit|input)=/i.test(html), false, 'Ditemukan inline event handler di index.html');

  const pkgJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
  const expectedVer = `v${pkgJson.version}`;
  const versionTs = fs.readFileSync(path.resolve(__dirname, '../src/version.ts'), 'utf8');
  assert.ok(
    versionTs.includes(`APP_SEMVER = '${pkgJson.version}'`),
    `src/version.ts harus sinkron dengan package.json (${pkgJson.version})`
  );
  const configJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/config.js'), 'utf8');
  assert.ok(
    configJs.includes(`version: '${expectedVer}'`),
    `APP_CONFIG.version di config.js harus sinkron (${expectedVer})`
  );

  const navBtnMatches = [...html.matchAll(/class="nav-btn(?:\s+[^"]*)?"/g)];
  assert.equal(navBtnMatches.length, 5, 'Bottom nav harus tetap 5 tab tanpa tab ke-6');
  assert.ok(new RegExp(`id="topbar"[\\s\\S]*?<span class="ver-badge">${expectedVer.replace(/\./g, '\\.')}<\\/span>`).test(html), `Badge ${expectedVer} tidak ditemukan di HUD header`);
  assert.ok(new RegExp(`id="viewLogin"[\\s\\S]*?<span class="ver-badge">${expectedVer.replace(/\./g, '\\.')}<\\/span>`).test(html), `Badge ${expectedVer} tidak ditemukan di halaman Login`);
  assert.ok(html.includes('id="btnSubPetiKas"') && html.includes('id="btnSubKebutuhan"'), 'Sub-tab Beranda Peti Kas | Kebutuhan hilang');
  assert.ok(html.includes('id="btnToggleNeedAddCat"') && html.includes('id="wrapNeedAddCat"') && html.includes('id="needNewBidang"') && html.includes('id="needNewKategori"') && html.includes('id="btnSaveNeedCat"'), 'Form inline Tambah Kategori Bidang di Kebutuhan hilang');
  assert.ok(html.includes('id="activeNeedBanner"'), 'Banner activeNeedBanner di tab Tambah hilang');
  assert.ok(swText.includes(`const CACHE_NAME = 'finstage-${expectedVer}';`), `CACHE_NAME di sw.js harus finstage-${expectedVer}`);

  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');
  assert.match(
    appJs,
    /\$\('retBukti'\)\.addEventListener\('change'[\s\S]*?const\s*\{\s*colorDataUrl\s*\}\s*=\s*await\s+processReceiptImage/,
    'retBukti harus melakukan destructuring { colorDataUrl } dari processReceiptImage'
  );

  // Verifikasi resolveDefaultApiUrl pada custom domain finstage.baamentertainment.com
  const prevWin = globalThis.window;
  try {
    globalThis.window = { location: { hostname: 'finstage.baamentertainment.com', origin: 'https://finstage.baamentertainment.com' } };
    assert.equal(resolveDefaultApiUrl(), 'https://finstage.baamentertainment.com/api');
    globalThis.window = { location: { hostname: 'example.com', origin: 'https://example.com' } };
    assert.equal(resolveDefaultApiUrl(), 'https://finstage-api.baam-entertainment-official.workers.dev/api');
  } finally {
    globalThis.window = prevWin;
  }

  const mig0003Path = path.resolve(__dirname, '../migrations/0003_kebutuhan_pic.sql');
  assert.ok(fs.existsSync(mig0003Path), 'File migrations/0003_kebutuhan_pic.sql hilang');
  const mig0003 = fs.readFileSync(mig0003Path, 'utf8');
  assert.ok(mig0003.includes('kebutuhan_pic') && mig0003.includes('idx_kebutuhan_event'), 'Skema kebutuhan_pic tidak lengkap');

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const jsFiles = fs.readdirSync(path.join(PUBLIC_DIR, 'js')).filter((f) => f.endsWith('.js'));
  for (const jf of jsFiles) {
    const code = fs.readFileSync(path.join(PUBLIC_DIR, 'js', jf), 'utf8');
    for (const m of code.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) {
      const domId = m[1];
      assert.ok(htmlIds.has(domId), `ID '${domId}' dirujuk di js/${jf} tetapi tidak ada di index.html`);
    }
  }
});

/* ==================== TEST 7: REVISI P1 & P2 (SUPER ADMIN, 8-DIGIT PIN, ACCORDION, HUD) ==================== */
test('Revisi P1/P2: Super Admin, batas 8 digit PIN, konfirmasi PIC, HUD simetris, & Tab Akun accordion', () => {
  assert.equal(SUPER_ADMIN_EMAIL, 'admin@finstage.id');
  assert.equal(sanitizePinDigits('1234567899'), '12345678');
  assert.equal(sanitizePinDigits('12a34-56 789'), '12345678');
  assert.equal(sanitizePinDigits('0123'), '0123');

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'css/app.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');

  for (const pinId of ['loginPin', 'inpPinBaru', 'inpPinBaruConfirm', 'usrPin']) {
    const tagMatch = html.match(new RegExp(`<input[^>]*id="${pinId}"[^>]*>`));
    assert.ok(tagMatch, `Input PIN #${pinId} tidak ditemukan di index.html`);
    assert.ok(tagMatch[0].includes('maxlength="8"'), `Input #${pinId} harus memiliki maxlength="8"`);
  }

  for (const accId of [
    'accSettingsList',
    'cardAdminUsers',
    'cardBankProfile',
    'cardPinSettings',
    'cardCategorySettings',
    'cardThemeSettings',
    'usrFormModeBadge',
    'btnBatalEditUser',
    'usrBidangChips',
    'searchUsers'
  ]) {
    assert.ok(html.includes(`id="${accId}"`), `Elemen #${accId} tidak ditemukan di index.html`);
  }

  const accHeaderMatches = [...html.matchAll(/class="acc-header"/g)];
  const accBodyMatches = [...html.matchAll(/class="acc-body hidden"/g)];
  assert.equal(accHeaderMatches.length, 5, 'Tab Akun harus memiliki 5 bagian accordion');
  assert.equal(accBodyMatches.length, 5, 'Seluruh isi accordion Tab Akun harus collapsed secara default');

  assert.ok(
    appJs.includes("apiCall('toggleUserStatus'") && appJs.includes("apiCall('deleteUser'"),
    'app.js harus memanggil action toggleUserStatus dan deleteUser'
  );
  assert.ok(
    appJs.includes('Konfirmasi Buat Akun PIC') && /btnSimpanUser[\s\S]*showConfirmModal/.test(appJs),
    'btnSimpanUser harus mewajibkan modal konfirmasi sebelum menyimpan akun PIC'
  );

  assert.ok(
    html.includes('class="hud-actions"') &&
      html.includes('hud-btn-icon') &&
      html.includes('hud-btn-event'),
    'Class simetri HUD (.hud-actions, .hud-btn-icon, .hud-btn-event) tidak ditemukan di index.html'
  );
  assert.ok(
    /\.resource-bar\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3/.test(css),
    '.resource-bar di app.css harus menggunakan grid 3 kolom yang simetris'
  );
});

/* ==================== TEST 8: ASET INTERFACE, SPLASH BANNER, LOGO & AVATAR ==================== */
test('Aset Interface: Logo, 5 nav icons, banner depan splash, & avatar default cewek + eksklusif Super Admin', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const swText = fs.readFileSync(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');

  const expectedAssets = [
    'banner-depan.webp',
    'logo-finstage.webp',
    'avatar-cewek.webp',
    'avatar-cowok.webp',
    'avatar-adminsuper.webp',
    'nav-beranda.webp',
    'nav-tambah.webp',
    'nav-riwayat.webp',
    'nav-reimburs.webp',
    'nav-akun.webp'
  ];
  for (const file of expectedAssets) {
    const fp = path.join(PUBLIC_DIR, 'assets', file);
    assert.ok(fs.existsSync(fp) && fs.statSync(fp).size > 500, `Aset ${file} hilang atau kosong`);
    assert.ok(swText.includes(`./assets/${file}`), `Aset ${file} belum masuk APP_SHELL di sw.js`);
  }

  assert.ok(html.includes('id="splashOverlay"') && html.includes('./assets/banner-depan.webp'), 'Splash banner depan tidak ditemukan di index.html');
  assert.ok(html.includes('id="hudLogoImg"') && html.includes('id="loginLogoImg"') && html.includes('./assets/logo-finstage.webp'), 'Logo FinStage tidak ditemukan di HUD/Login');
  assert.ok(html.includes('id="heroAvatarImg"') && html.includes('id="accAvatarImg"'), 'Element avatar Hero/Akun tidak ditemukan');
  assert.ok(html.includes('id="btnPickAvatarCewek"') && html.includes('id="btnPickAvatarCowok"'), 'Pilihan avatar cowok/cewek tidak ditemukan di Tab Akun');

  for (const tab of ['beranda', 'tambah', 'riwayat', 'reimburs', 'akun']) {
    assert.ok(html.includes(`./assets/nav-${tab}.webp`), `Ikon navigasi nav-${tab}.webp tidak terpasang`);
  }

  // Mock localStorage to verify per-email isolation, default cewek, & Super Admin lock
  const storeMap = new Map();
  const prevLS = globalThis.localStorage;
  try {
    globalThis.localStorage = {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k)
    };

    const picA = { email: 'pic.a@finstage.id', peran: 'pic', bidang: 'Produksi', is_super_admin: false };
    const picB = { email: 'pic.b@finstage.id', peran: 'pic', bidang: 'Acara', is_super_admin: false };
    const superAdmin = { email: 'admin@finstage.id', peran: 'admin', bidang: 'Semua', is_super_admin: true };

    // Default harus cewek
    assert.equal(readAvatarChoice(picA.email), 'cewek');
    assert.equal(resolveUserAvatar(picA).src, AVATAR_ASSETS.cewek);

    // Non-super-admin tidak bisa memilih avatar adminsuper (dipaksa fallback cewek/cowok)
    writeAvatarChoice(picA.email, 'adminsuper');
    assert.equal(readAvatarChoice(picA.email), 'cewek');

    // PIC A memilih cowok tidak memengaruhi PIC B (tetap cewek default)
    writeAvatarChoice(picA.email, 'cowok');
    assert.equal(resolveUserAvatar(picA).src, AVATAR_ASSETS.cowok);
    assert.equal(resolveUserAvatar(picB).src, AVATAR_ASSETS.cewek);

    // Super Admin selalu menggunakan avatar-adminsuper eksklusif & terkunci
    assert.equal(isSuperAdminUser(superAdmin), true);
    assert.equal(isSuperAdminUser(picA), false);
    const superAv = resolveUserAvatar(superAdmin);
    assert.equal(superAv.src, AVATAR_ASSETS.adminsuper);
    assert.equal(superAv.locked, true);
  } finally {
    globalThis.localStorage = prevLS;
  }

  // Verifikasi logo PWA install & tombol INSTALL untuk user HP
  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'manifest.json'), 'utf8'));
  assert.ok(manifest.icons.some((i) => i.src === './icons/finstage-192.png'), 'manifest.json harus memakai logo finstage-192.png');
  assert.ok(fs.existsSync(path.join(PUBLIC_DIR, 'icons/apple-touch-icon.png')), 'apple-touch-icon.png hilang');
  assert.ok(html.includes('./icons/finstage-192.png') && html.includes('./icons/apple-touch-icon.png'), 'Link icon PWA FinStage tidak lengkap di index.html');
  assert.ok(/id="btnInstallPwa"[^>]*>INSTALL<\/button>/.test(html), 'Tombol INSTALL PWA di halaman utama hilang');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');
  assert.ok(appJs.includes('beforeinstallprompt') && appJs.includes('syncInstallBannerVisibility'), 'Logika PWA INSTALL banner hilang di app.js');

  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'css/app.css'), 'utf8');
  assert.ok(html.includes('need-filter-bar') && html.includes('select-text-only'), 'Filter dropdown teks bersimbol di Daftar Kebutuhan PIC tidak ditemukan');
  assert.ok(/\.select-text-only\s*\{[\s\S]*?border:\s*none;[\s\S]*?background-color:\s*transparent;/.test(css), 'Style .select-text-only tanpa bingkai putih hilang di app.css');
  assert.ok(appJs.includes('collectPicFilterBidangs') && appJs.includes('String(n.bidang || \'\').trim().toLowerCase() === myBidangKey'), 'Isolasi filter bidang PIC di Daftar Kebutuhan tidak lengkap');

  // Verifikasi 1 baris Bidang/Kategori/(+), hirarki judul bold lebih besar, milestone bar 0% saat belum mulai, & ikon nav 40px
  assert.ok(html.includes('class="need-cat-row"') && /id="btnToggleNeedAddCat"[^>]*>\+<\/button>/.test(html), 'Baris 1-row Bidang | Kategori | (+) belum sesuai');
  assert.ok(/\.card h2\s*\{[\s\S]*?font-size:\s*19px;[\s\S]*?font-weight:\s*900;/.test(css), 'Hirarki ukuran judul h2 belum dipertegas');
  assert.ok(/\.nav-icon-img\s*\{[\s\S]*?width:\s*40px;[\s\S]*?height:\s*40px;/.test(css), 'Ukuran ikon bottom nav belum diperbesar ke 40px');

  const unstartedAdmin = computeDashboardMetrics({
    isAdmin: true,
    totalModal: 0,
    totalSetorBalik: 0,
    totalBelanjaRiil: 0,
    sisaEvent: 0,
    belumReimburs: 0,
    sisaKasInduk: 0
  });
  assert.equal(unstartedAdmin.noBudgetYet, true);
  assert.equal(unstartedAdmin.persenTersisa, 0);

  const unstartedPic = computeDashboardMetrics({
    isAdmin: false,
    danaDiterima: 0,
    disetorBalik: 0,
    terpakaiPic: 0,
    sisaPic: 0,
    belumReimburs: 0
  });
  assert.equal(unstartedPic.noBudgetYet, true);
  assert.equal(unstartedPic.persenTersisa, 0);
  assert.ok(appJs.includes('xp <= 0 ? 0'), 'xpBar harus 0% saat 0 XP');

  // Verifikasi dropdown alokBidang berasal dari akun PIC terdaftar aktif
  assert.ok(
    html.includes('<select id="alokBidang">') && html.includes('id="btnGoCreatePic"'),
    'Tujuan Kas PIC harus berupa dropdown <select id="alokBidang"> dengan tombol cepat buat PIC'
  );
  assert.ok(
    appJs.includes('populateRegisteredPicAllocationDropdown') &&
      appJs.includes("u.peran !== 'pic' || u.aktif === false"),
    'Dropdown alokBidang harus terhubung ke daftar akun PIC aktif yang terdaftar'
  );
});

await testAsync('Test 9: Migrasi 0005 jumlah, filter status/kategori, card hierarchy, dan ekspor CSV kebutuhan', async () => {
  const mig0005Path = path.resolve(__dirname, '../migrations/0005_add_jumlah_kebutuhan.sql');
  assert.ok(fs.existsSync(mig0005Path), 'migrations/0005_add_jumlah_kebutuhan.sql harus ada');
  const mig0005Sql = fs.readFileSync(mig0005Path, 'utf8');
  assert.ok(
    /ALTER\s+TABLE\s+kebutuhan_pic\s+ADD\s+COLUMN\s+jumlah\s+INTEGER\s+DEFAULT\s+1/i.test(mig0005Sql),
    'Migrasi 0005 harus menambahkan kolom jumlah INTEGER DEFAULT 1 pada kebutuhan_pic'
  );

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.ok(
    html.includes('id="needJumlah"') && html.includes('type="number"'),
    'Form tambah kebutuhan harus memiliki input number #needJumlah'
  );
  assert.ok(
    html.includes('id="modalEditNeed"') && html.includes('id="editNeedJumlah"'),
    'Modal edit kebutuhan harus memiliki #modalEditNeed dan #editNeedJumlah'
  );
  assert.ok(
    html.includes('id="filterNeedStatus"') &&
      html.includes('id="filterNeedKategori"') &&
      html.includes('id="btnExportNeedsCsv"') &&
      html.includes('<svg'),
    'Toolbar daftar kebutuhan harus memiliki filter Status, filter Kategori, dan tombol Export berikon SVG print'
  );

  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');
  assert.ok(
    appJs.includes('populateNeedFilterKategoriDropdown') &&
      appJs.includes('getFilteredNeeds') &&
      appJs.includes('Daftar_Kebutuhan_PIC.csv'),
    'app.js harus menghubungkan filter kategori, filtering kebutuhan, dan unduhan Daftar_Kebutuhan_PIC.csv'
  );

  const csv = buildNeedsCsvContent([
    {
      nama_item: 'Kabel XLR, 10m',
      kategori: 'Sound System',
      jumlah: 4,
      satuan: 'pax',
      estimasi_biaya: 250000,
      dibuat_oleh: 'PIC Produksi',
      status: 'LISTED'
    },
    {
      nama_item: '=SUM(A1:A2)',
      kategori: '',
      jumlah: 0,
      estimasi_biaya: 0,
      bidang: 'Artis',
      status: 'COMPLETE'
    }
  ]);

  assert.ok(csv.startsWith('\uFEFF'), 'CSV kebutuhan harus diawali BOM UTF-8 untuk Excel');
  const csvLines = csv.slice(1).split('\r\n');
  assert.equal(
    csvLines[0],
    'Nama Kebutuhan,Kategori,Jumlah,Satuan,Estimasi Biaya,PIC,Status',
    'Header CSV Kebutuhan PIC harus sesuai urutan'
  );
  assert.equal(csvLines[1], '"Kabel XLR, 10m",Sound System,4,pax,250000,PIC Produksi,LISTED');
  assert.notEqual(csvLines[2][0], '=', 'Cell CSV formula harus disanitasi');
  assert.equal(
    csvLines[2],
    `${sanitizeSpreadsheetCell('=SUM(A1:A2)')},Umum,1,pcs,0,Artis,COMPLETE`
  );
});

await testAsync('Test 10: Migrasi 0006 satuan dropdown (pcs/pax/day + manual) serta ubah/hapus kategori', async () => {
  const mig0006Path = path.resolve(__dirname, '../migrations/0006_add_satuan_kebutuhan.sql');
  assert.ok(fs.existsSync(mig0006Path), 'migrations/0006_add_satuan_kebutuhan.sql harus ada');
  const mig0006Sql = fs.readFileSync(mig0006Path, 'utf8');
  assert.ok(
    /ALTER\s+TABLE\s+kebutuhan_pic\s+ADD\s+COLUMN\s+satuan\s+TEXT\s+DEFAULT\s+'pcs'/i.test(mig0006Sql),
    'Migrasi 0006 harus menambahkan kolom satuan TEXT DEFAULT \'pcs\' pada kebutuhan_pic'
  );

  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.ok(
    html.includes('id="needSatuan"') &&
      html.includes('id="btnToggleNeedAddUnit"') &&
      html.includes('id="needCustomSatuan"'),
    'Form tambah kebutuhan harus memiliki dropdown #needSatuan dan input satuan manual'
  );
  assert.ok(
    html.includes('id="editNeedSatuan"') &&
      html.includes('id="btnToggleEditNeedAddUnit"') &&
      html.includes('id="editNeedCustomSatuan"'),
    'Modal edit kebutuhan harus memiliki dropdown #editNeedSatuan dan input satuan manual'
  );
  assert.ok(
    html.includes('id="btnEditSelectedNeedCat"') &&
      html.includes('id="btnDelSelectedNeedCat"') &&
      html.includes('id="modalEditCategory"'),
    'Halaman Kebutuhan dan Akun harus mendukung ubah/hapus kategori'
  );

  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');
  assert.ok(
    appJs.includes('DEFAULT_NEED_UNITS') &&
      appJs.includes("'pax'") &&
      appJs.includes("'day'") &&
      appJs.includes('saveCustomUnit') &&
      appJs.includes('editCategory') &&
      appJs.includes('deleteCategory'),
    'app.js harus mendukung daftar satuan, tambah satuan manual, dan ubah/hapus kategori'
  );

  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'css/app.css'), 'utf8');
  assert.ok(
    appJs.includes('need-table-wrap') &&
      appJs.includes('need-table') &&
      appJs.includes('need-menu-wrap') &&
      appJs.includes('need-menu-trigger') &&
      appJs.includes('need-menu-dropdown') &&
      appJs.includes('canManageRow') &&
      !appJs.includes('<th>PIC</th>') &&
      !appJs.includes('<th class="est-col">Estimasi</th>') &&
      css.includes('.need-table-wrap') &&
      css.includes('overflow: visible;') &&
      css.includes('min-width: 100%;') &&
      css.includes('.need-menu-trigger') &&
      css.includes('.need-menu-dropdown'),
    'Daftar kebutuhan harus berupa tabel 4 kolom (tanpa Estimasi & PIC) dengan menu aksi 3 titik (.need-menu-trigger & .need-menu-dropdown)'
  );
});

await testAsync('Test 11: Fitur Edit Alokasi Kas PIC (backend handleEditAlokasi + modal #modalEditAlokasi)', async () => {
  const handlersTs = fs.readFileSync(path.resolve(__dirname, '../src/handlers.ts'), 'utf8');
  const indexTs = fs.readFileSync(path.resolve(__dirname, '../src/index.ts'), 'utf8');
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');

  assert.ok(
    handlersTs.includes('export async function handleEditAlokasi') &&
      handlersTs.includes("UPDATE allocations") &&
      handlersTs.includes("action: 'editAlokasi'") &&
      handlersTs.includes('before:') &&
      handlersTs.includes('after:'),
    'src/handlers.ts harus memiliki handleEditAlokasi dengan update allocations dan audit before/after'
  );

  assert.ok(
    indexTs.includes('handleEditAlokasi') && indexTs.includes("case 'editAlokasi':"),
    'src/index.ts harus mendaftarkan route case editAlokasi'
  );

  assert.ok(
    html.includes('id="modalEditAlokasi"') &&
      html.includes('id="editAlokTanggal"') &&
      html.includes('id="editAlokBidang"') &&
      html.includes('id="editAlokNominal"') &&
      html.includes('id="editAlokNominalPreview"') &&
      html.includes('id="editAlokCatatan"') &&
      html.includes('id="btnBatalEditAlok"') &&
      html.includes('id="btnSimpanEditAlok"'),
    'public/index.html harus memuat modal #modalEditAlokasi lengkap dengan seluruh field dan tombolnya'
  );

  assert.ok(
    appJs.includes("bindNominalInput('editAlokNominal', 'editAlokNominalPreview')") &&
      appJs.includes('btn-edit-alokasi') &&
      appJs.includes("apiCall('editAlokasi'") &&
      appJs.includes('openEditAlokasiModal'),
    'public/js/app.js harus menghubungkan modal edit alokasi, tombol Edit di renderAdminHistory, dan apiCall editAlokasi'
  );
});

await testAsync('Test 12: Penguatan input Admin untuk PIC (bidang lengkap, fallback kategori Umum, helper Dibayar Dari, & jejak Input)', async () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'css/app.css'), 'utf8');
  const handlersTs = fs.readFileSync(path.resolve(__dirname, '../src/handlers.ts'), 'utf8');

  assert.ok(
    html.includes('id="dibayarHelper"'),
    'public/index.html harus memuat elemen helper #dibayarHelper di bawah #inpDibayar'
  );
  assert.ok(
    appJs.includes('collectKnownBidangs') &&
      appJs.includes('state.dashboard.rabList') &&
      appJs.includes('state.dashboard.picWallets') &&
      appJs.includes('<option value="Umum">Umum (Default)</option>') &&
      appJs.includes('function updateDibayarHelper()') &&
      appJs.includes('function extractShortActorName(') &&
      appJs.includes('Input: ${escapeHtml(inputBy)}') &&
      appJs.includes('Input: ${escapeHtml(needInputBy)}'),
    'public/js/app.js harus memuat bidang PIC gabungan, fallback kategori Umum, helper Dibayar Dari, dan label Input: [Nama]'
  );
  assert.ok(
    css.includes('.dibayar-helper') && css.includes('.owner-meta'),
    'public/css/app.css harus memuat style .dibayar-helper dan .owner-meta'
  );
  assert.ok(
    handlersTs.includes("rawKategori.toLowerCase() === 'umum'"),
    'src/handlers.ts harus mendukung fallback kategori default Umum saat bidang PIC belum memiliki kategori aktif'
  );
});

console.log(`\nALL ${passed} TESTS PASSED!`);


