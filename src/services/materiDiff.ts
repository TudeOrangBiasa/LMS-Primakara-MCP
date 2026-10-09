import type { MateriCourse, MateriItem } from '../types/index.js';

/**
 * Logika murni fitur materi (tanpa I/O) supaya mudah dites:
 * diff materi baru, format pesan, dan pencarian mata kuliah.
 */

export interface MateriTracker {
  initializedAt: string;
  seenKeys: string[];
}

export interface MateriPlan {
  /** true = tracker belum ada: semua materi dicatat tanpa dikirim. */
  baseline: boolean;
  toSend: MateriItem[];
  /** Jumlah materi baru yang ditunda ke sinkronisasi berikutnya. */
  remaining: number;
}

export function planMateriNotifications(
  items: MateriItem[],
  tracker: MateriTracker | null,
  maxPerRun: number
): MateriPlan {
  if (!tracker) {
    return { baseline: true, toSend: [], remaining: 0 };
  }
  const seen = new Set(tracker.seenKeys);
  const fresh = items.filter((i) => !seen.has(i.key));
  const limit = Math.max(0, maxPerRun);
  return {
    baseline: false,
    toSend: fresh.slice(0, limit),
    remaining: Math.max(0, fresh.length - limit),
  };
}

export function markMateriSeen(tracker: MateriTracker | null, keys: string[], now = new Date()): MateriTracker {
  const seen = new Set(tracker?.seenKeys ?? []);
  for (const k of keys) seen.add(k);
  return {
    initializedAt: tracker?.initializedAt ?? now.toISOString(),
    seenKeys: Array.from(seen),
  };
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  txt: 'text/plain',
  csv: 'text/csv',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  mp4: 'video/mp4',
};

export function guessMimetype(filename: string, fromServer?: string): string {
  if (fromServer && fromServer !== 'application/octet-stream' && fromServer !== 'text/html') return fromServer;
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function materiTypeLabel(item: MateriItem): string {
  if (item.type === 'url') return 'Link';
  if (item.modType === 'assign') return 'Lampiran Tugas';
  if (item.modType === 'folder') return 'File (Folder)';
  return 'File';
}

/** Judul materi: nama aktivitas + nama file jika berbeda. */
export function materiTitle(item: MateriItem): string {
  const name = item.moduleName || item.filename || 'Materi';
  if (item.type === 'file' && item.filename && item.filename !== item.moduleName) {
    return `${name} (${item.filename})`;
  }
  return name;
}

export function buildMateriCaption(item: MateriItem, header = '*MATERI BARU LMS*'): string {
  return [
    header,
    `Mata Kuliah: ${item.course || '-'}`,
    `Materi: ${item.moduleName || '-'}`,
    `Jenis: ${materiTypeLabel(item)}`,
  ].join('\n');
}

export type MateriOutgoing =
  | { kind: 'document'; path: string; fileName: string; mimetype: string; caption: string }
  | { kind: 'text'; text: string };

/**
 * Tentukan bentuk pesan untuk satu materi: dokumen (jika file sudah diunduh) atau teks.
 */
export function buildMateriOutgoing(item: MateriItem, maxMb: number, header?: string): MateriOutgoing {
  const caption = buildMateriCaption(item, header);

  if (item.type === 'url') {
    return { kind: 'text', text: `${caption}\nLink: ${item.externalUrl || item.viewUrl}` };
  }

  const fileName = item.filename || item.moduleName || 'materi';
  if (item.download?.status === 'ok' && item.download.localPath) {
    return {
      kind: 'document',
      path: item.download.localPath,
      fileName,
      mimetype: guessMimetype(fileName, item.mimetype),
      caption: `${caption}\nFile: ${fileName} (${formatBytes(item.filesize)})`,
    };
  }

  const lines = [caption, `File: ${fileName}`];
  if (item.download?.status === 'too_large') {
    lines.push(`Ukuran ${formatBytes(item.filesize)} melebihi batas ${maxMb} MB, jadi tidak dikirim lewat WhatsApp.`);
  } else {
    lines.push('File gagal diunduh otomatis oleh bot.');
  }
  lines.push(`Buka di LMS (harus login dulu): ${item.viewUrl}`);
  return { kind: 'text', text: lines.join('\n') };
}

/** Cari mata kuliah berdasarkan potongan nama (case-insensitive). */
export function findCourses(courses: MateriCourse[], query: string): MateriCourse[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const exact = courses.filter((c) => c.nama.toLowerCase() === q);
  if (exact.length > 0) return exact;
  return courses.filter((c) => c.nama.toLowerCase().includes(q));
}
