const MONTHS_MAP = {
  jan: 1, januari: 1, january: 1,
  feb: 2, februari: 2, february: 2,
  mar: 3, maret: 3, march: 3,
  apr: 4, april: 4,
  mei: 5, may: 5,
  jun: 6, juni: 6, june: 6,
  jul: 7, juli: 7, july: 7,
  agu: 8, agustus: 8, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10, oct: 10, october: 10,
  nov: 11, nop: 11, november: 11,
  des: 12, desember: 12, dec: 12, december: 12
};

function validateIsoDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return '';
  if (y < 2020 || y > 2035 || m < 1 || m > 12 || d < 1 || d > 31) return '';
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return '';
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractDateFromText(raw) {
  const text = String(raw || '');
  const isoMatches = text.matchAll(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g);
  for (const m of isoMatches) {
    const valid = validateIsoDate(m[1], m[2], m[3]);
    if (valid) return valid;
  }

  const dmyMatches = text.matchAll(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/g);
  for (const m of dmyMatches) {
    const valid = validateIsoDate(m[3], m[2], m[1]);
    if (valid) return valid;
  }

  const namedMatches = text.matchAll(
    /\b(\d{1,2})\s+(jan(?:uari|uary)?|feb(?:ruari|ruary)?|mar(?:et|ch)?|apr(?:il)?|mei|may|jun(?:i|e)?|jul(?:i|y)?|agu(?:stus)?|aug(?:ust)?|sep(?:t|tember)?|okt(?:ober)?|oct(?:ober)?|nov(?:ember)?|nop|des(?:ember)?|dec(?:ember)?)\s+(20\d{2})\b/gi
  );
  for (const m of namedMatches) {
    const monthNum = MONTHS_MAP[m[2].toLowerCase()];
    if (monthNum) {
      const valid = validateIsoDate(m[3], monthNum, m[1]);
      if (valid) return valid;
    }
  }

  return '';
}

function extractAmountsFromLine(str) {
  const cleaned = String(str || '')
    .replace(/\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}[\/-]\d{1,2}[\/-]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}\.\d{1,2}\.(?:20\d{2})\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ');

  const tokens = cleaned.match(/\d[\d.,]*(?:[.,]-)?/g) || [];
  const nums = [];
  for (const rawTok of tokens) {
    let tok = rawTok.replace(/[.,]-+$/, '');
    // Buang akhiran sen 2 digit (mis. 150.000,00 -> 150.000 atau 75,000.00 -> 75,000)
    tok = tok.replace(/[.,]\d{2}$/, '');
    tok = tok.replace(/[.,]+$/, '');
    const n = Number(tok.replace(/[^\d]/g, ''));
    if (Number.isFinite(n) && n >= 500 && n < 1000000000) {
      nums.push(n);
    }
  }
  return nums;
}

export function parseReceiptText(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let vendor = '';
  for (const line of lines.slice(0, 4)) {
    if (
      line.length >= 3 &&
      !/^\d+$/.test(line) &&
      !/^(nota|struk|invoice|receipt|jl\.|jalan|telp|npwp)/i.test(line)
    ) {
      vendor = line.slice(0, 50);
      break;
    }
  }

  const tanggal = extractDateFromText(raw);

  const reversed = lines.slice().reverse();
  const excludeRx =
    /\b(sub\s*total|subtotal|tunai|cash|bayar\s*tunai|kembali|kembalian|change|diskon|discount|potongan|hemat|item|qty|pcs|ppn|tax|pajak|service|poin|point)\b/i;
  const tier1Rx =
    /\b(grand\s*total|total\s*bayar|total\s*tagihan|total\s*belanja|total\s*akhir|jumlah\s*bayar|tagihan|amount\s*due)\b/i;
  const tier2Rx = /\b(total|jumlah)\b/i;
  const noiseRx = /\b(npwp|telp|tlp|phone|hp|wa|fax|no\.|ref|trx|inv|order|id)\b/i;

  let nominal = '';

  // Tier 1: Total utama dari bawah ke atas
  for (const line of reversed) {
    if (tier1Rx.test(line) && !excludeRx.test(line)) {
      const nums = extractAmountsFromLine(line);
      if (nums.length) {
        nominal = Math.max(...nums);
        break;
      }
    }
  }

  // Tier 2: Kata total/jumlah selain subtotal/tunai/kembali
  if (!nominal) {
    for (const line of reversed) {
      if (tier2Rx.test(line) && !excludeRx.test(line)) {
        const nums = extractAmountsFromLine(line);
        if (nums.length) {
          nominal = Math.max(...nums);
          break;
        }
      }
    }
  }

  // Tier 3: Fallback angka terbesar di luar baris tunai/kembali/telp/ref
  if (!nominal) {
    const candidates = [];
    for (const line of reversed) {
      if (!excludeRx.test(line) && !noiseRx.test(line)) {
        candidates.push(...extractAmountsFromLine(line));
      }
    }
    if (candidates.length) {
      nominal = Math.max(...candidates);
    }
  }

  return { vendor, tanggal, nominal };
}

export function processReceiptImage(file, { maxSide = 1200, quality = 0.68 } = {}) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('File gambar tidak ditemukan.'));
      return;
    }
    const mime = String(file.type || '').toLowerCase();
    if (mime && !mime.startsWith('image/')) {
      reject(
        new Error('Format file bukan gambar. Silakan pilih foto JPG, PNG, atau WebP.')
      );
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(
        new Error(
          'File tidak dapat dibaca sebagai gambar (mis. HEIC/korup). Gunakan JPG, PNG, atau WebP.'
        )
      );
    };

    img.onload = () => {
      try {
        URL.revokeObjectURL(objectUrl);
        let { width, height } = img;
        if (!width || !height) {
          reject(new Error('Dimensi gambar tidak valid.'));
          return;
        }
        if (width > height && width > maxSide) {
          height = Math.round((height * maxSide) / width);
          width = maxSide;
        } else if (height >= width && height > maxSide) {
          width = Math.round((width * maxSide) / height);
          height = maxSide;
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);

        let colorDataUrl = canvas.toDataURL('image/jpeg', quality);
        if (colorDataUrl.length > 850000) {
          colorDataUrl = canvas.toDataURL('image/jpeg', 0.5);
        }
        resolve({ colorDataUrl });
      } catch (err) {
        reject(err);
      }
    };

    img.src = objectUrl;
  });
}

export function createOcrGrayscaleDataUrl(colorDataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = () => reject(new Error('Gagal memproses gambar untuk OCR.'));
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        let gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        gray = Math.min(255, Math.max(0, (gray - 128) * 1.45 + 128));
        d[i] = d[i + 1] = d[i + 2] = gray;
      }
      ctx.putImageData(imgData, 0, 0);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.src = colorDataUrl;
  });
}

export function loadTesseractCdn() {
  if (typeof window !== 'undefined' && window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('Gagal memuat pustaka OCR browser.'));
    document.head.appendChild(s);
  });
}
