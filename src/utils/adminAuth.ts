import { config } from '../config/index.js';

export function extractPhoneNumberFromJid(jid: string): string {
  if (!jid) return '';
  const clean = jid.split('@')[0];
  const parts = clean.split(':');
  return parts[0].replace(/[^0-9]/g, '');
}

export function isAdmin(jid: string): boolean {
  if (!jid) return false;
  if (config.adminNumbers.length === 0) return true; // Jika belum diset, anggap terbuka untuk setup awal
  const phone = extractPhoneNumberFromJid(jid);
  return config.adminNumbers.includes(phone);
}
