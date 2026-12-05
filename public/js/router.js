export const VALID_TABS = ['beranda', 'tambah', 'riwayat', 'reimburs', 'akun'];

export const TAB_TO_SECTION = {
  beranda: 'tabBeranda',
  tambah: 'tabTambah',
  riwayat: 'tabRiwayat',
  reimburs: 'tabReimburs',
  akun: 'tabAkun'
};

export function parseHash(hashStr) {
  const raw = String(hashStr || '').replace(/^#/, '').trim();
  if (!raw || raw === '/') return { view: 'root' };

  const [pathPart] = raw.split('?');
  const segments = pathPart.replace(/^\/+/, '').split('/').filter(Boolean);
  if (!segments.length) return { view: 'root' };

  const head = segments[0].toLowerCase();
  if (head === 'login') return { view: 'login' };
  if (head === 'events') return { view: 'events' };

  if (head === 'e' && segments[1]) {
    let eventId = segments[1];
    try {
      eventId = decodeURIComponent(segments[1]);
    } catch (e) {
      eventId = segments[1];
    }
    const rawTab = (segments[2] || 'beranda').toLowerCase();
    const tab = VALID_TABS.includes(rawTab) ? rawTab : 'beranda';
    return { view: 'event', eventId, tab };
  }

  return { view: 'root' };
}

export function buildHash(route) {
  if (!route || route.view === 'login') return '#/login';
  if (route.view === 'events') return '#/events';
  if (route.view === 'event' && route.eventId) {
    const tab = VALID_TABS.includes(route.tab) ? route.tab : 'beranda';
    return `#/e/${encodeURIComponent(route.eventId)}/${tab}`;
  }
  return '#/login';
}

export function navigateHash(route, { replace = false } = {}) {
  if (typeof window === 'undefined') return;
  const target = buildHash(route);
  if (window.location.hash === target) return;

  if (replace && typeof history !== 'undefined' && history.replaceState) {
    history.replaceState({ routeHash: target }, '', target);
  } else if (typeof history !== 'undefined' && history.pushState) {
    history.pushState({ routeHash: target }, '', target);
  } else {
    window.location.hash = target;
  }
}

export function pushModalHistory(modalId) {
  if (typeof window === 'undefined' || typeof history === 'undefined' || !history.pushState) {
    return;
  }
  if (history.state && history.state.modal === modalId) return;
  history.pushState({ modal: modalId }, '', window.location.hash || '#/events');
}
