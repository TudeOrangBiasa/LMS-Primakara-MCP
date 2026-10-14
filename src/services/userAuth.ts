import crypto from 'crypto';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { encryptSecret, decryptSecret, fingerprint, parseSecretKey, SecretKeyError } from '../utils/secretBox.js';
import { getSiteInfo } from './moodleRest.js';
import { saveUser, type LinkedUser } from './userStore.js';

/**
 * Login per user via alur SSO aplikasi Moodle (admin/tool/mobile/launch.php).
 * User login sendiri di browser (password tidak pernah lewat bot), lalu menyalin
 * link `moodlemobile://token=...` dan menempelkannya ke chat pribadi bot.
 */
export const CONSENT_VERSION = 1;
export const LOGIN_TTL_MS = 15 * 60 * 1000;
/** id issuer OAuth2 "SSO Primakara" di Moodle (dari tool_mobile_get_public_config). */
export const OAUTH_ISSUER_ID = Number(process.env.LMS_OAUTH_ISSUER_ID) || 3;

const TOKEN_PATTERN = /moodlemobile:\/\/token=([A-Za-z0-9+/=_-]+)/;

interface PendingLogin {
  passport: string;
  expiresAt: number;
}

// Sengaja hanya di memori: restart bot = minta .login ulang (berlaku 15 menit).
const pending = new Map<string, PendingLogin>();

let cachedKey: Buffer | null = null;

/** Kunci enkripsi dari env; null + alasan jika tidak valid (fitur multi-user dimatikan). */
export function getTokenKey(): { key: Buffer | null; error?: string } {
  if (cachedKey) return { key: cachedKey };
  try {
    cachedKey = parseSecretKey(config.userTokenKey);
    return { key: cachedKey };
  } catch (err) {
    return { key: null, error: err instanceof SecretKeyError ? err.message : String(err) };
  }
}

/** Multi-user aktif hanya jika flag dinyalakan DAN kunci enkripsi valid. */
export function isMultiUserActive(): boolean {
  return config.multiUserEnabled && getTokenKey().key !== null;
}

/** Boleh login pribadi: nomor ada di MULTI_USER_ALLOWED_NUMBERS atau ADMIN_NUMBERS. */
export function isAllowedToLogin(pnJid: string): boolean {
  const num = pnJid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  if (!num) return false;
  return config.multiUserAllowedNumbers.includes(num) || config.adminNumbers.includes(num);
}

export function isPhoneJid(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net');
}

export function containsLaunchToken(text: string): boolean {
  return TOKEN_PATTERN.test(text);
}

export function buildLaunchUrl(passport: string): string {
  const params = new URLSearchParams({
    service: 'moodle_mobile_app',
    passport,
    urlscheme: 'moodlemobile',
    confirmed: '1',
    oauthsso: String(OAUTH_ISSUER_ID),
  });
  return `${config.lmsUrl}/admin/tool/mobile/launch.php?${params.toString()}`;
}

export function createLoginRequest(pnJid: string, now: number = Date.now()): string {
  const passport = crypto.randomBytes(16).toString('hex');
  pending.set(pnJid, { passport, expiresAt: now + LOGIN_TTL_MS });
  return buildLaunchUrl(passport);
}

export function cancelLoginRequest(pnJid: string): void {
  pending.delete(pnJid);
}

/** Hanya untuk test. */
export function getPendingPassportForTests(pnJid: string): string | undefined {
  return pending.get(pnJid)?.passport;
}

export interface ParsedLaunchToken {
  siteId: string;
  token: string;
}

/**
 * Ambil token dari teks yang ditempel user. Format Moodle:
 * base64(md5(wwwroot + passport) + ':::' + token [+ ':::' + privatetoken]).
 * privatetoken sengaja dibuang (bot tidak butuh autologin browser).
 */
export function parseLaunchToken(text: string): ParsedLaunchToken | null {
  const match = text.match(TOKEN_PATTERN);
  if (!match) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(decodeURIComponent(match[1]).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const parts = decoded.split(':::');
  if (parts.length < 2) return null;
  const [siteId, token] = parts;
  if (!/^[0-9a-f]{32}$/.test(siteId) || !/^[A-Za-z0-9]{16,64}$/.test(token)) return null;
  return { siteId, token };
}

export function expectedSiteId(passport: string): string {
  return crypto.createHash('md5').update(config.lmsUrl + passport).digest('hex');
}

export type CompleteLoginResult =
  | { ok: true; user: LinkedUser }
  | { ok: false; reason: 'no-pending' | 'expired' | 'invalid' | 'mismatch' | 'disabled' | 'lms-error'; message: string };

/**
 * Selesaikan login: validasi passport (mengikat token ke permintaan .login dari nomor ini),
 * cek token ke LMS, lalu simpan terenkripsi.
 */
export async function completeLogin(pnJid: string, text: string, now: number = Date.now()): Promise<CompleteLoginResult> {
  const { key, error } = getTokenKey();
  if (!config.multiUserEnabled || !key) {
    return { ok: false, reason: 'disabled', message: error || 'Login per user belum diaktifkan.' };
  }
  if (!isAllowedToLogin(pnJid)) {
    return { ok: false, reason: 'disabled', message: 'Nomor ini belum diizinkan login pribadi. Minta admin bot menambahkan nomormu.' };
  }
  const req = pending.get(pnJid);
  if (!req) {
    return { ok: false, reason: 'no-pending', message: 'Belum ada permintaan login dari nomor ini. Ketik *.login* dulu.' };
  }
  if (now > req.expiresAt) {
    pending.delete(pnJid);
    return { ok: false, reason: 'expired', message: 'Link login sudah kedaluwarsa (15 menit). Ketik *.login* lagi.' };
  }
  const parsed = parseLaunchToken(text);
  if (!parsed) {
    return { ok: false, reason: 'invalid', message: 'Format link tidak dikenali. Salin link "Klik di sini untuk membuka aplikasi" secara utuh.' };
  }
  if (parsed.siteId !== expectedSiteId(req.passport)) {
    return { ok: false, reason: 'mismatch', message: 'Link ini bukan dari permintaan .login terakhir kamu. Ketik *.login* lagi dan pakai link yang baru.' };
  }
  pending.delete(pnJid); // passport sekali pakai

  try {
    const info = await getSiteInfo(parsed.token);
    const user: LinkedUser = {
      pnJid,
      moodleUserId: info.userid,
      fullname: info.fullname,
      tokenEnc: encryptSecret(parsed.token, key),
      tokenFingerprint: fingerprint(parsed.token),
      linkedAt: new Date(now).toISOString(),
      status: 'active',
      consentVersion: CONSENT_VERSION,
    };
    await saveUser(user);
    logger.info({ pnJid, moodleUserId: info.userid, token: user.tokenFingerprint }, 'User terhubung ke LMS');
    return { ok: true, user };
  } catch (err) {
    logger.warn({ pnJid, err: err instanceof Error ? err.message : String(err) }, 'Validasi token LMS gagal');
    return { ok: false, reason: 'lms-error', message: 'Token tidak bisa diverifikasi ke LMS. Coba *.login* lagi beberapa saat lagi.' };
  }
}

export function decryptUserToken(user: LinkedUser): string {
  const { key, error } = getTokenKey();
  if (!key) throw new Error(error || 'Kunci enkripsi tidak tersedia');
  return decryptSecret(user.tokenEnc, key);
}

export const CONSENT_TEXT = [
  '*LOGIN LMS PRIBADI*',
  '--------------------------------',
  'Dengan login, kamu memberi bot *token akses LMS* (setara login di aplikasi Moodle).',
  '- Bot hanya memakai token untuk *membaca* daftar tugas & tenggat kamu (untuk .tugas dan pengingat via DM).',
  '- Password *tidak pernah* dilihat bot: kamu login sendiri di situs SSO kampus.',
  '- Token disimpan terenkripsi di server bot, tapi *pemilik server secara teknis bisa membukanya*.',
  '- Ketik *.logout* kapan saja untuk menghapus data kamu dari bot.',
  '',
  'Balas *.login setuju* untuk lanjut.',
].join('\n');

export function loginInstructions(url: string): string {
  return [
    '*LANGKAH LOGIN (berlaku 15 menit)*',
    '--------------------------------',
    `1. Buka link ini di browser: ${url}`,
    '2. Login dengan akun SSO Primakara seperti biasa.',
    '3. Muncul halaman "Confirmed" dengan tulisan "Klik di sini untuk membuka aplikasi" (Click here to launch the app).',
    '4. *Tekan lama* tulisan itu, pilih *Salin alamat link* (di laptop: klik kanan, Copy link).',
    '5. Tempel link tersebut ke chat pribadi ini.',
    '',
    'Kalau aplikasi Moodle terbuka sendiri dan menolak, abaikan saja: kembali ke browser lalu salin link-nya.',
    '*Jangan* tempel link itu di grup.',
  ].join('\n');
}

export const LEAK_WARNING =
  '⚠️ Itu link token LMS dan *tidak disimpan* karena dikirim di grup. Demi keamanan, reset token di LMS: ' +
  'Preferences > User account > Security keys (lms.primakara.ac.id/user/managetoken.php), lalu *.login* ulang lewat chat pribadi. ' +
  'Sebaiknya hapus pesan tadi.';
