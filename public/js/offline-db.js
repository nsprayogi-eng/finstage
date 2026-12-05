const DB_NAME = 'finstage_offline_db';
const DB_VERSION = 2;
const STORE_NAME = 'queue';

export function openQueueDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB tidak tersedia di lingkungan ini.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'qid', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function enqueueOffline({ owner_email, event_id, event_name, payload }) {
  const db = await openQueueDb();
  const cleanEmail = String(owner_email || '').trim().toLowerCase();
  const record = {
    owner_email: cleanEmail,
    event_id: String(event_id || (payload && payload.event_id) || '').trim(),
    event_name: String(event_name || '').trim(),
    payload,
    status: 'pending',
    lastError: '',
    createdAt: Date.now()
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).add(record);
    let qid;
    req.onsuccess = () => { qid = req.result; };
    tx.oncomplete = () => resolve({ ...record, qid });
    tx.onerror = () => reject(tx.error);
  });
}

export async function getOfflineQueue(ownerEmail = null) {
  const db = await openQueueDb();
  const all = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  if (!ownerEmail) return all;
  const clean = String(ownerEmail).trim().toLowerCase();
  return all.filter((item) => !item.owner_email || item.owner_email === clean);
}

export async function updateOfflineItem(item) {
  const db = await openQueueDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(item);
    tx.oncomplete = () => resolve(item);
    tx.onerror = () => reject(tx.error);
  });
}

export async function removeOfflineItem(qid) {
  const db = await openQueueDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(qid);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function processSyncBatch(items, { sendFn, updateFn, removeFn }) {
  let synced = 0;
  let failed = 0;
  let stoppedBySession = false;
  let stoppedByNetwork = false;

  for (const item of items) {
    if (item.status === 'failed') continue;

    try {
      await sendFn(item.payload);
      await removeFn(item.qid);
      synced++;
    } catch (err) {
      if (err && err.isSessionExpired) {
        stoppedBySession = true;
        break;
      }
      if (err && (err.isTransient || err.code === 'DUPLICATE_WARNING')) {
        stoppedByNetwork = true;
        break;
      }
      if (err && err.isValidationError) {
        await updateFn({
          ...item,
          status: 'failed',
          lastError: err.message || 'Ditolak oleh validasi server.'
        });
        failed++;
        continue;
      }
      // Perlindungan konservatif: jangan pernah hapus data saat error tidak dikenal
      stoppedByNetwork = true;
      break;
    }
  }

  return { synced, failed, stoppedBySession, stoppedByNetwork };
}
