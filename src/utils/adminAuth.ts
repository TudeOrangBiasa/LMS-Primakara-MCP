import { config } from '../config/index.js';

export function extractPhoneNumberFromJid(jid: string): string {
  if (!jid) return '';
  const clean = jid.split('@')[0];
  const parts = clean.split(':');
  return parts[0].replace(/[^0-9]/g, '');
}

/**
 * Cek admin. WhatsApp sekarang sering mengirim pengirim grup sebagai LID
 * (`123...@lid`), bukan nomor HP, jadi semua JID alternatif ikut dicek.
 * ADMIN_NUMBERS boleh berisi nomor HP (628...) maupun angka LID.
 */
export function isAdmin(...jids: Array<string | null | undefined>): boolean {
  const ids = jids.filter((j): j is string => !!j);
  if (ids.length === 0) return false;
  if (config.adminNumbers.length === 0) return true; // Jika belum diset, anggap terbuka untuk setup awal
  return ids.some((jid) => config.adminNumbers.includes(extractPhoneNumberFromJid(jid)));
}
