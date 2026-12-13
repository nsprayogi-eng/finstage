import {
  APP_CONFIG,
  SUPER_ADMIN_EMAIL,
  computeDashboardMetrics,
  escapeHtml,
  formatThousands,
  parseNominal,
  readStore,
  removeStore,
  resolveUserAvatar,
  rp,
  sanitizePinDigits,
  todayStr,
  writeAvatarChoice,
  writeStore
} from './config.js';
import { resetEventState, state } from './state.js';
import { apiCall, setSessionExpiredHandler } from './api.js';
import {
  enqueueOffline,
  getOfflineQueue,
  processSyncBatch,
  removeOfflineItem,
  updateOfflineItem
} from './offline-db.js';
import {
  navigateHash,
  parseHash,
  pushModalHistory,
  TAB_TO_SECTION,
  VALID_TABS
} from './router.js';
import {
  createOcrGrayscaleDataUrl,
  loadTesseractCdn,
  parseReceiptText,
  processReceiptImage
} from './ocr.js';
import {
  buildCsvContent,
  buildLpjPrintHtml,
  buildNeedsCsvContent,
  buildXlsxBytes,
  triggerBlobDownload
} from './export.js';

const $ = (id) => document.getElementById(id);

let sharedAudioCtx = null;
let ignoreNextPop = false;
let confirmResolver = null;
let cachedUsers = [];
let editingUserEmail = '';
let toastTimer = null;
let splashDismissed = false;
let splashTimer = null;

function dismissSplashBanner() {
  if (splashDismissed) return;
  splashDismissed = true;
  if (splashTimer) {
    clearTimeout(splashTimer);
    splashTimer = null;
  }
  const el = $('splashOverlay');
  if (!el) return;
  el.classList.add('fade-out');
  setTimeout(() => {
    el.classList.add('hidden');
  }, 340);
}

const splashEl = $('splashOverlay');
if (splashEl) {
  splashTimer = setTimeout(dismissSplashBanner, 2400);
  $('btnSkipSplash').addEventListener('click', (e) => {
    e.stopPropagation();
    dismissSplashBanner();
  });
  splashEl.addEventListener('click', (e) => {
    if (e.target === splashEl) dismissSplashBanner();
  });
  $('splashBannerImg').addEventListener('error', dismissSplashBanner);
}

/* ==================== INSTALL PWA BANNER (KHUSUS USER HP / BELUM TERINSTALL) ==================== */
let deferredInstallPrompt = null;
let installBannerDismissed = false;

function isStandalonePwa() {
  const mq =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  return Boolean(
    mq ||
      (typeof navigator !== 'undefined' && navigator.standalone === true) ||
      (typeof document !== 'undefined' && String(document.referrer || '').startsWith('android-app://'))
  );
}

function isMobileClient() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const narrow = typeof window !== 'undefined' && window.innerWidth <= 768;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || narrow;
}

function syncInstallBannerVisibility() {
  const card = $('installPwaCard');
  if (!card) return;
  const shouldShow =
    !isStandalonePwa() &&
    !installBannerDismissed &&
    (isMobileClient() || Boolean(deferredInstallPrompt));
  card.classList.toggle('hidden', !shouldShow);
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  syncInstallBannerVisibility();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  installBannerDismissed = true;
  syncInstallBannerVisibility();
  showGameToast('FINSTAGE BERHASIL DIINSTALL!', 'clear');
});

window.addEventListener('resize', syncInstallBannerVisibility);

$('btnDismissInstall').addEventListener('click', () => {
  installBannerDismissed = true;
  syncInstallBannerVisibility();
});

$('btnInstallPwa').addEventListener('click', async () => {
  if (deferredInstallPrompt) {
    try {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        deferredInstallPrompt = null;
        installBannerDismissed = true;
        syncInstallBannerVisibility();
        return;
      }
    } catch (err) {
      console.warn('PWA prompt error:', err);
    }
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  await showConfirmModal(
    isIos ? 'Install FinStage di iPhone / iPad' : 'Install Aplikasi FinStage',
    isIos
      ? '1. Ketuk tombol Bagikan (Share ⬆️) di bilah bawah/atas Safari.\n2. Pilih "Tambah ke Layar Utama" (Add to Home Screen).\n3. Ketuk "Tambah" — ikon logo FinStage akan terpasang di layar utama HP Anda.'
      : '1. Ketuk menu titik tiga (⋮) di pojok kanan atas browser Chrome.\n2. Pilih "Tambahkan ke layar utama" atau "Install aplikasi".\n3. Ketuk "Install" agar ikon logo FinStage terpasang di layar utama HP Anda.',
    'Mengerti',
    false
  );
});

syncInstallBannerVisibility();

/* ==================== INISIALISASI TEMA, SUARA & SW ==================== */
const savedTheme = readStore('finstage_theme', 'konser_theme', '');
if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);
$('btnSound').textContent = state.soundOn ? '🔊' : '🔇';
updateAccountSummaries();

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let swReloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swReloaded) return;
    swReloaded = true;
    window.location.reload();
  });
  navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      reg.update().catch(() => {});
    })
    .catch(() => {});
}

function playGameSfx(type) {
  if (!state.soundOn) return;
  try {
    if (!sharedAudioCtx) {
      sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume();
    const ctx = sharedAudioCtx;
    const playTone = (freq, start, dur) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + start);
      gain.gain.setValueAtTime(0.08, ctx.currentTime + start);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + start);
      osc.stop(ctx.currentTime + start + dur);
    };
    if (type === 'coin') {
      playTone(987, 0, 0.08);
      playTone(1318, 0.08, 0.16);
    } else if (type === 'clear') {
      playTone(523, 0, 0.08);
      playTone(659, 0.08, 0.08);
      playTone(784, 0.16, 0.08);
      playTone(1046, 0.24, 0.2);
    }
  } catch (e) {}
}

function showGameToast(msg, sfx = 'coin') {
  playGameSfx(sfx);
  const t = $('gameToast');
  t.textContent = msg;
  t.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.add('hidden');
    toastTimer = null;
  }, 2600);
}

function showMsg(elId, text, type = 'info') {
  $(elId).innerHTML = text
    ? `<div class="alert alert-${type}">${escapeHtml(text)}</div>`
    : '';
}

/* ==================== INPUT NOMINAL FORMATTER & TOGGLE PIN ==================== */
function bindNominalInput(inputId, previewId) {
  const input = $(inputId);
  const preview = $(previewId);
  const updatePreview = () => {
    const val = parseNominal(input.value);
    if (preview) preview.textContent = `Terbaca: ${rp(val)}`;
  };
  input.addEventListener('input', () => {
    const formatted = formatThousands(input.value);
    input.value = formatted;
    updatePreview();
  });
  updatePreview();
}

function setNominalValue(inputId, previewId, numVal) {
  const input = $(inputId);
  const preview = $(previewId);
  const clean = parseNominal(numVal);
  input.value = clean > 0 ? formatThousands(String(clean)) : '';
  if (preview) preview.textContent = `Terbaca: ${rp(clean)}`;
}

bindNominalInput('modNominal', 'modNominalPreview');
bindNominalInput('inpNominal', 'inpNominalPreview');
bindNominalInput('editNominal', 'editNominalPreview');
bindNominalInput('rabPagu', 'rabPaguPreview');
bindNominalInput('retNominal', 'retNominalPreview');
bindNominalInput('needEstimasi', 'needEstimasiPreview');
bindNominalInput('editNeedEstimasi', 'editNeedEstimasiPreview');
bindNominalInput('editAlokNominal', 'editAlokNominalPreview');

function bindPinInput(inputId) {
  const el = $(inputId);
  if (!el) return;
  el.addEventListener('input', () => {
    const clean = sanitizePinDigits(el.value, 8);
    if (el.value !== clean) el.value = clean;
  });
}

bindPinInput('loginPin');
bindPinInput('inpPinBaru');
bindPinInput('inpPinBaruConfirm');
bindPinInput('usrPin');

document.querySelectorAll('[data-toggle-pin]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = $(btn.dataset.togglePin);
    if (!target) return;
    const isPassword = target.type === 'password';
    target.type = isPassword ? 'text' : 'password';
    btn.textContent = isPassword ? '🙈' : '👁️';
  });
});

/* ==================== MODAL & HISTORY MANAGEMENT ==================== */
function openModal(modalId) {
  $(modalId).classList.remove('hidden');
  pushModalHistory(modalId);
}

function closeModal(modalId, fromPopState = false) {
  const el = $(modalId);
  if (el.classList.contains('hidden')) return;
  el.classList.add('hidden');
  if (
    !fromPopState &&
    typeof history !== 'undefined' &&
    history.state &&
    history.state.modal === modalId
  ) {
    ignoreNextPop = true;
    history.back();
    setTimeout(() => {
      ignoreNextPop = false;
    }, 150);
  }
}

function showConfirmModal(
  title,
  message,
  confirmLabel = 'Ya, Lanjutkan',
  isDanger = true
) {
  return new Promise((resolve) => {
    $('confirmTitle').textContent = title;
    $('confirmBody').textContent = message;
    const btnYes = $('btnConfirmYes');
    const btnNo = $('btnConfirmNo');
    btnYes.textContent = confirmLabel;
    btnYes.className = isDanger ? 'btn btn-danger' : 'btn btn-success';

    confirmResolver = (ans, fromPopState = false) => {
      closeModal('modalConfirm', fromPopState);
      btnYes.onclick = null;
      btnNo.onclick = null;
      confirmResolver = null;
      resolve(ans);
    };

    btnYes.onclick = () => confirmResolver && confirmResolver(true, false);
    btnNo.onclick = () => confirmResolver && confirmResolver(false, false);
    openModal('modalConfirm');
  });
}

$('btnSound').addEventListener('click', () => {
  state.soundOn = !state.soundOn;
  writeStore('finstage_sound', state.soundOn ? 'on' : 'off');
  $('btnSound').textContent = state.soundOn ? '🔊' : '🔇';
  if (state.soundOn) playGameSfx('coin');
});

/* ==================== SESSION EXPIRED HANDLER ==================== */
setSessionExpiredHandler(() => {
  showLoginView('Sesi habis atau kedaluwarsa. Silakan masuk ulang.', 'warn');
  navigateHash({ view: 'login' }, { replace: true });
});

function showLoginView(msg = '', msgType = 'info') {
  $('topbar').classList.add('hidden');
  $('bottomNav').classList.add('hidden');
  $('viewEvents').classList.add('hidden');
  $('eventLockedBanner').classList.add('hidden');
  Object.values(TAB_TO_SECTION).forEach((sec) => $(sec).classList.add('hidden'));
  $('viewLogin').classList.remove('hidden');
  $('loginApiUrl').value = state.apiUrl.includes('PASTE_URL_') ? '' : state.apiUrl;
  if (APP_CONFIG.defaultApiUrl.includes('PASTE_URL_')) {
    $('apiConfigWrap').classList.remove('hidden');
  }
  if (state.email && !$('loginEmail').value) {
    $('loginEmail').value = state.email;
  }
  showMsg('loginMsg', msg, msgType);
}

$('btnToggleApiConfig').addEventListener('click', () => {
  const wrap = $('apiConfigWrap');
  wrap.classList.toggle('hidden');
  if (!wrap.classList.contains('hidden')) {
    $('loginApiUrl').value = state.apiUrl.includes('PASTE_URL_') ? '' : state.apiUrl;
    $('loginApiUrl').focus();
  }
});

/* ==================== ANTREAN OFFLINE & MODAL KELOLA ==================== */
async function updateOfflineBanner() {
  try {
    const items = await getOfflineQueue(state.email || null);
    if (!items.length) {
      $('offlineBanner').classList.add('hidden');
      return;
    }
    const pendingCount = items.filter((i) => i.status !== 'failed').length;
    const failedCount = items.filter((i) => i.status === 'failed').length;

    const parts = [];
    if (pendingCount > 0) parts.push(`${pendingCount} menunggu sinkronisasi`);
    if (failedCount > 0) parts.push(`${failedCount} gagal (perlu dicek)`);

    $('offlineText').textContent = parts.join(' • ') + '.';
    $('btnSyncOffline').classList.toggle('hidden', pendingCount === 0);
    $('offlineBanner').classList.remove('hidden');
  } catch (e) {
    console.warn('updateOfflineBanner error:', e);
  }
}

async function renderOfflineQueueModal() {
  showMsg('offlineModalMsg', '', 'info');
  try {
    const items = await getOfflineQueue(state.email || null);
    if (!items.length) {
      $('listOfflineQueue').innerHTML =
        '<span class="muted">Tidak ada transaksi di antrean offline.</span>';
      return;
    }
    $('listOfflineQueue').innerHTML = items
      .map((item) => {
        const p = item.payload || {};
        const isFailed = item.status === 'failed';
        const pill = isFailed
          ? '<span class="pill pill-err">GAGAL</span>'
          : '<span class="pill pill-warn">MENUNGGU</span>';
        const errInfo =
          isFailed && item.lastError
            ? `<div class="alert alert-danger" style="margin:6px 0; padding:6px 8px; font-size:12px;">${escapeHtml(item.lastError)}</div>`
            : '';
        return `
          <div class="list-item">
            <div class="row-between">
              <div>
                <strong>${escapeHtml(p.vendor || p.kategori || 'Pengeluaran')}</strong>
                <div class="muted">${escapeHtml(item.event_name || item.event_id || p.event_id || '-')} • ${escapeHtml(p.tanggal || '-')}</div>
              </div>
              <strong>${rp(p.nominal)}</strong>
            </div>
            <div class="muted" style="margin:4px 0;">${escapeHtml(p.bidang || '-')} / ${escapeHtml(p.kategori || '-')} • ${escapeHtml(p.keterangan || '-')}</div>
            ${errInfo}
            <div class="row-between" style="align-items:center; margin-top:6px; flex-wrap:wrap;">
              ${pill}
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-success btn-sm btn-off-retry" data-qid="${item.qid}">Coba Ulang</button>
                <button type="button" class="btn btn-secondary btn-sm btn-off-load" data-qid="${item.qid}">Muat ke Form</button>
                <button type="button" class="btn btn-danger btn-sm btn-off-del" data-qid="${item.qid}">Hapus</button>
              </div>
            </div>
          </div>`;
      })
      .join('');

    $('listOfflineQueue')
      .querySelectorAll('.btn-off-retry')
      .forEach((b) =>
        b.addEventListener('click', async () => {
          const qid = Number(b.dataset.qid);
          const all = await getOfflineQueue(state.email || null);
          const target = all.find((x) => x.qid === qid);
          if (!target) return;
          await updateOfflineItem({ ...target, status: 'pending', lastError: '' });
          await updateOfflineBanner();
          await renderOfflineQueueModal();
          if (navigator.onLine) {
            await syncOfflineQueue();
            await renderOfflineQueueModal();
          } else {
            showMsg('offlineModalMsg', 'Status diubah ke Menunggu. Akan disinkronkan saat sinyal kembali.', 'info');
          }
        })
      );

    $('listOfflineQueue')
      .querySelectorAll('.btn-off-load')
      .forEach((b) =>
        b.addEventListener('click', async () => {
          const qid = Number(b.dataset.qid);
          const all = await getOfflineQueue(state.email || null);
          const target = all.find((x) => x.qid === qid);
          if (!target || !target.payload) return;
          const p = target.payload;

          if (p.event_id && p.event_id !== state.eventId) {
            const ev = state.events.find((e) => e.event_id === p.event_id);
            if (ev) {
              selectEvent(ev.event_id, ev.nama_event, 'tambah');
            }
          }

          await removeOfflineItem(qid);
          await updateOfflineBanner();
          const willSwitchTab = state.activeTab !== 'tambah';
          closeModal('modalOfflineQueue', willSwitchTab);
          if (willSwitchTab) switchTab('tambah', false);

          $('inpTanggal').value = p.tanggal || todayStr();
          setNominalValue('inpNominal', 'inpNominalPreview', p.nominal);
          if ([...$('inpBidang').options].some((o) => o.value === p.bidang)) {
            $('inpBidang').value = p.bidang;
            populateKategoriDropdown('inpBidang', 'inpKategori');
          }
          if ([...$('inpKategori').options].some((o) => o.value === p.kategori)) {
            $('inpKategori').value = p.kategori;
          }
          $('inpVendor').value = p.vendor || '';
          $('inpKeterangan').value = p.keterangan || '';
          if ([...$('inpDibayar').options].some((o) => o.value === p.dibayar_dari)) {
            $('inpDibayar').value = p.dibayar_dari;
          }
          updateDibayarHelper();
          if (p.notaBase64) {
            state.notaBase64 = p.notaBase64;
            $('previewNota').src = p.notaBase64;
            $('previewNota').classList.remove('hidden');
            $('wrapHapusFoto').classList.remove('hidden');
          }
          if (p.need_id) {
            setActiveNeed({ id: p.need_id, nama_item: p.keterangan || p.need_id });
          } else {
            clearActiveNeed();
          }
          showMsg('addMsg', 'Data antrean dimuat ke form. Silakan perbaiki lalu simpan ulang.', 'info');
        })
      );

    $('listOfflineQueue')
      .querySelectorAll('.btn-off-del')
      .forEach((b) =>
        b.addEventListener('click', async () => {
          const qid = Number(b.dataset.qid);
          const ok = await showConfirmModal(
            'Hapus Antrean Offline',
            'Yakin menghapus item antrean ini secara permanen?',
            'Ya, Hapus',
            true
          );
          if (!ok) return;
          await removeOfflineItem(qid);
          await updateOfflineBanner();
          await renderOfflineQueueModal();
        })
      );
  } catch (err) {
    showMsg('offlineModalMsg', err.message, 'danger');
  }
}

$('btnOpenOfflineQueue').addEventListener('click', async () => {
  openModal('modalOfflineQueue');
  await renderOfflineQueueModal();
});
$('btnTutupOfflineModal').addEventListener('click', () => closeModal('modalOfflineQueue'));

async function syncOfflineQueue() {
  if (!navigator.onLine || !state.token) return;
  const items = await getOfflineQueue(state.email || null);
  const pendingItems = items.filter((i) => i.status !== 'failed');
  if (!pendingItems.length) {
    await updateOfflineBanner();
    return;
  }

  $('btnSyncOffline').disabled = true;
  $('btnSyncOffline').textContent = 'Sync...';

  const result = await processSyncBatch(pendingItems, {
    sendFn: (payload) => apiCall('addExpense', { ...payload, allow_duplicate: true }),
    updateFn: updateOfflineItem,
    removeFn: removeOfflineItem
  });

  $('btnSyncOffline').disabled = false;
  $('btnSyncOffline').textContent = 'Sinkronkan';
  await updateOfflineBanner();

  if (result.synced > 0 && state.eventId) {
    showGameToast(`SYNC CLEAR! ${result.synced} TRANSAKSI TERSINKRON!`, 'clear');
    refreshBootstrap();
  }
  if (result.failed > 0) {
    showGameToast(`${result.failed} item gagal validasi. Klik "Kelola" untuk cek.`, 'coin');
  }
}

$('btnSyncOffline').addEventListener('click', syncOfflineQueue);
window.addEventListener('online', syncOfflineQueue);

/* ==================== LOGIN & PILIH EVENT ==================== */
function readCachedJson(key, fallback = null) {
  try {
    const raw = readStore(key, '', '');
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function enterFromRouteOrSaved(initialRoute, shouldFetch = true) {
  if (initialRoute.view === 'event') {
    const matched = state.events.find((e) => e.event_id === initialRoute.eventId);
    if (matched) {
      selectEvent(matched.event_id, matched.nama_event, initialRoute.tab, true, shouldFetch);
      return true;
    }
  } else if (initialRoute.view === 'events') {
    showEventSelector(true);
    return true;
  } else if (state.eventId) {
    const matched = state.events.find((e) => e.event_id === state.eventId);
    if (matched) {
      selectEvent(matched.event_id, matched.nama_event, 'beranda', true, shouldFetch);
      return true;
    }
  }
  return false;
}

async function initApp() {
  document.querySelectorAll('.ver-badge').forEach((el) => {
    el.textContent = APP_CONFIG.version;
  });
  if ($('appVersionFoot')) {
    $('appVersionFoot').textContent = `${APP_CONFIG.appName} ${APP_CONFIG.version} • ${APP_CONFIG.poweredBy}`;
  }
  const initialRoute = parseHash(window.location.hash);

  if (APP_CONFIG.defaultApiUrl.includes('PASTE_URL_')) {
    $('apiConfigWrap').classList.remove('hidden');
    $('loginApiUrl').value = state.apiUrl.includes('PASTE_URL_') ? '' : state.apiUrl;
  }

  if (state.email && state.token && !state.apiUrl.includes('PASTE_URL_')) {
    try {
      const evRes = await apiCall('getEvents');
      if (evRes.user) state.user = evRes.user;
      state.events = evRes.events || [];
      writeStore('finstage_last_user', JSON.stringify(state.user));
      writeStore('finstage_last_events', JSON.stringify(state.events));

      if (enterFromRouteOrSaved(initialRoute, true)) return;
      showEventSelector(true);
      return;
    } catch (err) {
      if (err.isTransient) {
        const cachedUser = readCachedJson('finstage_last_user');
        const cachedEvents = readCachedJson('finstage_last_events', []);
        if (cachedUser) {
          state.user = cachedUser;
          state.events = cachedEvents;
          if (enterFromRouteOrSaved(initialRoute, false)) {
            const cachedBoot = readCachedJson(`finstage_last_boot_${state.eventId}`);
            if (cachedBoot) applyBootstrap(cachedBoot);
            showGameToast('Mode Offline: memakai data tersimpan terakhir.', 'coin');
            return;
          }
          showEventSelector(true);
          return;
        }
      } else {
        removeStore('finstage_token');
        removeStore('konser_token');
        state.token = '';
      }
    }
  } else {
    if (initialRoute.view === 'event' || initialRoute.view === 'events') {
      state.pendingRoute = initialRoute;
    }
  }

  showLoginView();
  navigateHash({ view: 'login' }, { replace: true });
}

$('formLogin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('loginEmail').value.trim();
  const pin = sanitizePinDigits($('loginPin').value, 8);
  const url = $('loginApiUrl').value.trim() || APP_CONFIG.defaultApiUrl;

  try {
    $('btnLogin').disabled = true;
    showMsg('loginMsg', 'Memeriksa akun...', 'info');
    state.email = email;
    state.apiUrl = url;

    const res = await apiCall('login', { pin });
    state.token = res.token;
    state.user = res.user;
    state.events = res.events || [];

    writeStore('finstage_email', email);
    writeStore('finstage_token', res.token);
    writeStore('finstage_api_url', url);
    writeStore('finstage_last_user', JSON.stringify(res.user));
    writeStore('finstage_last_events', JSON.stringify(state.events));
    playGameSfx('coin');

    const pending = state.pendingRoute;
    state.pendingRoute = null;
    if (pending && pending.view === 'event') {
      const matched = state.events.find((ev) => ev.event_id === pending.eventId);
      if (matched) {
        selectEvent(matched.event_id, matched.nama_event, pending.tab, true);
        return;
      }
    }
    showEventSelector(false);
  } catch (err) {
    showMsg('loginMsg', err.message, 'danger');
  } finally {
    $('btnLogin').disabled = false;
  }
});

function renderEventSelectorList() {
  const isAdmin = state.user && state.user.peran === 'admin';
  if (state.user) {
    $('eventsUserInfo').textContent = `${state.user.nama} • ${String(state.user.peran || 'pic').toUpperCase()} (${state.user.bidang})`;
    $('cardNewEvent').classList.toggle('hidden', !isAdmin);
  }
  $('evtTanggal').value = todayStr();

  $('eventList').innerHTML = state.events.length
    ? state.events
        .map((ev, idx) => {
          const isLocked = String(ev.status || '').toLowerCase() === 'selesai';
          const statusPill = isLocked
            ? '<span class="pill pill-warn">SELESAI (TERKUNCI)</span>'
            : '<span class="pill pill-ok">AKTIF</span>';
          const lockBtn = isAdmin
            ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-event-status" data-idx="${idx}" data-next="${isLocked ? 'aktif' : 'selesai'}">${isLocked ? 'Buka Kunci' : 'Kunci LPJ'}</button>`
            : '';
          return `
          <div class="list-item row-between" style="align-items:center; flex-wrap:wrap;">
            <div>
              <strong>${escapeHtml(ev.nama_event)}</strong>
              <div class="muted" style="margin-top:2px;">${escapeHtml(ev.tanggal_event)} • ${statusPill}</div>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${lockBtn}
              <button type="button" class="btn btn-sm btn-pick-event" data-idx="${idx}">Mainkan</button>
            </div>
          </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada event tersedia. Hubungi Admin jika Anda belum memiliki event.</span>';

  $('eventList').querySelectorAll('.btn-pick-event').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ev = state.events[Number(btn.dataset.idx)];
      if (ev) selectEvent(ev.event_id, ev.nama_event, 'beranda', false);
    });
  });

  $('eventList').querySelectorAll('.btn-toggle-event-status').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ev = state.events[Number(btn.dataset.idx)];
      const nextStatus = btn.dataset.next;
      if (!ev) return;
      const isLocking = nextStatus === 'selesai';
      const ok = await showConfirmModal(
        isLocking ? 'Kunci LPJ Event' : 'Buka Kunci Event',
        isLocking
          ? `Kunci event "${ev.nama_event}"? Setelah dikunci, tidak ada data yang dapat ditambah, diubah, atau dihapus.`
          : `Buka kembali kunci event "${ev.nama_event}" agar transaksi dapat diedit?`,
        isLocking ? 'Ya, Kunci Event' : 'Ya, Buka Kunci',
        isLocking
      );
      if (!ok) return;
      try {
        btn.disabled = true;
        await apiCall('setEventStatus', { event_id: ev.event_id, status: nextStatus });
        ev.status = nextStatus;
        writeStore('finstage_last_events', JSON.stringify(state.events));
        renderEventSelectorList();
        showGameToast(isLocking ? 'EVENT DIKUNCI!' : 'KUNCI EVENT DIBUKA!', 'coin');
      } catch (err) {
        showMsg('newEventMsg', err.message, 'danger');
        btn.disabled = false;
      }
    });
  });
}

function showEventSelector(replaceRoute = false) {
  $('viewLogin').classList.add('hidden');
  $('eventLockedBanner').classList.add('hidden');
  Object.values(TAB_TO_SECTION).forEach((id) => $(id).classList.add('hidden'));
  $('bottomNav').classList.add('hidden');
  $('topbar').classList.remove('hidden');
  $('hudResourceBar').classList.add('hidden');
  $('btnRefresh').classList.add('hidden');
  $('viewEvents').classList.remove('hidden');

  renderEventSelectorList();
  updateOfflineBanner();
  navigateHash({ view: 'events' }, { replace: replaceRoute });
}

$('btnRefreshEvents').addEventListener('click', async () => {
  try {
    $('btnRefreshEvents').disabled = true;
    const evRes = await apiCall('getEvents');
    if (evRes.user) state.user = evRes.user;
    state.events = evRes.events || [];
    renderEventSelectorList();
    showGameToast('DAFTAR EVENT DIPERBARUI!', 'coin');
  } catch (err) {
    showMsg('newEventMsg', err.message, 'danger');
  } finally {
    $('btnRefreshEvents').disabled = false;
  }
});

$('btnSwitchEvent').addEventListener('click', () => showEventSelector(false));

$('btnBuatEvent').addEventListener('click', async () => {
  try {
    $('btnBuatEvent').disabled = true;
    const res = await apiCall('createEvent', {
      nama_event: $('evtNama').value.trim(),
      tanggal_event: $('evtTanggal').value
    });
    $('evtNama').value = '';
    state.events.unshift(res.event);
    renderEventSelectorList();
    showMsg('newEventMsg', 'Event baru siap dimainkan!', 'success');
  } catch (err) {
    showMsg('newEventMsg', err.message, 'danger');
  } finally {
    $('btnBuatEvent').disabled = false;
  }
});

function showLoadingSkeletons() {
  $('listBreakdown').innerHTML =
    '<div class="skeleton"></div><div class="skeleton" style="width:75%;"></div>';
  $('listRiwayat').innerHTML =
    '<div class="loading-note">Memuat data transaksi event...</div>';
  $('listReimburs').innerHTML =
    '<div class="loading-note">Memuat data reimburs...</div>';
  $('listNeeds').innerHTML =
    '<div class="loading-note">Memuat daftar kebutuhan...</div>';
  $('needListedCount').textContent = '0';
  $('valSisaUtama').textContent = '...';
  $('valDanaMasuk').textContent = '...';
  $('valTerpakai').textContent = '...';
  $('valBelumReimb').textContent = '...';
}

function selectEvent(
  eventId,
  eventName,
  initialTab = 'beranda',
  replaceRoute = false,
  shouldFetch = true
) {
  resetEventState();
  clearActiveNeed();
  $('eventLockedBanner').classList.add('hidden');
  state.eventId = eventId;
  state.eventName = eventName;
  writeStore('finstage_event_id', eventId);
  writeStore('finstage_event_name', eventName);

  showLoadingSkeletons();
  enterEventApp(shouldFetch, initialTab, replaceRoute);
}

function enterEventApp(shouldFetch, initialTab = 'beranda', replaceRoute = false) {
  $('viewLogin').classList.add('hidden');
  $('viewEvents').classList.add('hidden');
  $('topbar').classList.remove('hidden');
  $('hudResourceBar').classList.remove('hidden');
  $('btnRefresh').classList.remove('hidden');
  $('bottomNav').classList.remove('hidden');

  $('btnSwitchEvent').textContent = state.eventName ? state.eventName.slice(0, 14) : 'Event';
  $('lblEventAktif').textContent = `Event: ${state.eventName || state.eventId}`;

  const isAdmin = state.user && state.user.peran === 'admin';
  const isSuper = Boolean(
    state.user &&
      (state.user.is_super_admin ||
        String(state.user.email || '').trim().toLowerCase() === SUPER_ADMIN_EMAIL)
  );
  $('heroName').textContent = isSuper
    ? 'Super Admin'
    : isAdmin
      ? 'Admin'
      : `PIC ${state.user.bidang || ''}`.trim();
  $('accNama').textContent = state.user.nama;
  $('accEmail').textContent = state.user.email;
  $('accInfo').textContent = `Peran: ${String(state.user.peran || 'pic').toUpperCase()} | Bidang: ${state.user.bidang}`;

  $('cardAdminModal').classList.toggle('hidden', !isAdmin);
  $('cardAdminHistory').classList.toggle('hidden', !isAdmin);
  $('cardPicWallets').classList.toggle('hidden', !isAdmin);
  $('cardPicAlokasi').classList.toggle('hidden', isAdmin);
  $('boxKasInduk').classList.toggle('hidden', !isAdmin);
  $('boxSisaBersih').classList.toggle('hidden', !isAdmin);
  $('cardAdminUsers').classList.toggle('hidden', !isAdmin);
  $('filterBidang').classList.toggle('hidden', !isAdmin);
  $('cardAdminAudit').classList.toggle('hidden', !isAdmin);
  $('wrapAdminRabForm').classList.toggle('hidden', !isAdmin);
  $('wrapRetBidang').classList.toggle('hidden', !isAdmin);
  $('cardReimbSummaryByKru').classList.toggle('hidden', !isAdmin);
  $('wrapAdminNeedChips').classList.toggle('hidden', !isAdmin);
  populateNeedDropdowns();

  $('inpBankNama').value = (state.user && state.user.bank_nama) || '';
  $('inpBankRekening').value = (state.user && state.user.bank_rekening) || '';
  $('inpBankAtasNama').value = (state.user && (state.user.bank_atas_nama || state.user.nama)) || '';
  showMsg('bankMsg', '', 'info');
  showMsg('pinMsg', '', 'info');
  showMsg('katMsg', '', 'info');
  showMsg('userMsg', '', 'info');
  showMsg('retMsg', '', 'info');
  showMsg('rabMsg', '', 'info');
  showMsg('needMsg', '', 'info');
  showMsg('needListMsg', '', 'info');
  showMsg('needCatMsg', '', 'info');
  showMsg('needUnitMsg', '', 'info');
  $('wrapNeedAddCat').classList.add('hidden');
  $('needSelectedCatActions').classList.add('hidden');
  $('needEditCatId').value = '';
  $('needCatFormTitle').textContent = 'Tambah Kategori / Bidang Baru';
  $('btnSaveNeedCat').textContent = 'Simpan Kategori';
  $('needNewBidang').value = '';
  $('needNewKategori').value = '';
  $('wrapNeedAddUnit').classList.add('hidden');
  $('needCustomSatuan').value = '';
  $('needNamaItem').value = '';
  $('needJumlah').value = '1';
  populateNeedSatuanDropdown('needSatuan', 'pcs');
  $('needCatatan').value = '';
  setNominalValue('needEstimasi', 'needEstimasiPreview', 0);
  state.needFilterStatus = 'semua';
  state.needFilterKategori = 'semua';
  $('filterNeedStatus').value = 'semua';
  $('filterNeedKategori').value = 'semua';
  switchBerandaSubtab(state.berandaSubtab || 'peti-kas');

  $('inpDibayar').innerHTML = isAdmin
    ? `<option value="Kas Induk">Kas Induk</option><option value="Kas PIC">Kas PIC</option><option value="Pribadi">Dana Pribadi (Reimburs ke Kas Induk)</option>`
    : `<option value="Kas PIC">Kas PIC</option><option value="Pribadi">Dana Pribadi (Reimburs ke Kas Induk)</option>`;
  updateDibayarHelper();

  $('katBidang').value = isAdmin ? '' : state.user.bidang;
  $('katBidang').disabled = !isAdmin;
  $('inpTanggal').value = todayStr();
  $('modTanggal').value = todayStr();
  $('retTanggal').value = todayStr();
  $('retBidang').value = isAdmin ? '' : ((state.user && state.user.bidang) || '');
  $('retBukti').value = '';
  $('retPreview').src = '';
  $('retPreview').classList.add('hidden');
  state.returnBuktiBase64 = '';
  state.auditLogs = [];
  if ($('listAuditLogs')) {
    $('listAuditLogs').innerHTML = '<span class="muted">Memuat jejak audit...</span>';
  }
  $('searchUsers').value = '';
  collapseAllAccSections();
  resetUserForm();
  updateAccountSummaries();

  activateTabUI(initialTab);
  navigateHash({ view: 'event', eventId: state.eventId, tab: initialTab }, { replace: replaceRoute });
  updateOfflineBanner();
  if (shouldFetch) refreshBootstrap();
  if (isAdmin) {
    loadUsersList();
    loadAuditLogs();
  }
}

async function performLogout() {
  let showedConfirm = false;
  try {
    const queued = await getOfflineQueue(state.email || null);
    if (queued.length > 0) {
      showedConfirm = true;
      const ok = await showConfirmModal(
        'Masih Ada Antrean Offline',
        `Anda memiliki ${queued.length} transaksi yang belum disinkronkan di perangkat ini. Data tersebut tetap aman untuk akun Anda saat login ulang, namun tidak akan muncul di akun lain. Tetap keluar sekarang?`,
        'Ya, Keluar',
        true
      );
      if (!ok) return;
    }
  } catch (e) {}

  if (showedConfirm) {
    await new Promise((r) => setTimeout(r, 40));
  }

  try {
    await apiCall('logout');
  } catch (e) {}

  const oldEventId = state.eventId;
  removeStore('finstage_token');
  removeStore('konser_token');
  removeStore('finstage_event_id');
  removeStore('finstage_event_name');
  removeStore('finstage_last_user');
  removeStore('finstage_last_events');
  if (oldEventId) removeStore(`finstage_last_boot_${oldEventId}`);

  state.token = '';
  state.user = null;
  state.eventId = '';
  state.eventName = '';
  state.events = [];
  cachedUsers = [];
  $('searchUsers').value = '';
  collapseAllAccSections();
  resetUserForm();
  resetEventState();
  clearActiveNeed();
  showLoginView('Anda telah keluar dari akun.', 'info');
  navigateHash({ view: 'login' }, { replace: true });
}

$('btnLogout').addEventListener('click', performLogout);
$('btnEventsLogout').addEventListener('click', performLogout);

/* ==================== NAVIGASI TAB & BACK ANDROID ==================== */
function activateTabUI(tabName) {
  const validTab = VALID_TABS.includes(tabName) ? tabName : 'beranda';
  state.activeTab = validTab;
  const targetSection = TAB_TO_SECTION[validTab];
  Object.values(TAB_TO_SECTION).forEach((secId) => {
    $(secId).classList.toggle('hidden', secId !== targetSection);
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === validTab);
  });
}

function switchTab(tabName, pushHist = true) {
  const validTab = VALID_TABS.includes(tabName) ? tabName : 'beranda';
  if (state.activeTab === validTab) return;
  activateTabUI(validTab);
  if (state.eventId) {
    navigateHash(
      { view: 'event', eventId: state.eventId, tab: validTab },
      { replace: !pushHist }
    );
  }
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab, true));
});

function handleRouteFromUrl() {
  const route = parseHash(window.location.hash);
  if (!state.token || !state.user) {
    showLoginView();
    return;
  }
  if (route.view === 'events' || route.view === 'login' || route.view === 'root') {
    showEventSelector(true);
    return;
  }
  if (route.view === 'event') {
    if (route.eventId === state.eventId && !$('bottomNav').classList.contains('hidden')) {
      activateTabUI(route.tab);
      return;
    }
    const matched = state.events.find((e) => e.event_id === route.eventId);
    if (matched) {
      selectEvent(matched.event_id, matched.nama_event, route.tab, true);
    } else {
      showEventSelector(true);
    }
  }
}

window.addEventListener('popstate', () => {
  if (ignoreNextPop) {
    ignoreNextPop = false;
    return;
  }
  if (!$('modalConfirm').classList.contains('hidden')) {
    if (confirmResolver) confirmResolver(false, true);
    else closeModal('modalConfirm', true);
    return;
  }
  if (!$('modalOfflineQueue').classList.contains('hidden')) {
    closeModal('modalOfflineQueue', true);
    return;
  }
  if (!$('modalEdit').classList.contains('hidden')) {
    closeModal('modalEdit', true);
    return;
  }
  if (!$('modalEditNeed').classList.contains('hidden')) {
    closeModal('modalEditNeed', true);
    return;
  }
  if (!$('modalEditCategory').classList.contains('hidden')) {
    closeModal('modalEditCategory', true);
    return;
  }
  if (!$('modalEditAlokasi').classList.contains('hidden')) {
    closeModal('modalEditAlokasi', true);
    return;
  }
  if (!$('modalReimb').classList.contains('hidden')) {
    closeModal('modalReimb', true);
    return;
  }
  handleRouteFromUrl();
});

window.addEventListener('hashchange', () => {
  if (ignoreNextPop) return;
  handleRouteFromUrl();
});

/* ==================== DASHBOARD & BOOTSTRAP ==================== */
$('btnRefresh').addEventListener('click', async () => {
  $('btnRefresh').disabled = true;
  $('btnRefresh').textContent = '...';
  await refreshBootstrap();
  if (state.user && state.user.peran === 'admin') await loadUsersList();
  $('btnRefresh').textContent = '↻';
  $('btnRefresh').disabled = false;
  showGameToast('DATA DIPERBARUI!', 'coin');
});

async function refreshBootstrap() {
  if (!state.eventId) return;
  try {
    const boot = await apiCall('getBootstrap');
    if (state.eventId) {
      try {
        writeStore(`finstage_last_boot_${state.eventId}`, JSON.stringify(boot));
      } catch (storageErr) {}
    }
    applyBootstrap(boot);
  } catch (err) {
    $('listBreakdown').innerHTML = `<span style="color:#ef4444">${escapeHtml(err.message)}</span>`;
    $('listRiwayat').innerHTML = `<span style="color:#ef4444">${escapeHtml(err.message)}</span>`;
  }
}

function applyBootstrap(boot) {
  if (boot.user) {
    state.user = boot.user;
    if (
      document.activeElement !== $('inpBankNama') &&
      document.activeElement !== $('inpBankRekening') &&
      document.activeElement !== $('inpBankAtasNama')
    ) {
      $('inpBankNama').value = boot.user.bank_nama || '';
      $('inpBankRekening').value = boot.user.bank_rekening || '';
      $('inpBankAtasNama').value = boot.user.bank_atas_nama || boot.user.nama || '';
    }
  }
  state.userBanks = boot.userBanks || {};
  state.dashboard = boot.dashboard;
  state.categories = boot.categories || [];
  state.expenses = boot.expenses || [];
  state.needs = boot.needs || [];
  const pendingSet = new Set(
    state.expenses
      .filter((e) => e.dibayar_dari === 'Pribadi' && e.reimburs === 'Belum')
      .map((e) => e.id)
  );
  state.selectedReimbIds = (state.selectedReimbIds || []).filter((id) => pendingSet.has(id));
  renderDashboard(boot.dashboard);
  updateHeroXp();
  populateBidangDropdown();
  renderUsrBidangQuickChips();
  renderNeeds();
  renderCategoriesList();
  renderRiwayat();
  renderReimburs();
  updateAccountSummaries();
}

function updateHeroXp() {
  const userEmail = String((state.user && state.user.email) || state.email || '').toLowerCase();
  const myExpenses = state.expenses.filter((e) => {
    const oleh = String(e.oleh || '').toLowerCase();
    return !oleh || (userEmail && oleh.includes(userEmail));
  });
  const xp = myExpenses.reduce((sum, e) => sum + 10 + (e.nota_url ? 15 : 0), 0);

  let rank = 'ROOKIE CREW';
  if (xp >= 400) rank = 'FINSTAGE LEGEND';
  else if (xp >= 200) rank = 'TREASURY KNIGHT';
  else if (xp >= 75) rank = 'STAGE OFFICER';

  $('rankBadge').textContent = rank;
  $('xpText').textContent = `${xp} XP`;
  const xpPct = xp <= 0 ? 0 : Math.min(100, Math.max(5, Math.round((xp / 400) * 100)));
  $('xpBar').style.width = `${xpPct}%`;
}

function populateEditAlokasiBidangDropdown(currentBidang = '') {
  const sel = $('editAlokBidang');
  if (!sel) return;

  const byBidang = new Map();
  (cachedUsers || []).forEach((u) => {
    if (u.peran !== 'pic' || u.aktif === false) return;
    const cleanBidang = String(u.bidang || '').trim();
    if (!cleanBidang || cleanBidang.toLowerCase() === 'semua') return;
    const key = cleanBidang.toLowerCase();
    if (!byBidang.has(key)) {
      byBidang.set(key, { bidang: cleanBidang, pics: [] });
    }
    const label = u.nama ? `${u.nama} (${u.email})` : u.email;
    if (label) byBidang.get(key).pics.push(label);
  });

  const groups = [...byBidang.values()].sort((a, b) => a.bidang.localeCompare(b.bidang));
  const cleanCurrent = String(currentBidang || '').trim();
  const optionsHtml = [];

  if (groups.length) {
    groups.forEach((g) => {
      optionsHtml.push(
        `<option value="${escapeHtml(g.bidang)}">${escapeHtml(g.bidang)} — ${escapeHtml(g.pics.join(', '))}</option>`
      );
    });
    if (
      cleanCurrent &&
      !groups.some((g) => g.bidang.toLowerCase() === cleanCurrent.toLowerCase())
    ) {
      optionsHtml.push(
        `<option value="${escapeHtml(cleanCurrent)}">${escapeHtml(cleanCurrent)} (Saat ini)</option>`
      );
    }
  } else {
    const fallbackBidangs = dedupeCaseInsensitive([
      ...state.categories.filter((c) => c.aktif === 'ya').map((c) => c.bidang),
      cleanCurrent
    ]);
    fallbackBidangs.forEach((b) => {
      optionsHtml.push(`<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`);
    });
  }

  sel.innerHTML = optionsHtml.length
    ? optionsHtml.join('')
    : '<option value="">-- Belum ada tujuan Kas PIC --</option>';

  const matched = [...sel.options].find(
    (o) => o.value.trim().toLowerCase() === cleanCurrent.toLowerCase()
  );
  if (matched) {
    sel.value = matched.value;
  } else if (sel.options.length) {
    sel.selectedIndex = 0;
  }
}

function openEditAlokasiModal(alokId) {
  const aloks = (state.dashboard && Array.isArray(state.dashboard.daftarAlokasi))
    ? state.dashboard.daftarAlokasi
    : [];
  const item = aloks.find((a) => a.id === alokId);
  if (!item) return;

  showMsg('editAlokMsg', '', 'info');
  $('editAlokId').value = item.id || '';
  $('editAlokTanggal').value = String(item.tanggal || '').slice(0, 10) || todayStr();
  populateEditAlokasiBidangDropdown(item.bidang || '');
  setNominalValue('editAlokNominal', 'editAlokNominalPreview', Number(item.nominal || 0));
  $('editAlokCatatan').value = item.catatan || '';
  openModal('modalEditAlokasi');
}

$('btnBatalEditAlok').addEventListener('click', () => closeModal('modalEditAlokasi'));
$('btnSimpanEditAlok').addEventListener('click', async () => {
  const id = $('editAlokId').value.trim();
  const tanggal = $('editAlokTanggal').value.trim();
  const bidang = $('editAlokBidang').value.trim();
  const nominal = parseNominal($('editAlokNominal').value);
  const catatan = $('editAlokCatatan').value.trim();

  if (!id || !tanggal || !bidang || nominal <= 0) {
    return showMsg(
      'editAlokMsg',
      'Tanggal, tujuan Kas PIC, dan nominal (> 0) wajib diisi.',
      'danger'
    );
  }

  try {
    $('btnSimpanEditAlok').disabled = true;
    showMsg('editAlokMsg', '', 'info');
    await apiCall('editAlokasi', {
      id,
      tanggal,
      bidang,
      nominal,
      catatan
    });
    showGameToast('ALOKASI BERHASIL DIPERBARUI!', 'coin');
    closeModal('modalEditAlokasi');
    refreshBootstrap();
  } catch (err) {
    showMsg('editAlokMsg', err.message, 'danger');
  } finally {
    $('btnSimpanEditAlok').disabled = false;
  }
});

function renderAdminHistory(d) {
  const modals = Array.isArray(d.daftarModal) ? d.daftarModal : [];
  const aloks = Array.isArray(d.daftarAlokasi) ? d.daftarAlokasi : [];
  const isLocked = d.eventStatus === 'selesai';
  const combined = [
    ...modals.map((m) => ({
      id: m.id || '',
      kind: 'MODAL',
      tanggal: String(m.tanggal || '').slice(0, 10),
      bidang: '',
      judul: m.sumber || 'Modal Masuk',
      catatan: m.catatan || '',
      nominal: Number(m.nominal || 0)
    })),
    ...aloks.map((a) => ({
      id: a.id || '',
      kind: 'ALOKASI',
      tanggal: String(a.tanggal || '').slice(0, 10),
      bidang: String(a.bidang || '').trim(),
      judul: `Alokasi ke ${a.bidang || '-'}`,
      catatan: a.catatan || '',
      nominal: Number(a.nominal || 0)
    }))
  ].sort((a, b) => (b.tanggal || '').localeCompare(a.tanggal || ''));

  $('listAdminHistory').innerHTML = combined.length
    ? combined
        .slice(0, 20)
        .map((item) => {
          const editBtn =
            item.kind === 'ALOKASI' && item.id && !isLocked
              ? `<button type="button" class="btn btn-secondary btn-sm btn-edit-alokasi" data-id="${escapeHtml(item.id)}">Edit</button>`
              : '';
          const delBtn =
            item.id && !isLocked
              ? `<button type="button" class="btn btn-danger btn-sm btn-del-admin-hist" data-kind="${item.kind}" data-id="${escapeHtml(item.id)}" data-title="${escapeHtml(item.judul)}" data-nom="${item.nominal}">Hapus</button>`
              : '';
          return `
          <div class="list-item row-between" style="align-items:center; flex-wrap:wrap;">
            <div>
              <span class="pill ${item.kind === 'MODAL' ? 'pill-ok' : 'pill-kas'}">${item.kind === 'MODAL' ? 'MODAL MASUK' : 'ALOKASI PIC'}</span>
              <strong style="margin-left:4px;">${escapeHtml(item.judul)}</strong>
              <div class="muted">${escapeHtml(item.tanggal)}${item.catatan ? ' • ' + escapeHtml(item.catatan) : ''}</div>
            </div>
            <div style="display:flex; gap:8px; align-items:center;">
              <strong class="${item.kind === 'MODAL' ? 'alok-plus' : ''}">${item.kind === 'MODAL' ? '+' : ''}${rp(item.nominal)}</strong>
              ${editBtn}
              ${delBtn}
            </div>
          </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada catatan modal atau alokasi pada event ini.</span>';

  $('listAdminHistory').querySelectorAll('.btn-edit-alokasi').forEach((btn) => {
    btn.addEventListener('click', () => {
      openEditAlokasiModal(btn.dataset.id);
    });
  });

  $('listAdminHistory').querySelectorAll('.btn-del-admin-hist').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.kind;
      const id = btn.dataset.id;
      const title = btn.dataset.title;
      const nom = Number(btn.dataset.nom || 0);
      const isModal = kind === 'MODAL';
      const ok = await showConfirmModal(
        isModal ? 'Hapus Modal Masuk' : 'Hapus Alokasi PIC',
        `Hapus catatan "${title}" sebesar ${rp(nom)}? Saldo kas akan dihitung ulang.`,
        'Ya, Hapus',
        true
      );
      if (!ok) return;
      try {
        btn.disabled = true;
        await apiCall(isModal ? 'deleteModal' : 'deleteAlokasi', { id });
        showGameToast(isModal ? 'MODAL DIHAPUS!' : 'ALOKASI DIHAPUS!', 'coin');
        refreshBootstrap();
      } catch (err) {
        showMsg('modalMsg', err.message, 'danger');
        btn.disabled = false;
      }
    });
  });
}

function renderDashboard(d) {
  if (!d) return;
  const isLocked = d.eventStatus === 'selesai';
  $('eventLockedBanner').classList.toggle('hidden', !isLocked);
  $('btnSimpanKasInduk').disabled = isLocked;
  $('btnSimpanExp').disabled = isLocked;
  const m = computeDashboardMetrics(d);

  const pb = $('progBar');
  pb.style.width = `${m.persenTersisa}%`;
  pb.classList.remove('mid', 'low');
  if (m.peringatanKritis) pb.classList.add('low');
  else if (m.persen >= 50) pb.classList.add('mid');

  $('warningSaldo').classList.toggle('hidden', !m.peringatanKritis);

  if (m.isAdmin) {
    $('valPersen').textContent = m.noBudgetYet
      ? 'Belum dimulai — belum ada modal masuk (0%)'
      : `HP Anggaran Bersih: ${m.persenTersisa}% tersisa (${m.persen}% komitmen terpakai)`;
    $('judulRingkasan').textContent = 'Peti Kas Induk & Event';
    $('lblSisaUtama').textContent = 'Sisa Kas Fisik Event';
    $('valSisaUtama').textContent = rp(m.sisaFisik);
    $('lblDanaMasuk').textContent = 'Total Modal Event';
    $('valDanaMasuk').textContent = rp(m.totalModal);
    $('lblTerpakai').textContent = 'Total Belanja Riil';
    $('valTerpakai').textContent = rp(m.totalBelanjaRiil);
    $('valKasInduk').textContent = rp(m.sisaKasInduk);
    $('valBelumReimb').textContent = rp(m.belumReimburs);
    $('boxDisetorBalik').classList.toggle('hidden', m.totalSetorBalik <= 0);
    $('valDisetorBalik').textContent = rp(m.totalSetorBalik);

    $('valSisaBersih').textContent = rp(m.sisaBersih);
    $('boxSisaBersih').classList.toggle('net-danger', m.sisaBersih < 0);

    $('hudSisa').textContent = rp(m.sisaBersih);
    $('hudModal').textContent = rp(m.totalModal);
    $('hudReimb').textContent = rp(m.belumReimburs);

    const sortedPic = (d.picWallets || []).slice().sort((a, b) => b.sisa - a.sisa);
    $('listPicWallets').innerHTML = sortedPic.length
      ? sortedPic
          .map((w, idx) => {
            const cls = idx === 0 ? 'rank-1' : idx === 1 ? 'rank-2' : idx === 2 ? 'rank-3' : 'rank-n';
            const retTxt = w.disetorBalik ? ` • Setor Balik: ${rp(w.disetorBalik)}` : '';
            return `
            <div class="list-item" style="display:flex; gap:10px; align-items:center;">
              <span class="rank-badge ${cls}">${idx + 1}</span>
              <div style="flex:1;">
                <div class="row-between"><strong>${escapeHtml(w.bidang)}</strong><strong>Sisa: ${rp(w.sisa)}</strong></div>
                <div class="muted">Diterima: ${rp(w.diterima)} • Terpakai: ${rp(w.terpakai)}${retTxt}</div>
              </div>
            </div>`;
          })
          .join('')
      : '<span class="muted">Belum ada dana dialokasikan ke Kas PIC.</span>';

    renderAdminHistory(d);
  } else {
    $('valPersen').textContent = m.noBudgetYet
      ? 'Belum dimulai — belum ada dana masuk (0%)'
      : `HP Kas: ${m.persenTersisa}% tersisa (${m.persen}% terpakai)`;
    $('judulRingkasan').textContent = `Dompet Kas PIC (${d.bidang})`;
    $('lblSisaUtama').textContent = 'Sisa Kas PIC Anda';
    $('valSisaUtama').textContent = rp(m.sisaPic);
    $('lblDanaMasuk').textContent = 'Dana Diterima';
    $('valDanaMasuk').textContent = rp(m.danaDiterima);
    $('lblTerpakai').textContent = 'Terpakai Kas PIC';
    $('valTerpakai').textContent = rp(m.terpakaiPic);
    $('valBelumReimb').textContent = rp(m.belumReimburs);
    $('boxDisetorBalik').classList.toggle('hidden', m.disetorBalik <= 0);
    $('valDisetorBalik').textContent = rp(m.disetorBalik);

    $('hudSisa').textContent = rp(m.sisaPic);
    $('hudModal').textContent = rp(m.danaDiterima);
    $('hudReimb').textContent = rp(m.belumReimburs);

    const alokList = d.daftarAlokasi || [];
    $('listPicAlokasi').innerHTML = alokList.length
      ? alokList
          .map(
            (a) => `
            <div class="list-item row-between">
              <div>
                <strong>${escapeHtml(String(a.tanggal).slice(0, 10))}</strong>
                <div class="muted">${escapeHtml(a.catatan || 'Transfer Kas Induk')}</div>
              </div>
              <strong class="alok-plus">+${rp(a.nominal)}</strong>
            </div>`
          )
          .join('')
      : '<span class="muted">Belum ada transfer dana dari Kas Induk.</span>';
  }

  $('judulBreakdown').textContent = d.isAdmin ? 'Statistik per Bidang' : 'Statistik per Kategori';
  const breakdown = d.breakdown || [];
  $('listBreakdown').innerHTML = breakdown.length
    ? breakdown
        .map((b, idx) => {
          const cls = idx === 0 ? 'rank-1' : idx === 1 ? 'rank-2' : idx === 2 ? 'rank-3' : 'rank-n';
          return `
          <div class="list-item" style="display:flex; gap:10px; align-items:center;">
            <span class="rank-badge ${cls}">${idx + 1}</span>
            <div style="flex:1;">
              <div class="row-between"><strong>${escapeHtml(b.label)}</strong><strong>${rp(b.terpakai)}</strong></div>
              <div class="muted">Belum reimburs: ${rp(b.belumReimburs)}</div>
            </div>
          </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada pengeluaran tercatat.</span>';

  renderRabOverview(d);
  renderSetorBalik(d);
}

function renderRabOverview(d) {
  const isAdmin = Boolean(d && d.isAdmin);
  const isLocked = Boolean(d && d.eventStatus === 'selesai');
  const rabRows = isAdmin ? (d.rabList || []) : (d && d.rabBidang ? [d.rabBidang] : []);
  $('cardRabOverview').classList.toggle('hidden', !isAdmin && rabRows.length === 0);
  $('wrapAdminRabForm').classList.toggle('hidden', !isAdmin || isLocked);

  $('listRabOverview').innerHTML = rabRows.length
    ? rabRows
        .map((rb) => {
          const pct = Math.min(100, Math.max(0, Number(rb.persen || 0)));
          const barColor = rb.persen >= 100 ? '#dc2626' : rb.persen >= 80 ? '#f59e0b' : '#16a34a';
          const realisasi = rb.realisasi != null
            ? Number(rb.realisasi || 0)
            : Number(rb.terpakai || 0) + Number(rb.belumReimburs || 0);
          const adminBtns =
            isAdmin && !isLocked
              ? `<div style="display:flex; gap:6px; margin-top:6px;">
                <button type="button" class="btn btn-secondary btn-sm btn-edit-rab" data-bidang="${escapeHtml(rb.bidang)}" data-pagu="${Number(rb.pagu || 0)}" style="width:auto; margin-top:0;">Ubah Pagu</button>
                <button type="button" class="btn btn-danger btn-sm btn-del-rab" data-bidang="${escapeHtml(rb.bidang)}" style="width:auto; margin-top:0;">Hapus</button>
              </div>`
              : '';
          return `
            <div class="rab-row">
              <div class="row-between">
                <strong>${escapeHtml(rb.bidang)}</strong>
                <strong>${Number(rb.persen || 0)}% • ${rp(realisasi)} / ${rp(rb.pagu)}</strong>
              </div>
              <div class="rab-bar-wrap">
                <div class="rab-bar" style="width:${pct}%; background:${barColor};"></div>
              </div>
              <div class="muted">Riil: ${rp(rb.terpakai)} • Pending Reimburs: ${rp(rb.belumReimburs)} • Sisa Pagu: <strong style="color:${rb.sisa < 0 ? '#dc2626' : 'inherit'};">${rp(rb.sisa)}</strong></div>
              ${adminBtns}
            </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada pagu anggaran (RAB) ditetapkan untuk event ini.</span>';

  if (isAdmin) {
    $('listRabOverview').querySelectorAll('.btn-edit-rab').forEach((btn) =>
      btn.addEventListener('click', () => {
        $('rabBidang').value = btn.dataset.bidang;
        setNominalValue('rabPagu', 'rabPaguPreview', btn.dataset.pagu);
        $('rabBidang').focus();
      })
    );
    $('listRabOverview').querySelectorAll('.btn-del-rab').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const bidang = btn.dataset.bidang;
        const ok = await showConfirmModal(
          'Hapus Pagu RAB',
          `Hapus pagu anggaran bidang "${bidang}"?`,
          'Ya, Hapus',
          true
        );
        if (!ok) return;
        try {
          await apiCall('deleteBudget', { bidang });
          showGameToast('Pagu RAB dihapus.', 'coin');
          refreshBootstrap();
        } catch (err) {
          showMsg('rabMsg', err.message, 'danger');
        }
      })
    );
  }
}

$('btnSimpanRab').addEventListener('click', async () => {
  const bidang = $('rabBidang').value.trim();
  const pagu = parseNominal($('rabPagu').value);
  if (!bidang || pagu <= 0) {
    return showMsg('rabMsg', 'Nama bidang dan nominal pagu RAB (> 0) wajib diisi.', 'danger');
  }
  try {
    $('btnSimpanRab').disabled = true;
    showMsg('rabMsg', '', 'info');
    await apiCall('saveBudget', { bidang, pagu });
    showGameToast('PAGU RAB DISIMPAN!', 'clear');
    $('rabBidang').value = '';
    setNominalValue('rabPagu', 'rabPaguPreview', 0);
    refreshBootstrap();
  } catch (err) {
    showMsg('rabMsg', err.message, 'danger');
  } finally {
    $('btnSimpanRab').disabled = false;
  }
});

function renderSetorBalik(d) {
  const list = (d && d.daftarSetorBalik) || [];
  const isAdmin = Boolean(d && d.isAdmin);
  const isLocked = Boolean(d && d.eventStatus === 'selesai');
  const myEmail = (state.email || '').toLowerCase();

  $('btnSimpanSetorBalik').disabled = isLocked;

  $('listSetorBalik').innerHTML = list.length
    ? list
        .map((r) => {
          const canDel =
            !isLocked && (isAdmin || (myEmail && String(r.oleh || '').toLowerCase().includes(myEmail)));
          const buktiLink = r.bukti_url
            ? `<a class="link" href="${escapeHtml(r.bukti_url)}" target="_blank" rel="noopener">Bukti</a>`
            : '';
          const delBtn = canDel
            ? `<button type="button" class="btn btn-danger btn-sm btn-del-ret" data-id="${escapeHtml(r.id)}" style="width:auto; margin-top:0;">Hapus</button>`
            : '';
          return `
            <div class="list-item">
              <div class="row-between">
                <div>
                  <strong>${escapeHtml(r.bidang)}</strong>
                  <div class="muted">${escapeHtml(String(r.tanggal || '').slice(0, 10))} • ${escapeHtml(r.oleh || '-')}</div>
                </div>
                <strong class="alok-plus">+${rp(r.nominal)}</strong>
              </div>
              ${r.catatan ? `<div class="muted" style="margin-top:4px;">${escapeHtml(r.catatan)}</div>` : ''}
              ${buktiLink || delBtn ? `<div style="display:flex; gap:10px; align-items:center; justify-content:flex-end; margin-top:6px;">${buktiLink}${delBtn}</div>` : ''}
            </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada catatan setor balik sisa kas PIC.</span>';

  $('listSetorBalik').querySelectorAll('.btn-del-ret').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const ok = await showConfirmModal(
        'Hapus Setor Balik',
        'Hapus catatan setor balik kas PIC ke Kas Induk ini?',
        'Ya, Hapus',
        true
      );
      if (!ok) return;
      try {
        await apiCall('deleteCashReturn', { id: btn.dataset.id });
        showGameToast('Catatan setor balik dihapus.', 'coin');
        refreshBootstrap();
      } catch (err) {
        showMsg('retMsg', err.message, 'danger');
      }
    })
  );
}

$('retBukti').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) {
    state.returnBuktiBase64 = '';
    $('retPreview').src = '';
    $('retPreview').classList.add('hidden');
    return;
  }
  try {
    const { colorDataUrl } = await processReceiptImage(file, { maxSide: 1000, quality: 0.72 });
    state.returnBuktiBase64 = colorDataUrl;
    $('retPreview').src = colorDataUrl;
    $('retPreview').classList.remove('hidden');
    showMsg('retMsg', '', 'info');
  } catch (err) {
    $('retBukti').value = '';
    state.returnBuktiBase64 = '';
    $('retPreview').src = '';
    $('retPreview').classList.add('hidden');
    showMsg('retMsg', err.message || 'Gagal membaca foto bukti.', 'danger');
  }
});

$('btnSimpanSetorBalik').addEventListener('click', async () => {
  const isAdmin = state.user && state.user.peran === 'admin';
  const tanggal = $('retTanggal').value || todayStr();
  const bidang = isAdmin ? $('retBidang').value.trim() : (state.user ? state.user.bidang : '');
  const nominal = parseNominal($('retNominal').value);
  const catatan = $('retCatatan').value.trim();

  if (!bidang || nominal <= 0) {
    return showMsg('retMsg', 'Bidang PIC dan nominal setor balik (> 0) wajib diisi.', 'danger');
  }
  try {
    $('btnSimpanSetorBalik').disabled = true;
    showMsg('retMsg', '', 'info');
    await apiCall('addCashReturn', {
      tanggal,
      bidang,
      nominal,
      catatan,
      buktiBase64: state.returnBuktiBase64
    });
    showGameToast('SETOR BALIK DICATAT!', 'clear');
    showMsg('retMsg', 'Pengembalian sisa Kas PIC ke Kas Induk berhasil dicatat.', 'success');
    setNominalValue('retNominal', 'retNominalPreview', 0);
    $('retCatatan').value = '';
    if (isAdmin) $('retBidang').value = '';
    $('retBukti').value = '';
    $('retPreview').src = '';
    $('retPreview').classList.add('hidden');
    state.returnBuktiBase64 = '';
    refreshBootstrap();
  } catch (err) {
    showMsg('retMsg', err.message, 'danger');
  } finally {
    $('btnSimpanSetorBalik').disabled = false;
  }
});

$('adminKasMode').addEventListener('change', (e) => {
  const isModal = e.target.value === 'modal';
  $('wrapModalSumber').classList.toggle('hidden', !isModal);
  $('wrapAlokasiBidang').classList.toggle('hidden', isModal);
});

$('btnSimpanKasInduk').addEventListener('click', async () => {
  const mode = $('adminKasMode').value;
  const nominalVal = parseNominal($('modNominal').value);
  try {
    $('btnSimpanKasInduk').disabled = true;
    showMsg('modalMsg', '', 'info');
    if (mode === 'modal') {
      await apiCall('addModal', {
        tanggal: $('modTanggal').value,
        nominal: nominalVal,
        sumber: $('modSumber').value.trim(),
        catatan: $('modCatatan').value.trim()
      });
      showGameToast('MODAL BERHASIL DISIMPAN!', 'clear');
    } else {
      const targetBidang = $('alokBidang').value.trim();
      if (!targetBidang) {
        return showMsg(
          'modalMsg',
          'Pilih tujuan Kas PIC terlebih dahulu. Jika daftar kosong, buat akun PIC aktif di Tab Akun.',
          'danger'
        );
      }
      await apiCall('addAlokasi', {
        tanggal: $('modTanggal').value,
        nominal: nominalVal,
        bidang: targetBidang,
        catatan: $('modCatatan').value.trim()
      });
      showGameToast('DANA DIKIRIM KE PIC!', 'coin');
    }
    setNominalValue('modNominal', 'modNominalPreview', 0);
    $('modSumber').value = '';
    $('modCatatan').value = '';
    refreshBootstrap();
  } catch (err) {
    showMsg('modalMsg', err.message, 'danger');
  } finally {
    $('btnSimpanKasInduk').disabled = false;
  }
});

$('btnGoCreatePic').addEventListener('click', () => {
  switchTab('akun', true);
  openAccSection('accBodyUsers');
  $('usrFormBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ==================== KATEGORI & OCR ==================== */
function dedupeCaseInsensitive(items) {
  const map = new Map();
  for (const raw of items) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!map.has(key)) map.set(key, clean);
  }
  return [...map.values()];
}

function populateRegisteredPicAllocationDropdown() {
  const sel = $('alokBidang');
  const hint = $('alokNoPicHint');
  if (!sel) return;

  const isAdmin = state.user && state.user.peran === 'admin';
  if (!isAdmin) return;

  const byBidang = new Map();
  (cachedUsers || []).forEach((u) => {
    if (u.peran !== 'pic' || u.aktif === false) return;
    const cleanBidang = String(u.bidang || '').trim();
    if (!cleanBidang || cleanBidang.toLowerCase() === 'semua') return;
    const key = cleanBidang.toLowerCase();
    if (!byBidang.has(key)) {
      byBidang.set(key, { bidang: cleanBidang, pics: [] });
    }
    const label = u.nama ? `${u.nama} (${u.email})` : u.email;
    if (label) byBidang.get(key).pics.push(label);
  });

  const groups = [...byBidang.values()].sort((a, b) => a.bidang.localeCompare(b.bidang));
  const prevVal = sel.value;

  if (!groups.length) {
    sel.innerHTML = `<option value="">-- Belum ada akun PIC aktif --</option>`;
    sel.value = '';
    sel.disabled = true;
    if (hint) hint.classList.remove('hidden');
    return;
  }

  sel.disabled = false;
  if (hint) hint.classList.add('hidden');
  sel.innerHTML = groups
    .map((g) => `<option value="${escapeHtml(g.bidang)}">${escapeHtml(g.bidang)} — ${escapeHtml(g.pics.join(', '))}</option>`)
    .join('');

  const matched = groups.find((g) => g.bidang.toLowerCase() === String(prevVal || '').trim().toLowerCase());
  sel.value = matched ? matched.bidang : groups[0].bidang;
}

function extractShortActorName(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const parenIdx = text.indexOf('(');
  const base = parenIdx > 0 ? text.slice(0, parenIdx).trim() : text;
  return base || text;
}

function updateDibayarHelper() {
  const el = $('dibayarHelper');
  if (!el) return;
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  if (!isAdmin) {
    el.textContent = '';
    el.className = 'dibayar-helper hidden';
    return;
  }

  const sumber = $('inpDibayar') ? $('inpDibayar').value : 'Kas Induk';
  const bidang = ($('inpBidang') && $('inpBidang').value.trim()) || 'PIC';
  el.className = 'dibayar-helper';

  if (sumber === 'Kas Induk') {
    el.classList.add('is-induk');
    el.textContent =
      'Dibayar langsung oleh Bendahara dari Kas Induk (tidak memotong saldo tunai Kas PIC).';
  } else if (sumber === 'Kas PIC') {
    el.classList.add('is-pic');
    el.textContent = `Perhatian: Nominal akan memotong saldo dompet tunai Kas PIC ${bidang}.`;
  } else {
    el.classList.add('is-pribadi');
    el.textContent = 'Dicatat sebagai talangan pribadi yang perlu direimburs.';
  }
}

function populateBidangDropdown() {
  const isAdmin = state.user && state.user.peran === 'admin';
  const knownBidangs = collectKnownBidangs();
  const bidangList = isAdmin
    ? (knownBidangs.length ? knownBidangs : ['Umum'])
    : [state.user.bidang];

  const prevInpBidang = $('inpBidang').value;
  $('inpBidang').innerHTML = bidangList
    .map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`)
    .join('');
  if (prevInpBidang) {
    const matchedInp = bidangList.find(
      (b) => b.trim().toLowerCase() === prevInpBidang.trim().toLowerCase()
    );
    if (matchedInp) $('inpBidang').value = matchedInp;
  }
  $('inpBidang').disabled = !isAdmin;

  $('listBidangDatalist').innerHTML = dedupeCaseInsensitive([
    ...knownBidangs,
    ...state.categories.map((c) => c.bidang)
  ])
    .map((b) => `<option value="${escapeHtml(b)}">`)
    .join('');

  if (isAdmin) {
    const prevFilter = $('filterBidang').value || 'semua';
    const allBidang = dedupeCaseInsensitive(
      state.expenses.map((e) => e.bidang).concat(bidangList)
    );
    $('filterBidang').innerHTML =
      `<option value="semua">Semua Bidang</option>` +
      allBidang.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
    const matchedFilter = [...$('filterBidang').options].find(
      (o) => o.value.trim().toLowerCase() === prevFilter.trim().toLowerCase()
    );
    if (matchedFilter) {
      $('filterBidang').value = matchedFilter.value;
    }
  }
  populateKategoriDropdown('inpBidang', 'inpKategori');
  updateDibayarHelper();
  populateNeedDropdowns();
  populateRegisteredPicAllocationDropdown();
}

function populateKategoriDropdown(bidangElId, katElId) {
  const bidangKey = String($(bidangElId).value || '').trim().toLowerCase();
  const list = state.categories
    .filter(
      (c) =>
        c.aktif === 'ya' &&
        String(c.bidang || '').trim().toLowerCase() === bidangKey
    )
    .map((c) => c.kategori);
  $(katElId).innerHTML = list.length
    ? list.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('')
    : '<option value="Umum">Umum (Default)</option>';
}

$('inpBidang').addEventListener('change', () => {
  populateKategoriDropdown('inpBidang', 'inpKategori');
  updateDibayarHelper();
});
$('inpDibayar').addEventListener('change', updateDibayarHelper);
$('editBidang').addEventListener('change', () => populateKategoriDropdown('editBidang', 'editKategori'));

/* ==================== DAFTAR KEBUTUHAN & SUPERVISI PIC ==================== */
function switchBerandaSubtab(subtab) {
  const next = subtab === 'kebutuhan' ? 'kebutuhan' : 'peti-kas';
  state.berandaSubtab = next;
  const isNeed = next === 'kebutuhan';
  $('btnSubPetiKas').classList.toggle('active', !isNeed);
  $('btnSubPetiKas').setAttribute('aria-selected', !isNeed ? 'true' : 'false');
  $('btnSubKebutuhan').classList.toggle('active', isNeed);
  $('btnSubKebutuhan').setAttribute('aria-selected', isNeed ? 'true' : 'false');
  $('berandaPanelKas').classList.toggle('hidden', isNeed);
  $('berandaPanelKebutuhan').classList.toggle('hidden', !isNeed);
}

$('btnSubPetiKas').addEventListener('click', () => switchBerandaSubtab('peti-kas'));
$('btnSubKebutuhan').addEventListener('click', () => switchBerandaSubtab('kebutuhan'));

function setActiveNeed(need) {
  if (!need || !need.id) {
    clearActiveNeed();
    return;
  }
  const qty = Math.max(1, Number.parseInt(String(need.jumlah ?? 1), 10) || 1);
  const satuan = String(need.satuan || '').trim() || 'pcs';
  const showQty = qty > 1 || satuan.toLowerCase() !== 'pcs';
  state.activeNeedId = need.id;
  state.activeNeedName = showQty
    ? `${need.nama_item || need.id} (${qty} ${satuan})`
    : (need.nama_item || need.id);
  $('activeNeedBannerText').textContent = `Membelanjakan kebutuhan: ${state.activeNeedName}`;
  $('activeNeedBanner').classList.remove('hidden');
}

function clearActiveNeed() {
  state.activeNeedId = '';
  state.activeNeedName = '';
  $('activeNeedBannerText').textContent = 'Membelanjakan kebutuhan: -';
  $('activeNeedBanner').classList.add('hidden');
}

$('btnCancelActiveNeed').addEventListener('click', () => {
  clearActiveNeed();
  showMsg('addMsg', 'Tautan item kebutuhan dibatalkan.', 'info');
});

const DEFAULT_NEED_UNITS = [
  'pcs',
  'pax',
  'day',
  'unit',
  'set',
  'pack',
  'box',
  'lusin',
  'meter',
  'roll',
  'jam',
  'orang',
  'ls'
];
const CUSTOM_UNITS_STORAGE_KEY = 'finstage_custom_units';
const CUSTOM_UNIT_SENTINEL = '__custom__';

function readCustomUnits() {
  try {
    const raw = readStore(CUSTOM_UNITS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const clean = String(item || '').trim().slice(0, 30);
      if (!clean || clean === CUSTOM_UNIT_SENTINEL) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  } catch (e) {
    return [];
  }
}

function saveCustomUnit(raw) {
  const clean = String(raw || '').trim().slice(0, 30);
  if (!clean || clean === CUSTOM_UNIT_SENTINEL) return '';
  const defaultsMap = new Map(DEFAULT_NEED_UNITS.map((u) => [u.toLowerCase(), u]));
  if (defaultsMap.has(clean.toLowerCase())) {
    return defaultsMap.get(clean.toLowerCase());
  }
  const existing = readCustomUnits();
  const matched = existing.find((u) => u.toLowerCase() === clean.toLowerCase());
  if (matched) return matched;
  existing.push(clean);
  writeStore(CUSTOM_UNITS_STORAGE_KEY, JSON.stringify(existing));
  return clean;
}

function collectNeedUnits(extraUnit = '') {
  const seen = new Map();
  const addUnit = (raw) => {
    const clean = String(raw || '').trim().slice(0, 30);
    if (!clean || clean === CUSTOM_UNIT_SENTINEL) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  DEFAULT_NEED_UNITS.forEach(addUnit);
  readCustomUnits().forEach(addUnit);
  (state.needs || []).forEach((n) => addUnit(n.satuan));
  if (extraUnit) addUnit(extraUnit);
  return [...seen.values()];
}

function populateNeedSatuanDropdown(selectId, preferredValue = 'pcs') {
  const select = $(selectId);
  if (!select) return;
  const preferredClean = String(preferredValue || '').trim().slice(0, 30) || 'pcs';
  const units = collectNeedUnits(
    preferredClean !== CUSTOM_UNIT_SENTINEL ? preferredClean : ''
  );
  select.innerHTML =
    units.map((u) => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join('') +
    `<option value="${CUSTOM_UNIT_SENTINEL}">+ Tambah satuan manual...</option>`;
  const matched =
    preferredClean !== CUSTOM_UNIT_SENTINEL
      ? units.find((u) => u.toLowerCase() === preferredClean.toLowerCase())
      : null;
  select.value = matched || units[0] || 'pcs';
  select.dataset.prevVal = select.value;
}

function collectKnownBidangs() {
  const seen = new Map();
  const addBidang = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean || clean.toLowerCase() === 'semua') return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  (cachedUsers || []).forEach((u) => {
    if (u.peran === 'pic' && u.aktif !== false) addBidang(u.bidang);
  });
  (state.categories || []).forEach((c) => {
    if (c.aktif === 'ya') addBidang(c.bidang);
  });
  (state.dashboard && Array.isArray(state.dashboard.rabList) ? state.dashboard.rabList : []).forEach((b) =>
    addBidang(b.bidang)
  );
  if (state.dashboard && state.dashboard.rabBidang && state.dashboard.rabBidang.bidang) {
    addBidang(state.dashboard.rabBidang.bidang);
  }
  (state.dashboard && Array.isArray(state.dashboard.picWallets) ? state.dashboard.picWallets : []).forEach((w) =>
    addBidang(w.bidang)
  );
  (state.categories || []).forEach((c) => addBidang(c.bidang));
  (state.needs || []).forEach((n) => addBidang(n.bidang));
  return [...seen.values()];
}

function findSelectedNeedCategoryObj() {
  const bidang = ($('needBidang').value || '').trim().toLowerCase();
  const kat = ($('needKategori').value || '').trim().toLowerCase();
  if (!bidang || !kat) return null;
  return (
    (state.categories || []).find(
      (c) =>
        c.aktif === 'ya' &&
        c.bidang.trim().toLowerCase() === bidang &&
        c.kategori.trim().toLowerCase() === kat
    ) || null
  );
}

function syncNeedSelectedCatActions() {
  const wrap = $('needSelectedCatActions');
  if (!wrap) return;
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  const selectedCat = findSelectedNeedCategoryObj();
  const canManage =
    Boolean(selectedCat) &&
    !isLocked &&
    (isAdmin || selectedCat.bidang.trim().toLowerCase() === myBidangKey);
  wrap.classList.toggle('hidden', !canManage);
  if (canManage && $('needSelectedCatLabel')) {
    $('needSelectedCatLabel').textContent = `Kategori: ${selectedCat.kategori}`;
  }
}

function renderNeedInlineCatList() {
  const box = $('needInlineCatList');
  if (!box) return;
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  const targetBidang = (($('needNewBidang').value || $('needBidang').value) || '')
    .trim()
    .toLowerCase();
  const items = (state.categories || []).filter(
    (c) =>
      c.aktif === 'ya' &&
      (!targetBidang || c.bidang.trim().toLowerCase() === targetBidang) &&
      (isAdmin || c.bidang.trim().toLowerCase() === myBidangKey)
  );
  if (!items.length) {
    box.innerHTML = '<span class="muted">Belum ada kategori aktif pada bidang ini.</span>';
    return;
  }
  box.innerHTML = items
    .map((c) => {
      const catId = c.id || c.rowIndex;
      const btns = !isLocked
        ? `<div style="display:flex; gap:6px; flex-wrap:wrap;">
             <button type="button" class="btn btn-secondary btn-sm btn-inline-edit-cat" data-id="${escapeHtml(String(catId))}">Ubah</button>
             <button type="button" class="btn btn-danger btn-sm btn-inline-del-cat" data-id="${escapeHtml(String(catId))}">Hapus</button>
           </div>`
        : '';
      return `
        <div class="need-inline-cat-item">
          <span><strong>${escapeHtml(c.kategori)}</strong> <span class="muted">(${escapeHtml(c.bidang)})</span></span>
          ${btns}
        </div>`;
    })
    .join('');

  box.querySelectorAll('.btn-inline-edit-cat').forEach((b) => {
    b.addEventListener('click', () => {
      const idNum = Number(b.dataset.id);
      const found = (state.categories || []).find((c) => Number(c.id || c.rowIndex) === idNum);
      if (found) openNeedCatEditor(found);
    });
  });
  box.querySelectorAll('.btn-inline-del-cat').forEach((b) => {
    b.addEventListener('click', () => deleteCategoryById(Number(b.dataset.id), 'needCatMsg'));
  });
}

function openNeedCatEditor(catObj = null) {
  const wrap = $('wrapNeedAddCat');
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  wrap.classList.remove('hidden');
  showMsg('needCatMsg', '', 'info');
  if (catObj && (catObj.id || catObj.rowIndex)) {
    $('needEditCatId').value = String(catObj.id || catObj.rowIndex);
    $('needCatFormTitle').textContent = 'Ubah Kategori';
    $('btnSaveNeedCat').textContent = 'Simpan Perubahan';
    $('needNewBidang').value = catObj.bidang || '';
    $('needNewBidang').disabled = !isAdmin;
    $('needNewKategori').value = catObj.kategori || '';
    $('needNewKategori').focus();
  } else {
    $('needEditCatId').value = '';
    $('needCatFormTitle').textContent = 'Tambah Kategori / Bidang Baru';
    $('btnSaveNeedCat').textContent = 'Simpan Kategori';
    $('needNewBidang').value = isAdmin
      ? $('needBidang').value || ''
      : ((state.user && state.user.bidang) || '');
    $('needNewBidang').disabled = !isAdmin;
    $('needNewKategori').value = '';
    if (isAdmin && !$('needNewBidang').value.trim()) {
      $('needNewBidang').focus();
    } else {
      $('needNewKategori').focus();
    }
  }
  renderNeedInlineCatList();
}

async function deleteCategoryById(catId, msgTargetId = 'needMsg') {
  const found = (state.categories || []).find((c) => Number(c.id || c.rowIndex) === Number(catId));
  const label = found ? `${found.kategori} (${found.bidang})` : `#${catId}`;
  const ok = await showConfirmModal(
    'Hapus Kategori',
    `Hapus kategori "${label}" dari event ini? Transaksi & kebutuhan yang sudah tercatat tidak ikut terhapus.`,
    'Ya, Hapus',
    true
  );
  if (!ok) return;
  try {
    showMsg(msgTargetId, '', 'info');
    await apiCall('deleteCategory', { id: Number(catId), rowIndex: Number(catId) });
    if ($('needEditCatId') && Number($('needEditCatId').value) === Number(catId)) {
      $('needEditCatId').value = '';
      $('wrapNeedAddCat').classList.add('hidden');
    }
    showGameToast('KATEGORI DIHAPUS!', 'coin');
    await refreshBootstrap();
  } catch (err) {
    showMsg(msgTargetId, err.message, 'danger');
  }
}

function populateNeedKategoriDropdown() {
  const bidang = ($('needBidang').value || '').trim().toLowerCase();
  const prevKat = $('needKategori').value || '';
  const list = (state.categories || [])
    .filter((c) => c.aktif === 'ya' && c.bidang.trim().toLowerCase() === bidang)
    .map((c) => c.kategori);
  const unique = [...new Set(list)];
  if (unique.length) {
    $('needKategori').innerHTML =
      `<option value="">-- Tanpa Kategori (Opsional) --</option>` +
      unique.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('');
    if (prevKat) {
      const matched = unique.find((k) => k.trim().toLowerCase() === prevKat.trim().toLowerCase());
      if (matched) $('needKategori').value = matched;
    }
  } else {
    $('needKategori').innerHTML =
      `<option value="Umum">Umum (Default)</option>` +
      `<option value="">-- Tanpa Kategori (Opsional) --</option>`;
    $('needKategori').value = prevKat === '' ? 'Umum' : prevKat;
  }
  syncNeedSelectedCatActions();
  if (!$('wrapNeedAddCat').classList.contains('hidden')) {
    renderNeedInlineCatList();
  }
}

function getVisibleNeeds() {
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  return (state.needs || []).filter((n) =>
    isAdmin ? true : String(n.bidang || '').trim().toLowerCase() === myBidangKey
  );
}

function collectFilterNeedCategories() {
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  const seen = new Map();
  const addCat = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean || clean.toLowerCase() === 'semua') return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  (state.categories || []).forEach((c) => {
    if (c.aktif !== 'ya') return;
    if (!isAdmin && String(c.bidang || '').trim().toLowerCase() !== myBidangKey) return;
    addCat(c.kategori);
  });
  getVisibleNeeds().forEach((n) => addCat(n.kategori));
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'id'));
}

function populateNeedFilterKategoriDropdown() {
  const select = $('filterNeedKategori');
  if (!select) return;
  const cats = collectFilterNeedCategories();
  const prev = state.needFilterKategori || 'semua';
  select.innerHTML =
    `<option value="semua">Semua Kategori</option>` +
    cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  const matched = cats.find((c) => c.toLowerCase() === prev.toLowerCase());
  state.needFilterKategori = matched || 'semua';
  select.value = state.needFilterKategori;
}

function getFilteredNeeds(needs = getVisibleNeeds()) {
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const filterStatus = String(state.needFilterStatus || 'semua').toUpperCase();
  const filterKategori = String(state.needFilterKategori || 'semua').trim().toLowerCase();
  const filterBidang = String(state.needFilterBidang || 'semua').trim().toLowerCase();

  return needs.filter((n) => {
    if (filterStatus !== 'SEMUA' && String(n.status || '').toUpperCase() !== filterStatus) {
      return false;
    }
    if (filterKategori !== 'semua') {
      const kat = String(n.kategori || '').trim().toLowerCase();
      if (kat !== filterKategori) return false;
    }
    if (
      isAdmin &&
      filterBidang !== 'semua' &&
      String(n.bidang || '').trim().toLowerCase() !== filterBidang
    ) {
      return false;
    }
    return true;
  });
}

function collectPicFilterBidangs() {
  const seen = new Map();
  const addBidang = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean || clean.toLowerCase() === 'semua') return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  (cachedUsers || []).forEach((u) => {
    if (u.peran === 'pic' && u.aktif !== false) addBidang(u.bidang);
  });
  (state.dashboard && state.dashboard.picWallets ? state.dashboard.picWallets : []).forEach((w) =>
    addBidang(w.bidang)
  );
  (state.needs || []).forEach((n) => addBidang(n.bidang));
  return [...seen.values()];
}

function populateNeedDropdowns() {
  const isAdmin = state.user && state.user.peran === 'admin';
  const knownBidangs = collectKnownBidangs();

  if (isAdmin) {
    const prevVal = $('needBidang').value;
    const optionsList = knownBidangs.length ? knownBidangs : ['Produksi'];
    $('needBidang').innerHTML = optionsList
      .map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`)
      .join('');
    if (prevVal && optionsList.some((b) => b.toLowerCase() === prevVal.toLowerCase())) {
      const matched = optionsList.find((b) => b.toLowerCase() === prevVal.toLowerCase());
      if (matched) $('needBidang').value = matched;
    }
    $('needBidang').disabled = false;

    const picBidangs = collectPicFilterBidangs();
    const prevFilter = state.needFilterBidang || 'semua';
    $('filterNeedBidang').innerHTML =
      `<option value="semua">Semua Bidang</option>` +
      picBidangs.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('');
    const matchedFilter = picBidangs.find((b) => b.toLowerCase() === prevFilter.toLowerCase());
    state.needFilterBidang = matchedFilter || 'semua';
    $('filterNeedBidang').value = state.needFilterBidang;
    $('filterNeedBidang').disabled = false;
  } else {
    const picBidang = (state.user && state.user.bidang) || 'Produksi';
    $('needBidang').innerHTML = `<option value="${escapeHtml(picBidang)}">${escapeHtml(picBidang)}</option>`;
    $('needBidang').value = picBidang;
    $('needBidang').disabled = true;

    $('filterNeedBidang').innerHTML = `<option value="${escapeHtml(picBidang)}">${escapeHtml(picBidang)}</option>`;
    $('filterNeedBidang').value = picBidang;
    $('filterNeedBidang').disabled = true;
    state.needFilterBidang = picBidang;
  }

  populateNeedKategoriDropdown();
  populateNeedFilterKategoriDropdown();
  populateNeedSatuanDropdown('needSatuan', ($('needSatuan') && $('needSatuan').value) || 'pcs');
}

$('needBidang').addEventListener('change', populateNeedKategoriDropdown);

function startShoppingFromNeed(needId) {
  const item = (state.needs || []).find((n) => n.id === needId);
  if (!item || item.status === 'COMPLETE') return;

  setActiveNeed(item);
  switchTab('tambah', true);
  showMsg('addMsg', '', 'info');

  const bidangOpts = [...$('inpBidang').options];
  const matchedBidang = bidangOpts.find(
    (o) => o.value.trim().toLowerCase() === String(item.bidang || '').trim().toLowerCase()
  );
  if (matchedBidang) {
    $('inpBidang').value = matchedBidang.value;
    populateKategoriDropdown('inpBidang', 'inpKategori');
    updateDibayarHelper();
  } else if (item.bidang) {
    const opt = document.createElement('option');
    opt.value = item.bidang;
    opt.textContent = item.bidang;
    $('inpBidang').appendChild(opt);
    $('inpBidang').value = item.bidang;
    populateKategoriDropdown('inpBidang', 'inpKategori');
    updateDibayarHelper();
  }

  if (item.kategori) {
    const katOpts = [...$('inpKategori').options];
    const matchedKat = katOpts.find(
      (o) => o.value.trim().toLowerCase() === String(item.kategori || '').trim().toLowerCase()
    );
    if (matchedKat) {
      $('inpKategori').value = matchedKat.value;
    }
  }

  if (!$('inpTanggal').value) {
    $('inpTanggal').value = todayStr();
  }
  const qty = Math.max(1, Number.parseInt(String(item.jumlah ?? 1), 10) || 1);
  const satuan = String(item.satuan || '').trim() || 'pcs';
  const showQty = qty > 1 || satuan.toLowerCase() !== 'pcs';
  $('inpKeterangan').value = showQty
    ? `${item.nama_item || ''} (${qty} ${satuan})`
    : (item.nama_item || '');
  if (Number(item.estimasi_biaya || 0) > 0) {
    setNominalValue('inpNominal', 'inpNominalPreview', item.estimasi_biaya);
  } else {
    setNominalValue('inpNominal', 'inpNominalPreview', 0);
  }

  $('tabTambah').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function populateEditNeedKategoriDropdown(selectedKategori = '') {
  const bidang = ($('editNeedBidang').value || '').trim().toLowerCase();
  const list = (state.categories || [])
    .filter((c) => c.aktif === 'ya' && c.bidang.trim().toLowerCase() === bidang)
    .map((c) => c.kategori);
  const currentKat = String(selectedKategori || '').trim();
  if (currentKat && !list.some((k) => k.trim().toLowerCase() === currentKat.toLowerCase())) {
    list.unshift(currentKat);
  }
  const unique = [...new Set(list)];
  $('editNeedKategori').innerHTML =
    `<option value="">-- Tanpa Kategori (Opsional) --</option>` +
    unique.map((k) => `<option value="${escapeHtml(k)}">${escapeHtml(k)}</option>`).join('');
  if (currentKat) {
    const matched = unique.find((k) => k.trim().toLowerCase() === currentKat.toLowerCase());
    if (matched) $('editNeedKategori').value = matched;
  }
}

$('editNeedBidang').addEventListener('change', () => {
  populateEditNeedKategoriDropdown('');
});

function openEditNeedModal(needId) {
  const item = (state.needs || []).find((n) => n.id === needId);
  if (!item) return;

  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  showMsg('editNeedMsg', '', 'info');
  showMsg('editNeedUnitMsg', '', 'info');
  $('editNeedId').value = item.id;

  if (isAdmin) {
    const bidangs = collectKnownBidangs();
    if (item.bidang && !bidangs.some((b) => b.toLowerCase() === item.bidang.trim().toLowerCase())) {
      bidangs.unshift(item.bidang.trim());
    }
    const opts = bidangs.length ? bidangs : [item.bidang || 'Produksi'];
    $('editNeedBidang').innerHTML = opts
      .map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`)
      .join('');
    const matchedBidang = opts.find(
      (b) => b.toLowerCase() === String(item.bidang || '').trim().toLowerCase()
    );
    $('editNeedBidang').value = matchedBidang || opts[0];
    $('editNeedBidang').disabled = false;
  } else {
    const picBidang = (state.user && state.user.bidang) || item.bidang || 'Produksi';
    $('editNeedBidang').innerHTML = `<option value="${escapeHtml(picBidang)}">${escapeHtml(picBidang)}</option>`;
    $('editNeedBidang').value = picBidang;
    $('editNeedBidang').disabled = true;
  }

  populateEditNeedKategoriDropdown(item.kategori || '');
  $('editNeedNamaItem').value = item.nama_item || '';
  $('editNeedJumlah').value = String(Math.max(1, Number.parseInt(String(item.jumlah ?? 1), 10) || 1));
  populateNeedSatuanDropdown('editNeedSatuan', String(item.satuan || '').trim() || 'pcs');
  $('wrapEditNeedAddUnit').classList.add('hidden');
  $('editNeedCustomSatuan').value = '';
  setNominalValue('editNeedEstimasi', 'editNeedEstimasiPreview', item.estimasi_biaya || 0);
  $('editNeedCatatan').value = item.catatan || '';
  openModal('modalEditNeed');
}

$('btnBatalEditNeed').addEventListener('click', () => closeModal('modalEditNeed'));

$('btnSimpanEditNeed').addEventListener('click', async () => {
  const id = $('editNeedId').value;
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const bidang = isAdmin
    ? $('editNeedBidang').value.trim()
    : ((state.user && state.user.bidang) || $('editNeedBidang').value.trim());
  const kategori = $('editNeedKategori').value.trim();
  const nama_item = $('editNeedNamaItem').value.trim();
  const rawJumlah = $('editNeedJumlah').value.trim();
  const jumlah = rawJumlah === '' ? 1 : Number(rawJumlah);
  const rawSatuan = $('editNeedSatuan').value;
  const satuan =
    rawSatuan === CUSTOM_UNIT_SENTINEL ? 'pcs' : String(rawSatuan || '').trim() || 'pcs';
  const estimasi_biaya = parseNominal($('editNeedEstimasi').value);
  const catatan = $('editNeedCatatan').value.trim();

  if (!id || !bidang || !nama_item) {
    return showMsg('editNeedMsg', 'Bidang dan nama item wajib diisi.', 'danger');
  }
  if (!Number.isInteger(jumlah) || jumlah < 1) {
    return showMsg('editNeedMsg', 'Jumlah item harus berupa bilangan bulat minimal 1.', 'danger');
  }
  if (satuan.length > 30) {
    return showMsg('editNeedMsg', 'Satuan maksimal 30 karakter.', 'danger');
  }

  try {
    $('btnSimpanEditNeed').disabled = true;
    showMsg('editNeedMsg', '', 'info');
    await apiCall('editNeed', {
      id,
      bidang,
      kategori,
      nama_item,
      jumlah,
      satuan,
      estimasi_biaya,
      catatan
    });
    closeModal('modalEditNeed');
    showGameToast('ITEM KEBUTUHAN DIPERBARUI!', 'coin');
    refreshBootstrap();
  } catch (err) {
    showMsg('editNeedMsg', err.message, 'danger');
  } finally {
    $('btnSimpanEditNeed').disabled = false;
  }
});

function renderNeeds() {
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  const needs = getVisibleNeeds();
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');

  const total = needs.length;
  const completed = needs.filter((n) => n.status === 'COMPLETE').length;
  const listed = total - completed;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const estListed = needs
    .filter((n) => n.status === 'LISTED')
    .reduce((sum, n) => sum + Number(n.estimasi_biaya || 0), 0);

  $('needListedCount').textContent = String(listed);
  $('needProgressText').textContent = `${completed} / ${total} COMPLETE`;
  $('needProgressPct').textContent = `${pct}%`;
  $('needProgBar').style.width = `${pct}%`;
  $('needTotalEstimasi').textContent = rp(estListed);

  $('cardAddNeed').classList.toggle('hidden', isLocked);
  $('btnTambahNeed').disabled = isLocked;
  $('filterNeedBidang').classList.remove('hidden');
  populateNeedFilterKategoriDropdown();
  syncNeedSelectedCatActions();

  if (isAdmin) {
    const byBidang = new Map();
    for (const n of needs) {
      const clean = String(n.bidang || 'Lainnya').trim() || 'Lainnya';
      const key = clean.toLowerCase();
      if (!byBidang.has(key)) {
        byBidang.set(key, { bidang: clean, total: 0, done: 0, estListed: 0 });
      }
      const g = byBidang.get(key);
      g.total += 1;
      if (n.status === 'COMPLETE') {
        g.done += 1;
      } else {
        g.estListed += Number(n.estimasi_biaya || 0);
      }
    }
    const groups = [...byBidang.values()].sort((a, b) => a.bidang.localeCompare(b.bidang));
    $('wrapAdminNeedChips').classList.toggle('hidden', groups.length === 0);
    const activeBidangKey = String(state.needFilterBidang || 'semua').toLowerCase();
    $('needBidangChips').innerHTML = groups
      .map((g) => {
        const isActive = activeBidangKey !== 'semua' && activeBidangKey === g.bidang.toLowerCase();
        const estPart = g.estListed > 0 ? ` • Est. ${rp(g.estListed)}` : '';
        return `<button type="button" class="need-chip${isActive ? ' active' : ''}" data-bidang="${escapeHtml(g.bidang)}">${escapeHtml(g.bidang)}: ${g.done}/${g.total}${escapeHtml(estPart)}</button>`;
      })
      .join('');

    $('needBidangChips')
      .querySelectorAll('.need-chip')
      .forEach((chip) => {
        chip.addEventListener('click', () => {
          const picked = chip.dataset.bidang || 'semua';
          const isSame =
            String(state.needFilterBidang || 'semua').toLowerCase() === picked.toLowerCase();
          state.needFilterBidang = isSame ? 'semua' : picked;
          if ([...$('filterNeedBidang').options].some((o) => o.value === state.needFilterBidang)) {
            $('filterNeedBidang').value = state.needFilterBidang;
          }
          renderNeeds();
        });
      });
  } else {
    $('wrapAdminNeedChips').classList.add('hidden');
    $('needBidangChips').innerHTML = '';
  }

  const filtered = getFilteredNeeds(needs);

  const closeAllNeedMenus = () => {
    const listEl = $('listNeeds');
    if (!listEl) return;
    listEl.querySelectorAll('.need-menu-dropdown').forEach((d) => d.classList.add('hidden'));
    listEl
      .querySelectorAll('.need-menu-trigger')
      .forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
  };

  if (!document._needMenuOutsideBound) {
    document._needMenuOutsideBound = true;
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.need-menu-wrap')) {
        closeAllNeedMenus();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeAllNeedMenus();
      }
    });
  }

  $('listNeeds').innerHTML = filtered.length
    ? `
      <div class="need-table-wrap">
        <table class="need-table" aria-label="Daftar Kebutuhan PIC">
          <thead>
            <tr>
              <th>Kebutuhan</th>
              <th class="num-col">Qty</th>
              <th class="status-col">Status</th>
              ${!isLocked ? '<th class="act-col">Aksi</th>' : ''}
            </tr>
          </thead>
          <tbody>
            ${filtered
              .map((n) => {
                const isDone = n.status === 'COMPLETE';
                const qty = Math.max(1, Number.parseInt(String(n.jumlah ?? 1), 10) || 1);
                const satuan = String(n.satuan || '').trim() || 'pcs';
                const kategoriLabel = n.kategori ? escapeHtml(n.kategori) : 'Tanpa Kategori';
                const bidangLabel = escapeHtml(n.bidang || '-');
                const linkedBadge = n.expense_id
                  ? `<span class="need-linked-tag" title="Tertaut ke transaksi pengeluaran">Tertaut</span>`
                  : '';
                const needInputBy = extractShortActorName(n.dibuat_oleh);
                const needOwnerMeta = needInputBy
                  ? `<span class="owner-meta" title="${escapeHtml(n.dibuat_oleh)}">Input: ${escapeHtml(needInputBy)}</span>`
                  : '';
                const itemNameEsc = escapeHtml(n.nama_item || '');
                const canManageRow =
                  isAdmin || String(n.bidang || '').trim().toLowerCase() === myBidangKey;

                let actionsCell = '';
                if (!isLocked) {
                  if (canManageRow) {
                    const shopBtn = !isDone
                      ? `<button type="button" class="need-menu-item is-shop btn-shop-need" role="menuitem" data-id="${escapeHtml(n.id)}">🛒 Belanja</button>`
                      : '';
                    const editBtn = `<button type="button" class="need-menu-item is-edit btn-edit-need" role="menuitem" data-id="${escapeHtml(n.id)}">✏️ Edit</button>`;
                    const toggleBtn = `<button type="button" class="need-menu-item is-toggle btn-toggle-need" role="menuitem" data-id="${escapeHtml(n.id)}">${isDone ? '↩️ Kembalikan LISTED' : '✅ Tandai COMPLETE'}</button>`;
                    const delBtn = `<button type="button" class="need-menu-item is-del btn-del-need" role="menuitem" data-id="${escapeHtml(n.id)}">🗑️ Hapus</button>`;
                    actionsCell = `
                      <td class="need-col-actions">
                        <div class="need-menu-wrap">
                          <button type="button" class="need-menu-trigger" aria-label="Menu aksi ${itemNameEsc}" aria-haspopup="menu" aria-expanded="false" title="Aksi">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                              <circle cx="12" cy="5" r="2.2"></circle>
                              <circle cx="12" cy="12" r="2.2"></circle>
                              <circle cx="12" cy="19" r="2.2"></circle>
                            </svg>
                          </button>
                          <div class="need-menu-dropdown hidden" role="menu">
                            ${shopBtn}
                            ${editBtn}
                            ${toggleBtn}
                            ${delBtn}
                          </div>
                        </div>
                      </td>`;
                  } else {
                    actionsCell = `<td class="need-col-actions"><span class="muted">-</span></td>`;
                  }
                }

                return `
                  <tr class="${isDone ? 'need-item-done' : ''}">
                    <td class="need-col-item">
                      <div class="need-tbl-name">${itemNameEsc}</div>
                      <div class="need-tbl-sub">${bidangLabel} • ${kategoriLabel}${linkedBadge}${needOwnerMeta}</div>
                      ${n.catatan ? `<div class="need-tbl-note">${escapeHtml(n.catatan)}</div>` : ''}
                    </td>
                    <td class="need-col-qty"><span class="need-tbl-qty">${qty} ${escapeHtml(satuan)}</span></td>
                    <td class="need-col-status"><span class="need-status-badge ${isDone ? 'is-complete' : 'is-listed'}">${isDone ? 'COMPLETE' : 'LISTED'}</span></td>
                    ${actionsCell}
                  </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`
    : '<span class="muted">Belum ada item kebutuhan yang cocok dengan filter ini.</span>';

  $('listNeeds')
    .querySelectorAll('.need-menu-trigger')
    .forEach((trigger) => {
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const wrap = trigger.closest('.need-menu-wrap');
        const dropdown = wrap ? wrap.querySelector('.need-menu-dropdown') : null;
        if (!dropdown) return;
        const willOpen = dropdown.classList.contains('hidden');
        closeAllNeedMenus();
        if (willOpen) {
          dropdown.classList.remove('hidden');
          trigger.setAttribute('aria-expanded', 'true');
        }
      });
    });

  $('listNeeds')
    .querySelectorAll('.btn-shop-need')
    .forEach((b) =>
      b.addEventListener('click', () => {
        closeAllNeedMenus();
        startShoppingFromNeed(b.dataset.id);
      })
    );

  $('listNeeds')
    .querySelectorAll('.btn-edit-need')
    .forEach((b) =>
      b.addEventListener('click', () => {
        closeAllNeedMenus();
        openEditNeedModal(b.dataset.id);
      })
    );

  $('listNeeds')
    .querySelectorAll('.btn-toggle-need')
    .forEach((b) =>
      b.addEventListener('click', async () => {
        closeAllNeedMenus();
        const id = b.dataset.id;
        try {
          b.disabled = true;
          showMsg('needListMsg', '', 'info');
          const res = await apiCall('toggleNeed', { id });
          if (state.activeNeedId === id && res.status === 'COMPLETE') {
            clearActiveNeed();
          }
          showGameToast(
            res.status === 'COMPLETE' ? 'ITEM COMPLETE!' : 'DIKEMBALIKAN KE LISTED',
            'coin'
          );
          refreshBootstrap();
        } catch (err) {
          showMsg('needListMsg', err.message, 'danger');
          b.disabled = false;
        }
      })
    );

  $('listNeeds')
    .querySelectorAll('.btn-del-need')
    .forEach((b) =>
      b.addEventListener('click', async () => {
        closeAllNeedMenus();
        const id = b.dataset.id;
        const item = (state.needs || []).find((n) => n.id === id);
        const ok = await showConfirmModal(
          'Hapus Item Kebutuhan',
          `Hapus item "${item ? item.nama_item : id}" dari daftar kebutuhan?`,
          'Ya, Hapus',
          true
        );
        if (!ok) return;
        try {
          b.disabled = true;
          showMsg('needListMsg', '', 'info');
          await apiCall('deleteNeed', { id });
          if (state.activeNeedId === id) {
            clearActiveNeed();
          }
          showGameToast('ITEM KEBUTUHAN DIHAPUS!', 'coin');
          refreshBootstrap();
        } catch (err) {
          showMsg('needListMsg', err.message, 'danger');
          b.disabled = false;
        }
      })
    );
}

$('filterNeedStatus').addEventListener('change', () => {
  state.needFilterStatus = $('filterNeedStatus').value || 'semua';
  renderNeeds();
});

$('filterNeedKategori').addEventListener('change', () => {
  state.needFilterKategori = $('filterNeedKategori').value || 'semua';
  renderNeeds();
});

$('filterNeedBidang').addEventListener('change', () => {
  state.needFilterBidang = $('filterNeedBidang').value || 'semua';
  renderNeeds();
});

$('btnExportNeedsCsv').addEventListener('click', () => {
  const filtered = getFilteredNeeds();
  if (!filtered.length) {
    return showMsg('needListMsg', 'Tidak ada data kebutuhan untuk diekspor sesuai filter saat ini.', 'warn');
  }
  showMsg('needListMsg', '', 'info');
  const csv = buildNeedsCsvContent(filtered);
  triggerBlobDownload(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), 'Daftar_Kebutuhan_PIC.csv');
  showGameToast('CSV KEBUTUHAN DIUNDUH!', 'coin');
});

$('needKategori').addEventListener('change', syncNeedSelectedCatActions);

$('needNewBidang').addEventListener('input', () => {
  if (!$('wrapNeedAddCat').classList.contains('hidden')) {
    renderNeedInlineCatList();
  }
});

$('btnEditSelectedNeedCat').addEventListener('click', () => {
  const selectedCat = findSelectedNeedCategoryObj();
  if (selectedCat) openNeedCatEditor(selectedCat);
});

$('btnDelSelectedNeedCat').addEventListener('click', () => {
  const selectedCat = findSelectedNeedCategoryObj();
  if (selectedCat) {
    deleteCategoryById(Number(selectedCat.id || selectedCat.rowIndex), 'needMsg');
  }
});

function bindCustomUnitWidget({
  selectId,
  toggleBtnId,
  wrapId,
  msgId,
  inputId,
  saveBtnId,
  cancelBtnId,
  otherSelectId
}) {
  const select = $(selectId);
  const wrap = $(wrapId);
  const input = $(inputId);

  const openBox = () => {
    wrap.classList.remove('hidden');
    showMsg(msgId, '', 'info');
    input.value = '';
    input.focus();
  };

  select.addEventListener('change', () => {
    if (select.value === CUSTOM_UNIT_SENTINEL) {
      const prev = select.dataset.prevVal || 'pcs';
      select.value = prev;
      openBox();
    } else {
      select.dataset.prevVal = select.value;
    }
  });

  $(toggleBtnId).addEventListener('click', () => {
    if (wrap.classList.contains('hidden')) {
      openBox();
    } else {
      wrap.classList.add('hidden');
      showMsg(msgId, '', 'info');
    }
  });

  $(cancelBtnId).addEventListener('click', () => {
    wrap.classList.add('hidden');
    showMsg(msgId, '', 'info');
  });

  const handleSave = () => {
    const raw = input.value.trim();
    if (!raw) {
      return showMsg(msgId, 'Nama satuan wajib diisi.', 'danger');
    }
    if (raw.length > 30) {
      return showMsg(msgId, 'Satuan maksimal 30 karakter.', 'danger');
    }
    const saved = saveCustomUnit(raw);
    if (!saved) {
      return showMsg(msgId, 'Satuan tidak valid.', 'danger');
    }
    populateNeedSatuanDropdown(selectId, saved);
    if (otherSelectId && $(otherSelectId)) {
      const otherCur = $(otherSelectId).value || 'pcs';
      populateNeedSatuanDropdown(otherSelectId, otherCur);
    }
    input.value = '';
    wrap.classList.add('hidden');
    showMsg(msgId, '', 'info');
    showGameToast(`SATUAN "${saved.toUpperCase()}" DITAMBAHKAN!`, 'coin');
  };

  $(saveBtnId).addEventListener('click', handleSave);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    }
  });
}

bindCustomUnitWidget({
  selectId: 'needSatuan',
  toggleBtnId: 'btnToggleNeedAddUnit',
  wrapId: 'wrapNeedAddUnit',
  msgId: 'needUnitMsg',
  inputId: 'needCustomSatuan',
  saveBtnId: 'btnSaveNeedUnit',
  cancelBtnId: 'btnCancelNeedUnit',
  otherSelectId: 'editNeedSatuan'
});

bindCustomUnitWidget({
  selectId: 'editNeedSatuan',
  toggleBtnId: 'btnToggleEditNeedAddUnit',
  wrapId: 'wrapEditNeedAddUnit',
  msgId: 'editNeedUnitMsg',
  inputId: 'editNeedCustomSatuan',
  saveBtnId: 'btnSaveEditNeedUnit',
  cancelBtnId: 'btnCancelEditNeedUnit',
  otherSelectId: 'needSatuan'
});

$('btnToggleNeedAddCat').addEventListener('click', () => {
  const wrap = $('wrapNeedAddCat');
  const opening = wrap.classList.contains('hidden');
  if (opening) {
    openNeedCatEditor(null);
  } else {
    wrap.classList.add('hidden');
    $('needEditCatId').value = '';
    showMsg('needCatMsg', '', 'info');
  }
});

$('btnCancelNeedCat').addEventListener('click', () => {
  $('wrapNeedAddCat').classList.add('hidden');
  $('needEditCatId').value = '';
  showMsg('needCatMsg', '', 'info');
});

$('btnSaveNeedCat').addEventListener('click', async () => {
  const isAdmin = state.user && state.user.peran === 'admin';
  const editId = Number($('needEditCatId').value || 0);
  const bidang = isAdmin
    ? $('needNewBidang').value.trim()
    : ((state.user && state.user.bidang) || '');
  const kategori = $('needNewKategori').value.trim();

  if (!bidang || !kategori) {
    return showMsg('needCatMsg', 'Nama bidang dan nama kategori wajib diisi.', 'danger');
  }

  try {
    $('btnSaveNeedCat').disabled = true;
    showMsg('needCatMsg', '', 'info');
    if (editId > 0) {
      await apiCall('editCategory', { id: editId, rowIndex: editId, bidang, kategori });
      showGameToast('KATEGORI DIPERBARUI!', 'coin');
      showMsg('needMsg', `Kategori berhasil diubah menjadi "${kategori}" (${bidang}).`, 'success');
    } else {
      await apiCall('addCategory', { bidang, kategori });
      showGameToast('KATEGORI BIDANG DITAMBAHKAN!', 'coin');
      showMsg('needMsg', `Kategori "${kategori}" di bidang "${bidang}" berhasil ditambahkan.`, 'success');
    }
    $('needEditCatId').value = '';
    $('needNewKategori').value = '';
    $('wrapNeedAddCat').classList.add('hidden');
    await refreshBootstrap();

    const bidangOpt = [...$('needBidang').options].find(
      (o) => o.value.trim().toLowerCase() === bidang.toLowerCase()
    );
    if (bidangOpt) {
      $('needBidang').value = bidangOpt.value;
      populateNeedKategoriDropdown();
      const katOpt = [...$('needKategori').options].find(
        (o) => o.value.trim().toLowerCase() === kategori.toLowerCase()
      );
      if (katOpt) $('needKategori').value = katOpt.value;
      syncNeedSelectedCatActions();
    }
  } catch (err) {
    showMsg('needCatMsg', err.message, 'danger');
  } finally {
    $('btnSaveNeedCat').disabled = false;
  }
});

$('btnTambahNeed').addEventListener('click', async () => {
  const isAdmin = state.user && state.user.peran === 'admin';
  const bidang = isAdmin ? $('needBidang').value.trim() : (state.user ? state.user.bidang : '');
  const kategori = $('needKategori').value.trim();
  const nama_item = $('needNamaItem').value.trim();
  const rawJumlah = $('needJumlah').value.trim();
  const jumlah = rawJumlah === '' ? 1 : Number(rawJumlah);
  const rawSatuan = $('needSatuan').value;
  const satuan =
    rawSatuan === CUSTOM_UNIT_SENTINEL ? 'pcs' : String(rawSatuan || '').trim() || 'pcs';
  const estimasi_biaya = parseNominal($('needEstimasi').value);
  const catatan = $('needCatatan').value.trim();

  if (!bidang || !nama_item) {
    return showMsg('needMsg', 'Bidang dan nama item kebutuhan wajib diisi.', 'danger');
  }
  if (!Number.isInteger(jumlah) || jumlah < 1) {
    return showMsg('needMsg', 'Jumlah item harus berupa bilangan bulat minimal 1.', 'danger');
  }
  if (satuan.length > 30) {
    return showMsg('needMsg', 'Satuan maksimal 30 karakter.', 'danger');
  }

  try {
    $('btnTambahNeed').disabled = true;
    showMsg('needMsg', '', 'info');
    await apiCall('addNeed', {
      bidang,
      kategori,
      nama_item,
      jumlah,
      satuan,
      estimasi_biaya,
      catatan
    });
    $('needNamaItem').value = '';
    $('needJumlah').value = '1';
    populateNeedSatuanDropdown('needSatuan', 'pcs');
    $('needCatatan').value = '';
    setNominalValue('needEstimasi', 'needEstimasiPreview', 0);
    showGameToast('KEBUTUHAN DITAMBAHKAN!', 'coin');
    showMsg('needMsg', 'Item kebutuhan berhasil ditambahkan ke daftar.', 'success');
    refreshBootstrap();
  } catch (err) {
    showMsg('needMsg', err.message, 'danger');
  } finally {
    $('btnTambahNeed').disabled = false;
  }
});

function openEditCategoryModal(catId) {
  const cat = (state.categories || []).find((c) => Number(c.id || c.rowIndex) === Number(catId));
  if (!cat) return;
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  showMsg('editCatMsg', '', 'info');
  $('editCatId').value = String(cat.id || cat.rowIndex);
  $('editCatBidang').value = cat.bidang || '';
  $('editCatBidang').disabled = !isAdmin;
  $('editCatNama').value = cat.kategori || '';
  openModal('modalEditCategory');
}

$('btnBatalEditCat').addEventListener('click', () => closeModal('modalEditCategory'));

$('btnSimpanEditCat').addEventListener('click', async () => {
  const idNum = Number($('editCatId').value || 0);
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const bidang = isAdmin
    ? $('editCatBidang').value.trim()
    : ((state.user && state.user.bidang) || $('editCatBidang').value.trim());
  const kategori = $('editCatNama').value.trim();
  if (!idNum || !bidang || !kategori) {
    return showMsg('editCatMsg', 'Bidang dan nama kategori wajib diisi.', 'danger');
  }
  try {
    $('btnSimpanEditCat').disabled = true;
    showMsg('editCatMsg', '', 'info');
    await apiCall('editCategory', { id: idNum, rowIndex: idNum, bidang, kategori });
    closeModal('modalEditCategory');
    showGameToast('KATEGORI DIPERBARUI!', 'coin');
    showMsg('katMsg', `Kategori berhasil diubah menjadi "${kategori}".`, 'success');
    refreshBootstrap();
  } catch (err) {
    showMsg('editCatMsg', err.message, 'danger');
  } finally {
    $('btnSimpanEditCat').disabled = false;
  }
});

function renderCategoriesList() {
  const isAdmin = Boolean(state.user && state.user.peran === 'admin');
  const myBidangKey = String((state.user && state.user.bidang) || '').trim().toLowerCase();
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');
  $('btnTambahKat').disabled = isLocked;
  const activeCatCount = state.categories.filter((c) => c.aktif === 'ya').length;
  $('accSubKategori').textContent = state.categories.length
    ? `${activeCatCount} aktif dari ${state.categories.length} kategori`
    : 'Belum ada kategori';
  $('listKategori').innerHTML = state.categories.length
    ? state.categories
        .map((c) => {
          const catId = Number(c.id || c.rowIndex);
          const canManage =
            !isLocked && (isAdmin || String(c.bidang || '').trim().toLowerCase() === myBidangKey);
          const editBtn = canManage
            ? `<button type="button" class="btn btn-secondary btn-sm btn-edit-kat" data-id="${catId}">Edit</button>`
            : '';
          const delBtn = canManage
            ? `<button type="button" class="btn btn-danger btn-sm btn-del-kat" data-id="${catId}">Hapus</button>`
            : '';
          const toggleBtn =
            isAdmin && !isLocked
              ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-kat" data-id="${catId}" data-next="${c.aktif === 'ya' ? 'tidak' : 'ya'}">${c.aktif === 'ya' ? 'Nonaktifkan' : 'Aktifkan'}</button>`
              : '';
          const actions =
            editBtn || delBtn || toggleBtn
              ? `<div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">${editBtn}${toggleBtn}${delBtn}</div>`
              : '';
          return `
            <div class="list-item row-between">
              <div>
                <strong>${escapeHtml(c.bidang)}</strong> — ${escapeHtml(c.kategori)}
                <div><span class="pill ${c.aktif === 'ya' ? 'pill-ok' : 'pill-warn'}">${c.aktif === 'ya' ? 'Aktif' : 'Nonaktif'}</span></div>
              </div>
              ${actions}
            </div>`;
        })
        .join('')
    : '<span class="muted">Belum ada kategori di event ini.</span>';

  $('listKategori').querySelectorAll('.btn-edit-kat').forEach((b) => {
    b.addEventListener('click', () => openEditCategoryModal(Number(b.dataset.id)));
  });

  $('listKategori').querySelectorAll('.btn-del-kat').forEach((b) => {
    b.addEventListener('click', () => deleteCategoryById(Number(b.dataset.id), 'katMsg'));
  });

  $('listKategori').querySelectorAll('.btn-toggle-kat').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        b.disabled = true;
        const idNum = Number(b.dataset.id);
        await apiCall('toggleCategory', { id: idNum, rowIndex: idNum, aktif: b.dataset.next });
        refreshBootstrap();
      } catch (err) {
        showMsg('katMsg', err.message, 'danger');
        b.disabled = false;
      }
    });
  });
}

$('btnTambahKat').addEventListener('click', async () => {
  try {
    $('btnTambahKat').disabled = true;
    await apiCall('addCategory', {
      bidang: $('katBidang').value.trim(),
      kategori: $('katNama').value.trim()
    });
    $('katNama').value = '';
    showMsg('katMsg', 'Kategori ditambahkan!', 'success');
    refreshBootstrap();
  } catch (err) {
    showMsg('katMsg', err.message, 'danger');
  } finally {
    $('btnTambahKat').disabled = false;
  }
});

async function handleReceiptFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    showMsg('ocrStatus', 'Memperkecil & menyiapkan foto nota...', 'info');
    $('ocrStatus').classList.remove('hidden');

    const { colorDataUrl } = await processReceiptImage(file, { maxSide: 1200, quality: 0.68 });
    state.notaBase64 = colorDataUrl;
    $('previewNota').src = colorDataUrl;
    $('previewNota').classList.remove('hidden');
    $('wrapHapusFoto').classList.remove('hidden');

    if (!navigator.onLine) {
      showMsg('ocrStatus', 'Sedang offline: foto tersimpan, isi detail secara manual.', 'warn');
      return;
    }

    try {
      showMsg('ocrStatus', 'Membaca nota dengan Cloudflare AI Vision...', 'info');
      const cfRes = await apiCall('ocrReceipt', {
        imageBase64: colorDataUrl,
        bidang: $('inpBidang').value
      });
      const d = cfRes.data || {};
      if (d.nominal) setNominalValue('inpNominal', 'inpNominalPreview', d.nominal);
      if (d.tanggal) $('inpTanggal').value = d.tanggal;
      if (d.vendor) $('inpVendor').value = d.vendor;
      if (d.keterangan && !$('inpKeterangan').value.trim()) {
        $('inpKeterangan').value = d.keterangan;
      }
      if (d.kategori) {
        const targetKat = String(d.kategori).trim().toLowerCase();
        const opt = [...$('inpKategori').options].find(
          (o) => o.value.trim().toLowerCase() === targetKat
        );
        if (opt) $('inpKategori').value = opt.value;
      }
      showMsg('ocrStatus', 'Cloudflare AI OCR & Auto-Kategori selesai! Periksa & edit sebelum Simpan.', 'success');
      return;
    } catch (cfErr) {
      showMsg('ocrStatus', 'Beralih ke OCR browser (Tesseract.js)...', 'info');
    }

    const ocrDataUrl = await createOcrGrayscaleDataUrl(colorDataUrl);
    await loadTesseractCdn();
    const { data: { text } } = await window.Tesseract.recognize(ocrDataUrl, 'ind');
    const parsed = parseReceiptText(text);
    if (parsed.nominal) setNominalValue('inpNominal', 'inpNominalPreview', parsed.nominal);
    if (parsed.tanggal) $('inpTanggal').value = parsed.tanggal;
    if (parsed.vendor) $('inpVendor').value = parsed.vendor;
    showMsg('ocrStatus', 'OCR browser selesai! Periksa & edit hasil sebelum menekan Simpan.', 'success');
  } catch (err) {
    showMsg('ocrStatus', err.message || 'OCR gagal membaca otomatis, silakan isi manual.', 'danger');
  }
}

$('inpFotoKamera').addEventListener('change', handleReceiptFileSelected);
$('inpFotoGaleri').addEventListener('change', handleReceiptFileSelected);
$('btnHapusFoto').addEventListener('click', () => {
  state.notaBase64 = '';
  $('inpFotoKamera').value = '';
  $('inpFotoGaleri').value = '';
  $('previewNota').src = '';
  $('previewNota').classList.add('hidden');
  $('wrapHapusFoto').classList.add('hidden');
  $('ocrStatus').classList.add('hidden');
});

$('btnSimpanExp').addEventListener('click', async () => {
  const clientId = 'EXP-' + Date.now() + '-' + Math.floor(Math.random() * 900 + 100);
  const nominalNum = parseNominal($('inpNominal').value);
  const payload = {
    client_id: clientId,
    event_id: state.eventId,
    tanggal: $('inpTanggal').value,
    bidang: $('inpBidang').value,
    kategori: $('inpKategori').value,
    vendor: $('inpVendor').value.trim(),
    keterangan: $('inpKeterangan').value.trim(),
    nominal: nominalNum,
    dibayar_dari: $('inpDibayar').value,
    notaBase64: state.notaBase64,
    ...(state.activeNeedId ? { need_id: state.activeNeedId } : {})
  };

  if (!payload.tanggal || !payload.kategori || !payload.nominal || payload.nominal <= 0) {
    return showMsg('addMsg', 'Tanggal, kategori, dan nominal (> 0) wajib diisi.', 'danger');
  }

  try {
    $('btnSimpanExp').disabled = true;
    showMsg('addMsg', 'Menyimpan pengeluaran...', 'info');
    if (!navigator.onLine) {
      const offlineErr = new Error('OFFLINE');
      offlineErr.isTransient = true;
      throw offlineErr;
    }

    try {
      await apiCall('addExpense', payload);
    } catch (dupErr) {
      if (dupErr.isDuplicate || dupErr.code === 'DUPLICATE_WARNING') {
        const ok = await showConfirmModal(
          'Peringatan Nota Mirip',
          dupErr.message,
          'Tetap Simpan',
          false
        );
        if (!ok) {
          showMsg('addMsg', 'Penyimpanan dibatalkan untuk mencegah nota ganda.', 'warn');
          return;
        }
        payload.allow_duplicate = true;
        await apiCall('addExpense', payload);
      } else {
        throw dupErr;
      }
    }

    showGameToast(`QUEST COMPLETE! +${payload.notaBase64 ? 25 : 10} XP`, 'coin');
    showMsg('addMsg', 'Pengeluaran berhasil disimpan!', 'success');
    resetTambahForm();
    refreshBootstrap();
  } catch (err) {
    if (err.isValidationError) {
      showMsg('addMsg', err.message, 'danger');
    } else if (err.isSessionExpired) {
      await enqueueOffline({
        owner_email: state.email,
        event_id: state.eventId,
        event_name: state.eventName,
        payload
      });
      await updateOfflineBanner();
      resetTambahForm();
    } else {
      await enqueueOffline({
        owner_email: state.email,
        event_id: state.eventId,
        event_name: state.eventName,
        payload
      });
      await updateOfflineBanner();
      showMsg('addMsg', 'Sinyal terputus/server sibuk: disimpan aman ke Antrean Offline HP!', 'warn');
      resetTambahForm();
    }
  } finally {
    $('btnSimpanExp').disabled = false;
  }
});

function resetTambahForm() {
  setNominalValue('inpNominal', 'inpNominalPreview', 0);
  $('inpVendor').value = '';
  $('inpKeterangan').value = '';
  $('inpFotoKamera').value = '';
  $('inpFotoGaleri').value = '';
  $('previewNota').src = '';
  $('previewNota').classList.add('hidden');
  $('wrapHapusFoto').classList.add('hidden');
  $('ocrStatus').classList.add('hidden');
  state.notaBase64 = '';
  clearActiveNeed();
  updateDibayarHelper();
}

/* ==================== RIWAYAT, EDIT, HAPUS, & EKSPOR ==================== */
['searchExp', 'tglDari', 'tglSampai', 'filterBidang', 'filterSumber', 'filterReimb'].forEach((id) => {
  $(id).addEventListener('input', renderRiwayat);
  $(id).addEventListener('change', renderRiwayat);
});

function getFilteredExpenses() {
  const q = $('searchExp').value.toLowerCase().trim();
  const dari = $('tglDari').value;
  const sampai = $('tglSampai').value;
  const fb = $('filterBidang').value || 'semua';
  const fs = $('filterSumber').value || 'semua';
  const fr = $('filterReimb').value;

  return state.expenses.filter((e) => {
    if (dari && e.tanggal < dari) return false;
    if (sampai && e.tanggal > sampai) return false;
    if (
      fb !== 'semua' &&
      String(e.bidang || '').trim().toLowerCase() !== fb.trim().toLowerCase()
    ) {
      return false;
    }
    if (fs !== 'semua' && e.dibayar_dari !== fs) return false;
    if (fr === 'belum' && !(e.dibayar_dari === 'Pribadi' && e.reimburs === 'Belum')) return false;
    if (fr === 'sudah' && !(e.dibayar_dari === 'Pribadi' && e.reimburs === 'Sudah')) return false;
    if (!q) return true;
    return `${e.vendor} ${e.keterangan} ${e.kategori} ${e.bidang} ${e.nominal} ${e.oleh || ''}`
      .toLowerCase()
      .includes(q);
  });
}

function renderRiwayat() {
  const filtered = getFilteredExpenses();
  const isAdmin = state.user && state.user.peran === 'admin';
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');

  $('listRiwayat').innerHTML = filtered.length
    ? filtered
        .map((e) => {
          const badge =
            e.dibayar_dari === 'Pribadi'
              ? `<span class="pill ${e.reimburs === 'Sudah' ? 'pill-ok' : 'pill-warn'}">${e.reimburs === 'Sudah' ? 'CLEAR' : 'PENDING'} • ${escapeHtml(e.reimburs)}${e.tgl_reimburs ? ' (' + escapeHtml(e.tgl_reimburs) + ')' : ''}</span>`
              : `<span class="pill pill-kas">${escapeHtml(e.dibayar_dari)}</span>`;
          const notaLink = e.nota_url
            ? `<a class="link" href="${escapeHtml(e.nota_url)}" target="_blank" rel="noopener">Nota</a>`
            : '';
          const buktiLink = e.bukti_reimburs_url
            ? `<a class="link" href="${escapeHtml(e.bukti_reimburs_url)}" target="_blank" rel="noopener">Bukti TF</a>`
            : '';
          const canModify = !isLocked && (isAdmin || e.reimburs !== 'Sudah');
          const editBtn = canModify
            ? `<button type="button" class="btn btn-secondary btn-sm btn-edit-exp" data-id="${escapeHtml(e.id)}">Edit</button>`
            : '';
          const delBtn = canModify
            ? `<button type="button" class="btn btn-danger btn-sm btn-del-exp" data-id="${escapeHtml(e.id)}">Hapus</button>`
            : '';
          const inputBy = extractShortActorName(e.oleh);
          const pencatat = inputBy
            ? `<span class="owner-meta" title="${escapeHtml(e.oleh)}">Input: ${escapeHtml(inputBy)}</span>`
            : '';

          return `
            <div class="list-item">
              <div class="row-between">
                <div>
                  <strong>${escapeHtml(e.vendor || e.kategori)}</strong>
                  <div class="muted">${escapeHtml(e.tanggal)} • ${escapeHtml(e.bidang)} / ${escapeHtml(e.kategori)}${pencatat}</div>
                </div>
                <strong>${rp(e.nominal)}</strong>
              </div>
              <div style="margin: 4px 0; font-size: 13px;">${escapeHtml(e.keterangan)}</div>
              <div class="row-between" style="align-items: center; margin-top: 6px; flex-wrap: wrap;">
                ${badge}
                <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">${notaLink}${buktiLink}${editBtn}${delBtn}</div>
              </div>
            </div>`;
        })
        .join('')
    : '<span class="muted">Tidak ada transaksi yang cocok.</span>';

  $('listRiwayat').querySelectorAll('.btn-edit-exp').forEach((b) =>
    b.addEventListener('click', () => openEditModal(b.dataset.id))
  );
  $('listRiwayat').querySelectorAll('.btn-del-exp').forEach((b) =>
    b.addEventListener('click', () => confirmDeleteExpense(b.dataset.id))
  );
}

async function confirmDeleteExpense(id) {
  const item = state.expenses.find((e) => e.id === id);
  if (!item) return;
  const ok = await showConfirmModal(
    'Hapus Pengeluaran',
    `Hapus "${item.vendor || item.kategori}" sebesar ${rp(item.nominal)}? Foto nota juga akan dihapus permanen.`,
    'Ya, Hapus',
    true
  );
  if (!ok) return;
  try {
    showMsg('riwayatMsg', 'Menghapus transaksi...', 'info');
    await apiCall('deleteExpense', { id });
    showMsg('riwayatMsg', 'Pengeluaran berhasil dihapus.', 'success');
    refreshBootstrap();
  } catch (err) {
    showMsg('riwayatMsg', err.message, 'danger');
  }
}

function safeFileSlug() {
  return (state.eventName || 'Event').replace(/[^a-zA-Z0-9_-]/g, '_');
}

$('btnExportCsv').addEventListener('click', () => {
  const rows = getFilteredExpenses();
  if (!rows.length) {
    return showMsg('riwayatMsg', 'Tidak ada data transaksi untuk diekspor ke CSV.', 'warn');
  }
  showMsg('riwayatMsg', '', 'info');
  const csvContent = buildCsvContent({
    rows,
    eventName: state.eventName,
    eventId: state.eventId,
    user: state.user,
    dashboard: state.dashboard,
    exportDate: todayStr()
  });
  triggerBlobDownload(
    new Blob([csvContent], { type: 'text/csv;charset=utf-8;' }),
    `Laporan-FinStage-${safeFileSlug()}-${todayStr()}.csv`
  );
});

$('btnExportExcel').addEventListener('click', () => {
  const rows = getFilteredExpenses();
  if (!rows.length) {
    return showMsg('riwayatMsg', 'Tidak ada data transaksi untuk diekspor ke Excel.', 'warn');
  }
  showMsg('riwayatMsg', '', 'info');
  const xlsxBytes = buildXlsxBytes({
    rows,
    eventName: state.eventName,
    eventId: state.eventId,
    user: state.user,
    dashboard: state.dashboard,
    exportDate: todayStr()
  });
  triggerBlobDownload(
    new Blob([xlsxBytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }),
    `Laporan-FinStage-${safeFileSlug()}-${todayStr()}.xlsx`
  );
});

async function waitForPrintImages(containerEl, timeoutMs = 4000) {
  const imgs = [...containerEl.querySelectorAll('img')];
  if (!imgs.length) return;
  await new Promise((resolve) => {
    let remaining = imgs.length;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const tick = () => {
      remaining -= 1;
      if (remaining <= 0) {
        clearTimeout(timer);
        finish();
      }
    };
    imgs.forEach((img) => {
      if (img.complete) {
        tick();
      } else {
        img.addEventListener('load', tick, { once: true });
        img.addEventListener('error', tick, { once: true });
      }
    });
  });
}

$('btnPrintLpj').addEventListener('click', async () => {
  const rows = getFilteredExpenses();
  if (!rows.length) {
    return showMsg('riwayatMsg', 'Tidak ada data transaksi untuk dicetak sebagai LPJ PDF.', 'warn');
  }
  const includePhotos = Boolean($('chkLpjPhotos') && $('chkLpjPhotos').checked);
  $('printArea').innerHTML = buildLpjPrintHtml({
    rows,
    eventName: state.eventName,
    eventId: state.eventId,
    user: state.user,
    dashboard: state.dashboard,
    exportDate: todayStr(),
    includePhotos
  });
  if (includePhotos) {
    showMsg('riwayatMsg', 'Menyiapkan lampiran foto nota untuk LPJ PDF...', 'info');
    await waitForPrintImages($('printArea'), 4000);
  }
  showMsg('riwayatMsg', '', 'info');
  window.print();
});

function renderAuditLogs() {
  const q = ($('searchAudit').value || '').toLowerCase().trim();
  const logs = (state.auditLogs || []).filter((l) => {
    if (!q) return true;
    return `${l.action} ${l.actor_email} ${l.target_id || ''} ${l.detail_json || ''} ${l.created_at}`
      .toLowerCase()
      .includes(q);
  });
  $('listAuditLogs').innerHTML = logs.length
    ? logs
        .map(
          (l) => `
          <div class="list-item">
            <div class="row-between">
              <strong>${escapeHtml(l.action)}</strong>
              <span class="muted">${escapeHtml(String(l.created_at || '').replace('T', ' ').slice(0, 19))}</span>
            </div>
            <div class="muted">Aktor: ${escapeHtml(l.actor_email || '-')}${l.target_id ? ' • Target: ' + escapeHtml(l.target_id) : ''}</div>
            ${l.detail_json ? `<div class="audit-detail">${escapeHtml(l.detail_json)}</div>` : ''}
          </div>`
        )
        .join('')
    : '<span class="muted">Belum ada jejak audit untuk pencarian ini.</span>';
}

async function loadAuditLogs() {
  if (!state.user || state.user.peran !== 'admin' || !state.eventId) return;
  try {
    $('btnLoadAudit').disabled = true;
    showMsg('auditMsg', '', 'info');
    const res = await apiCall('getAuditLogs', { event_id: state.eventId, limit: 80 });
    state.auditLogs = res.logs || [];
    renderAuditLogs();
  } catch (err) {
    showMsg('auditMsg', err.message || 'Gagal memuat jejak audit.', 'danger');
  } finally {
    $('btnLoadAudit').disabled = false;
  }
}

$('btnLoadAudit').addEventListener('click', loadAuditLogs);
$('searchAudit').addEventListener('input', renderAuditLogs);

function openEditModal(id) {
  const item = state.expenses.find((e) => e.id === id);
  if (!item) return;

  showMsg('editMsg', '', 'info');
  $('editId').value = item.id;
  $('editTanggal').value = item.tanggal;
  setNominalValue('editNominal', 'editNominalPreview', item.nominal);
  $('editVendor').value = item.vendor || '';
  $('editKeterangan').value = item.keterangan || '';

  const isAdmin = state.user && state.user.peran === 'admin';
  const bidangList = isAdmin
    ? dedupeCaseInsensitive([...collectKnownBidangs(), item.bidang])
    : [state.user.bidang];

  $('editBidang').innerHTML = bidangList
    .map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`)
    .join('');
  $('editBidang').value = item.bidang;
  $('editBidang').disabled = !isAdmin;

  populateKategoriDropdown('editBidang', 'editKategori');

  const katOpts = [...$('editKategori').options];
  const hasKat = katOpts.some((o) => o.value === item.kategori);
  if (!hasKat && item.kategori) {
    const opt = document.createElement('option');
    opt.value = item.kategori;
    opt.textContent = `${item.kategori} (Nonaktif)`;
    $('editKategori').appendChild(opt);
    showMsg(
      'editMsg',
      'Catatan: Kategori asli transaksi ini sedang nonaktif di event ini, namun tetap dipertahankan.',
      'info'
    );
  }
  $('editKategori').value = item.kategori;

  openModal('modalEdit');
}

$('btnBatalEdit').addEventListener('click', () => closeModal('modalEdit'));
$('btnSimpanEdit').addEventListener('click', async () => {
  const nominalVal = parseNominal($('editNominal').value);
  if (nominalVal <= 0) {
    return showMsg('editMsg', 'Nominal harus lebih dari 0.', 'danger');
  }
  try {
    $('btnSimpanEdit').disabled = true;
    await apiCall('editExpense', {
      id: $('editId').value,
      tanggal: $('editTanggal').value,
      bidang: $('editBidang').value,
      kategori: $('editKategori').value,
      vendor: $('editVendor').value.trim(),
      keterangan: $('editKeterangan').value.trim(),
      nominal: nominalVal
    });
    closeModal('modalEdit');
    refreshBootstrap();
  } catch (err) {
    showMsg('editMsg', err.message, 'danger');
  } finally {
    $('btnSimpanEdit').disabled = false;
  }
});

/* ==================== REIMBURS ==================== */
$('searchReimb').addEventListener('input', () => {
  state.reimbSearch = $('searchReimb').value;
  renderReimburs();
});
$('filterReimbStatus').addEventListener('change', () => {
  state.reimbFilter = $('filterReimbStatus').value;
  renderReimburs();
});

function syncBatchReimbBar(pendingItems) {
  const isAdmin = state.user && state.user.peran === 'admin';
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');
  const selectedSet = new Set(state.selectedReimbIds || []);
  const selectedItems = pendingItems.filter((e) => selectedSet.has(e.id));
  const showBar = Boolean(!isLocked && isAdmin && selectedItems.length > 0);
  $('batchReimbBar').classList.toggle('hidden', !showBar);
  if (showBar) {
    const sum = selectedItems.reduce((s, e) => s + Number(e.nominal || 0), 0);
    $('batchReimbInfo').textContent = `${selectedItems.length} nota dipilih • Total Transfer: ${rp(sum)}`;
  }
}

function renderReimburs() {
  const allPribadi = state.expenses.filter((e) => e.dibayar_dari === 'Pribadi');
  const pendingItems = allPribadi.filter((e) => e.reimburs === 'Belum');
  const totalBelum = pendingItems.reduce((s, e) => s + Number(e.nominal || 0), 0);

  $('reimbTotalBelum').textContent = rp(totalBelum);

  const badgeEl = $('navReimbBadge');
  if (pendingItems.length > 0) {
    badgeEl.textContent = pendingItems.length > 99 ? '99+' : String(pendingItems.length);
    badgeEl.classList.remove('hidden');
  } else {
    badgeEl.classList.add('hidden');
  }

  const isAdmin = state.user && state.user.peran === 'admin';
  const isLocked = Boolean(state.dashboard && state.dashboard.eventStatus === 'selesai');
  $('cardReimbSummaryByKru').classList.toggle('hidden', !isAdmin || pendingItems.length === 0);

  if (isAdmin && pendingItems.length > 0) {
    const byKru = {};
    pendingItems.forEach((e) => {
      const email = extractEmailFromOleh(e.oleh);
      const key = email || String(e.oleh || 'Lainnya');
      if (!byKru[key]) {
        byKru[key] = {
          key,
          email,
          label: e.oleh || key,
          total: 0,
          ids: []
        };
      }
      byKru[key].total += Number(e.nominal || 0);
      byKru[key].ids.push(e.id);
    });

    const groups = Object.values(byKru).sort((a, b) => b.total - a.total);
    $('listReimbByKru').innerHTML = groups
      .map((g) => {
        const bankTxt = formatBankChipText(g.email);
        const bankHtml = bankTxt
          ? `<div class="bank-chip">${escapeHtml(bankTxt)}</div>`
          : `<div class="muted" style="font-size:11px;">Belum isi rekening di tab Akun</div>`;
        const selBtn = !isLocked
          ? `<button type="button" class="btn btn-secondary btn-sm btn-select-kru" data-key="${escapeHtml(g.key)}" style="width:auto; margin-top:0;">Pilih Semua</button>`
          : '';
        return `
          <div class="list-item">
            <div class="row-between" style="align-items: center; gap: 8px;">
              <div style="flex:1;">
                <strong>${escapeHtml(g.label)}</strong>
                <div class="muted">${g.ids.length} nota pending • Total: <strong>${rp(g.total)}</strong></div>
                ${bankHtml}
              </div>
              ${selBtn}
            </div>
          </div>`;
      })
      .join('');

    $('listReimbByKru').querySelectorAll('.btn-select-kru').forEach((btn) => {
      btn.addEventListener('click', () => {
        const group = byKru[btn.dataset.key];
        if (!group) return;
        const merged = new Set([...(state.selectedReimbIds || []), ...group.ids]);
        state.selectedReimbIds = [...merged];
        renderReimburs();
      });
    });
  } else {
    $('listReimbByKru').innerHTML = '';
  }

  syncBatchReimbBar(pendingItems);

  const q = String(state.reimbSearch || '').toLowerCase().trim();
  const statusFilter = state.reimbFilter || 'semua';
  const selectedSet = new Set(state.selectedReimbIds || []);

  const filtered = allPribadi.filter((e) => {
    if (statusFilter === 'belum' && e.reimburs !== 'Belum') return false;
    if (statusFilter === 'sudah' && e.reimburs !== 'Sudah') return false;
    if (!q) return true;
    return `${e.vendor} ${e.keterangan} ${e.kategori} ${e.bidang} ${e.oleh || ''} ${e.nominal}`
      .toLowerCase()
      .includes(q);
  });

  $('listReimburs').innerHTML = filtered.length
    ? filtered
        .map((e) => {
          const email = extractEmailFromOleh(e.oleh);
          const bankTxt = formatBankChipText(email);
          const bankChip = bankTxt ? `<div class="bank-chip">${escapeHtml(bankTxt)}</div>` : '';
          const notaLink = e.nota_url
            ? `<a class="link" href="${escapeHtml(e.nota_url)}" target="_blank" rel="noopener">Lihat Nota</a>`
            : '';
          const buktiLink = e.bukti_reimburs_url
            ? `<a class="link" href="${escapeHtml(e.bukti_reimburs_url)}" target="_blank" rel="noopener">Lihat Bukti TF</a>`
            : '';
          const canProcess = !isLocked && isAdmin && e.reimburs === 'Belum';
          const prosesBtn = canProcess
            ? `<button type="button" class="btn btn-success btn-sm btn-open-reimb" data-id="${escapeHtml(e.id)}">Proses Reimburs</button>`
            : '';
          const headerHtml = canProcess
            ? `<div class="reimb-item-head" style="flex:1;">
                <input type="checkbox" class="chk-reimb" data-id="${escapeHtml(e.id)}" ${selectedSet.has(e.id) ? 'checked' : ''} aria-label="Pilih nota untuk batch reimburs" />
                <div>
                  <strong>${escapeHtml(e.vendor || e.kategori)}</strong>
                  <div class="muted">${escapeHtml(e.tanggal)} • ${escapeHtml(e.bidang)} • ${escapeHtml(e.oleh)}</div>
                  ${bankChip}
                </div>
              </div>`
            : `<div>
                <strong>${escapeHtml(e.vendor || e.kategori)}</strong>
                <div class="muted">${escapeHtml(e.tanggal)} • ${escapeHtml(e.bidang)} • ${escapeHtml(e.oleh)}</div>
                ${bankChip}
              </div>`;
          return `
          <div class="list-item">
            <div class="row-between">
              ${headerHtml}
              <strong>${rp(e.nominal)}</strong>
            </div>
            ${e.keterangan ? `<div style="margin:4px 0; font-size:13px;">${escapeHtml(e.keterangan)}</div>` : ''}
            <div class="row-between" style="align-items: center; margin-top: 6px; flex-wrap: wrap;">
              <span class="pill ${e.reimburs === 'Sudah' ? 'pill-ok' : 'pill-warn'}">${e.reimburs === 'Sudah' ? 'CLEAR • ' + escapeHtml(e.tgl_reimburs) : 'PENDING'}</span>
              <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                ${notaLink}${buktiLink}${prosesBtn}
              </div>
            </div>
          </div>`;
        })
        .join('')
    : '<span class="muted">Tidak ada pengeluaran dana pribadi yang cocok.</span>';

  $('listReimburs').querySelectorAll('.chk-reimb').forEach((chk) =>
    chk.addEventListener('change', () => {
      const id = chk.dataset.id;
      const cur = new Set(state.selectedReimbIds || []);
      if (chk.checked) cur.add(id);
      else cur.delete(id);
      state.selectedReimbIds = [...cur];
      syncBatchReimbBar(pendingItems);
    })
  );

  $('listReimburs').querySelectorAll('.btn-open-reimb').forEach((b) =>
    b.addEventListener('click', () => openReimbModal(b.dataset.id))
  );
}

function extractEmailFromOleh(oleh) {
  const m = String(oleh || '').match(/\(([^)]+)\)/);
  return m ? m[1].trim().toLowerCase() : '';
}

function formatBankChipText(email) {
  const b = email && state.userBanks ? state.userBanks[email] : null;
  if (!b || !b.bank_nama || !b.bank_rekening) return '';
  return `🏦 ${b.bank_nama} • ${b.bank_rekening}${b.bank_atas_nama ? ' a.n. ' + b.bank_atas_nama : ''}`;
}

function openReimbModal(id) {
  state.batchReimbIds = [];
  $('reimbId').value = id;
  $('reimbTgl').value = todayStr();
  $('reimbBukti').value = '';
  $('reimbPreview').src = '';
  $('reimbPreview').classList.add('hidden');
  state.buktiReimbBase64 = '';
  $('reimbModalTitle').textContent = 'Proses Reimburs (Kas Induk)';
  const item = state.expenses.find((e) => e.id === id);
  if (item) {
    const email = extractEmailFromOleh(item.oleh);
    const bankTxt = formatBankChipText(email);
    $('reimbModalSummary').textContent = `${item.vendor || item.kategori} • ${rp(item.nominal)} • ${item.oleh || '-'}${bankTxt ? ' | ' + bankTxt : ''}`;
    $('reimbModalSummary').classList.remove('hidden');
  } else {
    $('reimbModalSummary').classList.add('hidden');
  }
  showMsg('reimbModalMsg', '', 'info');
  openModal('modalReimb');
}

function openBatchReimbModal() {
  const selectedSet = new Set(state.selectedReimbIds || []);
  const items = state.expenses.filter(
    (e) => selectedSet.has(e.id) && e.dibayar_dari === 'Pribadi' && e.reimburs === 'Belum'
  );
  if (!items.length) {
    return showMsg('reimbMsg', 'Pilih minimal 1 nota pending terlebih dahulu.', 'warn');
  }
  state.batchReimbIds = items.map((i) => i.id);
  const totalNominal = items.reduce((s, i) => s + Number(i.nominal || 0), 0);
  const emails = [...new Set(items.map((i) => extractEmailFromOleh(i.oleh)).filter(Boolean))];
  const bankInfo = emails.length === 1 ? formatBankChipText(emails[0]) : `${emails.length} penerima berbeda`;

  $('reimbId').value = '';
  $('reimbTgl').value = todayStr();
  $('reimbBukti').value = '';
  $('reimbPreview').src = '';
  $('reimbPreview').classList.add('hidden');
  state.buktiReimbBase64 = '';
  $('reimbModalTitle').textContent = `Proses Batch Reimburs (${items.length} Nota)`;
  $('reimbModalSummary').textContent = `Total Transfer: ${rp(totalNominal)}${bankInfo ? ' • ' + bankInfo : ''}`;
  $('reimbModalSummary').classList.remove('hidden');
  showMsg('reimbModalMsg', '', 'info');
  openModal('modalReimb');
}

$('btnBatalReimb').addEventListener('click', () => closeModal('modalReimb'));

$('reimbBukti').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  try {
    showMsg('reimbModalMsg', 'Menyiapkan foto bukti transfer...', 'info');
    const { colorDataUrl } = await processReceiptImage(f, { maxSide: 1200, quality: 0.7 });
    state.buktiReimbBase64 = colorDataUrl;
    $('reimbPreview').src = colorDataUrl;
    $('reimbPreview').classList.remove('hidden');
    showMsg('reimbModalMsg', '', 'info');
  } catch (err) {
    $('reimbBukti').value = '';
    state.buktiReimbBase64 = '';
    $('reimbPreview').classList.add('hidden');
    showMsg('reimbModalMsg', err.message || 'Gagal membaca gambar bukti transfer.', 'danger');
  }
});

$('btnKonfirmReimb').addEventListener('click', async () => {
  try {
    $('btnKonfirmReimb').disabled = true;
    const tglReimb = $('reimbTgl').value;
    if (state.batchReimbIds && state.batchReimbIds.length > 0) {
      await apiCall('markReimbursedBatch', {
        ids: state.batchReimbIds,
        tgl_reimburs: tglReimb,
        buktiBase64: state.buktiReimbBase64
      });
      state.selectedReimbIds = [];
      state.batchReimbIds = [];
      closeModal('modalReimb');
      showGameToast('BATCH REIMBURS LUNAS! QUEST CLEAR!', 'clear');
    } else {
      await apiCall('markReimbursed', {
        id: $('reimbId').value,
        tgl_reimburs: tglReimb,
        buktiBase64: state.buktiReimbBase64
      });
      const doneId = $('reimbId').value;
      state.selectedReimbIds = (state.selectedReimbIds || []).filter((x) => x !== doneId);
      closeModal('modalReimb');
      showGameToast('REIMBURS LUNAS! QUEST CLEAR!', 'clear');
    }
    refreshBootstrap();
  } catch (err) {
    showMsg('reimbModalMsg', err.message, 'danger');
  } finally {
    $('btnKonfirmReimb').disabled = false;
  }
});

$('btnProcessBatchReimb').addEventListener('click', () => {
  openBatchReimbModal();
});

$('btnClearBatchReimb').addEventListener('click', () => {
  state.selectedReimbIds = [];
  renderReimburs();
});

$('btnSimpanBank').addEventListener('click', async () => {
  const bank_nama = $('inpBankNama').value.trim();
  const bank_rekening = $('inpBankRekening').value.trim();
  const bank_atas_nama = $('inpBankAtasNama').value.trim();
  if (!bank_nama || !bank_rekening) {
    return showMsg('bankMsg', 'Nama bank/e-wallet dan nomor rekening wajib diisi.', 'danger');
  }
  try {
    $('btnSimpanBank').disabled = true;
    const res = await apiCall('saveBankInfo', {
      bank_nama,
      bank_rekening,
      bank_atas_nama
    });
    if (state.user) {
      state.user.bank_nama = res.bank_nama;
      state.user.bank_rekening = res.bank_rekening;
      state.user.bank_atas_nama = res.bank_atas_nama;
      if (!state.userBanks) state.userBanks = {};
      state.userBanks[state.user.email] = {
        nama: state.user.nama,
        bank_nama: res.bank_nama,
        bank_rekening: res.bank_rekening,
        bank_atas_nama: res.bank_atas_nama
      };
    }
    updateAccountSummaries();
    showGameToast('REKENING DISIMPAN!', 'coin');
    showMsg('bankMsg', 'Data rekening penerima reimburs berhasil disimpan.', 'success');
    renderReimburs();
  } catch (err) {
    showMsg('bankMsg', err.message, 'danger');
  } finally {
    $('btnSimpanBank').disabled = false;
  }
});

/* ==================== AKUN, ACCORDION & KELOLA PENGGUNA ==================== */
const DEFAULT_QUICK_BIDANGS = ['Produksi', 'Acara', 'Artis', 'Konsumsi', 'Logistik', 'Dokumentasi'];

function openAccSection(bodyId) {
  const listEl = $('accSettingsList');
  if (!listEl) return;
  listEl.querySelectorAll('.acc-header').forEach((hdr) => {
    const targetId = hdr.dataset.accTarget;
    const bodyEl = $(targetId);
    const itemEl = hdr.closest('.acc-item');
    const isTarget = targetId === bodyId;
    if (bodyEl) bodyEl.classList.toggle('hidden', !isTarget);
    if (itemEl) itemEl.classList.toggle('open', isTarget);
    hdr.setAttribute('aria-expanded', isTarget ? 'true' : 'false');
  });
}

function collapseAllAccSections() {
  const listEl = $('accSettingsList');
  if (!listEl) return;
  listEl.querySelectorAll('.acc-header').forEach((hdr) => {
    const targetId = hdr.dataset.accTarget;
    const bodyEl = $(targetId);
    const itemEl = hdr.closest('.acc-item');
    if (bodyEl) bodyEl.classList.add('hidden');
    if (itemEl) itemEl.classList.remove('open');
    hdr.setAttribute('aria-expanded', 'false');
  });
}

$('accSettingsList').querySelectorAll('.acc-header').forEach((hdr) => {
  hdr.addEventListener('click', () => {
    const targetId = hdr.dataset.accTarget;
    const bodyEl = $(targetId);
    const isCurrentlyOpen = bodyEl && !bodyEl.classList.contains('hidden');
    if (isCurrentlyOpen) {
      collapseAllAccSections();
    } else {
      openAccSection(targetId);
    }
  });
});

function applyUserAvatarUI() {
  const info = resolveUserAvatar(state.user, state.email);
  const heroImg = $('heroAvatarImg');
  const accImg = $('accAvatarImg');
  if (heroImg) {
    heroImg.src = info.src;
    heroImg.alt = info.label;
  }
  if (accImg) {
    accImg.src = info.src;
    accImg.alt = info.label;
  }

  $('superAdminAvatarNote').classList.toggle('hidden', !info.locked);
  $('avatarChoiceGrid').classList.toggle('hidden', info.locked);

  if (!info.locked) {
    const isCowok = info.key === 'cowok';
    $('btnPickAvatarCewek').classList.toggle('active', !isCowok);
    $('btnPickAvatarCewek').setAttribute('aria-pressed', !isCowok ? 'true' : 'false');
    $('btnPickAvatarCowok').classList.toggle('active', isCowok);
    $('btnPickAvatarCowok').setAttribute('aria-pressed', isCowok ? 'true' : 'false');
  }
  return info;
}

function updateAccountSummaries() {
  const avatarInfo = applyUserAvatarUI();
  const currTheme = document.documentElement.getAttribute('data-theme');
  const themeShort = currTheme === 'light' ? 'Latar Siang' : 'Latar Malam';
  const avatarShort = avatarInfo.locked
    ? 'Avatar Super Admin'
    : avatarInfo.key === 'cowok'
      ? 'Avatar Cowok'
      : 'Avatar Cewek';
  $('accSubTheme').textContent = `${avatarShort} • ${themeShort}`;

  if (state.user && state.user.bank_nama && state.user.bank_rekening) {
    $('accSubBank').textContent = `${state.user.bank_nama} • ${state.user.bank_rekening}`;
  } else {
    $('accSubBank').textContent = 'Belum diatur';
  }

  if (state.user) {
    const isSuper = Boolean(
      state.user.is_super_admin ||
        String(state.user.email || '').trim().toLowerCase() === SUPER_ADMIN_EMAIL
    );
    $('accRoleBadge').textContent = isSuper
      ? 'SUPER ADMIN'
      : state.user.peran === 'admin'
        ? 'ADMIN'
        : `PIC ${state.user.bidang || ''}`;
  }
}

['btnPickAvatarCewek', 'btnPickAvatarCowok'].forEach((btnId) => {
  $(btnId).addEventListener('click', () => {
    const info = resolveUserAvatar(state.user, state.email);
    if (info.locked) return;
    const choice = $(btnId).dataset.avatar === 'cowok' ? 'cowok' : 'cewek';
    const targetEmail = (state.user && state.user.email) || state.email || '';
    writeAvatarChoice(targetEmail, choice);
    updateAccountSummaries();
    showGameSfxAndToastAvatar(choice);
  });
});

function showGameSfxAndToastAvatar(choice) {
  showGameToast(
    choice === 'cowok' ? 'AVATAR COWOK DIPILIH!' : 'AVATAR CEWEK DIPILIH!',
    'coin'
  );
}

$('btnToggleTheme').addEventListener('click', () => {
  const curr = document.documentElement.getAttribute('data-theme');
  const next = curr === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  writeStore('finstage_theme', next);
  updateAccountSummaries();
});

$('btnGantiPin').addEventListener('click', async () => {
  const pinBaru = sanitizePinDigits($('inpPinBaru').value, 8);
  const pinConfirm = sanitizePinDigits($('inpPinBaruConfirm').value, 8);
  if (!/^\d{4,8}$/.test(pinBaru)) {
    return showMsg('pinMsg', 'PIN baru harus berupa 4–8 digit angka.', 'danger');
  }
  if (pinBaru !== pinConfirm) {
    return showMsg('pinMsg', 'Konfirmasi PIN baru tidak cocok.', 'danger');
  }
  try {
    $('btnGantiPin').disabled = true;
    await apiCall('changePin', { pinBaru });
    $('inpPinBaru').value = '';
    $('inpPinBaruConfirm').value = '';
    showMsg('pinMsg', 'PIN berhasil diubah & di-hash.', 'success');
  } catch (err) {
    showMsg('pinMsg', err.message, 'danger');
  } finally {
    $('btnGantiPin').disabled = false;
  }
});

function renderUsrBidangQuickChips() {
  const wrap = $('usrBidangChips');
  if (!wrap) return;
  const options = dedupeCaseInsensitive([...DEFAULT_QUICK_BIDANGS, ...collectKnownBidangs()]);
  const current = ($('usrBidang').value || '').trim().toLowerCase();
  wrap.innerHTML = options
    .map((b) => {
      const isSelected = current && b.toLowerCase() === current;
      return `<button type="button" class="need-chip${isSelected ? ' active' : ''}" data-bidang="${escapeHtml(b)}">${escapeHtml(b)}</button>`;
    })
    .join('');

  wrap.querySelectorAll('.need-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      if ($('usrPeran').value === 'admin') return;
      $('usrBidang').value = chip.dataset.bidang || '';
      renderUsrBidangQuickChips();
      if (!$('usrNama').value.trim()) $('usrNama').focus();
      else if (!$('usrEmail').value.trim()) $('usrEmail').focus();
    });
  });
}

function syncUsrBidangField() {
  const isUsrAdmin = $('usrPeran').value === 'admin';
  if (isUsrAdmin) {
    $('usrBidang').value = 'Semua';
    $('usrBidang').disabled = true;
  } else {
    if ($('usrBidang').value === 'Semua') $('usrBidang').value = '';
    $('usrBidang').disabled = false;
  }
  $('wrapUsrBidangChips').classList.toggle('hidden', isUsrAdmin);
  $('btnSimpanUser').textContent = editingUserEmail
    ? 'Simpan Perubahan Akun'
    : isUsrAdmin
      ? 'Buat Akun Admin'
      : 'Buat Akun PIC';
}
$('usrPeran').addEventListener('change', syncUsrBidangField);
$('usrBidang').addEventListener('input', renderUsrBidangQuickChips);

function resetUserForm() {
  editingUserEmail = '';
  $('usrEmail').value = '';
  $('usrEmail').readOnly = false;
  $('usrEmail').classList.remove('input-readonly');
  $('usrNama').value = '';
  $('usrPin').value = '';
  $('usrPin').placeholder = 'Maks. 8 angka';
  $('lblUsrPin').textContent = 'PIN (4–8 digit)';
  $('usrPeran').disabled = false;
  $('usrPeran').value = 'pic';
  $('usrBidang').value = '';
  $('usrFormModeBadge').textContent = 'Buat Akun Baru';
  $('btnBatalEditUser').classList.add('hidden');
  syncUsrBidangField();
  renderUsrBidangQuickChips();
}

$('btnBatalEditUser').addEventListener('click', () => {
  resetUserForm();
  showMsg('userMsg', 'Mode edit dibatalkan.', 'info');
});

function renderUsersListUI() {
  const q = String($('searchUsers').value || '').trim().toLowerCase();
  const filtered = cachedUsers.filter((u) => {
    if (!q) return true;
    return `${u.nama || ''} ${u.email || ''} ${u.bidang || ''} ${u.peran || ''}`
      .toLowerCase()
      .includes(q);
  });

  const actorEmail = String((state.user && state.user.email) || state.email || '').trim().toLowerCase();
  const actorIsSuper = Boolean(
    (state.user && state.user.is_super_admin) || actorEmail === SUPER_ADMIN_EMAIL
  );

  $('listUsers').innerHTML = filtered.length
    ? filtered
        .map((u) => {
          const email = String(u.email || '').trim().toLowerCase();
          const isSuper = Boolean(u.is_super_admin || email === SUPER_ADMIN_EMAIL);
          const isSelf = email === actorEmail;
          const isActive = u.aktif !== false;
          const rolePill = isSuper
            ? '<span class="pill pill-kas">SUPER ADMIN</span>'
            : u.peran === 'admin'
              ? '<span class="pill pill-kas">ADMIN</span>'
              : `<span class="pill pill-kas">PIC • ${escapeHtml(u.bidang || '-')}</span>`;
          const statusPill = isActive
            ? '<span class="pill pill-ok">AKTIF</span>'
            : '<span class="pill pill-err">NONAKTIF</span>';

          const canEdit = !isSuper || actorIsSuper;
          const canToggleOrDelete = !isSuper && !isSelf && (u.peran !== 'admin' || actorIsSuper);

          const editBtn = canEdit
            ? `<button type="button" class="btn btn-secondary btn-sm btn-edit-usr" data-email="${escapeHtml(email)}">Edit</button>`
            : '';
          const toggleBtn = canToggleOrDelete
            ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-usr" data-email="${escapeHtml(email)}">${isActive ? 'Nonaktifkan' : 'Aktifkan'}</button>`
            : '';
          const delBtn = canToggleOrDelete
            ? `<button type="button" class="btn btn-danger btn-sm btn-del-usr" data-email="${escapeHtml(email)}">Hapus</button>`
            : '';

          return `
            <div class="list-item${isActive ? '' : ' user-item-inactive'}">
              <div class="row-between" style="align-items:flex-start; gap:8px;">
                <div>
                  <strong>${escapeHtml(u.nama)}</strong>${isSelf ? ' <span class="muted">(Anda)</span>' : ''}
                  <div class="muted">${escapeHtml(email)}</div>
                </div>
                <div style="display:flex; gap:4px; align-items:center; flex-wrap:wrap; justify-content:flex-end;">
                  ${rolePill}${statusPill}
                </div>
              </div>
              ${editBtn || toggleBtn || delBtn ? `<div class="user-actions">${editBtn}${toggleBtn}${delBtn}</div>` : ''}
            </div>`;
        })
        .join('')
    : '<span class="muted">Tidak ada akun pengguna yang cocok.</span>';

  $('listUsers').querySelectorAll('.btn-edit-usr').forEach((b) => {
    b.addEventListener('click', () => {
      const targetEmail = String(b.dataset.email || '').toLowerCase();
      const u = cachedUsers.find((x) => String(x.email || '').toLowerCase() === targetEmail);
      if (!u) return;
      const isSuper = Boolean(u.is_super_admin || targetEmail === SUPER_ADMIN_EMAIL);
      const isSelf = targetEmail === actorEmail;

      editingUserEmail = targetEmail;
      openAccSection('accBodyUsers');
      $('usrEmail').value = u.email || '';
      $('usrEmail').readOnly = true;
      $('usrEmail').classList.add('input-readonly');
      $('usrNama').value = u.nama || '';
      $('usrPin').value = '';
      $('usrPin').placeholder = 'Kosongkan jika tetap';
      $('lblUsrPin').textContent = 'Reset PIN (opsional)';
      $('usrPeran').value = u.peran === 'admin' ? 'admin' : 'pic';
      $('usrPeran').disabled = isSuper || isSelf;
      $('usrBidang').value = u.bidang || '';
      $('usrFormModeBadge').textContent = `Edit: ${u.email}`;
      $('btnBatalEditUser').classList.remove('hidden');
      syncUsrBidangField();
      renderUsrBidangQuickChips();
      showMsg('userMsg', `Mode edit untuk ${u.email}. Kosongkan PIN jika tidak ingin mengubahnya.`, 'info');
      $('usrFormBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  $('listUsers').querySelectorAll('.btn-toggle-usr').forEach((b) => {
    b.addEventListener('click', async () => {
      const targetEmail = String(b.dataset.email || '').toLowerCase();
      const u = cachedUsers.find((x) => String(x.email || '').toLowerCase() === targetEmail);
      if (!u) return;
      const isCurrentlyActive = u.aktif !== false;
      const ok = await showConfirmModal(
        isCurrentlyActive ? 'Nonaktifkan Akun' : 'Aktifkan Akun',
        isCurrentlyActive
          ? `Nonaktifkan akun "${u.nama}" (${u.email})?\nSesi aktif pengguna ini akan langsung dicabut dan ia tidak dapat login sampai diaktifkan kembali.`
          : `Aktifkan kembali akun "${u.nama}" (${u.email}) agar dapat login ke FinStage?`,
        isCurrentlyActive ? 'Ya, Nonaktifkan' : 'Ya, Aktifkan',
        isCurrentlyActive
      );
      if (!ok) return;
      try {
        b.disabled = true;
        await apiCall('toggleUserStatus', {
          target_email: u.email,
          aktif: isCurrentlyActive ? 'tidak' : 'ya'
        });
        showGameToast(isCurrentlyActive ? 'AKUN DINONAKTIFKAN!' : 'AKUN DIAKTIFKAN!', 'coin');
        showMsg(
          'userMsg',
          `Akun ${u.email} berhasil ${isCurrentlyActive ? 'dinonaktifkan' : 'diaktifkan kembali'}.`,
          'success'
        );
        await loadUsersList();
      } catch (err) {
        showMsg('userMsg', err.message, 'danger');
        b.disabled = false;
      }
    });
  });

  $('listUsers').querySelectorAll('.btn-del-usr').forEach((b) => {
    b.addEventListener('click', async () => {
      const targetEmail = String(b.dataset.email || '').toLowerCase();
      const u = cachedUsers.find((x) => String(x.email || '').toLowerCase() === targetEmail);
      if (!u) return;
      const ok = await showConfirmModal(
        'Hapus Akun Permanen',
        `Hapus permanen akun "${u.nama}" (${u.email})?\n• Sesi login akun ini akan langsung dicabut.\n• Riwayat pengeluaran yang pernah dicatat tetap aman di LPJ.`,
        'Ya, Hapus Akun',
        true
      );
      if (!ok) return;
      try {
        b.disabled = true;
        await apiCall('deleteUser', { target_email: u.email });
        if (editingUserEmail === targetEmail) resetUserForm();
        showGameToast('AKUN DIHAPUS!', 'coin');
        showMsg('userMsg', `Akun ${u.email} berhasil dihapus permanen.`, 'success');
        await loadUsersList();
      } catch (err) {
        showMsg('userMsg', err.message, 'danger');
        b.disabled = false;
      }
    });
  });
}

$('searchUsers').addEventListener('input', renderUsersListUI);

async function loadUsersList() {
  try {
    const { users } = await apiCall('getUsers');
    cachedUsers = users || [];
    const activeCount = cachedUsers.filter((u) => u.aktif !== false).length;
    $('accSubUsers').textContent = `${activeCount} aktif • ${cachedUsers.length} akun terdaftar`;
    populateBidangDropdown();
    renderUsrBidangQuickChips();
    renderUsersListUI();
  } catch (e) {
    console.warn('loadUsersList error:', e);
    $('listUsers').innerHTML = '<span class="muted">Gagal memuat daftar pengguna.</span>';
  }
}

$('btnSimpanUser').addEventListener('click', async () => {
  const email = $('usrEmail').value.trim().toLowerCase();
  const nama = $('usrNama').value.trim();
  const pin = sanitizePinDigits($('usrPin').value, 8);
  const peran = $('usrPeran').value === 'admin' ? 'admin' : 'pic';
  const bidang = peran === 'admin' ? 'Semua' : $('usrBidang').value.trim();

  if (!email || !nama || (peran === 'pic' && !bidang)) {
    return showMsg('userMsg', 'Email, nama, dan bidang PIC wajib diisi.', 'danger');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return showMsg('userMsg', 'Format email pengguna tidak valid.', 'danger');
  }

  const isEditing = Boolean(editingUserEmail);
  if (!isEditing) {
    const duplicate = cachedUsers.some(
      (u) => String(u.email || '').trim().toLowerCase() === email
    );
    if (duplicate) {
      return showMsg(
        'userMsg',
        'Email sudah terdaftar. Gunakan tombol "Edit" pada daftar akun di bawah jika ingin mengubah akun tersebut.',
        'danger'
      );
    }
    if (!/^\d{4,8}$/.test(pin)) {
      return showMsg('userMsg', 'PIN akun baru wajib 4–8 digit angka.', 'danger');
    }

    const ok = await showConfirmModal(
      peran === 'pic' ? 'Konfirmasi Buat Akun PIC' : 'Konfirmasi Buat Akun Admin',
      peran === 'pic'
        ? `Buat akun PIC baru dengan rincian berikut?\n• Nama: ${nama}\n• Email: ${email}\n• Bidang: ${bidang}\n• PIN Awal: ${pin} (${pin.length} digit)\n\nPastikan email, bidang, dan PIN sudah benar sebelum disimpan.`
        : `Buat akun Admin Kas Induk baru?\n• Nama: ${nama}\n• Email: ${email}\n• Akses: Semua Bidang\n• PIN Awal: ${pin} (${pin.length} digit)`,
      peran === 'pic' ? 'Ya, Buat Akun PIC' : 'Ya, Buat Akun Admin',
      false
    );
    if (!ok) return;
  } else {
    if (pin && !/^\d{4,8}$/.test(pin)) {
      return showMsg('userMsg', 'PIN baru harus 4–8 digit angka.', 'danger');
    }
    const ok = await showConfirmModal(
      'Konfirmasi Simpan Perubahan',
      `Simpan perubahan untuk ${email}?\n• Nama: ${nama}\n• Peran: ${peran === 'admin' ? 'Admin Kas Induk' : 'PIC Bidang'}\n• Bidang: ${bidang}\n• PIN: ${pin ? 'Diubah ke PIN baru (' + pin.length + ' digit)' : 'Tetap (tidak berubah)'}`,
      'Ya, Simpan',
      false
    );
    if (!ok) return;
  }

  try {
    $('btnSimpanUser').disabled = true;
    showMsg('userMsg', '', 'info');
    await apiCall('saveUser', {
      target_email: email,
      nama,
      pin,
      peran,
      bidang
    });
    resetUserForm();
    showGameToast(isEditing ? 'AKUN DIPERBARUI!' : 'AKUN DIBUAT!', 'coin');
    showMsg(
      'userMsg',
      isEditing
        ? `Perubahan akun ${email} berhasil disimpan!`
        : `Akun ${peran === 'pic' ? 'PIC' : 'Admin'} (${email}) berhasil dibuat!`,
      'success'
    );
    await loadUsersList();
  } catch (err) {
    showMsg('userMsg', err.message, 'danger');
  } finally {
    $('btnSimpanUser').disabled = false;
  }
});

initApp();
