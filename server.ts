import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import worker from './src/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const MIGRATIONS_DIR = path.resolve(__dirname, 'migrations');
const DATA_DIR = path.resolve(__dirname, '.data');
const DB_PATH = path.join(DATA_DIR, 'finstage.sqlite');

const PORT = 3000;
const HOST = '0.0.0.0';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

type SqlValue = null | number | string | Uint8Array;

function normalizeParam(val: unknown): SqlValue {
  if (val === undefined || val === null) return null;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (typeof val === 'number' || typeof val === 'string') return val;
  return String(val);
}

class LocalD1PreparedStatement {
  private readonly sqlite: DatabaseSync;
  private readonly sql: string;
  private readonly params: SqlValue[];

  constructor(sqlite: DatabaseSync, sql: string, params: SqlValue[] = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): LocalD1PreparedStatement {
    return new LocalD1PreparedStatement(
      this.sqlite,
      this.sql,
      values.map((v) => normalizeParam(v))
    );
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.sql);
    const row = stmt.get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) {
      return (row[colName] as T) ?? null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[];
    success: boolean;
    meta: { changes: number; last_row_id: number };
  }> {
    const stmt = this.sqlite.prepare(this.sql);
    const rows = stmt.all(...this.params) as T[];
    return {
      results: rows,
      success: true,
      meta: { changes: 0, last_row_id: 0 }
    };
  }

  async run(): Promise<{
    results: unknown[];
    success: boolean;
    meta: { changes: number; last_row_id: number };
  }> {
    const stmt = this.sqlite.prepare(this.sql);
    const info = stmt.run(...this.params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0)
      }
    };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const stmt = this.sqlite.prepare(this.sql);
    const rows = stmt.all(...this.params) as Record<string, unknown>[];
    return rows.map((r) => Object.values(r) as unknown as T);
  }

  _executeSync(): {
    results: unknown[];
    success: boolean;
    meta: { changes: number; last_row_id: number };
  } {
    const trimmed = this.sql.trim().toUpperCase();
    const stmt = this.sqlite.prepare(this.sql);
    if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
      const rows = stmt.all(...this.params);
      return {
        results: rows,
        success: true,
        meta: { changes: 0, last_row_id: 0 }
      };
    }
    const info = stmt.run(...this.params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0)
      }
    };
  }
}

class LocalD1Database {
  private readonly sqlite: DatabaseSync;

  constructor(sqlite: DatabaseSync) {
    this.sqlite = sqlite;
  }

  prepare(query: string): LocalD1PreparedStatement {
    return new LocalD1PreparedStatement(this.sqlite, query);
  }

  async batch(statements: LocalD1PreparedStatement[]): Promise<
    Array<{
      results: unknown[];
      success: boolean;
      meta: { changes: number; last_row_id: number };
    }>
  > {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((s) => s._executeSync());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    const start = Date.now();
    this.sqlite.exec(query);
    return { count: 1, duration: Date.now() - start };
  }
}

function initDatabase(): LocalD1Database {
  let sqlite: DatabaseSync;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    sqlite = new DatabaseSync(DB_PATH);
  } catch {
    sqlite = new DatabaseSync(':memory:');
  }

  sqlite.exec(`PRAGMA journal_mode = WAL;`);
  sqlite.exec(`PRAGMA foreign_keys = OFF;`);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _local_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  if (fs.existsSync(MIGRATIONS_DIR)) {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const checkStmt = sqlite.prepare(`SELECT 1 FROM _local_migrations WHERE name = ?`);
    const markStmt = sqlite.prepare(
      `INSERT INTO _local_migrations (name, applied_at) VALUES (?, ?)`
    );

    for (const file of files) {
      if (checkStmt.get(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      sqlite.exec('BEGIN');
      try {
        sqlite.exec(sql);
        markStmt.run(file, new Date().toISOString());
        sqlite.exec('COMMIT');
      } catch (err) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw new Error(
          `Failed applying migration ${file}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  return new LocalD1Database(sqlite);
}

function createStaticAssetsFetcher(publicDir: string) {
  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      let reqPath: string;
      try {
        reqPath = decodeURIComponent(url.pathname);
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      if (reqPath === '/' || reqPath === '') {
        reqPath = '/index.html';
      }

      const resolved = path.resolve(publicDir, '.' + reqPath);
      if (!resolved.startsWith(publicDir)) {
        return new Response('Forbidden', { status: 403 });
      }

      let targetFile = resolved;
      if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
        // SPA fallback for navigation routes
        const hasExt = path.extname(reqPath) !== '';
        if (hasExt) {
          return new Response('Not Found', { status: 404 });
        }
        targetFile = path.join(publicDir, 'index.html');
      }

      if (!fs.existsSync(targetFile)) {
        return new Response('Not Found', { status: 404 });
      }

      const ext = path.extname(targetFile).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const data = fs.readFileSync(targetFile);

      return new Response(request.method === 'HEAD' ? null : data, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(data.byteLength),
          'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
        }
      });
    }
  };
}

const db = initDatabase();
const assetsFetcher = createStaticAssetsFetcher(PUBLIC_DIR);

const workerEnv = {
  DB: db,
  ASSETS: assetsFetcher,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || '*',
  ALLOW_LOCALHOST: 'true',
  SESSION_TTL_SEC: process.env.SESSION_TTL_SEC || '21600',
  OCR_MODEL: process.env.OCR_MODEL || '@cf/meta/llama-3.2-11b-vision-instruct'
} as unknown as Env;

const executionCtx = {
  waitUntil(promise: Promise<unknown>) {
    Promise.resolve(promise).catch(() => {});
  },
  passThroughOnException() {}
} as unknown as ExecutionContext;

function readIncomingBody(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const proto =
      String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = forwardedHost || req.headers.host || `localhost:${PORT}`;
    const fullUrl = `${proto}://${host}${req.url || '/'}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        v.forEach((item) => headers.append(k, item));
      } else {
        headers.set(k, v);
      }
    }

    const method = (req.method || 'GET').toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const bodyBytes = hasBody ? await readIncomingBody(req) : undefined;

    const webReq = new Request(fullUrl, {
      method,
      headers,
      body: hasBody && bodyBytes && bodyBytes.byteLength > 0 ? Buffer.from(bodyBytes) : undefined
    });

    const webRes = await worker.fetch(webReq, workerEnv, executionCtx);

    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((val, key) => {
      outHeaders[key] = val;
    });

    res.writeHead(webRes.status, outHeaders);
    if (method === 'HEAD' || !webRes.body) {
      res.end();
      return;
    }

    const arrayBuf = await webRes.arrayBuffer();
    res.end(Buffer.from(arrayBuf));
  } catch (err) {
    console.error('[FinStage Dev Server Error]', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ ok: false, error: 'Internal server error' }));
  }
});

server.on('error', (err) => {
  console.error('[FinStage Server Listen Error]', err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`FinStage dev server ready at http://localhost:${PORT} (listening on ${HOST}:${PORT})`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
