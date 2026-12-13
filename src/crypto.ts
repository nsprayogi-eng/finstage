const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomHex(byteLen = 16): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  if (hashA.byteLength !== hashB.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < hashA.byteLength; i++) {
    diff |= hashA[i] ^ hashB[i];
  }
  return diff === 0;
}

export async function hashPinPbkdf2(
  email: string,
  pin: string,
  iterations = 100000
): Promise<string> {
  const cleanEmail = email.trim().toLowerCase();
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`${cleanEmail}:${pin}`),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );

  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

export async function verifyPin(
  email: string,
  pin: string,
  storedHash: string
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  const cleanEmail = email.trim().toLowerCase();
  const stored = String(storedHash || '').trim();

  if (stored.startsWith('pbkdf2$')) {
    const parts = stored.split('$');
    if (parts.length !== 4) return { valid: false, needsUpgrade: false };
    const iterations = Number(parts[1]);
    const salt = hexToBytes(parts[2]);
    const expectedHex = parts[3];

    if (
      !Number.isInteger(iterations) ||
      iterations < 10000 ||
      iterations > 500000 ||
      !salt ||
      expectedHex.length !== 64
    ) {
      return { valid: false, needsUpgrade: false };
    }

    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(`${cleanEmail}:${pin}`),
      'PBKDF2',
      false,
      ['deriveBits']
    );

    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );

    const actualHex = bytesToHex(new Uint8Array(bits));
    const valid = await timingSafeEqualStrings(actualHex, expectedHex);
    return { valid, needsUpgrade: false };
  }

  if (stored.startsWith('sha256:')) {
    const candidate = 'sha256:' + (await sha256Hex(`${cleanEmail}:${pin}`));
    const valid = await timingSafeEqualStrings(stored, candidate);
    return { valid, needsUpgrade: valid };
  }

  return { valid: false, needsUpgrade: false };
}

export function generatePrefixedId(prefix: string): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  return `${prefix}-${stamp}-${randomHex(4).toUpperCase()}`;
}
