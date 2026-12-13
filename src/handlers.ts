import { getAccessibleEvents, revokeAllUserSessions } from './auth.js';
import { generatePrefixedId, hashPinPbkdf2 } from './crypto.js';
import { deleteMediaByUrl, saveMediaImage, StorageValidationError } from './storage.js';
import { SUPER_ADMIN_EMAIL } from './types.js';
import type { ApiRequestPayload, ApiResponse, EventRecord, UserRecord } from './types.js';

function isSuperAdminEmail(email: string): boolean {
  return email.trim().toLowerCase() === SUPER_ADMIN_EMAIL;
}

export interface HandlerResult {
  status: number;
  body: ApiResponse;
}

export interface NeedRecord {
  id: string;
  event_id: string;
  bidang: string;
  kategori: string;
  nama_item: string;
  jumlah: number;
  satuan: string;
  estimasi_biaya: number;
  status: 'LISTED' | 'COMPLETE';
  expense_id: string;
  catatan: string;
  dibuat_oleh: string;
  dibuat: string;
}

function isValidIsoDate(val: string): boolean {
  const m = val.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

async function logAudit(
  db: D1Database,
  opts: {
    eventId?: string;
    actorEmail: string;
    action: string;
    targetId?: string;
    detail?: Record<string, unknown>;
  }
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_logs (event_id, actor_email, action, target_id, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      opts.eventId || '',
      opts.actorEmail,
      opts.action,
      opts.targetId || '',
      JSON.stringify(opts.detail || {}),
      new Date().toISOString()
    )
    .run();
}

async function getEventAccess(
  db: D1Database,
  user: UserRecord,
  eventId: string
): Promise<{ ok: true; event: EventRecord } | { ok: false; result: HandlerResult }> {
  const eid = eventId.trim();
  if (!eid) {
    return {
      ok: false,
      result: { status: 400, body: { ok: false, error: 'Event belum dipilih.' } }
    };
  }

  const ev = await db
    .prepare(
      `SELECT event_id, nama_event, tanggal_event, status
       FROM events
       WHERE event_id = ?`
    )
    .bind(eid)
    .first<EventRecord>();

  if (!ev) {
    return {
      ok: false,
      result: { status: 404, body: { ok: false, error: 'Event tidak ditemukan.' } }
    };
  }

  if (user.peran !== 'admin') {
    const memberCount = await db
      .prepare(`SELECT COUNT(*) AS cnt FROM event_members WHERE event_id = ?`)
      .bind(eid)
      .first<{ cnt: number }>();

    if (memberCount && Number(memberCount.cnt) > 0) {
      const assigned = await db
        .prepare(`SELECT 1 AS ok FROM event_members WHERE event_id = ? AND email = ?`)
        .bind(eid, user.email)
        .first<{ ok: number }>();
      if (!assigned) {
        return {
          ok: false,
          result: {
            status: 403,
            body: { ok: false, error: 'Anda tidak memiliki akses ke event ini.' }
          }
        };
      }
    }
  }

  return { ok: true, event: ev };
}

function assertEventWritable(event: EventRecord): HandlerResult | null {
  if (event.status === 'selesai') {
    return {
      status: 403,
      body: {
        ok: false,
        code: 'EVENT_LOCKED',
        error: 'Event sudah selesai & dikunci. Perubahan data tidak diizinkan.'
      }
    };
  }
  return null;
}

export async function handleGetEvents(
  db: D1Database,
  user: UserRecord
): Promise<HandlerResult> {
  const events = await getAccessibleEvents(db, user);
  return {
    status: 200,
    body: {
      ok: true,
      user,
      events
    }
  };
}

export async function handleCreateEvent(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat membuat event.' } };
  }

  const nama = String(req.nama_event || '').trim();
  const tanggal = String(req.tanggal_event || '').trim();
  const salinKat = req.salin_kategori !== false;

  if (!nama || !isValidIsoDate(tanggal)) {
    return {
      status: 400,
      body: { ok: false, error: 'Nama event dan tanggal (YYYY-MM-DD) wajib diisi.' }
    };
  }

  const eventId = generatePrefixedId('EVT');
  const nowIso = new Date().toISOString();

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO events (event_id, nama_event, tanggal_event, status, created_at)
         VALUES (?, ?, ?, 'aktif', ?)`
      )
      .bind(eventId, nama, tanggal, nowIso)
  ];

  if (salinKat) {
    const defaults: Array<[string, string]> = [
      ['Produksi', 'Sound System & Lighting'],
      ['Produksi', 'Panggung & Rigging'],
      ['Artis', 'Fee Pengisi Acara'],
      ['Artis', 'Akomodasi & Transportasi'],
      ['Promosi', 'Iklan Media Sosial'],
      ['Promosi', 'Cetak Poster & Tiket'],
      ['Konsumsi', 'Makan Kru & Panitia'],
      ['Keamanan', 'Petugas Keamanan & Izin']
    ];
    for (const [bidang, kategori] of defaults) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO categories (event_id, bidang, kategori, aktif) VALUES (?, ?, ?, 'ya')`
          )
          .bind(eventId, bidang, kategori)
      );
    }
  }

  await db.batch(stmts);
  await logAudit(db, {
    eventId,
    actorEmail: user.email,
    action: 'createEvent',
    targetId: eventId,
    detail: { nama, tanggal }
  });

  return {
    status: 200,
    body: {
      ok: true,
      event: {
        event_id: eventId,
        nama_event: nama,
        tanggal_event: tanggal,
        status: 'aktif'
      }
    }
  };
}

export async function handleSetEventStatus(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya admin yang dapat mengunci atau membuka event.' }
    };
  }

  const eventId = String(req.event_id || '').trim();
  const nextStatus = String(req.status || '').trim().toLowerCase();
  if (!eventId || (nextStatus !== 'aktif' && nextStatus !== 'selesai')) {
    return {
      status: 400,
      body: { ok: false, error: 'Event ID dan status (aktif/selesai) wajib valid.' }
    };
  }

  const res = await db
    .prepare(`UPDATE events SET status = ? WHERE event_id = ?`)
    .bind(nextStatus, eventId)
    .run();

  if (!res.meta.changes) {
    return { status: 404, body: { ok: false, error: 'Event tidak ditemukan.' } };
  }

  await logAudit(db, {
    eventId,
    actorEmail: user.email,
    action: 'setEventStatus',
    targetId: eventId,
    detail: { status: nextStatus }
  });

  return { status: 200, body: { ok: true, event_id: eventId, status: nextStatus } };
}

export async function handleGetBootstrap(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const event = access.event;
  const eid = event.event_id;
  const isAdmin = user.peran === 'admin';

  const catSql = isAdmin
    ? db
        .prepare(
          `SELECT id, bidang, kategori, aktif
           FROM categories
           WHERE event_id = ?
           ORDER BY bidang ASC, kategori ASC`
        )
        .bind(eid)
    : db
        .prepare(
          `SELECT id, bidang, kategori, aktif
           FROM categories
           WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND aktif = 'ya'
           ORDER BY kategori ASC`
        )
        .bind(eid, user.bidang);

  const expSql = isAdmin
    ? db
        .prepare(
          `SELECT id, event_id, tanggal, bidang, kategori, keterangan, vendor, nominal,
                  dibayar_dari, reimburs, tgl_reimburs, bukti_reimburs_url, nota_url, oleh
           FROM expenses
           WHERE event_id = ?
           ORDER BY tanggal DESC, created_at DESC`
        )
        .bind(eid)
    : db
        .prepare(
          `SELECT id, event_id, tanggal, bidang, kategori, keterangan, vendor, nominal,
                  dibayar_dari, reimburs, tgl_reimburs, bukti_reimburs_url, nota_url, oleh
           FROM expenses
           WHERE event_id = ? AND bidang = ? COLLATE NOCASE
           ORDER BY tanggal DESC, created_at DESC`
        )
        .bind(eid, user.bidang);

  const [catRes, modalRes, alokRes, returnRes, budgetRes, expRes, userBankRes, needsRes] =
    await Promise.all([
      catSql.all<{ id: number; bidang: string; kategori: string; aktif: string }>(),
      db
        .prepare(
          `SELECT id, tanggal, nominal, sumber, catatan, oleh
           FROM modals
           WHERE event_id = ?
           ORDER BY tanggal DESC, created_at DESC`
        )
        .bind(eid)
        .all<{
          id: string;
          tanggal: string;
          nominal: number;
          sumber: string;
          catatan: string;
          oleh: string;
        }>(),
      isAdmin
        ? db
            .prepare(
              `SELECT id, tanggal, bidang, nominal, catatan, oleh
               FROM allocations
               WHERE event_id = ?
               ORDER BY tanggal DESC, created_at DESC`
            )
            .bind(eid)
            .all<{
              id: string;
              tanggal: string;
              bidang: string;
              nominal: number;
              catatan: string;
              oleh: string;
            }>()
        : db
            .prepare(
              `SELECT id, tanggal, bidang, nominal, catatan, oleh
               FROM allocations
               WHERE event_id = ? AND bidang = ? COLLATE NOCASE
               ORDER BY tanggal DESC, created_at DESC`
            )
            .bind(eid, user.bidang)
            .all<{
              id: string;
              tanggal: string;
              bidang: string;
              nominal: number;
              catatan: string;
              oleh: string;
            }>(),
      isAdmin
        ? db
            .prepare(
              `SELECT id, tanggal, bidang, nominal, catatan, bukti_url, oleh
               FROM cash_returns
               WHERE event_id = ?
               ORDER BY tanggal DESC, created_at DESC`
            )
            .bind(eid)
            .all<{
              id: string;
              tanggal: string;
              bidang: string;
              nominal: number;
              catatan: string;
              bukti_url: string;
              oleh: string;
            }>()
        : db
            .prepare(
              `SELECT id, tanggal, bidang, nominal, catatan, bukti_url, oleh
               FROM cash_returns
               WHERE event_id = ? AND bidang = ? COLLATE NOCASE
               ORDER BY tanggal DESC, created_at DESC`
            )
            .bind(eid, user.bidang)
            .all<{
              id: string;
              tanggal: string;
              bidang: string;
              nominal: number;
              catatan: string;
              bukti_url: string;
              oleh: string;
            }>(),
      isAdmin
        ? db
            .prepare(
              `SELECT bidang, pagu, updated_by, updated_at
               FROM budgets
               WHERE event_id = ?
               ORDER BY bidang ASC`
            )
            .bind(eid)
            .all<{ bidang: string; pagu: number; updated_by: string; updated_at: string }>()
        : db
            .prepare(
              `SELECT bidang, pagu, updated_by, updated_at
               FROM budgets
               WHERE event_id = ? AND bidang = ? COLLATE NOCASE`
            )
            .bind(eid, user.bidang)
            .all<{ bidang: string; pagu: number; updated_by: string; updated_at: string }>(),
      expSql.all<{
        id: string;
        event_id: string;
        tanggal: string;
        bidang: string;
        kategori: string;
        keterangan: string;
        vendor: string;
        nominal: number;
        dibayar_dari: string;
        reimburs: string;
        tgl_reimburs: string;
        bukti_reimburs_url: string;
        nota_url: string;
        oleh: string;
      }>(),
      isAdmin
        ? db
            .prepare(
              `SELECT LOWER(email) AS email, nama, bank_nama, bank_rekening, bank_atas_nama
               FROM users`
            )
            .all<{
              email: string;
              nama: string;
              bank_nama: string;
              bank_rekening: string;
              bank_atas_nama: string;
            }>()
        : db
            .prepare(
              `SELECT LOWER(email) AS email, nama, bank_nama, bank_rekening, bank_atas_nama
               FROM users
               WHERE email = ?`
            )
            .bind(user.email)
            .all<{
              email: string;
              nama: string;
              bank_nama: string;
              bank_rekening: string;
              bank_atas_nama: string;
            }>(),
      isAdmin
        ? db
            .prepare(
              `SELECT id, event_id, bidang, kategori, nama_item, COALESCE(jumlah, 1) AS jumlah,
                      COALESCE(NULLIF(satuan, ''), 'pcs') AS satuan, estimasi_biaya, status,
                      expense_id, catatan, dibuat_oleh, dibuat
               FROM kebutuhan_pic
               WHERE event_id = ?
               ORDER BY CASE WHEN status = 'LISTED' THEN 0 ELSE 1 END ASC, dibuat DESC`
            )
            .bind(eid)
            .all<NeedRecord>()
        : db
            .prepare(
              `SELECT id, event_id, bidang, kategori, nama_item, COALESCE(jumlah, 1) AS jumlah,
                      COALESCE(NULLIF(satuan, ''), 'pcs') AS satuan, estimasi_biaya, status,
                      expense_id, catatan, dibuat_oleh, dibuat
               FROM kebutuhan_pic
               WHERE event_id = ? AND bidang = ? COLLATE NOCASE
               ORDER BY CASE WHEN status = 'LISTED' THEN 0 ELSE 1 END ASC, dibuat DESC`
            )
            .bind(eid, user.bidang)
            .all<NeedRecord>()
    ]);

  const categories = (catRes.results || []).map((c) => ({
    id: c.id,
    rowIndex: c.id,
    bidang: c.bidang.trim(),
    kategori: c.kategori.trim(),
    aktif: c.aktif.trim().toLowerCase()
  }));

  const modals = modalRes.results || [];
  const alokasi = alokRes.results || [];
  const cashReturns = returnRes.results || [];
  const budgets = budgetRes.results || [];
  const expenses = expRes.results || [];
  const needs = needsRes.results || [];

  const userBanks: Record<
    string,
    { nama: string; bank_nama: string; bank_rekening: string; bank_atas_nama: string }
  > = {};
  for (const ub of userBankRes.results || []) {
    userBanks[ub.email.trim().toLowerCase()] = {
      nama: ub.nama,
      bank_nama: ub.bank_nama || '',
      bank_rekening: ub.bank_rekening || '',
      bank_atas_nama: ub.bank_atas_nama || ''
    };
  }

  let dashboard: Record<string, unknown>;

  if (isAdmin) {
    let totalModal = 0;
    for (const m of modals) totalModal += Number(m.nominal) || 0;

    let totalAlokasi = 0;
    let totalSetorBalik = 0;
    const picWallet: Record<
      string,
      {
        bidang: string;
        diterima: number;
        terpakai: number;
        disetorBalik: number;
        sisa: number;
        belumReimburs: number;
      }
    > = {};

    const ensureWallet = (rawBidang: string) => {
      const clean = rawBidang.trim() || 'Lainnya';
      const key = clean.toLowerCase();
      if (!picWallet[key]) {
        picWallet[key] = {
          bidang: clean,
          diterima: 0,
          terpakai: 0,
          disetorBalik: 0,
          sisa: 0,
          belumReimburs: 0
        };
      }
      return { key, w: picWallet[key] };
    };

    for (const a of alokasi) {
      const nom = Number(a.nominal) || 0;
      totalAlokasi += nom;
      ensureWallet(a.bidang).w.diterima += nom;
    }

    for (const r of cashReturns) {
      const nom = Number(r.nominal) || 0;
      totalSetorBalik += nom;
      ensureWallet(r.bidang).w.disetorBalik += nom;
    }

    let belanjaInduk = 0;
    let belanjaPicTotal = 0;
    let reimbSudah = 0;
    let reimbBelum = 0;
    const breakdownMap: Record<
      string,
      { label: string; terpakai: number; belumReimburs: number }
    > = {};

    for (const ex of expenses) {
      const nom = Number(ex.nominal) || 0;
      const sumber = String(ex.dibayar_dari || '').trim();
      const reimb = String(ex.reimburs || '').trim();
      const { key, w } = ensureWallet(ex.bidang || 'Lainnya');
      if (!breakdownMap[key]) {
        breakdownMap[key] = { label: w.bidang, terpakai: 0, belumReimburs: 0 };
      }

      if (sumber === 'Kas Induk') {
        belanjaInduk += nom;
        breakdownMap[key].terpakai += nom;
      } else if (sumber === 'Kas PIC' || sumber === 'Kas') {
        belanjaPicTotal += nom;
        w.terpakai += nom;
        breakdownMap[key].terpakai += nom;
      } else if (sumber === 'Pribadi') {
        if (reimb === 'Sudah') {
          reimbSudah += nom;
          breakdownMap[key].terpakai += nom;
        } else {
          reimbBelum += nom;
          w.belumReimburs += nom;
          breakdownMap[key].belumReimburs += nom;
        }
      }
    }

    const picList = Object.values(picWallet).map((w) => ({
      ...w,
      sisa: w.diterima - w.terpakai - w.disetorBalik
    }));

    const sisaKasInduk =
      totalModal - totalAlokasi + totalSetorBalik - belanjaInduk - reimbSudah;
    const totalBelanjaRiil = belanjaInduk + belanjaPicTotal + reimbSudah;
    const sisaEvent = totalModal - totalBelanjaRiil;
    const sisaBersihEvent = sisaEvent - reimbBelum;
    const totalKomitmen = totalBelanjaRiil + reimbBelum;

    const persen =
      sisaBersihEvent < 0 || (totalModal <= 0 && totalKomitmen > 0)
        ? 100
        : totalModal > 0
          ? Math.min(100, Math.max(0, Math.round((totalKomitmen / totalModal) * 100)))
          : 0;

    const peringatanRendah =
      sisaBersihEvent < 0 ||
      sisaEvent < 0 ||
      (totalModal > 0 && sisaBersihEvent < 0.2 * totalModal);

    let totalRab = 0;
    const rabList = budgets.map((b) => {
      const pagu = Number(b.pagu) || 0;
      totalRab += pagu;
      const key = b.bidang.trim().toLowerCase();
      const bd = breakdownMap[key];
      const terpakai = bd ? bd.terpakai : 0;
      const br = bd ? bd.belumReimburs : 0;
      const realisasi = terpakai + br;
      const sisa = pagu - realisasi;
      const persenRab =
        pagu > 0 ? Math.min(999, Math.round((realisasi / pagu) * 100)) : realisasi > 0 ? 100 : 0;
      return {
        bidang: b.bidang.trim(),
        pagu,
        terpakai,
        belumReimburs: br,
        realisasi,
        sisa,
        persen: persenRab
      };
    });

    dashboard = {
      isAdmin: true,
      eventStatus: event.status,
      totalModal,
      totalAlokasi,
      totalSetorBalik,
      sisaKasInduk,
      totalBelanjaRiil,
      sisaEvent,
      sisaBersihEvent,
      belumReimburs: reimbBelum,
      persenTerpakai: persen,
      peringatanRendah,
      totalRab,
      rabList,
      picWallets: picList,
      breakdown: Object.values(breakdownMap).sort(
        (a, b) => b.terpakai + b.belumReimburs - (a.terpakai + a.belumReimburs)
      ),
      daftarModal: modals.slice(0, 20),
      daftarAlokasi: alokasi.slice(0, 20),
      daftarSetorBalik: cashReturns.slice(0, 30)
    };
  } else {
    let danaDiterima = 0;
    for (const a of alokasi) danaDiterima += Number(a.nominal) || 0;

    let disetorBalik = 0;
    for (const r of cashReturns) disetorBalik += Number(r.nominal) || 0;

    let terpakaiPic = 0;
    let belumReimb = 0;
    const breakdownMap: Record<
      string,
      { label: string; terpakai: number; belumReimburs: number }
    > = {};

    for (const ex of expenses) {
      const nom = Number(ex.nominal) || 0;
      const sumber = String(ex.dibayar_dari || '').trim();
      const reimb = String(ex.reimburs || '').trim();
      const katLabel = String(ex.kategori || 'Lainnya').trim();
      const katKey = katLabel.toLowerCase();
      if (!breakdownMap[katKey]) {
        breakdownMap[katKey] = { label: katLabel, terpakai: 0, belumReimburs: 0 };
      }

      if (sumber === 'Kas PIC' || sumber === 'Kas') {
        terpakaiPic += nom;
        breakdownMap[katKey].terpakai += nom;
      } else if (sumber === 'Pribadi') {
        if (reimb === 'Sudah') {
          breakdownMap[katKey].terpakai += nom;
        } else {
          belumReimb += nom;
          breakdownMap[katKey].belumReimburs += nom;
        }
      }
    }

    const sisaPic = danaDiterima - terpakaiPic - disetorBalik;
    const settledOrSpent = terpakaiPic + disetorBalik;
    const persen =
      sisaPic < 0 || (danaDiterima <= 0 && terpakaiPic > 0)
        ? 100
        : danaDiterima > 0
          ? Math.min(100, Math.max(0, Math.round((settledOrSpent / danaDiterima) * 100)))
          : 0;
    const peringatanRendah =
      sisaPic < 0 || (danaDiterima > 0 && sisaPic < 0.2 * danaDiterima && disetorBalik === 0);

    let rabBidang: Record<string, unknown> | null = null;
    if (budgets.length > 0) {
      const b = budgets[0];
      const pagu = Number(b.pagu) || 0;
      let totalRealisasiTerbayar = 0;
      for (const bd of Object.values(breakdownMap)) {
        totalRealisasiTerbayar += bd.terpakai;
      }
      const realisasi = totalRealisasiTerbayar + belumReimb;
      const sisa = pagu - realisasi;
      const persenRab =
        pagu > 0 ? Math.min(999, Math.round((realisasi / pagu) * 100)) : realisasi > 0 ? 100 : 0;
      rabBidang = {
        bidang: b.bidang.trim(),
        pagu,
        terpakai: totalRealisasiTerbayar,
        belumReimburs: belumReimb,
        realisasi,
        sisa,
        persen: persenRab
      };
    }

    dashboard = {
      isAdmin: false,
      eventStatus: event.status,
      bidang: user.bidang,
      danaDiterima,
      disetorBalik,
      terpakaiPic,
      sisaPic,
      belumReimburs: belumReimb,
      persenTerpakai: persen,
      peringatanRendah,
      rabBidang,
      breakdown: Object.values(breakdownMap).sort(
        (a, b) => b.terpakai + b.belumReimburs - (a.terpakai + a.belumReimburs)
      ),
      daftarAlokasi: alokasi,
      daftarSetorBalik: cashReturns
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      user,
      eventStatus: event.status,
      dashboard,
      categories,
      expenses,
      userBanks,
      needs
    }
  };
}

export async function handleAddModal(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat menambah modal.' } };
  }
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const tanggal = String(req.tanggal || '').trim();
  const nominal = Math.round(Number(req.nominal || 0));
  const sumber = String(req.sumber || '').trim();
  const catatan = String(req.catatan || '').trim();

  if (!isValidIsoDate(tanggal) || !Number.isFinite(nominal) || nominal <= 0 || !sumber) {
    return {
      status: 400,
      body: { ok: false, error: 'Event, tanggal valid, nominal (> 0), dan sumber modal wajib diisi.' }
    };
  }

  const id = generatePrefixedId('MOD');
  await db
    .prepare(
      `INSERT INTO modals (id, event_id, tanggal, nominal, sumber, catatan, oleh, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      access.event.event_id,
      tanggal,
      nominal,
      sumber,
      catatan,
      `${user.nama} (${user.email})`,
      new Date().toISOString()
    )
    .run();

  await logAudit(db, {
    eventId: access.event.event_id,
    actorEmail: user.email,
    action: 'addModal',
    targetId: id,
    detail: { nominal, sumber, tanggal }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleDeleteModal(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat menghapus modal.' } };
  }
  const id = String(req.id || '').trim();
  if (!id) return { status: 400, body: { ok: false, error: 'ID modal wajib diisi.' } };

  const row = await db
    .prepare(`SELECT id, event_id, nominal, sumber FROM modals WHERE id = ?`)
    .bind(id)
    .first<{ id: string; event_id: string; nominal: number; sumber: string }>();
  if (!row) return { status: 404, body: { ok: false, error: 'Catatan modal tidak ditemukan.' } };

  const access = await getEventAccess(db, user, row.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  await db.prepare(`DELETE FROM modals WHERE id = ?`).bind(id).run();
  await logAudit(db, {
    eventId: row.event_id,
    actorEmail: user.email,
    action: 'deleteModal',
    targetId: id,
    detail: { nominal: row.nominal, sumber: row.sumber }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleAddAlokasi(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat mengirim dana ke PIC.' } };
  }
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const tanggal = String(req.tanggal || '').trim();
  const bidang = String(req.bidang || '').trim();
  const nominal = Math.round(Number(req.nominal || 0));
  const catatan = String(req.catatan || '').trim();

  if (!isValidIsoDate(tanggal) || !bidang || !Number.isFinite(nominal) || nominal <= 0) {
    return {
      status: 400,
      body: { ok: false, error: 'Event, tanggal valid, bidang tujuan, dan nominal (> 0) wajib diisi.' }
    };
  }

  const id = generatePrefixedId('ALK');
  await db
    .prepare(
      `INSERT INTO allocations (id, event_id, tanggal, bidang, nominal, catatan, oleh, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, access.event.event_id, tanggal, bidang, nominal, catatan, user.nama, new Date().toISOString())
    .run();

  await logAudit(db, {
    eventId: access.event.event_id,
    actorEmail: user.email,
    action: 'addAlokasi',
    targetId: id,
    detail: { nominal, bidang, tanggal }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleEditAlokasi(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat mengubah alokasi PIC.' } };
  }

  const id = String(req.id || '').trim();
  const tanggal = String(req.tanggal || '').trim();
  const bidang = String(req.bidang || '').trim();
  const nominal = Math.round(Number(req.nominal || 0));
  const catatan = String(req.catatan || '').trim();

  if (!id || !isValidIsoDate(tanggal) || !bidang || !Number.isFinite(nominal) || nominal <= 0) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'ID alokasi, tanggal valid (YYYY-MM-DD), bidang tujuan, dan nominal (> 0) wajib diisi.'
      }
    };
  }

  const existing = await db
    .prepare(`SELECT id, event_id, tanggal, bidang, nominal, catatan FROM allocations WHERE id = ?`)
    .bind(id)
    .first<{
      id: string;
      event_id: string;
      tanggal: string;
      bidang: string;
      nominal: number;
      catatan: string;
    }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Catatan alokasi tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  await db
    .prepare(
      `UPDATE allocations
       SET tanggal = ?, bidang = ?, nominal = ?, catatan = ?
       WHERE id = ?`
    )
    .bind(tanggal, bidang, nominal, catatan, id)
    .run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'editAlokasi',
    targetId: id,
    detail: {
      before: {
        tanggal: existing.tanggal,
        bidang: existing.bidang,
        nominal: existing.nominal,
        catatan: existing.catatan
      },
      after: {
        tanggal,
        bidang,
        nominal,
        catatan
      }
    }
  });

  return {
    status: 200,
    body: {
      ok: true,
      id,
      alokasi: {
        id,
        event_id: existing.event_id,
        tanggal,
        bidang,
        nominal,
        catatan
      }
    }
  };
}

export async function handleDeleteAlokasi(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat menghapus alokasi PIC.' } };
  }
  const id = String(req.id || '').trim();
  if (!id) return { status: 400, body: { ok: false, error: 'ID alokasi wajib diisi.' } };

  const row = await db
    .prepare(`SELECT id, event_id, bidang, nominal FROM allocations WHERE id = ?`)
    .bind(id)
    .first<{ id: string; event_id: string; bidang: string; nominal: number }>();
  if (!row) return { status: 404, body: { ok: false, error: 'Catatan alokasi tidak ditemukan.' } };

  const access = await getEventAccess(db, user, row.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  await db.prepare(`DELETE FROM allocations WHERE id = ?`).bind(id).run();
  await logAudit(db, {
    eventId: row.event_id,
    actorEmail: user.email,
    action: 'deleteAlokasi',
    targetId: id,
    detail: { nominal: row.nominal, bidang: row.bidang }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleAddExpense(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload,
  origin: string
): Promise<HandlerResult> {
  const access = await getEventAccess(env.DB, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const eid = access.event.event_id;
  const clientId = String(req.client_id || '').trim();

  if (clientId) {
    const existing = await env.DB.prepare(
      `SELECT id, nota_url FROM expenses WHERE id = ?`
    )
      .bind(clientId)
      .first<{ id: string; nota_url: string }>();
    if (existing) {
      return {
        status: 200,
        body: { ok: true, id: existing.id, nota_url: existing.nota_url, duplicate: true }
      };
    }
  }

  const tanggal = String(req.tanggal || '').trim();
  const rawBidang = user.peran === 'admin' ? String(req.bidang || '').trim() : user.bidang;
  const rawKategori = String(req.kategori || '').trim();
  const keterangan = String(req.keterangan || '').trim();
  const vendor = String(req.vendor || '').trim();
  const nominal = Math.round(Number(req.nominal || 0));

  let dibayarDari = String(req.dibayar_dari || 'Kas PIC').trim();
  if (user.peran !== 'admin' && dibayarDari === 'Kas Induk') dibayarDari = 'Kas PIC';
  if (!['Kas Induk', 'Kas PIC', 'Pribadi'].includes(dibayarDari)) {
    dibayarDari = 'Kas PIC';
  }

  if (
    !isValidIsoDate(tanggal) ||
    !rawBidang ||
    !rawKategori ||
    !Number.isFinite(nominal) ||
    nominal <= 0
  ) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'Event, tanggal valid, bidang, kategori, dan nominal (> 0) wajib diisi.'
      }
    };
  }

  let catRow = await env.DB.prepare(
    `SELECT bidang, kategori
     FROM categories
     WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE AND aktif = 'ya'`
  )
    .bind(eid, rawBidang, rawKategori)
    .first<{ bidang: string; kategori: string }>();

  if (!catRow && rawKategori.toLowerCase() === 'umum') {
    const existingActiveForBidang = await env.DB.prepare(
      `SELECT 1 AS ok
       FROM categories
       WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND aktif = 'ya'
       LIMIT 1`
    )
      .bind(eid, rawBidang)
      .first<{ ok: number }>();

    if (!existingActiveForBidang) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO categories (event_id, bidang, kategori, aktif)
         VALUES (?, ?, 'Umum', 'ya')`
      )
        .bind(eid, rawBidang)
        .run();
      catRow = { bidang: rawBidang, kategori: 'Umum' };
    }
  }

  if (!catRow) {
    return {
      status: 400,
      body: { ok: false, error: 'Kategori tidak ditemukan atau sedang nonaktif pada event ini.' }
    };
  }

  if (req.allow_duplicate !== true) {
    const dup = await env.DB.prepare(
      `SELECT id, vendor, keterangan
       FROM expenses
       WHERE event_id = ? AND tanggal = ? AND bidang = ? COLLATE NOCASE AND nominal = ?
       LIMIT 1`
    )
      .bind(eid, tanggal, catRow.bidang, nominal)
      .first<{ id: string; vendor: string; keterangan: string }>();

    if (dup) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'DUPLICATE_WARNING',
          error: `Terdeteksi transaksi serupa pada ${tanggal} untuk bidang ${catRow.bidang} sebesar Rp ${nominal.toLocaleString('id-ID')} (${dup.vendor || dup.keterangan || dup.id}). Tetap simpan sebagai transaksi baru?`
        }
      };
    }
  }

  const needId = String(req.need_id || '').trim();
  let validNeedId = '';
  if (needId) {
    const needRow = await env.DB.prepare(
      `SELECT id, event_id, bidang
       FROM kebutuhan_pic
       WHERE id = ? AND event_id = ?`
    )
      .bind(needId, eid)
      .first<{ id: string; event_id: string; bidang: string }>();

    if (needRow) {
      if (
        user.peran !== 'admin' &&
        needRow.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
      ) {
        return {
          status: 403,
          body: { ok: false, error: 'Akses ditolak: item kebutuhan milik bidang lain.' }
        };
      }
      validNeedId = needRow.id;
    }
  }

  let notaUrl = '';
  if (req.notaBase64) {
    try {
      const saved = await saveMediaImage(env, {
        base64Data: req.notaBase64,
        eventId: eid,
        kind: 'nota',
        actorEmail: user.email,
        origin
      });
      notaUrl = saved.url;
    } catch (err) {
      if (err instanceof StorageValidationError) {
        return { status: 400, body: { ok: false, error: err.message } };
      }
      throw err;
    }
  }

  const id = clientId || generatePrefixedId('EXP');
  const reimburs = dibayarDari === 'Pribadi' ? 'Belum' : '';
  const oleh = `${user.nama} (${user.email})`;

  const insertExpStmt = env.DB.prepare(
    `INSERT INTO expenses
     (id, event_id, tanggal, bidang, kategori, keterangan, vendor, nominal, dibayar_dari, reimburs, tgl_reimburs, bukti_reimburs_url, nota_url, oleh, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?)`
  ).bind(
    id,
    eid,
    tanggal,
    catRow.bidang,
    catRow.kategori,
    keterangan,
    vendor,
    nominal,
    dibayarDari,
    reimburs,
    notaUrl,
    oleh,
    new Date().toISOString()
  );

  if (validNeedId) {
    await env.DB.batch([
      insertExpStmt,
      env.DB.prepare(
        `UPDATE kebutuhan_pic SET status = 'COMPLETE', expense_id = ? WHERE id = ?`
      ).bind(id, validNeedId)
    ]);
  } else {
    await insertExpStmt.run();
  }

  await logAudit(env.DB, {
    eventId: eid,
    actorEmail: user.email,
    action: 'addExpense',
    targetId: id,
    detail: {
      nominal,
      bidang: catRow.bidang,
      kategori: catRow.kategori,
      dibayarDari,
      ...(validNeedId ? { need_id: validNeedId } : {})
    }
  });

  return {
    status: 200,
    body: { ok: true, id, nota_url: notaUrl, ...(validNeedId ? { need_id: validNeedId } : {}) }
  };
}

export async function handleEditExpense(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  const tanggal = String(req.tanggal || '').trim();
  const kategori = String(req.kategori || '').trim();
  const vendor = String(req.vendor || '').trim();
  const keterangan = String(req.keterangan || '').trim();
  const nominal = Math.round(Number(req.nominal || 0));

  if (!id || !isValidIsoDate(tanggal) || !kategori || !Number.isFinite(nominal) || nominal <= 0) {
    return {
      status: 400,
      body: { ok: false, error: 'Data edit tidak lengkap atau nominal/tanggal tidak valid.' }
    };
  }

  const existing = await db
    .prepare(
      `SELECT id, event_id, bidang, kategori, nominal, reimburs
       FROM expenses
       WHERE id = ?`
    )
    .bind(id)
    .first<{
      id: string;
      event_id: string;
      bidang: string;
      kategori: string;
      nominal: number;
      reimburs: string;
    }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Transaksi tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (user.peran !== 'admin') {
    if (existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()) {
      return { status: 403, body: { ok: false, error: 'Akses ditolak.' } };
    }
    if (existing.reimburs === 'Sudah') {
      return { status: 403, body: { ok: false, error: 'Transaksi sudah direimburs.' } };
    }
  }

  const targetBidang =
    user.peran === 'admin' && req.bidang ? String(req.bidang).trim() : existing.bidang;

  const isSameOriginalCategory =
    targetBidang.toLowerCase() === existing.bidang.trim().toLowerCase() &&
    kategori.toLowerCase() === existing.kategori.trim().toLowerCase();

  let canonicalBidang = targetBidang;
  let canonicalKategori = kategori;

  const activeCat = await db
    .prepare(
      `SELECT bidang, kategori
       FROM categories
       WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE AND aktif = 'ya'`
    )
    .bind(existing.event_id, targetBidang, kategori)
    .first<{ bidang: string; kategori: string }>();

  if (activeCat) {
    canonicalBidang = activeCat.bidang;
    canonicalKategori = activeCat.kategori;
  } else if (kategori.toLowerCase() === 'umum') {
    const existingActiveForBidang = await db
      .prepare(
        `SELECT 1 AS ok
         FROM categories
         WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND aktif = 'ya'
         LIMIT 1`
      )
      .bind(existing.event_id, targetBidang)
      .first<{ ok: number }>();

    if (!existingActiveForBidang) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO categories (event_id, bidang, kategori, aktif)
           VALUES (?, ?, 'Umum', 'ya')`
        )
        .bind(existing.event_id, targetBidang)
        .run();
      canonicalBidang = targetBidang;
      canonicalKategori = 'Umum';
    } else if (!isSameOriginalCategory) {
      return { status: 400, body: { ok: false, error: 'Kategori tidak valid atau nonaktif.' } };
    }
  } else if (!isSameOriginalCategory) {
    return { status: 400, body: { ok: false, error: 'Kategori tidak valid atau nonaktif.' } };
  }

  await db
    .prepare(
      `UPDATE expenses
       SET tanggal = ?, bidang = ?, kategori = ?, vendor = ?, keterangan = ?, nominal = ?
       WHERE id = ?`
    )
    .bind(tanggal, canonicalBidang, canonicalKategori, vendor, keterangan, nominal, id)
    .run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'editExpense',
    targetId: id,
    detail: {
      oldNominal: existing.nominal,
      newNominal: nominal,
      bidang: canonicalBidang,
      kategori: canonicalKategori
    }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleDeleteExpense(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  if (!id) return { status: 400, body: { ok: false, error: 'ID pengeluaran wajib diisi.' } };

  const existing = await env.DB.prepare(
    `SELECT id, event_id, bidang, reimburs, nominal, nota_url, bukti_reimburs_url
     FROM expenses
     WHERE id = ?`
  )
    .bind(id)
    .first<{
      id: string;
      event_id: string;
      bidang: string;
      reimburs: string;
      nominal: number;
      nota_url: string;
      bukti_reimburs_url: string;
    }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Transaksi tidak ditemukan.' } };
  }

  const access = await getEventAccess(env.DB, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (user.peran !== 'admin') {
    if (existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()) {
      return {
        status: 403,
        body: { ok: false, error: 'Akses ditolak: transaksi milik bidang lain.' }
      };
    }
    if (existing.reimburs === 'Sudah') {
      return {
        status: 403,
        body: { ok: false, error: 'Transaksi yang sudah direimburs tidak bisa dihapus oleh PIC.' }
      };
    }
  }

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM expenses WHERE id = ?`).bind(id),
    env.DB.prepare(
      `UPDATE kebutuhan_pic SET status = 'LISTED', expense_id = '' WHERE expense_id = ?`
    ).bind(id)
  ]);

  if (existing.nota_url) {
    const refNota = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM expenses WHERE nota_url = ?`
    )
      .bind(existing.nota_url)
      .first<{ cnt: number }>();
    if (!refNota || Number(refNota.cnt) === 0) {
      await deleteMediaByUrl(env, existing.nota_url);
    }
  }

  if (existing.bukti_reimburs_url) {
    const refBukti = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM expenses WHERE bukti_reimburs_url = ?`
    )
      .bind(existing.bukti_reimburs_url)
      .first<{ cnt: number }>();
    if (!refBukti || Number(refBukti.cnt) === 0) {
      await deleteMediaByUrl(env, existing.bukti_reimburs_url);
    }
  }

  await logAudit(env.DB, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'deleteExpense',
    targetId: id,
    detail: { nominal: existing.nominal, bidang: existing.bidang }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleMarkReimbursed(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload,
  origin: string
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya admin yang dapat memproses reimburs.' }
    };
  }

  const id = String(req.id || '').trim();
  const tglReimburs =
    String(req.tgl_reimburs || '').trim() || new Date().toISOString().slice(0, 10);
  if (!id || !isValidIsoDate(tglReimburs)) {
    return {
      status: 400,
      body: { ok: false, error: 'ID pengeluaran dan tanggal reimburs wajib valid.' }
    };
  }

  const existing = await env.DB.prepare(
    `SELECT id, event_id, dibayar_dari, reimburs, nominal
     FROM expenses
     WHERE id = ?`
  )
    .bind(id)
    .first<{
      id: string;
      event_id: string;
      dibayar_dari: string;
      reimburs: string;
      nominal: number;
    }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Transaksi tidak ditemukan.' } };
  }

  const access = await getEventAccess(env.DB, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (existing.dibayar_dari !== 'Pribadi') {
    return { status: 400, body: { ok: false, error: 'Bukan transaksi dana pribadi.' } };
  }
  if (existing.reimburs === 'Sudah') {
    return {
      status: 409,
      body: {
        ok: false,
        code: 'ALREADY_REIMBURSED',
        error: 'Transaksi ini sudah ditandai lunas sebelumnya.'
      }
    };
  }

  let buktiUrl = '';
  if (req.buktiBase64) {
    try {
      const saved = await saveMediaImage(env, {
        base64Data: req.buktiBase64,
        eventId: existing.event_id,
        kind: 'reimb',
        actorEmail: user.email,
        origin
      });
      buktiUrl = saved.url;
    } catch (err) {
      if (err instanceof StorageValidationError) {
        return { status: 400, body: { ok: false, error: err.message } };
      }
      throw err;
    }
  }

  const upd = await env.DB.prepare(
    `UPDATE expenses
     SET reimburs = 'Sudah',
         tgl_reimburs = ?,
         bukti_reimburs_url = CASE WHEN ? != '' THEN ? ELSE bukti_reimburs_url END
     WHERE id = ? AND reimburs != 'Sudah'`
  )
    .bind(tglReimburs, buktiUrl, buktiUrl, id)
    .run();

  if (!upd.meta.changes) {
    if (buktiUrl) await deleteMediaByUrl(env, buktiUrl);
    return {
      status: 409,
      body: {
        ok: false,
        code: 'ALREADY_REIMBURSED',
        error: 'Transaksi ini sudah diproses oleh admin lain.'
      }
    };
  }

  await logAudit(env.DB, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'markReimbursed',
    targetId: id,
    detail: { nominal: existing.nominal, tglReimburs }
  });

  return { status: 200, body: { ok: true, id, bukti_reimburs_url: buktiUrl } };
}

export async function handleMarkReimbursedBatch(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload,
  origin: string
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya admin yang dapat memproses reimburs.' }
    };
  }

  const rawIds = Array.isArray(req.ids) ? req.ids : [];
  const ids = [...new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))];
  const tglReimburs =
    String(req.tgl_reimburs || '').trim() || new Date().toISOString().slice(0, 10);

  if (!ids.length || ids.length > 100 || !isValidIsoDate(tglReimburs)) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'Pilih 1–100 transaksi reimburs dan pastikan tanggal transfer valid.'
      }
    };
  }

  const placeholders = ids.map(() => '?').join(',');
  const rowsRes = await env.DB.prepare(
    `SELECT id, event_id, dibayar_dari, reimburs, nominal, oleh
     FROM expenses
     WHERE id IN (${placeholders})`
  )
    .bind(...ids)
    .all<{
      id: string;
      event_id: string;
      dibayar_dari: string;
      reimburs: string;
      nominal: number;
      oleh: string;
    }>();

  const rows = rowsRes.results || [];
  if (rows.length !== ids.length) {
    return {
      status: 404,
      body: { ok: false, error: 'Sebagian transaksi reimburs tidak ditemukan.' }
    };
  }

  const checkedEvents = new Set<string>();
  let totalNominal = 0;
  for (const row of rows) {
    if (!checkedEvents.has(row.event_id)) {
      const access = await getEventAccess(env.DB, user, row.event_id);
      if (!access.ok) return access.result;
      const lockErr = assertEventWritable(access.event);
      if (lockErr) return lockErr;
      checkedEvents.add(row.event_id);
    }
    if (row.dibayar_dari !== 'Pribadi') {
      return {
        status: 400,
        body: { ok: false, error: `Transaksi ${row.id} bukan pengeluaran dana pribadi.` }
      };
    }
    if (row.reimburs === 'Sudah') {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'ALREADY_REIMBURSED',
          error: `Transaksi ${row.id} sudah dilunasi sebelumnya.`
        }
      };
    }
    totalNominal += Number(row.nominal) || 0;
  }

  let buktiUrl = '';
  if (req.buktiBase64) {
    try {
      const saved = await saveMediaImage(env, {
        base64Data: req.buktiBase64,
        eventId: rows[0].event_id,
        kind: 'reimb',
        actorEmail: user.email,
        origin
      });
      buktiUrl = saved.url;
    } catch (err) {
      if (err instanceof StorageValidationError) {
        return { status: 400, body: { ok: false, error: err.message } };
      }
      throw err;
    }
  }

  const stmts = rows.map((row) =>
    env.DB.prepare(
      `UPDATE expenses
       SET reimburs = 'Sudah',
           tgl_reimburs = ?,
           bukti_reimburs_url = CASE WHEN ? != '' THEN ? ELSE bukti_reimburs_url END
       WHERE id = ? AND reimburs != 'Sudah'`
    ).bind(tglReimburs, buktiUrl, buktiUrl, row.id)
  );

  const batchResults = await env.DB.batch(stmts);
  const changedCount = batchResults.reduce(
    (sum, r) => sum + (r.meta && typeof r.meta.changes === 'number' ? r.meta.changes : 0),
    0
  );

  if (changedCount !== rows.length) {
    if (buktiUrl) {
      const refBukti = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM expenses WHERE bukti_reimburs_url = ?`
      )
        .bind(buktiUrl)
        .first<{ cnt: number }>();
      if (!refBukti || Number(refBukti.cnt) === 0) {
        await deleteMediaByUrl(env, buktiUrl);
      }
    }
    return {
      status: 409,
      body: {
        ok: false,
        code: 'ALREADY_REIMBURSED',
        error: 'Sebagian transaksi telah diproses oleh admin lain. Muat ulang data.'
      }
    };
  }

  for (const eid of checkedEvents) {
    await logAudit(env.DB, {
      eventId: eid,
      actorEmail: user.email,
      action: 'markReimbursedBatch',
      targetId: ids.join(',').slice(0, 120),
      detail: { count: rows.length, totalNominal, tglReimburs }
    });
  }

  return {
    status: 200,
    body: {
      ok: true,
      count: rows.length,
      totalNominal,
      bukti_reimburs_url: buktiUrl
    }
  };
}

export async function handleAddCategory(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const eid = access.event.event_id;
  const requestedBidang = String(req.bidang || '').trim();
  if (
    user.peran !== 'admin' &&
    requestedBidang &&
    requestedBidang.toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: {
        ok: false,
        error: 'Akses ditolak: PIC hanya dapat menambah kategori untuk bidangnya sendiri.'
      }
    };
  }

  const bidang = user.peran === 'admin' ? requestedBidang : user.bidang.trim();
  const kategori = String(req.kategori || '').trim();

  if (!bidang || !kategori) {
    return {
      status: 400,
      body: { ok: false, error: 'Event, bidang, dan nama kategori wajib diisi.' }
    };
  }

  const dup = await db
    .prepare(
      `SELECT id, aktif
       FROM categories
       WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE`
    )
    .bind(eid, bidang, kategori)
    .first<{ id: number; aktif: string }>();

  if (dup) {
    if (dup.aktif !== 'ya') {
      return {
        status: 409,
        body: {
          ok: false,
          error:
            'Kategori tersebut sudah ada namun berstatus nonaktif. Aktifkan kembali di menu Akun → Kelola Kategori.'
        }
      };
    }
    return { status: 409, body: { ok: false, error: 'Kategori tersebut sudah ada di event ini.' } };
  }

  const ins = await db
    .prepare(`INSERT INTO categories (event_id, bidang, kategori, aktif) VALUES (?, ?, ?, 'ya')`)
    .bind(eid, bidang, kategori)
    .run();

  const id = Number(ins.meta.last_row_id || 0);

  await logAudit(db, {
    eventId: eid,
    actorEmail: user.email,
    action: 'addCategory',
    targetId: String(id || ''),
    detail: { bidang, kategori }
  });

  return { status: 200, body: { ok: true, id, bidang, kategori } };
}

export async function handleToggleCategory(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya admin yang dapat mengubah status kategori.' }
    };
  }

  const catId = Number(req.id || req.rowIndex || 0);
  const aktif = String(req.aktif || '').toLowerCase() === 'ya' ? 'ya' : 'tidak';
  if (!Number.isInteger(catId) || catId < 1) {
    return { status: 400, body: { ok: false, error: 'ID kategori tidak valid.' } };
  }

  const cat = await db
    .prepare(`SELECT id, event_id FROM categories WHERE id = ?`)
    .bind(catId)
    .first<{ id: number; event_id: string }>();
  if (!cat) {
    return { status: 404, body: { ok: false, error: 'Kategori tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, cat.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  await db.prepare(`UPDATE categories SET aktif = ? WHERE id = ?`).bind(aktif, catId).run();
  await logAudit(db, {
    eventId: cat.event_id,
    actorEmail: user.email,
    action: 'toggleCategory',
    targetId: String(catId),
    detail: { aktif }
  });

  return { status: 200, body: { ok: true } };
}

export async function handleEditCategory(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const catId = Number(req.id || req.rowIndex || 0);
  if (!Number.isInteger(catId) || catId < 1) {
    return { status: 400, body: { ok: false, error: 'ID kategori tidak valid.' } };
  }

  const existing = await db
    .prepare(`SELECT id, event_id, bidang, kategori, aktif FROM categories WHERE id = ?`)
    .bind(catId)
    .first<{ id: number; event_id: string; bidang: string; kategori: string; aktif: string }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Kategori tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: kategori milik bidang lain.' }
    };
  }

  if (
    user.peran !== 'admin' &&
    req.bidang !== undefined &&
    String(req.bidang).trim() !== '' &&
    String(req.bidang).trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: {
        ok: false,
        error: 'Akses ditolak: PIC hanya dapat mengubah kategori untuk bidangnya sendiri.'
      }
    };
  }

  const bidang =
    user.peran === 'admin' && req.bidang !== undefined && String(req.bidang).trim()
      ? String(req.bidang).trim().slice(0, 100)
      : existing.bidang.trim();
  const kategori =
    req.kategori !== undefined
      ? String(req.kategori).trim().slice(0, 100)
      : existing.kategori.trim();

  if (!bidang || !kategori) {
    return { status: 400, body: { ok: false, error: 'Nama bidang dan nama kategori wajib diisi.' } };
  }

  const dup = await db
    .prepare(
      `SELECT id
       FROM categories
       WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE AND id != ?`
    )
    .bind(existing.event_id, bidang, kategori, catId)
    .first<{ id: number }>();

  if (dup) {
    return {
      status: 409,
      body: { ok: false, error: 'Kategori tersebut sudah ada di bidang ini.' }
    };
  }

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`UPDATE categories SET bidang = ?, kategori = ? WHERE id = ?`)
      .bind(bidang, kategori, catId),
    db
      .prepare(
        `UPDATE kebutuhan_pic
         SET bidang = ?, kategori = ?
         WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE`
      )
      .bind(bidang, kategori, existing.event_id, existing.bidang, existing.kategori)
  ];

  if (bidang.toLowerCase() === existing.bidang.trim().toLowerCase()) {
    stmts.push(
      db
        .prepare(
          `UPDATE expenses
           SET kategori = ?
           WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND kategori = ? COLLATE NOCASE`
        )
        .bind(kategori, existing.event_id, existing.bidang, existing.kategori)
    );
  }

  await db.batch(stmts);

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'editCategory',
    targetId: String(catId),
    detail: {
      old_bidang: existing.bidang,
      old_kategori: existing.kategori,
      bidang,
      kategori
    }
  });

  return { status: 200, body: { ok: true, id: catId, bidang, kategori } };
}

export async function handleDeleteCategory(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const catId = Number(req.id || req.rowIndex || 0);
  if (!Number.isInteger(catId) || catId < 1) {
    return { status: 400, body: { ok: false, error: 'ID kategori tidak valid.' } };
  }

  const existing = await db
    .prepare(`SELECT id, event_id, bidang, kategori, aktif FROM categories WHERE id = ?`)
    .bind(catId)
    .first<{ id: number; event_id: string; bidang: string; kategori: string; aktif: string }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Kategori tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: kategori milik bidang lain.' }
    };
  }

  await db.prepare(`DELETE FROM categories WHERE id = ?`).bind(catId).run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'deleteCategory',
    targetId: String(catId),
    detail: { bidang: existing.bidang, kategori: existing.kategori }
  });

  return { status: 200, body: { ok: true, id: catId } };
}

export async function handleGetUsers(db: D1Database, user: UserRecord): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin.' } };
  }
  const res = await db
    .prepare(
      `SELECT LOWER(email) AS email, nama, peran, bidang, aktif, bank_nama, bank_rekening, bank_atas_nama
       FROM users
       ORDER BY CASE WHEN LOWER(email) = 'admin@finstage.id' THEN 0 ELSE 1 END ASC, peran ASC, nama ASC`
    )
    .all<{
      email: string;
      nama: string;
      peran: string;
      bidang: string;
      aktif: number;
      bank_nama: string;
      bank_rekening: string;
      bank_atas_nama: string;
    }>();

  return {
    status: 200,
    body: {
      ok: true,
      users: (res.results || []).map((u) => ({
        email: u.email,
        nama: u.nama,
        peran: u.peran === 'admin' ? 'admin' : 'pic',
        bidang: u.bidang,
        aktif: u.aktif === 1,
        is_super_admin: isSuperAdminEmail(u.email),
        bank_nama: u.bank_nama || '',
        bank_rekening: u.bank_rekening || '',
        bank_atas_nama: u.bank_atas_nama || ''
      }))
    }
  };
}

export async function handleSaveUser(
  db: D1Database,
  actor: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (actor.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin.' } };
  }

  const email = String(req.target_email || '').trim().toLowerCase();
  const nama = String(req.nama || '').trim();
  const pin = String(req.pin || '').trim();
  const peran = req.peran === 'admin' ? 'admin' : 'pic';
  const bidang = peran === 'admin' ? 'Semua' : String(req.bidang || '').trim();

  if (!email || !nama || (peran === 'pic' && !bidang)) {
    return { status: 400, body: { ok: false, error: 'Email, nama, dan bidang wajib diisi.' } };
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: 400, body: { ok: false, error: 'Format email pengguna tidak valid.' } };
  }

  if (isSuperAdminEmail(email)) {
    if (!isSuperAdminEmail(actor.email)) {
      return {
        status: 403,
        body: { ok: false, error: 'Hanya Super Admin yang dapat mengubah akun Super Admin.' }
      };
    }
    if (peran !== 'admin') {
      return {
        status: 403,
        body: { ok: false, error: 'Peran Super Admin tidak dapat diubah menjadi PIC.' }
      };
    }
  }

  if (email === actor.email.trim().toLowerCase() && peran !== 'admin') {
    return {
      status: 403,
      body: { ok: false, error: 'Anda tidak dapat menurunkan peran akun Anda sendiri.' }
    };
  }

  const existing = await db
    .prepare(`SELECT email, peran, bidang FROM users WHERE email = ?`)
    .bind(email)
    .first<{ email: string; peran: string; bidang: string }>();

  const nowIso = new Date().toISOString();

  if (existing) {
    let shouldRevoke =
      existing.peran !== peran ||
      existing.bidang.trim().toLowerCase() !== bidang.toLowerCase();

    if (pin) {
      if (!/^\d{4,8}$/.test(pin)) {
        return { status: 400, body: { ok: false, error: 'PIN harus 4–8 digit angka.' } };
      }
      const newHash = await hashPinPbkdf2(email, pin);
      await db
        .prepare(
          `UPDATE users SET nama = ?, pin_hash = ?, peran = ?, bidang = ?, updated_at = ? WHERE email = ?`
        )
        .bind(nama, newHash, peran, bidang, nowIso, email)
        .run();
      shouldRevoke = true;
    } else {
      await db
        .prepare(`UPDATE users SET nama = ?, peran = ?, bidang = ?, updated_at = ? WHERE email = ?`)
        .bind(nama, peran, bidang, nowIso, email)
        .run();
    }

    if (shouldRevoke) {
      await revokeAllUserSessions(db, email);
    }

    await logAudit(db, {
      actorEmail: actor.email,
      action: 'saveUser:update',
      targetId: email,
      detail: { peran, bidang, resetPin: Boolean(pin) }
    });

    return { status: 200, body: { ok: true, mode: 'updated' } };
  }

  if (!/^\d{4,8}$/.test(pin)) {
    return { status: 400, body: { ok: false, error: 'PIN pengguna baru wajib 4–8 digit angka.' } };
  }

  const pinHash = await hashPinPbkdf2(email, pin);
  await db
    .prepare(
      `INSERT INTO users (email, nama, pin_hash, peran, bidang, aktif, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .bind(email, nama, pinHash, peran, bidang, nowIso, nowIso)
    .run();

  await logAudit(db, {
    actorEmail: actor.email,
    action: 'saveUser:create',
    targetId: email,
    detail: { peran, bidang }
  });

  return { status: 200, body: { ok: true, mode: 'created' } };
}

export async function handleToggleUserStatus(
  db: D1Database,
  actor: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (actor.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin.' } };
  }

  const targetEmail = String(req.target_email || '').trim().toLowerCase();
  if (!targetEmail) {
    return { status: 400, body: { ok: false, error: 'Email pengguna target wajib diisi.' } };
  }

  if (isSuperAdminEmail(targetEmail)) {
    return {
      status: 403,
      body: { ok: false, error: 'Akun Super Admin utama tidak dapat dinonaktifkan.' }
    };
  }

  if (targetEmail === actor.email.trim().toLowerCase()) {
    return {
      status: 403,
      body: { ok: false, error: 'Anda tidak dapat menonaktifkan akun Anda sendiri.' }
    };
  }

  const existing = await db
    .prepare(`SELECT email, nama, peran, aktif FROM users WHERE email = ?`)
    .bind(targetEmail)
    .first<{ email: string; nama: string; peran: string; aktif: number }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Pengguna tidak ditemukan.' } };
  }

  if (existing.peran === 'admin' && !isSuperAdminEmail(actor.email)) {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya Super Admin yang dapat mengubah status sesama Admin.' }
    };
  }

  let nextAktif: 0 | 1;
  if (req.aktif === undefined || req.aktif === null || req.aktif === '') {
    nextAktif = existing.aktif === 1 ? 0 : 1;
  } else {
    const raw = String(req.aktif).trim().toLowerCase();
    nextAktif =
      req.aktif === true || req.aktif === 1 || raw === 'true' || raw === '1' || raw === 'ya'
        ? 1
        : 0;
  }

  await db
    .prepare(`UPDATE users SET aktif = ?, updated_at = ? WHERE email = ?`)
    .bind(nextAktif, new Date().toISOString(), targetEmail)
    .run();

  if (nextAktif === 0) {
    await revokeAllUserSessions(db, targetEmail);
  }

  await logAudit(db, {
    actorEmail: actor.email,
    action: 'toggleUserStatus',
    targetId: targetEmail,
    detail: { aktif: nextAktif === 1 }
  });

  return { status: 200, body: { ok: true, email: targetEmail, aktif: nextAktif === 1 } };
}

export async function handleDeleteUser(
  db: D1Database,
  actor: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (actor.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin.' } };
  }

  const targetEmail = String(req.target_email || '').trim().toLowerCase();
  if (!targetEmail) {
    return { status: 400, body: { ok: false, error: 'Email pengguna target wajib diisi.' } };
  }

  if (isSuperAdminEmail(targetEmail)) {
    return {
      status: 403,
      body: { ok: false, error: 'Akun Super Admin utama tidak dapat dihapus.' }
    };
  }

  if (targetEmail === actor.email.trim().toLowerCase()) {
    return {
      status: 403,
      body: { ok: false, error: 'Anda tidak dapat menghapus akun Anda sendiri.' }
    };
  }

  const existing = await db
    .prepare(`SELECT email, nama, peran, bidang FROM users WHERE email = ?`)
    .bind(targetEmail)
    .first<{ email: string; nama: string; peran: string; bidang: string }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Pengguna tidak ditemukan.' } };
  }

  if (existing.peran === 'admin' && !isSuperAdminEmail(actor.email)) {
    return {
      status: 403,
      body: { ok: false, error: 'Hanya Super Admin yang dapat menghapus akun Admin.' }
    };
  }

  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE email = ?`).bind(targetEmail),
    db.prepare(`DELETE FROM event_members WHERE email = ?`).bind(targetEmail),
    db.prepare(`DELETE FROM login_attempts WHERE attempt_key LIKE ?`).bind(`%:${targetEmail}`),
    db.prepare(`DELETE FROM users WHERE email = ?`).bind(targetEmail)
  ]);

  await logAudit(db, {
    actorEmail: actor.email,
    action: 'deleteUser',
    targetId: targetEmail,
    detail: { nama: existing.nama, peran: existing.peran, bidang: existing.bidang }
  });

  return { status: 200, body: { ok: true, email: targetEmail } };
}

export async function handleChangePin(
  db: D1Database,
  user: UserRecord,
  currentTokenHash: string,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const pinBaru = String(req.pinBaru || '').trim();
  if (!/^\d{4,8}$/.test(pinBaru)) {
    return { status: 400, body: { ok: false, error: 'PIN baru harus 4–8 digit angka.' } };
  }

  const newHash = await hashPinPbkdf2(user.email, pinBaru);
  const res = await db
    .prepare(`UPDATE users SET pin_hash = ?, updated_at = ? WHERE email = ?`)
    .bind(newHash, new Date().toISOString(), user.email)
    .run();

  if (!res.meta.changes) {
    return { status: 404, body: { ok: false, error: 'Akun pengguna tidak ditemukan.' } };
  }

  // Cabut semua sesi lain milik pengguna agar perangkat lama otomatis logout
  await revokeAllUserSessions(db, user.email, currentTokenHash);

  await logAudit(db, {
    actorEmail: user.email,
    action: 'changePin',
    targetId: user.email
  });

  return { status: 200, body: { ok: true } };
}

export async function handleSaveBankInfo(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const bankNama = String(req.bank_nama || '').trim().slice(0, 60);
  const bankRekening = String(req.bank_rekening || '').trim().slice(0, 60);
  const bankAtasNama = String(req.bank_atas_nama || '').trim().slice(0, 80);

  if (!bankNama || !bankRekening) {
    return {
      status: 400,
      body: { ok: false, error: 'Nama Bank/E-Wallet dan Nomor Rekening/HP wajib diisi.' }
    };
  }

  await db
    .prepare(
      `UPDATE users
       SET bank_nama = ?, bank_rekening = ?, bank_atas_nama = ?, updated_at = ?
       WHERE email = ?`
    )
    .bind(bankNama, bankRekening, bankAtasNama || user.nama, new Date().toISOString(), user.email)
    .run();

  await logAudit(db, {
    actorEmail: user.email,
    action: 'saveBankInfo',
    targetId: user.email,
    detail: { bankNama, bankRekening }
  });

  return {
    status: 200,
    body: {
      ok: true,
      bank_nama: bankNama,
      bank_rekening: bankRekening,
      bank_atas_nama: bankAtasNama || user.nama
    }
  };
}

export async function handleAddCashReturn(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload,
  origin: string
): Promise<HandlerResult> {
  const access = await getEventAccess(env.DB, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const eid = access.event.event_id;
  const tanggal = String(req.tanggal || '').trim();
  const bidang = user.peran === 'admin' ? String(req.bidang || '').trim() : user.bidang;
  const nominal = Math.round(Number(req.nominal || 0));
  const catatan = String(req.catatan || '').trim();

  if (!isValidIsoDate(tanggal) || !bidang || !Number.isFinite(nominal) || nominal <= 0) {
    return {
      status: 400,
      body: {
        ok: false,
        error: 'Event, tanggal valid, bidang, dan nominal setor balik (> 0) wajib diisi.'
      }
    };
  }

  let buktiUrl = '';
  if (req.buktiBase64) {
    try {
      const saved = await saveMediaImage(env, {
        base64Data: req.buktiBase64,
        eventId: eid,
        kind: 'return',
        actorEmail: user.email,
        origin
      });
      buktiUrl = saved.url;
    } catch (err) {
      if (err instanceof StorageValidationError) {
        return { status: 400, body: { ok: false, error: err.message } };
      }
      throw err;
    }
  }

  const id = generatePrefixedId('RET');
  const oleh = `${user.nama} (${user.email})`;
  await env.DB.prepare(
    `INSERT INTO cash_returns (id, event_id, tanggal, bidang, nominal, catatan, bukti_url, oleh, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, eid, tanggal, bidang, nominal, catatan, buktiUrl, oleh, new Date().toISOString())
    .run();

  await logAudit(env.DB, {
    eventId: eid,
    actorEmail: user.email,
    action: 'addCashReturn',
    targetId: id,
    detail: { nominal, bidang, tanggal }
  });

  return { status: 200, body: { ok: true, id, bukti_url: buktiUrl } };
}

export async function handleDeleteCashReturn(
  env: Env,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  if (!id) return { status: 400, body: { ok: false, error: 'ID setor balik wajib diisi.' } };

  const row = await env.DB.prepare(
    `SELECT id, event_id, bidang, nominal, bukti_url FROM cash_returns WHERE id = ?`
  )
    .bind(id)
    .first<{ id: string; event_id: string; bidang: string; nominal: number; bukti_url: string }>();

  if (!row) {
    return { status: 404, body: { ok: false, error: 'Catatan setor balik tidak ditemukan.' } };
  }

  const access = await getEventAccess(env.DB, user, row.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    row.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: setor balik milik bidang lain.' }
    };
  }

  await env.DB.prepare(`DELETE FROM cash_returns WHERE id = ?`).bind(id).run();
  if (row.bukti_url) await deleteMediaByUrl(env, row.bukti_url);

  await logAudit(env.DB, {
    eventId: row.event_id,
    actorEmail: user.email,
    action: 'deleteCashReturn',
    targetId: id,
    detail: { nominal: row.nominal, bidang: row.bidang }
  });

  return { status: 200, body: { ok: true, id } };
}

export async function handleSaveBudget(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat mengatur pagu RAB.' } };
  }
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const eid = access.event.event_id;
  const bidang = String(req.bidang || '').trim();
  const pagu = Math.round(Number(req.pagu ?? req.nominal ?? -1));

  if (!bidang || !Number.isFinite(pagu) || pagu < 0) {
    return {
      status: 400,
      body: { ok: false, error: 'Bidang dan nominal pagu RAB (>= 0) wajib diisi.' }
    };
  }

  await db
    .prepare(
      `INSERT INTO budgets (event_id, bidang, pagu, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(event_id, bidang) DO UPDATE SET
         pagu = excluded.pagu,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
    .bind(eid, bidang, pagu, user.email, new Date().toISOString())
    .run();

  await logAudit(db, {
    eventId: eid,
    actorEmail: user.email,
    action: 'saveBudget',
    targetId: bidang,
    detail: { bidang, pagu }
  });

  return { status: 200, body: { ok: true, bidang, pagu } };
}

export async function handleDeleteBudget(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat menghapus pagu RAB.' } };
  }
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const bidang = String(req.bidang || '').trim();
  if (!bidang) {
    return { status: 400, body: { ok: false, error: 'Nama bidang wajib diisi.' } };
  }

  const res = await db
    .prepare(`DELETE FROM budgets WHERE event_id = ? AND bidang = ? COLLATE NOCASE`)
    .bind(access.event.event_id, bidang)
    .run();

  if (!res.meta.changes) {
    return { status: 404, body: { ok: false, error: 'Pagu RAB bidang tidak ditemukan.' } };
  }

  await logAudit(db, {
    eventId: access.event.event_id,
    actorEmail: user.email,
    action: 'deleteBudget',
    targetId: bidang,
    detail: { bidang }
  });

  return { status: 200, body: { ok: true, bidang } };
}

export async function handleGetAuditLogs(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  if (user.peran !== 'admin') {
    return { status: 403, body: { ok: false, error: 'Hanya admin yang dapat melihat audit log.' } };
  }

  const eid = String(req.event_id || '').trim();
  const limit = Math.min(200, Math.max(1, Number(req.limit || 100)));

  const res = eid
    ? await db
        .prepare(
          `SELECT id, event_id, actor_email, action, target_id, detail_json, created_at
           FROM audit_logs
           WHERE event_id = ? OR event_id = ''
           ORDER BY id DESC
           LIMIT ?`
        )
        .bind(eid, limit)
        .all<{
          id: number;
          event_id: string;
          actor_email: string;
          action: string;
          target_id: string;
          detail_json: string;
          created_at: string;
        }>()
    : await db
        .prepare(
          `SELECT id, event_id, actor_email, action, target_id, detail_json, created_at
           FROM audit_logs
           ORDER BY id DESC
           LIMIT ?`
        )
        .bind(limit)
        .all<{
          id: number;
          event_id: string;
          actor_email: string;
          action: string;
          target_id: string;
          detail_json: string;
          created_at: string;
        }>();

  return {
    status: 200,
    body: {
      ok: true,
      logs: res.results || []
    }
  };
}

function parseNeedJumlah(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: 1 };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > 999999) {
    return { ok: false, error: 'Jumlah item harus berupa bilangan bulat minimal 1.' };
  }
  return { ok: true, value: num };
}

function parseNeedSatuan(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: 'pcs' };
  }
  const clean = String(raw).trim();
  if (!clean) {
    return { ok: true, value: 'pcs' };
  }
  if (clean.length > 30) {
    return { ok: false, error: 'Satuan maksimal 30 karakter.' };
  }
  return { ok: true, value: clean };
}

export async function handleAddNeed(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const access = await getEventAccess(db, user, String(req.event_id || ''));
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  const eid = access.event.event_id;
  const requestedBidang = String(req.bidang || '').trim();
  if (
    user.peran !== 'admin' &&
    requestedBidang &&
    requestedBidang.toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: {
        ok: false,
        error: 'Akses ditolak: PIC hanya dapat menambah kebutuhan untuk bidangnya sendiri.'
      }
    };
  }

  const bidang = user.peran === 'admin' ? requestedBidang : user.bidang.trim();
  const namaItem = String(req.nama_item || '').trim().slice(0, 160);
  const kategori = String(req.kategori || '').trim().slice(0, 100);
  const catatan = String(req.catatan || '').trim().slice(0, 300);

  const parsedJumlah = parseNeedJumlah(req.jumlah);
  if (!parsedJumlah.ok) {
    return { status: 400, body: { ok: false, error: parsedJumlah.error } };
  }
  const jumlah = parsedJumlah.value;

  const parsedSatuan = parseNeedSatuan(req.satuan);
  if (!parsedSatuan.ok) {
    return { status: 400, body: { ok: false, error: parsedSatuan.error } };
  }
  const satuan = parsedSatuan.value;

  let estimasiBiaya = 0;
  if (
    req.estimasi_biaya !== undefined &&
    req.estimasi_biaya !== null &&
    String(req.estimasi_biaya).trim() !== ''
  ) {
    const estRaw = Number(req.estimasi_biaya);
    if (!Number.isFinite(estRaw) || estRaw < 0) {
      return {
        status: 400,
        body: { ok: false, error: 'Estimasi biaya harus berupa angka >= 0.' }
      };
    }
    estimasiBiaya = Math.round(estRaw);
  }

  if (!bidang || !namaItem) {
    return {
      status: 400,
      body: { ok: false, error: 'Bidang dan nama item kebutuhan wajib diisi.' }
    };
  }

  const id = generatePrefixedId('NEED');
  const dibuatOleh = `${user.nama} (${user.email})`;
  const dibuat = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO kebutuhan_pic
       (id, event_id, bidang, kategori, nama_item, jumlah, satuan, estimasi_biaya, status, expense_id, catatan, dibuat_oleh, dibuat)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'LISTED', '', ?, ?, ?)`
    )
    .bind(
      id,
      eid,
      bidang,
      kategori,
      namaItem,
      jumlah,
      satuan,
      estimasiBiaya,
      catatan,
      dibuatOleh,
      dibuat
    )
    .run();

  await logAudit(db, {
    eventId: eid,
    actorEmail: user.email,
    action: 'addNeed',
    targetId: id,
    detail: { bidang, kategori, nama_item: namaItem, jumlah, satuan, estimasi_biaya: estimasiBiaya }
  });

  const need: NeedRecord = {
    id,
    event_id: eid,
    bidang,
    kategori,
    nama_item: namaItem,
    jumlah,
    satuan,
    estimasi_biaya: estimasiBiaya,
    status: 'LISTED',
    expense_id: '',
    catatan,
    dibuat_oleh: dibuatOleh,
    dibuat
  };

  return { status: 200, body: { ok: true, id, need } };
}

export async function handleEditNeed(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  if (!id) {
    return { status: 400, body: { ok: false, error: 'ID item kebutuhan wajib diisi.' } };
  }

  const existing = await db
    .prepare(
      `SELECT id, event_id, bidang, kategori, nama_item, COALESCE(jumlah, 1) AS jumlah,
              COALESCE(NULLIF(satuan, ''), 'pcs') AS satuan, estimasi_biaya, status,
              expense_id, catatan, dibuat_oleh, dibuat
       FROM kebutuhan_pic
       WHERE id = ?`
    )
    .bind(id)
    .first<NeedRecord>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Item kebutuhan tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: item kebutuhan milik bidang lain.' }
    };
  }

  if (
    user.peran !== 'admin' &&
    req.bidang !== undefined &&
    String(req.bidang).trim() !== '' &&
    String(req.bidang).trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: {
        ok: false,
        error: 'Akses ditolak: PIC hanya dapat mengubah kebutuhan untuk bidangnya sendiri.'
      }
    };
  }

  const bidang =
    user.peran === 'admin' && req.bidang !== undefined && String(req.bidang).trim()
      ? String(req.bidang).trim()
      : existing.bidang;
  const kategori =
    req.kategori !== undefined ? String(req.kategori).trim().slice(0, 100) : existing.kategori;
  const namaItem =
    req.nama_item !== undefined ? String(req.nama_item).trim().slice(0, 160) : existing.nama_item;

  if (!bidang || !namaItem) {
    return {
      status: 400,
      body: { ok: false, error: 'Bidang dan nama item kebutuhan wajib diisi.' }
    };
  }

  let jumlah = Math.max(1, Number(existing.jumlah || 1));
  if (req.jumlah !== undefined) {
    const parsedJumlah = parseNeedJumlah(req.jumlah);
    if (!parsedJumlah.ok) {
      return { status: 400, body: { ok: false, error: parsedJumlah.error } };
    }
    jumlah = parsedJumlah.value;
  }

  let satuan = String(existing.satuan || '').trim() || 'pcs';
  if (req.satuan !== undefined) {
    const parsedSatuan = parseNeedSatuan(req.satuan);
    if (!parsedSatuan.ok) {
      return { status: 400, body: { ok: false, error: parsedSatuan.error } };
    }
    satuan = parsedSatuan.value;
  }

  let estimasiBiaya = Number(existing.estimasi_biaya || 0);
  if (req.estimasi_biaya !== undefined) {
    if (req.estimasi_biaya === null || String(req.estimasi_biaya).trim() === '') {
      estimasiBiaya = 0;
    } else {
      const estRaw = Number(req.estimasi_biaya);
      if (!Number.isFinite(estRaw) || estRaw < 0) {
        return {
          status: 400,
          body: { ok: false, error: 'Estimasi biaya harus berupa angka >= 0.' }
        };
      }
      estimasiBiaya = Math.round(estRaw);
    }
  }

  const catatan =
    req.catatan !== undefined ? String(req.catatan).trim().slice(0, 300) : existing.catatan;

  await db
    .prepare(
      `UPDATE kebutuhan_pic
       SET bidang = ?, kategori = ?, nama_item = ?, jumlah = ?, satuan = ?, estimasi_biaya = ?, catatan = ?
       WHERE id = ?`
    )
    .bind(bidang, kategori, namaItem, jumlah, satuan, estimasiBiaya, catatan, id)
    .run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'editNeed',
    targetId: id,
    detail: { bidang, kategori, nama_item: namaItem, jumlah, satuan, estimasi_biaya: estimasiBiaya }
  });

  const need: NeedRecord = {
    ...existing,
    bidang,
    kategori,
    nama_item: namaItem,
    jumlah,
    satuan,
    estimasi_biaya: estimasiBiaya,
    catatan
  };

  return { status: 200, body: { ok: true, id, need } };
}

export async function handleToggleNeed(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  if (!id) {
    return { status: 400, body: { ok: false, error: 'ID item kebutuhan wajib diisi.' } };
  }

  const existing = await db
    .prepare(
      `SELECT id, event_id, bidang, status, expense_id, nama_item
       FROM kebutuhan_pic
       WHERE id = ?`
    )
    .bind(id)
    .first<{
      id: string;
      event_id: string;
      bidang: string;
      status: string;
      expense_id: string;
      nama_item: string;
    }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Item kebutuhan tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: item kebutuhan milik bidang lain.' }
    };
  }

  let nextStatus: 'LISTED' | 'COMPLETE';
  if (req.status !== undefined && String(req.status).trim() !== '') {
    const requested = String(req.status).trim().toUpperCase();
    if (requested !== 'LISTED' && requested !== 'COMPLETE') {
      return {
        status: 400,
        body: { ok: false, error: 'Status kebutuhan harus LISTED atau COMPLETE.' }
      };
    }
    nextStatus = requested;
  } else {
    nextStatus = existing.status === 'COMPLETE' ? 'LISTED' : 'COMPLETE';
  }

  const nextExpenseId = nextStatus === 'LISTED' ? '' : existing.expense_id || '';

  await db
    .prepare(`UPDATE kebutuhan_pic SET status = ?, expense_id = ? WHERE id = ?`)
    .bind(nextStatus, nextExpenseId, id)
    .run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'toggleNeed',
    targetId: id,
    detail: { nama_item: existing.nama_item, status: nextStatus }
  });

  return { status: 200, body: { ok: true, id, status: nextStatus, expense_id: nextExpenseId } };
}

export async function handleDeleteNeed(
  db: D1Database,
  user: UserRecord,
  req: ApiRequestPayload
): Promise<HandlerResult> {
  const id = String(req.id || '').trim();
  if (!id) {
    return { status: 400, body: { ok: false, error: 'ID item kebutuhan wajib diisi.' } };
  }

  const existing = await db
    .prepare(
      `SELECT id, event_id, bidang, nama_item
       FROM kebutuhan_pic
       WHERE id = ?`
    )
    .bind(id)
    .first<{ id: string; event_id: string; bidang: string; nama_item: string }>();

  if (!existing) {
    return { status: 404, body: { ok: false, error: 'Item kebutuhan tidak ditemukan.' } };
  }

  const access = await getEventAccess(db, user, existing.event_id);
  if (!access.ok) return access.result;
  const lockErr = assertEventWritable(access.event);
  if (lockErr) return lockErr;

  if (
    user.peran !== 'admin' &&
    existing.bidang.trim().toLowerCase() !== user.bidang.trim().toLowerCase()
  ) {
    return {
      status: 403,
      body: { ok: false, error: 'Akses ditolak: item kebutuhan milik bidang lain.' }
    };
  }

  await db.prepare(`DELETE FROM kebutuhan_pic WHERE id = ?`).bind(id).run();

  await logAudit(db, {
    eventId: existing.event_id,
    actorEmail: user.email,
    action: 'deleteNeed',
    targetId: id,
    detail: { bidang: existing.bidang, nama_item: existing.nama_item }
  });

  return { status: 200, body: { ok: true, id } };
}


