export function resolveDefaultApiUrl() {
  if (typeof window !== 'undefined' && window.location) {
    const host = String(window.location.hostname || '').toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.workers.dev') ||
      host.endsWith('.run.app') ||
      host === 'finstage.baamentertainment.com' ||
      host.endsWith('.baamentertainment.com')
    ) {
      return `${window.location.origin}/api`;
    }
  }
  return 'https://finstage-api.baam-entertainment-official.workers.dev/api';
}

export const APP_CONFIG = {
  appName: 'FinStage',
  version: 'v10.1.2',
  poweredBy: 'Powered by Baam Entertainment',
  defaultApiUrl: resolveDefaultApiUrl()
};

export const SUPER_ADMIN_EMAIL = 'admin@finstage.id';

export function readStore(newKey, oldKey = '', fallback = '') {
  if (typeof localStorage === 'undefined') return fallback;
  try {
    const v = localStorage.getItem(newKey);
    if (v !== null) return v;
    const old = oldKey ? localStorage.getItem(oldKey) : null;
    if (old !== null) {
      localStorage.setItem(newKey, old);
      return old;
    }
  } catch (e) {
    // Ignore storage access errors in restricted contexts
  }
  return fallback;
}

export function writeStore(key, val) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, val);
  } catch (e) {}
}

export function removeStore(key) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch (e) {}
}

export function rp(n) {
  const num = Number(n || 0);
  const safe = Number.isFinite(num) ? num : 0;
  const formatted = Math.abs(safe).toLocaleString('id-ID');
  return (safe < 0 ? '-Rp ' : 'Rp ') + formatted;
}

export function todayStr() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
}

export function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m]));
}

export function parseNominal(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.round(raw));
  }
  const digits = String(raw == null ? '' : raw).replace(/[^\d]/g, '');
  if (!digits) return 0;
  const parsed = Number(digits);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function formatThousands(raw) {
  const digits = String(raw == null ? '' : raw).replace(/[^\d]/g, '');
  if (!digits) return '';
  const cleaned = digits.replace(/^0+(?=\d)/, '');
  return Number(cleaned).toLocaleString('id-ID');
}

export function sanitizePinDigits(raw, maxLen = 8) {
  return String(raw == null ? '' : raw).replace(/\D/g, '').slice(0, maxLen);
}

export const AVATAR_ASSETS = {
  cewek: './assets/avatar-cewek.webp',
  cowok: './assets/avatar-cowok.webp',
  adminsuper: './assets/avatar-adminsuper.webp'
};

export function isSuperAdminUser(user) {
  if (!user) return false;
  const email = String(user.email || '').trim().toLowerCase();
  return Boolean(user.is_super_admin || email === SUPER_ADMIN_EMAIL);
}

export function readAvatarChoice(email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const key = cleanEmail ? `finstage_avatar_${cleanEmail}` : 'finstage_avatar_default';
  const stored = readStore(key, '', 'cewek');
  return stored === 'cowok' ? 'cowok' : 'cewek';
}

export function writeAvatarChoice(email, choice) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const safeChoice = choice === 'cowok' ? 'cowok' : 'cewek';
  const key = cleanEmail ? `finstage_avatar_${cleanEmail}` : 'finstage_avatar_default';
  writeStore(key, safeChoice);
  return safeChoice;
}

export function resolveUserAvatar(user, fallbackEmail = '') {
  if (isSuperAdminUser(user)) {
    return {
      key: 'adminsuper',
      src: AVATAR_ASSETS.adminsuper,
      label: 'Super Admin Eksklusif',
      locked: true
    };
  }
  const email = (user && user.email) || fallbackEmail || '';
  const choice = readAvatarChoice(email);
  return {
    key: choice,
    src: choice === 'cowok' ? AVATAR_ASSETS.cowok : AVATAR_ASSETS.cewek,
    label: choice === 'cowok' ? 'Avatar Cowok' : 'Avatar Cewek (Default)',
    locked: false
  };
}

export function computeDashboardMetrics(d) {
  if (!d) {
    return {
      isAdmin: false,
      noBudgetYet: true,
      persen: 0,
      persenTersisa: 0,
      peringatanKritis: false,
      sisaFisik: 0,
      sisaBersih: 0,
      belumReimburs: 0,
      totalModal: 0,
      totalSetorBalik: 0,
      totalBelanjaRiil: 0,
      totalBebanKomitmen: 0,
      sisaKasInduk: 0,
      totalRab: 0,
      danaDiterima: 0,
      disetorBalik: 0,
      terpakaiPic: 0,
      sisaPic: 0
    };
  }

  if (d.isAdmin) {
    const totalModal = Number(d.totalModal || 0);
    const totalSetorBalik = Number(d.totalSetorBalik || 0);
    const totalBelanjaRiil = Number(d.totalBelanjaRiil || 0);
    const belumReimburs = Number(d.belumReimburs || 0);
    const sisaFisik = Number(d.sisaEvent || 0);
    const sisaKasInduk = Number(d.sisaKasInduk || 0);
    const totalRab = Number(d.totalRab || 0);
    const sisaBersih = sisaFisik - belumReimburs;
    const totalBebanKomitmen = totalBelanjaRiil + belumReimburs;
    const noBudgetYet = totalModal <= 0 && totalBebanKomitmen <= 0 && totalSetorBalik <= 0;

    let persen = 0;
    if (sisaBersih < 0 || (totalModal <= 0 && totalBebanKomitmen > 0)) {
      persen = 100;
    } else if (totalModal > 0) {
      persen = Math.min(100, Math.max(0, Math.round((totalBebanKomitmen / totalModal) * 100)));
    }

    const peringatanKritis =
      sisaBersih < 0 ||
      sisaFisik < 0 ||
      (totalModal > 0 && sisaBersih < 0.2 * totalModal);

    return {
      isAdmin: true,
      noBudgetYet,
      totalModal,
      totalSetorBalik,
      totalBelanjaRiil,
      belumReimburs,
      sisaFisik,
      sisaBersih,
      totalBebanKomitmen,
      sisaKasInduk,
      totalRab,
      persen,
      persenTersisa: noBudgetYet ? 0 : Math.max(0, 100 - persen),
      peringatanKritis
    };
  }

  const danaDiterima = Number(d.danaDiterima || 0);
  const disetorBalik = Number(d.disetorBalik || 0);
  const terpakaiPic = Number(d.terpakaiPic || 0);
  const sisaPic =
    typeof d.sisaPic === 'number'
      ? d.sisaPic
      : danaDiterima - terpakaiPic - disetorBalik;
  const belumReimburs = Number(d.belumReimburs || 0);
  const settledOrSpent = terpakaiPic + disetorBalik;
  const noBudgetYet = danaDiterima <= 0 && terpakaiPic <= 0 && disetorBalik <= 0 && belumReimburs <= 0;

  let persen = 0;
  if (sisaPic < 0 || (danaDiterima <= 0 && terpakaiPic > 0)) {
    persen = 100;
  } else if (danaDiterima > 0) {
    persen = Math.min(100, Math.max(0, Math.round((settledOrSpent / danaDiterima) * 100)));
  }

  const peringatanKritis =
    sisaPic < 0 || (danaDiterima > 0 && sisaPic < 0.2 * danaDiterima && disetorBalik === 0);

  return {
    isAdmin: false,
    noBudgetYet,
    danaDiterima,
    disetorBalik,
    terpakaiPic,
    sisaPic,
    belumReimburs,
    persen,
    persenTersisa: noBudgetYet ? 0 : Math.max(0, 100 - persen),
    peringatanKritis
  };
}
