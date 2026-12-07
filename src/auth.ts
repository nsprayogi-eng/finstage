import {
  hashPinPbkdf2,
  randomHex,
  sha256Hex,
  timingSafeEqualStrings,
  verifyPin
} from './crypto.js';
import { SUPER_ADMIN_EMAIL } from './types.js';
import type { ApiRequestPayload, ApiResponse, EventRecord, UserRecord } from './types.js';

const MAX_PAIR_FAIL = 5;
const MAX_IP_FAIL = 20;
const LOCKOUT_SEC = 600;

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

export async function getAccessibleEvents(
  db: D1Database,
  user: UserRecord
): Promise<EventRecord[]> {
  if (user.peran === 'admin') {
    const res = await db
      .prepare(
        `SELECT event_id, nama_event, tanggal_event, status
         FROM events
         ORDER BY created_at DESC, tanggal_event DESC`
      )
      .all<EventRecord>();
    return res.results || [];
  }

  const res = await db
    .prepare(
      `SELECT e.event_id, e.nama_event, e.tanggal_event, e.status
       FROM events e
       WHERE NOT EXISTS (
         SELECT 1 FROM event_members em WHERE em.event_id = e.event_id
       )
       OR EXISTS (
         SELECT 1 FROM event_members em WHERE em.event_id = e.event_id AND em.email = ?
       )
       ORDER BY e.created_at DESC, e.tanggal_event DESC`
    )
    .bind(user.email)
    .all<EventRecord>();
  return res.results || [];
}

async function checkLoginRateLimit(
  db: D1Database,
  clientIp: string,
  cleanEmail: string,
  nowSec: number
): Promise<number> {
  const pairKey = `pair:${clientIp}:${cleanEmail}`;
  const ipKey = `ip:${clientIp}`;

  const rows = await db
    .prepare(
      `SELECT attempt_key, fail_count, locked_until, updated_at
       FROM login_attempts
       WHERE attempt_key IN (?, ?)`
    )
    .bind(pairKey, ipKey)
    .all<{
      attempt_key: string;
      fail_count: number;
      locked_until: number;
      updated_at: number;
    }>();

  let maxWait = 0;
  for (const row of rows.results || []) {
    if (row.locked_until > nowSec) {
      maxWait = Math.max(maxWait, row.locked_until - nowSec);
    }
  }
  return maxWait;
}

async function recordLoginFailure(
  db: D1Database,
  clientIp: string,
  cleanEmail: string,
  nowSec: number
): Promise<void> {
  const entries = [
    { key: `pair:${clientIp}:${cleanEmail}`, maxFail: MAX_PAIR_FAIL },
    { key: `ip:${clientIp}`, maxFail: MAX_IP_FAIL }
  ];

  for (const entry of entries) {
    const existing = await db
      .prepare(
        `SELECT fail_count, locked_until, updated_at
         FROM login_attempts
         WHERE attempt_key = ?`
      )
      .bind(entry.key)
      .first<{ fail_count: number; locked_until: number; updated_at: number }>();

    const windowExpired = !existing || nowSec - existing.updated_at > LOCKOUT_SEC;
    const nextCount = windowExpired ? 1 : existing.fail_count + 1;
    const lockedUntil = nextCount >= entry.maxFail ? nowSec + LOCKOUT_SEC : 0;

    await db
      .prepare(
        `INSERT INTO login_attempts (attempt_key, fail_count, locked_until, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(attempt_key) DO UPDATE SET
           fail_count = excluded.fail_count,
           locked_until = excluded.locked_until,
           updated_at = excluded.updated_at`
      )
      .bind(entry.key, nextCount, lockedUntil, nowSec)
      .run();
  }
}

export async function handleLogin(
  db: D1Database,
  request: Request,
  payload: ApiRequestPayload,
  ttlSec: number
): Promise<{ status: number; body: ApiResponse }> {
  const cleanEmail = String(payload.email || '').trim().toLowerCase();
  const cleanPin = String(payload.pin || '').trim();
  if (!cleanEmail || !cleanPin) {
    return { status: 400, body: { ok: false, error: 'Email dan PIN wajib diisi.' } };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const clientIp = getClientIp(request);

  const waitSec = await checkLoginRateLimit(db, clientIp, cleanEmail, nowSec);
  if (waitSec > 0) {
    const waitMin = Math.max(1, Math.ceil(waitSec / 60));
    return {
      status: 429,
      body: {
        ok: false,
        code: 'RATE_LIMITED',
        error: `Terlalu banyak percobaan gagal dari perangkat ini. Coba lagi dalam ${waitMin} menit.`
      }
    };
  }

  const row = await db
    .prepare(
      `SELECT email, nama, pin_hash, peran, bidang, aktif, bank_nama, bank_rekening, bank_atas_nama
       FROM users
       WHERE email = ?`
    )
    .bind(cleanEmail)
    .first<{
      email: string;
      nama: string;
      pin_hash: string;
      peran: string;
      bidang: string;
      aktif: number;
      bank_nama: string;
      bank_rekening: string;
      bank_atas_nama: string;
    }>();

  if (!row || row.aktif !== 1) {
    // Eksekusi digest dummy agar timing tidak mudah dipakai enumerasi email
    await sha256Hex(`${cleanEmail}:${cleanPin}:dummy`);
    await recordLoginFailure(db, clientIp, cleanEmail, nowSec);
    return { status: 401, body: { ok: false, error: 'Email atau PIN salah.' } };
  }

  const check = await verifyPin(cleanEmail, cleanPin, row.pin_hash);
  if (!check.valid) {
    await recordLoginFailure(db, clientIp, cleanEmail, nowSec);
    return { status: 401, body: { ok: false, error: 'Email atau PIN salah.' } };
  }

  // Login berhasil: reset rate limit pasangan IP+email
  await db
    .prepare(`DELETE FROM login_attempts WHERE attempt_key = ?`)
    .bind(`pair:${clientIp}:${cleanEmail}`)
    .run();

  if (check.needsUpgrade) {
    const newHash = await hashPinPbkdf2(cleanEmail, cleanPin);
    await db
      .prepare(`UPDATE users SET pin_hash = ?, updated_at = ? WHERE email = ?`)
      .bind(newHash, new Date().toISOString(), row.email)
      .run();
  }

  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expiresAt = nowSec + ttlSec;

  await db
    .prepare(
      `INSERT INTO sessions (token_hash, email, expires_at, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(tokenHash, row.email, expiresAt, clientIp, nowSec)
    .run();

  const cleanRowEmail = row.email.trim().toLowerCase();
  const user: UserRecord = {
    email: cleanRowEmail,
    nama: row.nama,
    peran: row.peran === 'admin' ? 'admin' : 'pic',
    bidang: row.bidang,
    is_super_admin: cleanRowEmail === SUPER_ADMIN_EMAIL,
    bank_nama: row.bank_nama || '',
    bank_rekening: row.bank_rekening || '',
    bank_atas_nama: row.bank_atas_nama || ''
  };

  const events = await getAccessibleEvents(db, user);

  return {
    status: 200,
    body: {
      ok: true,
      token,
      user,
      events
    }
  };
}

export async function authenticateSession(
  db: D1Database,
  ctx: ExecutionContext,
  email: string | undefined,
  token: string | undefined,
  ttlSec: number
): Promise<{ user: UserRecord; tokenHash: string } | null> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanToken = String(token || '').trim();
  if (!cleanEmail || !cleanToken) return null;

  const tokenHash = await sha256Hex(cleanToken);
  const nowSec = Math.floor(Date.now() / 1000);

  const row = await db
    .prepare(
      `SELECT s.token_hash, s.expires_at, u.email, u.nama, u.peran, u.bidang, u.aktif,
              u.bank_nama, u.bank_rekening, u.bank_atas_nama
       FROM sessions s
       JOIN users u ON u.email = s.email
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first<{
      token_hash: string;
      expires_at: number;
      email: string;
      nama: string;
      peran: string;
      bidang: string;
      aktif: number;
      bank_nama: string;
      bank_rekening: string;
      bank_atas_nama: string;
    }>();

  if (!row || row.aktif !== 1 || row.expires_at <= nowSec) {
    return null;
  }

  const emailMatches = await timingSafeEqualStrings(
    row.email.trim().toLowerCase(),
    cleanEmail
  );
  const tokenMatches = await timingSafeEqualStrings(row.token_hash, tokenHash);
  if (!emailMatches || !tokenMatches) {
    return null;
  }

  ctx.waitUntil(
    db
      .prepare(`UPDATE sessions SET expires_at = ? WHERE token_hash = ?`)
      .bind(nowSec + ttlSec, tokenHash)
      .run()
      .catch(() => {})
  );

  // Bersihkan sesi kedaluwarsa secara berkala di latar belakang
  if (nowSec % 10 === 0) {
    ctx.waitUntil(
      db
        .prepare(`DELETE FROM sessions WHERE expires_at <= ?`)
        .bind(nowSec)
        .run()
        .catch(() => {})
    );
  }

  const cleanEmailAddr = row.email.trim().toLowerCase();
  return {
    tokenHash,
    user: {
      email: cleanEmailAddr,
      nama: row.nama,
      peran: row.peran === 'admin' ? 'admin' : 'pic',
      bidang: row.bidang,
      is_super_admin: cleanEmailAddr === SUPER_ADMIN_EMAIL,
      bank_nama: row.bank_nama || '',
      bank_rekening: row.bank_rekening || '',
      bank_atas_nama: row.bank_atas_nama || ''
    }
  };
}

export async function revokeSession(db: D1Database, token: string | undefined): Promise<void> {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) return;
  const tokenHash = await sha256Hex(cleanToken);
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
}

export async function revokeAllUserSessions(
  db: D1Database,
  email: string,
  exceptTokenHash?: string
): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  if (exceptTokenHash) {
    await db
      .prepare(`DELETE FROM sessions WHERE email = ? AND token_hash != ?`)
      .bind(cleanEmail, exceptTokenHash)
      .run();
  } else {
    await db.prepare(`DELETE FROM sessions WHERE email = ?`).bind(cleanEmail).run();
  }
}
