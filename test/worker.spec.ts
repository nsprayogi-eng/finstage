import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { sha256Hex } from '../src/crypto.js';
import { APP_VERSION } from '../src/version.js';

function makeJpegDataUrl(sizeBytes = 64): string {
  const bytes = new Uint8Array(sizeBytes);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  for (let i = 4; i < sizeBytes; i++) {
    bytes[i] = (i * 31) & 0xff;
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'data:image/jpeg;base64,' + btoa(bin);
}

async function apiPost(
  body: Record<string, unknown>,
  {
    ip = '198.51.100.10',
    origin = 'http://localhost:8787',
    customEnv,
    method = 'POST'
  }: {
    ip?: string;
    origin?: string;
    customEnv?: Env;
    method?: 'POST' | 'PUT' | 'PATCH';
  } = {}
) {
  const req = new Request('http://localhost:8787/api', {
    method,
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': ip,
      Origin: origin
    },
    body: JSON.stringify(body)
  });

  if (customEnv) {
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, customEnv, ctx);
    await waitOnExecutionContext(ctx);
    return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
  }

  const res = await SELF.fetch(req);
  return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
}

const TEST_PIC_PIN_HASH =
  'pbkdf2$100000$ee1754fc4c5f697645d7fd115fe16656$a685e5d6cec5569f3cfc57814b1966551af289e1af519153b617d0d19bdf5423';

async function ensureTestPic(): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO users (email, nama, pin_hash, peran, bidang, aktif, created_at, updated_at)
     VALUES ('pic.produksi@konser.id', 'PIC Produksi', ?, 'pic', 'Produksi', 1, '2026-12-01', '2026-12-01')`
  )
    .bind(TEST_PIC_PIN_HASH)
    .run();
}

describe('FinStage v10 Worker Integration Tests', () => {
  it('serves static PWA index.html and API health endpoint', async () => {
    const healthRes = await SELF.fetch('http://localhost:8787/api/health');
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.version).toBe(APP_VERSION);

    const rootRes = await SELF.fetch('http://localhost:8787/');
    expect(rootRes.status).toBe(200);
    const html = await rootRes.text();
    expect(html).toContain('FinStage');
  });

  it('supports seeded PBKDF2 login and auto-upgrades legacy sha256 PIN hash', async () => {
    const removedAdmin = await apiPost({
      action: 'login',
      email: 'admin@konser.id',
      pin: '0123'
    });
    expect(removedAdmin.status).toBe(401);

    const removedPic = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    expect(removedPic.status).toBe(401);

    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.json.ok).toBe(true);
    expect(typeof adminLogin.json.token).toBe('string');
    expect((adminLogin.json.user as Record<string, unknown>).is_super_admin).toBe(true);

    const legacyHash = 'sha256:' + (await sha256Hex('legacy@konser.id:5678'));
    await env.DB.prepare(
      `INSERT OR REPLACE INTO users (email, nama, pin_hash, peran, bidang, aktif, created_at, updated_at)
       VALUES ('legacy@konser.id', 'Legacy User', ?, 'pic', 'Produksi', 1, '2026-12-01', '2026-12-01')`
    )
      .bind(legacyHash)
      .run();

    const legLogin = await apiPost({
      action: 'login',
      email: 'legacy@konser.id',
      pin: '5678'
    });
    expect(legLogin.status).toBe(200);
    expect(legLogin.json.ok).toBe(true);

    const updated = await env.DB.prepare(`SELECT pin_hash FROM users WHERE email = 'legacy@konser.id'`)
      .first<{ pin_hash: string }>();
    expect(updated?.pin_hash.startsWith('pbkdf2$100000$')).toBe(true);
  });

  it('isolates login rate-limiting by IP+email so attackers cannot lock out Admin', async () => {
    const attackerIp = '203.0.113.99';
    for (let i = 0; i < 5; i++) {
      const fail = await apiPost(
        { action: 'login', email: 'admin@finstage.id', pin: '9999' },
        { ip: attackerIp }
      );
      expect(fail.status).toBe(401);
    }

    const lockedForAttacker = await apiPost(
      { action: 'login', email: 'admin@finstage.id', pin: '0123' },
      { ip: attackerIp }
    );
    expect(lockedForAttacker.status).toBe(429);
    expect(lockedForAttacker.json.code).toBe('RATE_LIMITED');

    const realAdmin = await apiPost(
      { action: 'login', email: 'admin@finstage.id', pin: '0123' },
      { ip: '198.51.100.2' }
    );
    expect(realAdmin.status).toBe(200);
    expect(realAdmin.json.ok).toBe(true);
  });

  it('rejects disallowed CORS origins and malformed JSON safely without leaking errors', async () => {
    const forbidden = await apiPost(
      { action: 'getEvents' },
      { origin: 'https://evil.example.com' }
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.code).toBe('ORIGIN_FORBIDDEN');

    const brokenRes = await SELF.fetch('http://localhost:8787/api', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:8787'
      },
      body: '{broken_json'
    });
    expect(brokenRes.status).toBe(400);
    const brokenJson = (await brokenRes.json()) as Record<string, unknown>;
    expect(brokenJson.code).toBe('INVALID_JSON');
    expect(String(brokenJson.error)).not.toContain('Expected property name');
  });

  it('calculates net budget with unpaid reimburs, case-insensitive bidang, idempotency, R2 media cleanup, and locks', async () => {
    await ensureTestPic();
    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    const picLogin = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const picToken = picLogin.json.token as string;

    // 1. Admin buat event baru
    const evRes = await apiPost({
      action: 'createEvent',
      email: 'admin@finstage.id',
      token: adminToken,
      nama_event: 'Konser Uji Coba',
      tanggal_event: '2026-12-20'
    });
    expect(evRes.status).toBe(200);
    const eventId = (evRes.json.event as { event_id: string }).event_id;

    // 2. Admin tambah modal 10jt & alokasi ke "produksi" (huruf kecil) 3jt
    await apiPost({
      action: 'addModal',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-10',
      nominal: 10_000_000,
      sumber: 'Kas Baam'
    });
    await apiPost({
      action: 'addAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-10',
      bidang: 'produksi',
      nominal: 3_000_000
    });

    // 3. PIC "Produksi" menerima alokasi meskipun huruf besar/kecil berbeda
    const picBoot = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect((picBoot.json.dashboard as Record<string, unknown>).danaDiterima).toBe(3_000_000);

    // 4. Tolak file palsu bukan gambar
    const fakePdf = 'data:image/jpeg;base64,' + btoa('%PDF-1.4 fake');
    const badFileRes = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-BAD-FILE',
      tanggal: '2026-12-11',
      kategori: 'Sound System & Lighting',
      nominal: 50_000,
      dibayar_dari: 'Pribadi',
      notaBase64: fakePdf
    });
    expect(badFileRes.status).toBe(400);

    // 5. PIC catat pengeluaran Pribadi Rp 8.500.000 dengan nota JPEG valid
    const jpegDataUrl = makeJpegDataUrl(256);
    const expRes = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-TEST-1',
      tanggal: '2026-12-11',
      kategori: 'Sound System & Lighting',
      vendor: 'Toko Audio',
      keterangan: 'Sewa mixer',
      nominal: 8_500_000,
      dibayar_dari: 'Pribadi',
      notaBase64: jpegDataUrl
    });
    expect(expRes.status).toBe(200);
    const notaUrl = expRes.json.nota_url as string;
    expect(notaUrl).toContain('/files/');

    // 6. Idempotency client_id sama -> duplicate: true (tidak menambah baris)
    const expRetry = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-TEST-1',
      tanggal: '2026-12-11',
      kategori: 'Sound System & Lighting',
      nominal: 8_500_000,
      dibayar_dari: 'Pribadi'
    });
    expect(expRetry.status).toBe(200);
    expect(expRetry.json.duplicate).toBe(true);

    // 7. Client_id berbeda tapi nominal/tanggal/bidang sama -> DUPLICATE_WARNING
    const expDup = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-TEST-DUP',
      tanggal: '2026-12-11',
      kategori: 'Sound System & Lighting',
      nominal: 8_500_000,
      dibayar_dari: 'Pribadi'
    });
    expect(expDup.status).toBe(409);
    expect(expDup.json.code).toBe('DUPLICATE_WARNING');

    // 8. Verifikasi dashboard Admin: sisaEvent 10jt, belumReimburs 8.5jt, sisaBersihEvent 1.5jt, 85%, kritis true
    const adminBoot = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId
    });
    const d = adminBoot.json.dashboard as Record<string, unknown>;
    expect(d.sisaEvent).toBe(10_000_000);
    expect(d.belumReimburs).toBe(8_500_000);
    expect(d.sisaBersihEvent).toBe(1_500_000);
    expect(d.persenTerpakai).toBe(85);
    expect(d.peringatanRendah).toBe(true);

    // 9. Cek file nota bisa diakses via /files/... dengan header aman
    const mediaPath = new URL(notaUrl).pathname;
    const mediaRes = await SELF.fetch(`http://localhost:8787${mediaPath}`);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get('Content-Type')).toBe('image/jpeg');
    expect(mediaRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    // 10. Proses Reimburs + idempotency
    const reimbRes = await apiPost({
      action: 'markReimbursed',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-TEST-1',
      tgl_reimburs: '2026-12-12',
      buktiBase64: makeJpegDataUrl(128)
    });
    expect(reimbRes.status).toBe(200);
    const buktiUrl = reimbRes.json.bukti_reimburs_url as string;
    expect(buktiUrl).toContain('/files/');

    const reimbTwice = await apiPost({
      action: 'markReimbursed',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-TEST-1',
      tgl_reimburs: '2026-12-12'
    });
    expect(reimbTwice.status).toBe(409);
    expect(reimbTwice.json.code).toBe('ALREADY_REIMBURSED');

    // 11. Hapus pengeluaran harus membersihkan nota dan bukti TF dari storage
    const delRes = await apiPost({
      action: 'deleteExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-TEST-1'
    });
    expect(delRes.status).toBe(200);

    const mediaGone1 = await SELF.fetch(`http://localhost:8787${new URL(notaUrl).pathname}`);
    const mediaGone2 = await SELF.fetch(`http://localhost:8787${new URL(buktiUrl).pathname}`);
    expect(mediaGone1.status).toBe(404);
    expect(mediaGone2.status).toBe(404);

    // 12. Kunci event -> tambah pengeluaran ditolak (EVENT_LOCKED)
    const lockRes = await apiPost({
      action: 'setEventStatus',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      status: 'selesai'
    });
    expect(lockRes.status).toBe(200);

    const lockedAdd = await apiPost({
      action: 'addExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-12',
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      nominal: 100_000,
      dibayar_dari: 'Kas Induk'
    });
    expect(lockedAdd.status).toBe(403);
    expect(lockedAdd.json.code).toBe('EVENT_LOCKED');
  });

  it('stores and cleans multi-chunk media in D1 when R2 BUCKET is not bound', async () => {
    const envNoR2 = { ...env, BUCKET: undefined } as unknown as Env;

    const loginRes = await apiPost(
      { action: 'login', email: 'admin@finstage.id', pin: '0123' },
      { customEnv: envNoR2 }
    );
    const adminToken = loginRes.json.token as string;

    // 75 KB payload (> 60 KB chunk size -> 2 chunk rows di D1)
    const bigJpeg = makeJpegDataUrl(75 * 1024);
    const expRes = await apiPost(
      {
        action: 'addExpense',
        email: 'admin@finstage.id',
        token: adminToken,
        event_id: 'EVT-DEFAULT',
        client_id: 'EXP-D1-CHUNK',
        tanggal: '2026-12-15',
        bidang: 'Produksi',
        kategori: 'Sound System & Lighting',
        nominal: 250_000,
        dibayar_dari: 'Kas Induk',
        notaBase64: bigJpeg
      },
      { customEnv: envNoR2 }
    );
    expect(expRes.status).toBe(200);
    const notaUrl = expRes.json.nota_url as string;
    const fileKey = new URL(notaUrl).pathname.replace('/files/', '');

    const chunkCountRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM media_chunks WHERE file_key = ?`
    )
      .bind(fileKey)
      .first<{ cnt: number }>();
    expect(Number(chunkCountRow?.cnt)).toBe(2);

    const ctx = createExecutionContext();
    const getMediaRes = await worker.fetch(
      new Request(`http://localhost:8787/files/${fileKey}`),
      envNoR2,
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(getMediaRes.status).toBe(200);
    const bodyBytes = new Uint8Array(await getMediaRes.arrayBuffer());
    expect(bodyBytes.byteLength).toBe(75 * 1024);
    expect(bodyBytes[0]).toBe(0xff);
    expect(bodyBytes[1]).toBe(0xd8);

    await apiPost(
      {
        action: 'deleteExpense',
        email: 'admin@finstage.id',
        token: adminToken,
        id: 'EXP-D1-CHUNK'
      },
      { customEnv: envNoR2 }
    );

    const remainingChunks = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM media_chunks WHERE file_key = ?`
    )
      .bind(fileKey)
      .first<{ cnt: number }>();
    expect(Number(remainingChunks?.cnt)).toBe(0);
  });

  it('revokes old sessions on changePin and admin saveUser PIN reset', async () => {
    await ensureTestPic();
    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    const devA = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const devB = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const tokenA = devA.json.token as string;
    const tokenB = devB.json.token as string;

    // Ganti PIN dari Perangkat B -> token Perangkat A harus langsung hangus
    const chPin = await apiPost({
      action: 'changePin',
      email: 'pic.produksi@konser.id',
      token: tokenB,
      pinBaru: '2222'
    });
    expect(chPin.status).toBe(200);

    const checkA = await apiPost({
      action: 'getEvents',
      email: 'pic.produksi@konser.id',
      token: tokenA
    });
    expect(checkA.status).toBe(401);
    expect(checkA.json.code).toBe('SESSION_EXPIRED');

    const checkB = await apiPost({
      action: 'getEvents',
      email: 'pic.produksi@konser.id',
      token: tokenB
    });
    expect(checkB.status).toBe(200);

    // Admin reset PIN PIC -> token B juga ikut dicabut
    const resetRes = await apiPost({
      action: 'saveUser',
      email: 'admin@finstage.id',
      token: adminToken,
      target_email: 'pic.produksi@konser.id',
      nama: 'PIC Produksi',
      pin: '1111',
      peran: 'pic',
      bidang: 'Produksi'
    });
    expect(resetRes.status).toBe(200);

    const checkBAfterReset = await apiPost({
      action: 'getEvents',
      email: 'pic.produksi@konser.id',
      token: tokenB
    });
    expect(checkBAfterReset.status).toBe(401);
    expect(checkBAfterReset.json.code).toBe('SESSION_EXPIRED');
  });

  it('supports ocrReceipt, deleteModal, deleteAlokasi, and editExpense on inactive category', async () => {
    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    // 1. Add & delete modal and allocation
    const modAdd = await apiPost({
      action: 'addModal',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: 'EVT-DEFAULT',
      tanggal: '2026-12-01',
      nominal: 5_000_000,
      sumber: 'Salah Ketik'
    });
    expect(modAdd.status).toBe(200);
    const modDel = await apiPost({
      action: 'deleteModal',
      email: 'admin@finstage.id',
      token: adminToken,
      id: modAdd.json.id
    });
    expect(modDel.status).toBe(200);

    const alokAdd = await apiPost({
      action: 'addAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: 'EVT-DEFAULT',
      tanggal: '2026-12-01',
      bidang: 'Artis',
      nominal: 1_000_000
    });
    expect(alokAdd.status).toBe(200);
    const alokDel = await apiPost({
      action: 'deleteAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      id: alokAdd.json.id
    });
    expect(alokDel.status).toBe(200);

    // 2. Edit expense retains original category even after Admin deactivates it
    await apiPost({
      action: 'addCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: 'EVT-DEFAULT',
      bidang: 'Produksi',
      kategori: 'Kategori Sementara'
    });
    const bootRes = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: 'EVT-DEFAULT'
    });
    const cats = bootRes.json.categories as Array<{ id: number; kategori: string }>;
    const tempCat = cats.find((c) => c.kategori === 'Kategori Sementara');
    expect(tempCat).toBeTruthy();

    const expAdd = await apiPost({
      action: 'addExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: 'EVT-DEFAULT',
      client_id: 'EXP-INACTIVE-CAT',
      tanggal: '2026-12-02',
      bidang: 'Produksi',
      kategori: 'Kategori Sementara',
      nominal: 100_000,
      dibayar_dari: 'Kas Induk'
    });
    expect(expAdd.status).toBe(200);

    await apiPost({
      action: 'toggleCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      id: tempCat!.id,
      aktif: 'tidak'
    });

    const editInactive = await apiPost({
      action: 'editExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-INACTIVE-CAT',
      tanggal: '2026-12-02',
      bidang: 'Produksi',
      kategori: 'Kategori Sementara',
      vendor: 'Toko Revisi',
      keterangan: 'Nominal diperbaiki',
      nominal: 120_000
    });
    expect(editInactive.status).toBe(200);

    // 3. OCR Receipt with mocked AI & fallback 503 when AI is unbound
    const envMockAi = {
      ...env,
      AI: {
        run: async () => ({
          response: JSON.stringify({
            vendor: 'Toko Jaya Sound',
            tanggal: '2026-12-04',
            nominal: 175000,
            keterangan: 'Kabel XLR',
            kategori: 'Sound System & Lighting'
          })
        })
      }
    } as unknown as Env;

    const ocrOk = await apiPost(
      {
        action: 'ocrReceipt',
        email: 'admin@finstage.id',
        token: adminToken,
        event_id: 'EVT-DEFAULT',
        bidang: 'Produksi',
        imageBase64: makeJpegDataUrl(64)
      },
      { customEnv: envMockAi }
    );
    expect(ocrOk.status).toBe(200);
    const ocrData = ocrOk.json.data as Record<string, unknown>;
    expect(ocrData.vendor).toBe('Toko Jaya Sound');
    expect(ocrData.nominal).toBe(175000);
    expect(ocrData.kategori).toBe('Sound System & Lighting');

    const envNoAi = { ...env, AI: undefined } as unknown as Env;
    const ocrNoAi = await apiPost(
      {
        action: 'ocrReceipt',
        email: 'admin@finstage.id',
        token: adminToken,
        event_id: 'EVT-DEFAULT',
        bidang: 'Produksi',
        imageBase64: makeJpegDataUrl(64)
      },
      { customEnv: envNoAi }
    );
    expect(ocrNoAi.status).toBe(503);
  });

  it('supports Tahap 3 EO workflows: Kru bank info, batch reimburs with shared media refcount, cash return identity, RAB pagu, and Admin audit trail', async () => {
    await ensureTestPic();
    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    const picLogin = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const picToken = picLogin.json.token as string;

    // 1. Kru saves bank profile -> visible in userBanks and login response
    const bankSave = await apiPost({
      action: 'saveBankInfo',
      email: 'pic.produksi@konser.id',
      token: picToken,
      bank_nama: 'BCA',
      bank_rekening: '8877665544',
      bank_atas_nama: 'PIC Produksi Baam'
    });
    expect(bankSave.status).toBe(200);
    expect(bankSave.json.bank_nama).toBe('BCA');

    // Create dedicated test event
    const evRes = await apiPost({
      action: 'createEvent',
      email: 'admin@finstage.id',
      token: adminToken,
      nama_event: 'Tahap 3 EO Festival',
      tanggal_event: '2026-12-28'
    });
    const eventId = (evRes.json.event as { event_id: string }).event_id;

    // Seed modal & allocation
    await apiPost({
      action: 'addModal',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-20',
      nominal: 10_000_000,
      sumber: 'Modal Awal'
    });
    await apiPost({
      action: 'addAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-20',
      bidang: 'Produksi',
      nominal: 3_000_000
    });

    // 2. RAB / Pagu Anggaran per bidang
    const saveRabRes = await apiPost({
      action: 'saveBudget',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Produksi',
      pagu: 2_000_000
    });
    expect(saveRabRes.status).toBe(200);

    // PIC tries saveBudget -> 403
    const picRabFail = await apiPost({
      action: 'saveBudget',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      pagu: 9_999_999
    });
    expect(picRabFail.status).toBe(403);

    // 3. PIC adds 1 Kas PIC expense + 2 Dana Pribadi expenses, plus 1 Cash Return
    await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-T3-KAS',
      tanggal: '2026-12-21',
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      vendor: 'Rental Audio',
      nominal: 1_200_000,
      dibayar_dari: 'Kas PIC'
    });

    await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-T3-PRIB-1',
      tanggal: '2026-12-21',
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      vendor: 'Toko Kabel 1',
      nominal: 200_000,
      dibayar_dari: 'Pribadi'
    });

    await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-T3-PRIB-2',
      tanggal: '2026-12-21',
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      vendor: 'Toko Kabel 2',
      nominal: 300_000,
      dibayar_dari: 'Pribadi'
    });

    const retAdd = await apiPost({
      action: 'addCashReturn',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      tanggal: '2026-12-22',
      nominal: 500_000,
      catatan: 'Setor balik sisa kas produksi',
      buktiBase64: makeJpegDataUrl(48)
    });
    expect(retAdd.status).toBe(200);
    const returnId = retAdd.json.id as string;
    expect(typeof retAdd.json.bukti_url).toBe('string');

    // Verify bootstrap accounting identity & RAB & bank map before batch reimburse
    const adminBoot1 = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId
    });
    const d1 = adminBoot1.json.dashboard as Record<string, unknown>;
    expect(d1.totalSetorBalik).toBe(500_000);
    expect(d1.totalRab).toBe(2_000_000);
    expect(d1.sisaKasInduk).toBe(7_500_000); // 10M - 3M + 0.5M
    expect(d1.sisaEvent).toBe(8_800_000); // 10M - 1.2M
    const wallets1 = d1.picWallets as Array<{ bidang: string; disetorBalik: number; sisa: number }>;
    const sumPicSisa1 = wallets1.reduce((s, w) => s + w.sisa, 0);
    expect(Number(d1.sisaKasInduk) + sumPicSisa1).toBe(d1.sisaEvent);
    expect(wallets1[0].disetorBalik).toBe(500_000);
    expect(wallets1[0].sisa).toBe(1_300_000);

    const userBanks = adminBoot1.json.userBanks as Record<string, { bank_nama: string; bank_rekening: string }>;
    expect(userBanks['pic.produksi@konser.id'].bank_nama).toBe('BCA');
    expect(userBanks['pic.produksi@konser.id'].bank_rekening).toBe('8877665544');

    const rabList = d1.rabList as Array<{ bidang: string; realisasi: number; sisa: number; persen: number }>;
    expect(rabList.length).toBe(1);
    expect(rabList[0].realisasi).toBe(1_700_000); // 1.2M + 0.2M + 0.3M
    expect(rabList[0].sisa).toBe(300_000);
    expect(rabList[0].persen).toBe(85);

    const picBoot1 = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    const pd1 = picBoot1.json.dashboard as Record<string, unknown>;
    expect(pd1.disetorBalik).toBe(500_000);
    expect(pd1.sisaPic).toBe(1_300_000);
    expect((pd1.rabBidang as { pagu: number }).pagu).toBe(2_000_000);

    // 4. Batch reimburse 2 Pribadi items with 1 proof photo, verify ref-counted media retention on partial delete
    const batchRes = await apiPost({
      action: 'markReimbursedBatch',
      email: 'admin@finstage.id',
      token: adminToken,
      ids: ['EXP-T3-PRIB-1', 'EXP-T3-PRIB-2'],
      tgl_reimburs: '2026-12-23',
      buktiBase64: makeJpegDataUrl(64)
    });
    expect(batchRes.status).toBe(200);
    expect(batchRes.json.count).toBe(2);
    expect(batchRes.json.totalNominal).toBe(500_000);
    const sharedProofUrl = batchRes.json.bukti_reimburs_url as string;
    expect(sharedProofUrl).toContain('/files/');
    const sharedProofPath = new URL(sharedProofUrl).pathname;

    // Delete first expense -> shared proof file must STILL exist (EXP-T3-PRIB-2 references it)
    const del1 = await apiPost({
      action: 'deleteExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-T3-PRIB-1'
    });
    expect(del1.status).toBe(200);
    const proofFetchStillAlive = await SELF.fetch(`http://localhost:8787${sharedProofPath}`);
    expect(proofFetchStillAlive.status).toBe(200);

    // Delete second expense -> shared proof file should now be garbage collected
    const del2 = await apiPost({
      action: 'deleteExpense',
      email: 'admin@finstage.id',
      token: adminToken,
      id: 'EXP-T3-PRIB-2'
    });
    expect(del2.status).toBe(200);
    const proofFetchGone = await SELF.fetch(`http://localhost:8787${sharedProofPath}`);
    expect(proofFetchGone.status).toBe(404);

    // Delete cash return and RAB
    const retDel = await apiPost({
      action: 'deleteCashReturn',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: returnId
    });
    expect(retDel.status).toBe(200);

    const delRab = await apiPost({
      action: 'deleteBudget',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Produksi'
    });
    expect(delRab.status).toBe(200);

    // 5. Admin Audit Trail viewer vs PIC blocked
    const picAuditFail = await apiPost({
      action: 'getAuditLogs',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect(picAuditFail.status).toBe(403);

    const adminAudit = await apiPost({
      action: 'getAuditLogs',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      limit: 50
    });
    expect(adminAudit.status).toBe(200);
    const actions = (adminAudit.json.logs as Array<{ action: string }>).map((l) => l.action);
    expect(actions).toContain('saveBudget');
    expect(actions).toContain('addCashReturn');
    expect(actions).toContain('markReimbursedBatch');
    expect(actions).toContain('deleteCashReturn');
    expect(actions).toContain('deleteBudget');
  });

  it('supports Daftar Kebutuhan & Supervisi PIC (isolation, planning-only cash invariant, toggle, expense linking, atomic deleteExpense revert, and event lock)', async () => {
    const healthRes = await SELF.fetch('http://localhost:8787/api/health');
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.version).toBe(APP_VERSION);

    await ensureTestPic();

    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    const picLogin = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const picToken = picLogin.json.token as string;

    const evRes = await apiPost({
      action: 'createEvent',
      email: 'admin@finstage.id',
      token: adminToken,
      nama_event: 'Kebutuhan Supervisi Test Event',
      tanggal_event: '2026-12-30'
    });
    expect(evRes.status).toBe(200);
    const eventId = (evRes.json.event as { event_id: string }).event_id;

    await apiPost({
      action: 'addModal',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-20',
      nominal: 10_000_000,
      sumber: 'Modal Awal'
    });
    await apiPost({
      action: 'addAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-20',
      bidang: 'Produksi',
      nominal: 3_000_000
    });

    // Admin adds needs for Produksi & Artis
    const needAdminProd = await apiPost({
      action: 'addNeed',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      nama_item: 'Mixer Digital 32ch',
      estimasi_biaya: 2_500_000,
      catatan: 'Titipan bendahara'
    });
    expect(needAdminProd.status).toBe(200);
    const needProdAdminId = needAdminProd.json.id as string;

    const needAdminArtis = await apiPost({
      action: 'addNeed',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Artis',
      kategori: 'Fee Pengisi Acara',
      nama_item: 'Rider Artis Utama',
      estimasi_biaya: 4_000_000
    });
    expect(needAdminArtis.status).toBe(200);
    const needArtisId = needAdminArtis.json.id as string;

    // PIC adds own need for Produksi -> 200; PIC tries adding for Artis -> 403
    const needPicProd = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      kategori: 'Panggung & Rigging',
      nama_item: 'Kabel XLR 10m',
      estimasi_biaya: 500_000
    });
    expect(needPicProd.status).toBe(200);
    const needProdPicId = needPicProd.json.id as string;

    const picCrossAddFail = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Artis',
      nama_item: 'Item Ilegal Lintas Bidang',
      estimasi_biaya: 100_000
    });
    expect(picCrossAddFail.status).toBe(403);

    // Bootstrap isolation + planning-only cash invariant (estimasi_biaya must NOT reduce cash)
    const picBoot1 = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect(picBoot1.status).toBe(200);
    const picNeeds1 = picBoot1.json.needs as Array<{ id: string; bidang: string; status: string }>;
    expect(picNeeds1.length).toBe(2);
    expect(picNeeds1.every((n) => n.bidang === 'Produksi')).toBe(true);
    expect((picBoot1.json.dashboard as Record<string, unknown>).sisaPic).toBe(3_000_000);

    const adminBoot1 = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId
    });
    expect(adminBoot1.status).toBe(200);
    const adminNeeds1 = adminBoot1.json.needs as Array<{ id: string; bidang: string }>;
    expect(adminNeeds1.length).toBe(3);
    const adminDash1 = adminBoot1.json.dashboard as Record<string, unknown>;
    expect(adminDash1.sisaEvent).toBe(10_000_000);
    expect(adminDash1.sisaBersihEvent).toBe(10_000_000);
    expect(adminDash1.sisaKasInduk).toBe(7_000_000);

    // PIC cannot toggle, delete, or shop Artis need -> 403
    const picToggleCross = await apiPost({
      action: 'toggleNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: needArtisId
    });
    expect(picToggleCross.status).toBe(403);

    const picDelCross = await apiPost({
      action: 'deleteNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: needArtisId
    });
    expect(picDelCross.status).toBe(403);

    const picShopCross = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      tanggal: '2026-12-22',
      bidang: 'Produksi',
      kategori: 'Sound System & Lighting',
      nominal: 100_000,
      dibayar_dari: 'Kas PIC',
      need_id: needArtisId
    });
    expect(picShopCross.status).toBe(403);

    // Toggle LISTED -> COMPLETE and verify LISTED items sort first in getBootstrap
    const toggleToDone = await apiPost({
      action: 'toggleNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: needProdPicId
    });
    expect(toggleToDone.status).toBe(200);
    expect(toggleToDone.json.status).toBe('COMPLETE');

    const picBootSorted = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    const sortedNeeds = picBootSorted.json.needs as Array<{ id: string; status: string }>;
    expect(sortedNeeds[0].id).toBe(needProdAdminId);
    expect(sortedNeeds[0].status).toBe('LISTED');
    expect(sortedNeeds[1].id).toBe(needProdPicId);
    expect(sortedNeeds[1].status).toBe('COMPLETE');

    const toggleBackListed = await apiPost({
      action: 'toggleNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: needProdPicId
    });
    expect(toggleBackListed.status).toBe(200);
    expect(toggleBackListed.json.status).toBe('LISTED');

    // addExpense with need_id marks need COMPLETE + sets expense_id + reduces real cash
    const linkedExp = await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      client_id: 'EXP-NEED-LINK-1',
      tanggal: '2026-12-23',
      bidang: 'Produksi',
      kategori: 'Panggung & Rigging',
      keterangan: 'Kabel XLR 10m',
      nominal: 450_000,
      dibayar_dari: 'Kas PIC',
      need_id: needProdPicId
    });
    expect(linkedExp.status).toBe(200);
    expect(linkedExp.json.id).toBe('EXP-NEED-LINK-1');

    const picBootAfterShop = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect((picBootAfterShop.json.dashboard as Record<string, unknown>).sisaPic).toBe(2_550_000);
    const linkedNeedAfterShop = (
      picBootAfterShop.json.needs as Array<{ id: string; status: string; expense_id: string }>
    ).find((n) => n.id === needProdPicId);
    expect(linkedNeedAfterShop?.status).toBe('COMPLETE');
    expect(linkedNeedAfterShop?.expense_id).toBe('EXP-NEED-LINK-1');

    // deleteExpense on linked expense atomically reverts need back to LISTED and clears expense_id
    const delLinkedExp = await apiPost({
      action: 'deleteExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: 'EXP-NEED-LINK-1'
    });
    expect(delLinkedExp.status).toBe(200);

    const picBootAfterDelExp = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect((picBootAfterDelExp.json.dashboard as Record<string, unknown>).sisaPic).toBe(3_000_000);
    const revertedNeed = (
      picBootAfterDelExp.json.needs as Array<{ id: string; status: string; expense_id: string }>
    ).find((n) => n.id === needProdPicId);
    expect(revertedNeed?.status).toBe('LISTED');
    expect(revertedNeed?.expense_id).toBe('');

    // deleteNeed removes item cleanly
    const delNeedRes = await apiPost({
      action: 'deleteNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: needProdPicId
    });
    expect(delNeedRes.status).toBe(200);

    // jumlah validation & persistence on addNeed + editNeed via PATCH/PUT
    const badQtyZero = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      nama_item: 'Bad Qty Zero',
      jumlah: 0
    });
    expect(badQtyZero.status).toBe(400);

    const badQtyFloat = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      nama_item: 'Bad Qty Float',
      jumlah: 1.5
    });
    expect(badQtyFloat.status).toBe(400);

    const badSatuanTooLong = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      nama_item: 'Satuan Terlalu Panjang',
      jumlah: 1,
      satuan: 'satuan-yang-sangat-panjang-melebihi-batas'
    });
    expect(badSatuanTooLong.status).toBe(400);

    const addQtyNeed = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      kategori: 'Panggung & Rigging',
      nama_item: 'Mic Wireless Set',
      jumlah: 3,
      satuan: 'pax',
      estimasi_biaya: 600_000,
      catatan: '3 pax'
    });
    expect(addQtyNeed.status).toBe(200);
    const needQtyId = addQtyNeed.json.id as string;
    expect((addQtyNeed.json.need as { jumlah: number; satuan: string }).jumlah).toBe(3);
    expect((addQtyNeed.json.need as { jumlah: number; satuan: string }).satuan).toBe('pax');

    const editNeedPatch = await apiPost(
      {
        action: 'editNeed',
        email: 'pic.produksi@konser.id',
        token: picToken,
        id: needQtyId,
        bidang: 'Produksi',
        kategori: 'Sound System & Lighting',
        nama_item: 'Mic Wireless Pro',
        jumlah: 5,
        satuan: 'day',
        estimasi_biaya: 750_000,
        catatan: 'Upgrade 5 day'
      },
      { method: 'PATCH' }
    );
    expect(editNeedPatch.status).toBe(200);
    expect(editNeedPatch.json.ok).toBe(true);
    expect((editNeedPatch.json.need as { jumlah: number; satuan: string; nama_item: string }).jumlah).toBe(5);
    expect((editNeedPatch.json.need as { jumlah: number; satuan: string; nama_item: string }).satuan).toBe('day');
    expect((editNeedPatch.json.need as { jumlah: number; nama_item: string }).nama_item).toBe(
      'Mic Wireless Pro'
    );

    const badEditQtyPut = await apiPost(
      {
        action: 'updateNeed',
        email: 'pic.produksi@konser.id',
        token: picToken,
        id: needQtyId,
        nama_item: 'Mic Wireless Pro',
        jumlah: 0
      },
      { method: 'PUT' }
    );
    expect(badEditQtyPut.status).toBe(400);

    const picEditCrossFail = await apiPost(
      {
        action: 'editNeed',
        email: 'pic.produksi@konser.id',
        token: picToken,
        id: needArtisId,
        bidang: 'Artis',
        nama_item: 'Cross Edit Blocked',
        jumlah: 2
      },
      { method: 'PATCH' }
    );
    expect(picEditCrossFail.status).toBe(403);

    const bootAfterEdit = await apiPost({
      action: 'getBootstrap',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId
    });
    expect(bootAfterEdit.status).toBe(200);
    const bootNeedsAfterEdit = bootAfterEdit.json.needs as Array<{
      id: string;
      jumlah: number;
      satuan: string;
      nama_item: string;
      estimasi_biaya: number;
    }>;
    const editedItem = bootNeedsAfterEdit.find((n) => n.id === needQtyId);
    expect(editedItem?.jumlah).toBe(5);
    expect(editedItem?.satuan).toBe('day');
    expect(editedItem?.nama_item).toBe('Mic Wireless Pro');
    expect(editedItem?.estimasi_biaya).toBe(750_000);
    const defaultQtyItem = bootNeedsAfterEdit.find((n) => n.id === needProdAdminId);
    expect(defaultQtyItem?.jumlah).toBe(1);
    expect(defaultQtyItem?.satuan).toBe('pcs');

    // Event Lock: locked event rejects addNeed, editNeed, toggleNeed, deleteNeed -> 403
    await apiPost({
      action: 'setEventStatus',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      status: 'selesai'
    });

    const lockAdd = await apiPost({
      action: 'addNeed',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Produksi',
      nama_item: 'Blocked Item'
    });
    expect(lockAdd.status).toBe(403);

    const lockEdit = await apiPost(
      {
        action: 'editNeed',
        email: 'admin@finstage.id',
        token: adminToken,
        id: needProdAdminId,
        nama_item: 'Blocked Edit',
        jumlah: 2
      },
      { method: 'PATCH' }
    );
    expect(lockEdit.status).toBe(403);

    const lockToggle = await apiPost({
      action: 'toggleNeed',
      email: 'admin@finstage.id',
      token: adminToken,
      id: needProdAdminId
    });
    expect(lockToggle.status).toBe(403);

    const lockDel = await apiPost({
      action: 'deleteNeed',
      email: 'admin@finstage.id',
      token: adminToken,
      id: needProdAdminId
    });
    expect(lockDel.status).toBe(403);
  });

  it('enforces PIC bidang isolation on addCategory, handles inactive duplicates, and supports new bidang creation', async () => {
    await ensureTestPic();
    const adminLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    const adminToken = adminLogin.json.token as string;

    const picLogin = await apiPost({
      action: 'login',
      email: 'pic.produksi@konser.id',
      pin: '1111'
    });
    const picToken = picLogin.json.token as string;

    const evRes = await apiPost({
      action: 'createEvent',
      email: 'admin@finstage.id',
      token: adminToken,
      nama_event: 'Category Bidang Test Event',
      tanggal_event: '2026-12-31'
    });
    const eventId = (evRes.json.event as { event_id: string }).event_id;

    // Admin creates brand-new Bidang + Kategori
    const addNewBidangCat = await apiPost({
      action: 'addCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'Dekorasi',
      kategori: 'Backdrop Panggung'
    });
    expect(addNewBidangCat.status).toBe(200);
    expect(addNewBidangCat.json.ok).toBe(true);
    expect(addNewBidangCat.json.bidang).toBe('Dekorasi');
    expect(addNewBidangCat.json.kategori).toBe('Backdrop Panggung');

    // Verify new bidang + kategori appears in getBootstrap
    const bootRes = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId
    });
    const cats = bootRes.json.categories as Array<{ id: number; bidang: string; kategori: string }>;
    expect(cats.some((c) => c.bidang === 'Dekorasi' && c.kategori === 'Backdrop Panggung')).toBe(true);

    // PIC tries adding category to another bidang -> 403
    const picCrossCat = await apiPost({
      action: 'addCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Artis',
      kategori: 'Ilegal Lintas Bidang'
    });
    expect(picCrossCat.status).toBe(403);

    // PIC adds category for their own bidang -> 200
    const picOwnCat = await apiPost({
      action: 'addCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      kategori: 'Rigging Tambahan'
    });
    expect(picOwnCat.status).toBe(200);
    const createdCatId = picOwnCat.json.id as number;
    expect(createdCatId).toBeGreaterThan(0);

    // Admin deactivates category, then duplicate insert reports inactive hint (409)
    await apiPost({
      action: 'toggleCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      id: createdCatId,
      aktif: 'tidak'
    });

    const dupInactive = await apiPost({
      action: 'addCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      bidang: 'produksi',
      kategori: 'rigging tambahan'
    });
    expect(dupInactive.status).toBe(409);
    expect(String(dupInactive.json.error || '').toLowerCase()).toContain('nonaktif');

    // Reactivate, add a need + expense using that category, then test editCategory sync & PIC isolation
    await apiPost({
      action: 'toggleCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      id: createdCatId,
      aktif: 'ya'
    });

    const needUsingCat = await apiPost({
      action: 'addNeed',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      bidang: 'Produksi',
      kategori: 'Rigging Tambahan',
      nama_item: 'Chain Hoist',
      jumlah: 2,
      satuan: 'unit'
    });
    expect(needUsingCat.status).toBe(200);

    await apiPost({
      action: 'addAlokasi',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      tanggal: '2026-12-20',
      bidang: 'Produksi',
      nominal: 500_000,
      catatan: 'Modal Test'
    });
    await apiPost({
      action: 'addExpense',
      email: 'pic.produksi@konser.id',
      token: picToken,
      event_id: eventId,
      tanggal: '2026-12-21',
      bidang: 'Produksi',
      kategori: 'Rigging Tambahan',
      nominal: 100_000,
      dibayar_dari: 'Kas PIC'
    });

    // PIC cannot edit or delete category belonging to Dekorasi -> 403
    const dekorasiCat = cats.find((c) => c.bidang === 'Dekorasi');
    expect(dekorasiCat?.id).toBeGreaterThan(0);
    const picEditOtherFail = await apiPost({
      action: 'editCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: dekorasiCat!.id,
      kategori: 'Hacked'
    });
    expect(picEditOtherFail.status).toBe(403);

    const picDeleteOtherFail = await apiPost({
      action: 'deleteCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: dekorasiCat!.id
    });
    expect(picDeleteOtherFail.status).toBe(403);

    // PIC edits own bidang category -> 200 and cascades rename to kebutuhan_pic and expenses
    const picEditOwnCat = await apiPost({
      action: 'editCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: createdCatId,
      bidang: 'Produksi',
      kategori: 'Rigging & Truss Pro'
    });
    expect(picEditOwnCat.status).toBe(200);
    expect(picEditOwnCat.json.kategori).toBe('Rigging & Truss Pro');

    const bootAfterCatEdit = await apiPost({
      action: 'getBootstrap',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId
    });
    const editedNeedCat = (
      bootAfterCatEdit.json.needs as Array<{ id: string; kategori: string }>
    ).find((n) => n.id === (needUsingCat.json.id as string));
    expect(editedNeedCat?.kategori).toBe('Rigging & Truss Pro');
    const editedExpCat = (bootAfterCatEdit.json.expenses as Array<{ kategori: string }>).find(
      (e) => e.kategori === 'Rigging & Truss Pro'
    );
    expect(editedExpCat?.kategori).toBe('Rigging & Truss Pro');

    // Duplicate rename returns 409
    const picDupRename = await apiPost({
      action: 'editCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: createdCatId,
      bidang: 'Produksi',
      kategori: 'Panggung & Rigging'
    });
    expect(picDupRename.status).toBe(409);

    // PIC deletes own category -> 200
    const picDelOwnCat = await apiPost({
      action: 'deleteCategory',
      email: 'pic.produksi@konser.id',
      token: picToken,
      id: createdCatId
    });
    expect(picDelOwnCat.status).toBe(200);

    // Locked event blocks editCategory and deleteCategory -> 403
    await apiPost({
      action: 'setEventStatus',
      email: 'admin@finstage.id',
      token: adminToken,
      event_id: eventId,
      status: 'selesai'
    });
    const lockEditCat = await apiPost({
      action: 'editCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      id: dekorasiCat!.id,
      kategori: 'Locked'
    });
    expect(lockEditCat.status).toBe(403);
    const lockDelCat = await apiPost({
      action: 'deleteCategory',
      email: 'admin@finstage.id',
      token: adminToken,
      id: dekorasiCat!.id
    });
    expect(lockDelCat.status).toBe(403);
  });

  it('protects Super Admin admin@finstage.id, blocks admin self-lockout, and supports toggleUserStatus and deleteUser', async () => {
    const superLogin = await apiPost({
      action: 'login',
      email: 'admin@finstage.id',
      pin: '0123'
    });
    expect(superLogin.status).toBe(200);
    const superToken = superLogin.json.token as string;
    expect((superLogin.json.user as Record<string, unknown>).is_super_admin).toBe(true);

    // Create secondary admin and test PIC via saveUser
    const createAdmin2 = await apiPost({
      action: 'saveUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'admin2@finstage.id',
      nama: 'Admin Kedua',
      peran: 'admin',
      bidang: 'Semua',
      pin: '2222',
      aktif: 'ya'
    });
    expect(createAdmin2.status).toBe(200);

    const createPic = await apiPost({
      action: 'saveUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'pic.p0test@finstage.id',
      nama: 'PIC Uji P0',
      peran: 'pic',
      bidang: 'Produksi',
      pin: '1111',
      aktif: 'ya'
    });
    expect(createPic.status).toBe(200);

    // Verify getUsers lists Super Admin first with is_super_admin flag
    const usersRes = await apiPost({
      action: 'getUsers',
      email: 'admin@finstage.id',
      token: superToken
    });
    expect(usersRes.status).toBe(200);
    const usersList = usersRes.json.users as Array<Record<string, unknown>>;
    expect(usersList[0].email).toBe('admin@finstage.id');
    expect(usersList[0].is_super_admin).toBe(true);

    const admin2Login = await apiPost({
      action: 'login',
      email: 'admin2@finstage.id',
      pin: '2222'
    });
    expect(admin2Login.status).toBe(200);
    const admin2Token = admin2Login.json.token as string;
    expect((admin2Login.json.user as Record<string, unknown>).is_super_admin).toBe(false);

    // Super Admin cannot be deleted, deactivated, demoted, or modified by secondary admin
    const delSuperBySelf = await apiPost({
      action: 'deleteUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'admin@finstage.id'
    });
    expect(delSuperBySelf.status).toBe(403);

    const delSuperByAdmin2 = await apiPost({
      action: 'deleteUser',
      email: 'admin2@finstage.id',
      token: admin2Token,
      target_email: 'admin@finstage.id'
    });
    expect(delSuperByAdmin2.status).toBe(403);

    const deactSuper = await apiPost({
      action: 'toggleUserStatus',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'admin@finstage.id',
      aktif: 'tidak'
    });
    expect(deactSuper.status).toBe(403);

    const demoteSuper = await apiPost({
      action: 'saveUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'admin@finstage.id',
      nama: 'Admin Utama',
      peran: 'pic',
      bidang: 'Produksi',
      aktif: 'ya'
    });
    expect(demoteSuper.status).toBe(403);

    const modifySuperByAdmin2 = await apiPost({
      action: 'saveUser',
      email: 'admin2@finstage.id',
      token: admin2Token,
      target_email: 'admin@finstage.id',
      nama: 'Dibajak',
      peran: 'admin',
      bidang: 'Semua',
      aktif: 'ya'
    });
    expect(modifySuperByAdmin2.status).toBe(403);

    // Secondary admin cannot deactivate or delete themselves
    const selfDeact = await apiPost({
      action: 'toggleUserStatus',
      email: 'admin2@finstage.id',
      token: admin2Token,
      target_email: 'admin2@finstage.id',
      aktif: 'tidak'
    });
    expect(selfDeact.status).toBe(403);

    const selfDelete = await apiPost({
      action: 'deleteUser',
      email: 'admin2@finstage.id',
      token: admin2Token,
      target_email: 'admin2@finstage.id'
    });
    expect(selfDelete.status).toBe(403);

    // toggleUserStatus deactivates PIC, revokes active session, blocks login, and restores when reactivated
    const picLogin1 = await apiPost({
      action: 'login',
      email: 'pic.p0test@finstage.id',
      pin: '1111'
    });
    expect(picLogin1.status).toBe(200);
    const picToken1 = picLogin1.json.token as string;

    const deactPic = await apiPost({
      action: 'toggleUserStatus',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'pic.p0test@finstage.id',
      aktif: 'tidak'
    });
    expect(deactPic.status).toBe(200);

    const revokedSession = await apiPost({
      action: 'getBootstrap',
      email: 'pic.p0test@finstage.id',
      token: picToken1
    });
    expect(revokedSession.status).toBe(401);
    expect(revokedSession.json.code).toBe('SESSION_EXPIRED');

    const blockedLogin = await apiPost({
      action: 'login',
      email: 'pic.p0test@finstage.id',
      pin: '1111'
    });
    expect(blockedLogin.status).toBe(401);

    const reactPic = await apiPost({
      action: 'toggleUserStatus',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'pic.p0test@finstage.id',
      aktif: 'ya'
    });
    expect(reactPic.status).toBe(200);

    const picLogin2 = await apiPost({
      action: 'login',
      email: 'pic.p0test@finstage.id',
      pin: '1111'
    });
    expect(picLogin2.status).toBe(200);
    const picToken2 = picLogin2.json.token as string;

    // deleteUser removes PIC, revokes session, writes audit log, and returns 404 on repeat delete
    const delPic = await apiPost({
      action: 'deleteUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'pic.p0test@finstage.id'
    });
    expect(delPic.status).toBe(200);

    const postDeleteCall = await apiPost({
      action: 'getBootstrap',
      email: 'pic.p0test@finstage.id',
      token: picToken2
    });
    expect(postDeleteCall.status).toBe(401);

    const deletedRow = await env.DB.prepare(`SELECT email FROM users WHERE email = 'pic.p0test@finstage.id'`).first();
    expect(deletedRow).toBeNull();

    const auditRow = await env.DB.prepare(
      `SELECT action, target_id FROM audit_logs WHERE action = 'deleteUser' AND target_id = 'pic.p0test@finstage.id'`
    ).first<{ action: string; target_id: string }>();
    expect(auditRow?.action).toBe('deleteUser');

    const delPicAgain = await apiPost({
      action: 'deleteUser',
      email: 'admin@finstage.id',
      token: superToken,
      target_email: 'pic.p0test@finstage.id'
    });
    expect(delPicAgain.status).toBe(404);
  });
});



