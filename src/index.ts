import { authenticateSession, handleLogin, revokeSession } from './auth.js';
import {
  handleAddAlokasi,
  handleAddCashReturn,
  handleAddCategory,
  handleAddExpense,
  handleAddModal,
  handleAddNeed,
  handleChangePin,
  handleCreateEvent,
  handleDeleteAlokasi,
  handleDeleteBudget,
  handleDeleteCashReturn,
  handleDeleteCategory,
  handleDeleteExpense,
  handleDeleteModal,
  handleDeleteNeed,
  handleDeleteUser,
  handleEditAlokasi,
  handleEditCategory,
  handleEditExpense,
  handleEditNeed,
  handleGetAuditLogs,
  handleGetBootstrap,
  handleGetEvents,
  handleGetUsers,
  handleMarkReimbursed,
  handleMarkReimbursedBatch,
  handleSaveBankInfo,
  handleSaveBudget,
  handleSaveUser,
  handleSetEventStatus,
  handleToggleCategory,
  handleToggleNeed,
  handleToggleUserStatus
} from './handlers.js';
import { handleOcrReceipt } from './ocr.js';
import { serveMediaFile } from './storage.js';
import type { ApiRequestPayload, ApiResponse } from './types.js';
import { APP_VERSION } from './version.js';

const MAX_BODY_BYTES = 2_621_440; // 2.5 MB
const DEFAULT_TTL_SEC = 21600;

function isOriginAllowed(origin: string | null, requestUrl: URL, env: Env): boolean {
  if (!origin) return true;
  if (origin === requestUrl.origin) return true;

  const allowedRaw = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowedRaw.includes('*')) return true;
  if (allowedRaw.includes(origin)) return true;

  if (
    String(env.ALLOW_LOCALHOST || '').toLowerCase() === 'true' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  ) {
    return true;
  }

  return false;
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(
  body: ApiResponse,
  status = 200,
  corsHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders
    }
  });
}

async function readBodyTextWithLimit(
  request: Request,
  limitBytes: number
): Promise<{ text: string } | { tooLarge: true }> {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > limitBytes) {
      return { tooLarge: true };
    }
  }

  if (!request.body) return { text: '' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder().decode(combined) };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const originAllowed = isOriginAllowed(origin, url, env);
    const corsHeaders = originAllowed ? buildCorsHeaders(origin) : {};

    if (request.method === 'OPTIONS') {
      if (!originAllowed) {
        return jsonResponse(
          { ok: false, code: 'ORIGIN_FORBIDDEN', error: 'Origin tidak diizinkan.' },
          403
        );
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Endpoint media: /files/:fileKey
    if (request.method === 'GET' && url.pathname.startsWith('/files/')) {
      const fileKey = url.pathname.slice('/files/'.length);
      return serveMediaFile(env, fileKey);
    }

    // Endpoint health API
    if (
      request.method === 'GET' &&
      (url.pathname === '/api' || url.pathname === '/api/health')
    ) {
      return jsonResponse(
        { ok: true, version: APP_VERSION, message: `FinStage Cloudflare D1 API aktif (${APP_VERSION}).` },
        200,
        corsHeaders
      );
    }

    // Endpoint POST/PUT/PATCH API (mendukung /, /api, /api/v1 untuk kompatibilitas v8/v9/v10)
    const isApiPostPath =
      (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH') &&
      (url.pathname === '/' || url.pathname === '/api' || url.pathname === '/api/v1');

    if (isApiPostPath) {
      if (!originAllowed) {
        return jsonResponse(
          {
            ok: false,
            code: 'ORIGIN_FORBIDDEN',
            error: 'Origin tidak diizinkan mengakses API ini.'
          },
          403
        );
      }

      let action = '';
      try {
        const bodyRes = await readBodyTextWithLimit(request, MAX_BODY_BYTES);
        if ('tooLarge' in bodyRes) {
          return jsonResponse(
            { ok: false, error: 'Ukuran payload melebihi batas maksimal 2,5 MB.' },
            413,
            corsHeaders
          );
        }

        if (!bodyRes.text.trim()) {
          return jsonResponse({ ok: false, error: 'Payload kosong.' }, 400, corsHeaders);
        }

        let req: ApiRequestPayload;
        try {
          req = JSON.parse(bodyRes.text) as ApiRequestPayload;
        } catch {
          return jsonResponse(
            { ok: false, code: 'INVALID_JSON', error: 'Format payload JSON tidak valid.' },
            400,
            corsHeaders
          );
        }

        if (!req || typeof req !== 'object' || Array.isArray(req)) {
          return jsonResponse(
            { ok: false, error: 'Payload harus berupa objek JSON.' },
            400,
            corsHeaders
          );
        }

        action = String(req.action || '').trim();
        const ttlSec = Math.max(300, Number(env.SESSION_TTL_SEC || DEFAULT_TTL_SEC));

        if (action === 'login') {
          const out = await handleLogin(env.DB, request, req, ttlSec);
          return jsonResponse(out.body, out.status, corsHeaders);
        }

        const auth = await authenticateSession(env.DB, ctx, req.email, req.token, ttlSec);
        if (!auth) {
          return jsonResponse(
            {
              ok: false,
              code: 'SESSION_EXPIRED',
              error: 'Sesi habis. Silakan masuk ulang.'
            },
            401,
            corsHeaders
          );
        }

        const { user, tokenHash } = auth;
        const apiOrigin = url.origin;

        switch (action) {
          case 'getEvents': {
            const out = await handleGetEvents(env.DB, user);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'createEvent': {
            const out = await handleCreateEvent(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'setEventStatus': {
            const out = await handleSetEventStatus(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'getBootstrap': {
            const out = await handleGetBootstrap(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addModal': {
            const out = await handleAddModal(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteModal': {
            const out = await handleDeleteModal(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addAlokasi': {
            const out = await handleAddAlokasi(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'editAlokasi': {
            const out = await handleEditAlokasi(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteAlokasi': {
            const out = await handleDeleteAlokasi(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addExpense': {
            const out = await handleAddExpense(env, user, req, apiOrigin);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'editExpense': {
            const out = await handleEditExpense(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteExpense': {
            const out = await handleDeleteExpense(env, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'markReimbursed': {
            const out = await handleMarkReimbursed(env, user, req, apiOrigin);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'markReimbursedBatch': {
            const out = await handleMarkReimbursedBatch(env, user, req, apiOrigin);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addCashReturn': {
            const out = await handleAddCashReturn(env, user, req, apiOrigin);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteCashReturn': {
            const out = await handleDeleteCashReturn(env, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'saveBudget': {
            const out = await handleSaveBudget(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteBudget': {
            const out = await handleDeleteBudget(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'saveBankInfo': {
            const out = await handleSaveBankInfo(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'getAuditLogs': {
            const out = await handleGetAuditLogs(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addNeed': {
            const out = await handleAddNeed(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'editNeed':
          case 'updateNeed': {
            const out = await handleEditNeed(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'toggleNeed': {
            const out = await handleToggleNeed(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteNeed': {
            const out = await handleDeleteNeed(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'addCategory': {
            const out = await handleAddCategory(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'editCategory':
          case 'updateCategory': {
            const out = await handleEditCategory(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteCategory': {
            const out = await handleDeleteCategory(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'toggleCategory': {
            const out = await handleToggleCategory(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'getUsers': {
            const out = await handleGetUsers(env.DB, user);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'saveUser': {
            const out = await handleSaveUser(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'toggleUserStatus': {
            const out = await handleToggleUserStatus(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'deleteUser': {
            const out = await handleDeleteUser(env.DB, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'changePin': {
            const out = await handleChangePin(env.DB, user, tokenHash, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'ocrReceipt': {
            const out = await handleOcrReceipt(env, user, req);
            return jsonResponse(out.body, out.status, corsHeaders);
          }
          case 'logout': {
            await revokeSession(env.DB, req.token);
            return jsonResponse({ ok: true }, 200, corsHeaders);
          }
          default:
            return jsonResponse(
              { ok: false, error: 'Aksi tidak dikenal.' },
              400,
              corsHeaders
            );
        }
      } catch (err) {
        console.error(
          JSON.stringify({
            level: 'error',
            requestId,
            action,
            path: url.pathname,
            error: err instanceof Error ? err.message : String(err)
          })
        );
        return jsonResponse(
          {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: 'Terjadi kesalahan internal pada server.'
          },
          500,
          corsHeaders
        );
      }
    }

    // Static assets (PWA frontend) untuk GET / HEAD selain /api & /files
    const assets = (env as { ASSETS?: Fetcher }).ASSETS;
    if (assets && (request.method === 'GET' || request.method === 'HEAD')) {
      return assets.fetch(request);
    }

    if (request.method === 'GET' && url.pathname === '/') {
      return jsonResponse(
        { ok: true, version: APP_VERSION, message: `FinStage Cloudflare D1 API aktif (${APP_VERSION}).` },
        200,
        corsHeaders
      );
    }

    return jsonResponse({ ok: false, error: 'Endpoint atau metode tidak didukung.' }, 405, corsHeaders);
  }
} satisfies ExportedHandler<Env>;
