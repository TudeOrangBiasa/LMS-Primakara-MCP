import crypto from 'crypto';

/**
 * Enkripsi rahasia (token Moodle user) saat disimpan ke disk: AES-256-GCM.
 * Format: `v1:<iv>:<tag>:<ciphertext>` (base64url). Kunci WAJIB dari env
 * (USER_TOKEN_KEY, 32 byte dalam base64 atau hex); tidak ada kunci default.
 */
const VERSION = 'v1';
const IV_LENGTH = 12;

export class SecretKeyError extends Error {}

/** Parsing kunci 32 byte dari base64/base64url atau hex. Lempar SecretKeyError jika tidak valid. */
export function parseSecretKey(raw: string | undefined): Buffer {
  const value = (raw || '').trim();
  if (!value) throw new SecretKeyError('USER_TOKEN_KEY belum diisi.');
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    key = Buffer.from(value, 'hex');
  } else if (/^[A-Za-z0-9+/_-]+=*$/.test(value)) {
    key = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  }
  if (!key || key.length !== 32) {
    throw new SecretKeyError('USER_TOKEN_KEY harus 32 byte (base64 atau 64 karakter hex). Buat dengan: openssl rand -base64 32');
  }
  return key;
}

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join(':');
}

export function decryptSecret(box: string, key: Buffer): string {
  const parts = box.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Format secret tidak dikenal');
  }
  const [, ivB64, tagB64, ctB64] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

/** Sidik jari pendek token untuk log (bukan token-nya). */
export function fingerprint(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
}
