import { decodeBase64Image, StorageValidationError } from './storage.js';
import type { ApiRequestPayload, ApiResponse, UserRecord } from './types.js';

function sanitizeIsoDate(val: unknown): string {
  const s = String(val || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2020 || y > 2035 || mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return '';
  }
  return s;
}

function extractTextFromAiResult(res: unknown): string {
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object') {
    const r = res as Record<string, unknown>;
    if (typeof r.response === 'string') return r.response;
    if (typeof r.description === 'string') return r.description;
    if (typeof r.result === 'string') return r.result;
    if (Array.isArray(r.choices) && r.choices[0] && typeof r.choices[0] === 'object') {
      const choice = r.choices[0] as Record<string, unknown>;
      const msg = choice.message as Record<string, unknown> | undefined;
      if (msg && typeof msg.content === 'string') return msg.content;
    }
  }
  return '';
}

function parseJsonFromAiText(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleOcrReceipt(
  env: Env,
  user: UserRecord,
  payload: ApiRequestPayload
): Promise<{ status: number; body: ApiResponse }> {
  const rawImage = String(payload.imageBase64 || '').trim();
  if (!rawImage) {
    return { status: 400, body: { ok: false, error: 'Foto nota wajib dikirim untuk OCR.' } };
  }

  let decodedBytes: Uint8Array;
  let mimeType: string;
  try {
    const decoded = decodeBase64Image(rawImage);
    decodedBytes = decoded.bytes;
    mimeType = decoded.mimeType;
  } catch (err) {
    if (err instanceof StorageValidationError) {
      return { status: 400, body: { ok: false, error: err.message } };
    }
    throw err;
  }

  const ai = (env as { AI?: Ai }).AI;
  if (!ai) {
    return {
      status: 503,
      body: { ok: false, error: 'Binding Workers AI belum tersedia di lingkungan ini.' }
    };
  }

  const eventId = String(payload.event_id || '').trim();
  const targetBidang =
    user.peran === 'admin' ? String(payload.bidang || '').trim() : user.bidang;

  let activeCategories: string[] = [];
  if (eventId) {
    const query = targetBidang
      ? env.DB.prepare(
          `SELECT kategori FROM categories WHERE event_id = ? AND bidang = ? COLLATE NOCASE AND aktif = 'ya'`
        ).bind(eventId, targetBidang)
      : env.DB.prepare(
          `SELECT kategori FROM categories WHERE event_id = ? AND aktif = 'ya'`
        ).bind(eventId);
    const catRows = await query.all<{ kategori: string }>();
    activeCategories = (catRows.results || []).map((c) => c.kategori);
  }

  const categoryPrompt = activeCategories.length
    ? `Pilih satu kategori yang paling sesuai dari daftar ini (atau "" jika tidak ada): ${activeCategories.join(', ')}.`
    : 'Kosongkan field kategori ("") jika tidak ada daftar.';

  const systemPrompt =
    'Kamu adalah asisten akuntansi event di Indonesia. Ekstrak data dari foto nota/struk belanja dan balas HANYA dengan satu objek JSON valid tanpa teks tambahan.';
  const userPrompt =
    `Baca struk ini dan kembalikan JSON dengan format persis: ` +
    `{"vendor":"nama toko/vendor singkat","tanggal":"YYYY-MM-DD","nominal":150000,"keterangan":"ringkasan item max 60 karakter","kategori":""}. ` +
    `Nominal harus angka integer Rupiah (grand total/total bayar, tanpa sen desimal ,00, bukan uang tunai/kembalian). ` +
    `Tanggal harus format YYYY-MM-DD atau "" jika tidak jelas. ${categoryPrompt}`;

  const dataUri = rawImage.startsWith('data:image/')
    ? rawImage
    : `data:${mimeType};base64,${rawImage}`;

  const primaryModel = (env.OCR_MODEL || '@cf/meta/llama-3.2-11b-vision-instruct') as Parameters<
    Ai['run']
  >[0];

  let rawResponseText = '';
  try {
    const runPrimary = () =>
      (ai.run as (model: string, input: Record<string, unknown>) => Promise<unknown>)(
        String(primaryModel),
        {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          image: dataUri,
          max_tokens: 300
        }
      );

    let aiRes: unknown;
    try {
      aiRes = await runPrimary();
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (/agree|license|accept/i.test(msg)) {
        await (ai.run as (model: string, input: Record<string, unknown>) => Promise<unknown>)(
          String(primaryModel),
          { prompt: 'agree' }
        );
        aiRes = await runPrimary();
      } else {
        throw firstErr;
      }
    }
    rawResponseText = extractTextFromAiResult(aiRes);
  } catch {
    // Fallback ke model vision ringan jika model utama gagal
    try {
      const fallbackRes = await (
        ai.run as (model: string, input: Record<string, unknown>) => Promise<unknown>
      )('@cf/llava-hf/llava-1.5-7b-hf', {
        image: Array.from(decodedBytes),
        prompt: `${systemPrompt} ${userPrompt}`,
        max_tokens: 300
      });
      rawResponseText = extractTextFromAiResult(fallbackRes);
    } catch {
      return {
        status: 503,
        body: { ok: false, error: 'Layanan AI OCR sedang sibuk, beralih ke OCR browser.' }
      };
    }
  }

  const parsed = parseJsonFromAiText(rawResponseText);
  if (!parsed) {
    return {
      status: 502,
      body: { ok: false, error: 'AI Vision tidak mengembalikan format nota yang terbaca.' }
    };
  }

  const rawNom = Number(String(parsed.nominal || '').replace(/[^\d]/g, ''));
  const nominal = Number.isFinite(rawNom) && rawNom >= 500 && rawNom < 1_000_000_000 ? Math.round(rawNom) : 0;
  const tanggal = sanitizeIsoDate(parsed.tanggal);
  const vendor = String(parsed.vendor || '').trim().slice(0, 60);
  const keterangan = String(parsed.keterangan || '').trim().slice(0, 120);

  const rawKat = String(parsed.kategori || '').trim().toLowerCase();
  const matchedKat =
    activeCategories.find((c) => c.toLowerCase() === rawKat) || '';

  return {
    status: 200,
    body: {
      ok: true,
      data: {
        vendor,
        tanggal,
        nominal: nominal || '',
        keterangan,
        kategori: matchedKat
      }
    }
  };
}
