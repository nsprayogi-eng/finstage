import { randomHex } from './crypto.js';

const MAX_BASE64_CHARS = 2_150_000;
const MAX_IMAGE_BYTES = 1_572_864; // 1.5 MB
const D1_CHUNK_SIZE = 60 * 1024; // 60 KB (< batas 100 KB SQL statement D1)

export interface DecodedImage {
  bytes: Uint8Array;
  ext: 'jpg' | 'png' | 'webp';
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
}

export function detectImageFormat(
  bytes: Uint8Array
): Pick<DecodedImage, 'ext' | 'mimeType'> | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

export function decodeBase64Image(base64Data: string): DecodedImage {
  const raw = String(base64Data || '').trim();
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
  if (!stripped) {
    throw new StorageValidationError('Data gambar kosong.');
  }
  if (stripped.length > MAX_BASE64_CHARS) {
    throw new StorageValidationError('Ukuran foto terlalu besar (maksimal 1,5 MB).');
  }

  let binary: string;
  try {
    binary = atob(stripped);
  } catch {
    throw new StorageValidationError('Encoding base64 gambar tidak valid.');
  }

  if (binary.length > MAX_IMAGE_BYTES) {
    throw new StorageValidationError('Ukuran file gambar melebihi batas 1,5 MB.');
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const format = detectImageFormat(bytes);
  if (!format) {
    throw new StorageValidationError(
      'Format file gambar tidak valid. Gunakan JPEG, PNG, atau WebP.'
    );
  }

  return { bytes, ...format };
}

export class StorageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageValidationError';
  }
}

export async function saveMediaImage(
  env: Env,
  opts: {
    base64Data: string;
    eventId: string;
    kind: 'nota' | 'reimb' | 'return';
    actorEmail: string;
    origin: string;
  }
): Promise<{ fileKey: string; url: string }> {
  const { bytes, ext, mimeType } = decodeBase64Image(opts.base64Data);
  const compactDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fileKey = `${compactDate}-${randomHex(20)}.${ext}`;
  const nowIso = new Date().toISOString();

  const bucket = (env as { BUCKET?: R2Bucket }).BUCKET;
  if (bucket) {
    await bucket.put(fileKey, bytes, {
      httpMetadata: {
        contentType: mimeType
      },
      customMetadata: {
        event_id: opts.eventId,
        kind: opts.kind
      }
    });

    await env.DB.prepare(
      `INSERT INTO media_files
       (file_key, event_id, kind, mime_type, total_size, chunk_count, storage_backend, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 0, 'r2', ?, ?)`
    )
      .bind(fileKey, opts.eventId, opts.kind, mimeType, bytes.byteLength, opts.actorEmail, nowIso)
      .run();
  } else {
    const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / D1_CHUNK_SIZE));
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO media_files
         (file_key, event_id, kind, mime_type, total_size, chunk_count, storage_backend, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'd1', ?, ?)`
      ).bind(
        fileKey,
        opts.eventId,
        opts.kind,
        mimeType,
        bytes.byteLength,
        chunkCount,
        opts.actorEmail,
        nowIso
      )
    ];

    for (let i = 0; i < chunkCount; i++) {
      const start = i * D1_CHUNK_SIZE;
      const end = Math.min(bytes.byteLength, start + D1_CHUNK_SIZE);
      const slice = bytes.slice(start, end);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO media_chunks (file_key, chunk_index, chunk_data) VALUES (?, ?, ?)`
        ).bind(fileKey, i, slice)
      );
    }

    await env.DB.batch(stmts);
  }

  const cleanOrigin = opts.origin.replace(/\/$/, '');
  return {
    fileKey,
    url: `${cleanOrigin}/files/${fileKey}`
  };
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return new Uint8Array(raw as number[]);
  return new Uint8Array(0);
}

export async function serveMediaFile(env: Env, fileKey: string): Promise<Response> {
  if (!/^[a-zA-Z0-9._-]{10,120}$/.test(fileKey)) {
    return new Response('File key tidak valid.', { status: 400 });
  }

  const meta = await env.DB.prepare(
    `SELECT mime_type, total_size, storage_backend FROM media_files WHERE file_key = ?`
  )
    .bind(fileKey)
    .first<{ mime_type: string; total_size: number; storage_backend: 'r2' | 'd1' }>();

  const securityHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'private, max-age=86400, immutable'
  };

  const bucket = (env as { BUCKET?: R2Bucket }).BUCKET;

  if ((!meta || meta.storage_backend === 'r2') && bucket) {
    const obj = await bucket.get(fileKey);
    if (!obj) {
      return new Response('Berkas tidak ditemukan.', { status: 404 });
    }
    const contentType =
      meta?.mime_type || obj.httpMetadata?.contentType || 'application/octet-stream';
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        ...securityHeaders
      }
    });
  }

  if (!meta) {
    return new Response('Berkas tidak ditemukan.', { status: 404 });
  }

  const chunksRes = await env.DB.prepare(
    `SELECT chunk_data FROM media_chunks WHERE file_key = ? ORDER BY chunk_index ASC`
  )
    .bind(fileKey)
    .all<{ chunk_data: unknown }>();

  const rows = chunksRes.results || [];
  if (!rows.length) {
    return new Response('Berkas tidak ditemukan.', { status: 404 });
  }

  const buffers = rows.map((r) => toUint8Array(r.chunk_data));
  const totalLen = buffers.reduce((sum, b) => sum + b.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of buffers) {
    combined.set(b, offset);
    offset += b.byteLength;
  }

  return new Response(combined, {
    status: 200,
    headers: {
      'Content-Type': meta.mime_type || 'image/jpeg',
      'Content-Length': String(combined.byteLength),
      ...securityHeaders
    }
  });
}

export async function deleteMediaByUrl(env: Env, urlStr: string | undefined): Promise<void> {
  const raw = String(urlStr || '').trim();
  if (!raw) return;
  const match = raw.match(/\/files\/([a-zA-Z0-9._-]{10,120})(?:[?#].*)?$/);
  if (!match) return;
  const fileKey = match[1];

  const bucket = (env as { BUCKET?: R2Bucket }).BUCKET;
  if (bucket) {
    await bucket.delete(fileKey).catch(() => {});
  }

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM media_chunks WHERE file_key = ?`).bind(fileKey),
    env.DB.prepare(`DELETE FROM media_files WHERE file_key = ?`).bind(fileKey)
  ]);
}
