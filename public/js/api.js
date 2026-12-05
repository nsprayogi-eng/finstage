import { removeStore } from './config.js';
import { state } from './state.js';

let sessionExpiredHandler = null;

export function setSessionExpiredHandler(fn) {
  sessionExpiredHandler = typeof fn === 'function' ? fn : null;
}

export function classifyApiError({ httpStatus = 200, data = {} } = {}) {
  const errMsg = String((data && data.error) || '');
  const code = String((data && data.code) || '');

  if (code === 'SESSION_EXPIRED') {
    return {
      isSessionExpired: true,
      isTransient: false,
      isValidationError: false,
      isDuplicate: false
    };
  }

  if (httpStatus >= 500 || /^Kesalahan server:/i.test(errMsg)) {
    return {
      isSessionExpired: false,
      isTransient: true,
      isValidationError: false,
      isDuplicate: false
    };
  }

  if (code === 'DUPLICATE_WARNING') {
    return {
      isSessionExpired: false,
      isTransient: false,
      isValidationError: false,
      isDuplicate: true
    };
  }

  return {
    isSessionExpired: false,
    isTransient: false,
    isValidationError: true,
    isDuplicate: false
  };
}

export async function apiCall(action, payload = {}, options = {}) {
  const url = state.apiUrl;
  if (!url || url.includes('PASTE_URL_') || !url.startsWith('http')) {
    const err = new Error('URL API Cloudflare Worker belum diisi.');
    err.isValidationError = true;
    throw err;
  }

  const hasBinary = Boolean(payload && (payload.notaBase64 || payload.buktiBase64));
  const timeoutMs =
    options.timeoutMs || (action === 'ocrReceipt' || hasBinary ? 25000 : 15000);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    const headers = url.includes('script.google.com')
      ? {}
      : { 'Content-Type': 'application/json' };

    res = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        action,
        email: state.email,
        token: state.token,
        event_id: state.eventId,
        ...payload
      })
    });
  } catch (fetchErr) {
    clearTimeout(timer);
    const isTimeout = fetchErr && fetchErr.name === 'AbortError';
    const err = new Error(
      isTimeout
        ? 'Koneksi timeout. Periksa sinyal internet Anda.'
        : 'Gagal terhubung ke server. Periksa koneksi internet Anda.'
    );
    err.isTransient = true;
    err.isTimeout = isTimeout;
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    const err = new Error(
      `Server tidak merespons JSON (HTTP ${res.status}). Periksa koneksi atau status Worker.`
    );
    err.httpStatus = res.status;
    err.isTransient = true;
    throw err;
  }

  let data;
  try {
    data = await res.json();
  } catch (parseErr) {
    const err = new Error('Respons server tidak valid.');
    err.httpStatus = res.status;
    err.isTransient = true;
    throw err;
  }

  if (!data || !data.ok) {
    const err = new Error((data && data.error) || 'Permintaan gagal.');
    err.code = (data && data.code) || '';
    err.httpStatus = res.status;

    const flags = classifyApiError({ httpStatus: res.status, data });
    err.isSessionExpired = flags.isSessionExpired;
    err.isTransient = flags.isTransient;
    err.isValidationError = flags.isValidationError;
    err.isDuplicate = flags.isDuplicate;

    if (flags.isSessionExpired) {
      removeStore('finstage_token');
      removeStore('konser_token');
      state.token = '';
      if (sessionExpiredHandler && action !== 'login') {
        sessionExpiredHandler(err);
      }
    }

    throw err;
  }

  return data;
}
