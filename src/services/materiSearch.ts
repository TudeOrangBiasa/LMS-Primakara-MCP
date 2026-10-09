import type { MateriItem } from '../types/index.js';

/**
 * Pencarian materi & daftar per chat untuk `.cari` / `.materi kirim` (logika murni, tanpa I/O).
 */

/** Huruf kecil, tanpa diakritik, tanda baca/underscore jadi spasi: "Modul_1 Básis-Data.pdf" -> "modul 1 basis data pdf". */
export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export interface MateriSearchResult {
  results: MateriItem[];
  /** Jumlah semua yang cocok (sebelum dibatasi `limit`). */
  total: number;
}

/**
 * Cari materi: semua kata kunci harus ada di nama materi, nama file, atau nama mata kuliah.
 * Hasil yang kata kuncinya cocok di nama materi/file diurutkan lebih dulu dibanding yang
 * hanya cocok di nama mata kuliah; selebihnya mengikuti urutan katalog.
 */
export function searchMateri(items: MateriItem[], query: string, limit = 10): MateriSearchResult {
  const words = normalizeText(query).split(' ').filter((w) => w.length > 0);
  if (words.length === 0) return { results: [], total: 0 };

  const scored: Array<{ item: MateriItem; score: number; idx: number }> = [];
  items.forEach((item, idx) => {
    const title = normalizeText(`${item.moduleName || ''} ${item.filename || ''}`);
    const course = normalizeText(item.course || '');
    let score = 0;
    for (const w of words) {
      if (title.includes(w)) score += 2;
      else if (course.includes(w)) score += 1;
      else return;
    }
    scored.push({ item, score, idx });
  });

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return { results: scored.slice(0, Math.max(0, limit)).map((s) => s.item), total: scored.length };
}

export const LISTING_TTL_MS = 30 * 60 * 1000;

interface Listing {
  label: string;
  items: MateriItem[];
  createdAt: number;
}

/**
 * Daftar materi terakhir yang ditampilkan per chat (dari `.materi <matkul>` atau `.cari`),
 * dipakai oleh `.materi kirim <n>` / `.cari kirim <n>`. Kedaluwarsa setelah `ttlMs`.
 */
export class ListingStore {
  private listings = new Map<string, Listing>();

  constructor(private ttlMs: number = LISTING_TTL_MS) {}

  set(chatId: string, label: string, items: MateriItem[], now = Date.now()): void {
    this.prune(now);
    this.listings.set(chatId, { label, items, createdAt: now });
  }

  get(chatId: string, now = Date.now()): Listing | undefined {
    const listing = this.listings.get(chatId);
    if (!listing) return undefined;
    if (now - listing.createdAt > this.ttlMs) {
      this.listings.delete(chatId);
      return undefined;
    }
    return listing;
  }

  /** Ambil item nomor `n` (mulai 1) dari daftar terakhir chat. */
  resolve(
    chatId: string,
    n: number,
    now = Date.now()
  ): { ok: true; item: MateriItem; label: string } | { ok: false; reason: 'no_listing' | 'invalid_number'; label?: string; count?: number } {
    const listing = this.get(chatId, now);
    if (!listing) return { ok: false, reason: 'no_listing' };
    const item = Number.isInteger(n) && n >= 1 ? listing.items[n - 1] : undefined;
    if (!item) return { ok: false, reason: 'invalid_number', label: listing.label, count: listing.items.length };
    return { ok: true, item, label: listing.label };
  }

  private prune(now: number): void {
    for (const [chatId, listing] of this.listings) {
      if (now - listing.createdAt > this.ttlMs) this.listings.delete(chatId);
    }
  }
}

/** Satu store bersama untuk `.materi` dan `.cari`. */
export const materiListings = new ListingStore();
