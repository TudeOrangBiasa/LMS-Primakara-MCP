import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import type { AssignmentInfo, LMSData } from '../types/index.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { getCachedLMSData } from './lmsService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');
const TRACKER_PATH = path.resolve(BOT_ROOT, 'scraper/storage/assignment-tracker.json');

export interface TrackedAssignment {
  id: string;
  nama: string;
  course: string;
  deadline: string;
  firstSeenAt: string;
  h1Notified: boolean;
}

export interface TrackerData {
  knownAssignments: TrackedAssignment[];
}

const BULAN_MAP: Record<string, number> = {
  januari: 0, jan: 0,
  februari: 1, feb: 1,
  maret: 2, mar: 2,
  april: 3, apr: 3,
  mei: 4, may: 4,
  juni: 5, jun: 5,
  juli: 6, jul: 6,
  agustus: 7, agu: 7, aug: 7,
  september: 8, sep: 8,
  oktober: 9, okt: 9, oct: 9,
  november: 10, nov: 10,
  desember: 11, des: 11, dec: 11,
};

/**
 * Parsing string deadline dari LMS Primakara menjadi Date.
 */
export function parseDeadline(raw: string): Date | null {
  if (!raw) return null;
  const str = raw.trim().toLowerCase();

  const now = new Date();

  // Pola "Hari ini, 23:59" / "Today, 23:59"
  if (str.includes('hari ini') || str.includes('today')) {
    const timeMatch = str.match(/(\d{1,2})[.:](\d{2})/);
    const date = new Date(now);
    if (timeMatch) {
      date.setHours(parseInt(timeMatch[1], 10), parseInt(timeMatch[2], 10), 0, 0);
    } else {
      date.setHours(23, 59, 0, 0);
    }
    return date;
  }

  // Pola "Besok, 23:59" / "Tomorrow, 23:59"
  if (str.includes('besok') || str.includes('tomorrow')) {
    const timeMatch = str.match(/(\d{1,2})[.:](\d{2})/);
    const date = new Date(now);
    date.setDate(date.getDate() + 1);
    if (timeMatch) {
      date.setHours(parseInt(timeMatch[1], 10), parseInt(timeMatch[2], 10), 0, 0);
    } else {
      date.setHours(23, 59, 0, 0);
    }
    return date;
  }

  // Pola tanggal lengkap: "12 September 2026, 23:59" atau "Jumat, 12 Sep 2026, 23.59"
  const dateMatch = str.match(/(\d{1,2})\s+([a-zA-Z]+)\s+(\d{4})/);
  if (dateMatch) {
    const day = parseInt(dateMatch[1], 10);
    const monthStr = dateMatch[2].toLowerCase();
    const year = parseInt(dateMatch[3], 10);
    const month = BULAN_MAP[monthStr];

    if (month !== undefined) {
      const date = new Date(year, month, day);
      const timeMatch = str.match(/(\d{1,2})[.:](\d{2})/);
      if (timeMatch) {
        date.setHours(parseInt(timeMatch[1], 10), parseInt(timeMatch[2], 10), 0, 0);
      } else {
        date.setHours(23, 59, 0, 0);
      }
      return date;
    }
  }

  // Coba parse ISO atau format standar JavaScript
  const parsed = Date.parse(raw);
  if (!isNaN(parsed)) {
    return new Date(parsed);
  }

  return null;
}

export function generateAssignmentId(course: string, nama: string): string {
  return `${course.trim().toLowerCase()}::${nama.trim().toLowerCase()}`;
}

/**
 * Ambil waktu deadline tugas. Utamakan `deadlineTs` (epoch ms dari API Moodle),
 * fallback ke parsing string deadline untuk data lama / hasil scrape DOM.
 */
export function getDeadlineDate(a: AssignmentInfo): Date | null {
  if (typeof a.deadlineTs === 'number' && Number.isFinite(a.deadlineTs) && a.deadlineTs > 0) {
    return new Date(a.deadlineTs);
  }
  return parseDeadline(a.deadline);
}

/**
 * Cari tugas di tracker. Data lama tersimpan dengan course kosong (bug scraper
 * sebelumnya), jadi jika ID baru belum ada tetapi ID lama `::nama` ada, entry lama
 * dimigrasi ke ID baru supaya tidak dianggap tugas baru (mencegah ping ganda).
 */
function findTrackedAssignment(
  tracker: TrackerData,
  knownMap: Map<string, TrackedAssignment>,
  a: AssignmentInfo
): { tracked: TrackedAssignment | undefined; migrated: boolean } {
  const id = generateAssignmentId(a.course, a.nama);
  const existing = knownMap.get(id);
  if (existing) return { tracked: existing, migrated: false };

  const legacyId = generateAssignmentId('', a.nama);
  const legacy = a.course.trim() ? knownMap.get(legacyId) : undefined;
  if (!legacy) return { tracked: undefined, migrated: false };

  knownMap.delete(legacyId);
  legacy.id = id;
  legacy.course = a.course;
  legacy.deadline = a.deadline;
  knownMap.set(id, legacy);
  // Pastikan tidak ada duplikat entry di array tracker
  tracker.knownAssignments = tracker.knownAssignments.filter((t) => t === legacy || t.id !== id);
  return { tracked: legacy, migrated: true };
}

export async function loadTracker(): Promise<TrackerData> {
  try {
    if (!fsSync.existsSync(TRACKER_PATH)) {
      return { knownAssignments: [] };
    }
    const raw = await fs.readFile(TRACKER_PATH, 'utf-8');
    return JSON.parse(raw) as TrackerData;
  } catch (err) {
    logger.error(err, 'Gagal membaca assignment-tracker.json:');
    return { knownAssignments: [] };
  }
}

export async function saveTracker(data: TrackerData): Promise<void> {
  try {
    const dir = path.dirname(TRACKER_PATH);
    if (!fsSync.existsSync(dir)) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.writeFile(TRACKER_PATH, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    logger.error(err, 'Gagal menyimpan assignment-tracker.json:');
  }
}

/**
 * Target notifikasi: grup yang di-ACC di ALLOWED_GROUP_ID, fallback ke nomor admin.
 */
export function getNotificationTargets(): string[] {
  // Hanya kirim ke grup yang di-ACC di ALLOWED_GROUP_ID
  const targets: string[] = [...config.allowedGroupIds];

  // Jika tidak ada grup yang di-ACC sama sekali, kirim ke admin sebagai fallback
  if (targets.length === 0 && config.adminNumbers.length > 0) {
    for (const num of config.adminNumbers) {
      targets.push(`${num}@s.whatsapp.net`);
    }
  }
  return targets;
}

/**
 * Mengirim pesan (teks atau konten lain, misal dokumen) ke target grup yang diizinkan atau admin.
 */
export async function sendNotification(sock: WASocket, message: string | AnyMessageContent): Promise<void> {
  const targets = getNotificationTargets();

  if (targets.length === 0) {
    logger.warn('Tidak ada grup ter-ACC untuk notifikasi (ALLOWED_GROUP_ID kosong). Notifikasi tidak dikirim.');
    return;
  }

  const content: AnyMessageContent = typeof message === 'string' ? { text: message } : message;

  for (const target of targets) {
    try {
      await sock.sendMessage(target, content);
      logger.info({ target }, 'Notifikasi tugas berhasil dikirim');
    } catch (err) {
      logger.error({ err, target }, 'Gagal mengirim notifikasi tugas');
    }
  }
}

/**
 * Deteksi dan ping jika ada tugas baru.
 */
export async function checkAndNotifyNewAssignments(
  sock: WASocket,
  assignments: AssignmentInfo[]
): Promise<number> {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return 0;
  }

  const tracker = await loadTracker();
  const knownMap = new Map(tracker.knownAssignments.map((a) => [a.id, a]));
  const newAssignments: AssignmentInfo[] = [];
  let migratedAny = false;

  for (const a of assignments) {
    const id = generateAssignmentId(a.course, a.nama);
    const { tracked: existing, migrated } = findTrackedAssignment(tracker, knownMap, a);
    if (migrated) migratedAny = true;
    if (!existing) {
      newAssignments.push(a);
      const tracked: TrackedAssignment = {
        id,
        nama: a.nama,
        course: a.course,
        deadline: a.deadline,
        firstSeenAt: new Date().toISOString(),
        h1Notified: false,
      };
      tracker.knownAssignments.push(tracked);
      knownMap.set(id, tracked);
    }
  }

  if (newAssignments.length > 0 || migratedAny) {
    await saveTracker(tracker);
  }

  if (newAssignments.length > 0) {
    const lines: string[] = [
      '*PEMBERITAHUAN TUGAS BARU LMS*',
      '--------------------------------',
      `Ditemukan ${newAssignments.length} tugas baru di portal LMS Primakara:`,
      '',
    ];

    newAssignments.forEach((a, idx) => {
      lines.push(`${idx + 1}. *${a.nama}*`);
      lines.push(`   - Mata Kuliah: ${a.course || '-'}`);
      lines.push(`   - Tenggat: ${a.deadline || '-'}`);
      lines.push('');
    });

    lines.push('--------------------------------');
    lines.push('Segera periksa portal LMS dan selesaikan tugas.');

    await sendNotification(sock, lines.join('\n').trim());
    logger.info(`Terkirim notifikasi ${newAssignments.length} tugas baru.`);
  }

  return newAssignments.length;
}

/**
 * Deteksi dan ping pengingat H-1 jika tugas belum dikumpulkan dan deadline <= 24 jam.
 */
export async function checkAndNotifyDeadlineH1(
  sock: WASocket,
  assignments: AssignmentInfo[]
): Promise<number> {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return 0;
  }

  const tracker = await loadTracker();
  const knownMap = new Map(tracker.knownAssignments.map((a) => [a.id, a]));
  const now = new Date();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  const dueAssignments: Array<{ assignment: AssignmentInfo; remainingHours: number }> = [];

  let updated = false;

  for (const a of assignments) {
    const id = generateAssignmentId(a.course, a.nama);
    const found = findTrackedAssignment(tracker, knownMap, a);
    let tracked = found.tracked;
    if (found.migrated) updated = true;

    if (!tracked) {
      tracked = {
        id,
        nama: a.nama,
        course: a.course,
        deadline: a.deadline,
        firstSeenAt: now.toISOString(),
        h1Notified: false,
      };
      tracker.knownAssignments.push(tracked);
      knownMap.set(id, tracked);
      updated = true;
    }

    if (tracked.h1Notified) continue;

    const deadlineDate = getDeadlineDate(a);
    if (!deadlineDate) continue;

    const diffMs = deadlineDate.getTime() - now.getTime();
    if (diffMs > 0 && diffMs <= ONE_DAY_MS) {
      const remainingHours = Math.max(1, Math.round(diffMs / (60 * 60 * 1000)));
      dueAssignments.push({ assignment: a, remainingHours });
      tracked.h1Notified = true;
      updated = true;
    }
  }

  if (updated) {
    await saveTracker(tracker);
  }

  if (dueAssignments.length > 0) {
    const lines: string[] = [
      '*PENGINGAT DEADLINE TUGAS (H-1)*',
      '--------------------------------',
      'Perhatian! Tugas berikut mendekati batas akhir pengumpulan (kurang dari 24 jam):',
      '',
    ];

    dueAssignments.forEach(({ assignment: a, remainingHours }, idx) => {
      lines.push(`${idx + 1}. *${a.nama}*`);
      lines.push(`   - Mata Kuliah: ${a.course || '-'}`);
      lines.push(`   - Tenggat: ${a.deadline || '-'}`);
      lines.push(`   - Sisa Waktu: ~${remainingHours} jam`);
      lines.push('');
    });

    lines.push('--------------------------------');
    lines.push('Pastikan sudah mengunggah jawaban ke LMS sebelum portal ditutup.');

    await sendNotification(sock, lines.join('\n').trim());
    logger.info(`Terkirim pengingat H-1 untuk ${dueAssignments.length} tugas.`);
  }

  return dueAssignments.length;
}

/**
 * Memeriksa seluruh alert tugas (tugas baru & H-1 deadline) berdasarkan data LMS cache.
 */
export async function checkAllAssignmentAlerts(
  sock: WASocket,
  data?: LMSData
): Promise<{ newCount: number; h1Count: number }> {
  const currentData = data || (await getCachedLMSData());
  if (!currentData || !Array.isArray(currentData.pendingAssignments)) {
    return { newCount: 0, h1Count: 0 };
  }

  const assignments = currentData.pendingAssignments;
  const newCount = await checkAndNotifyNewAssignments(sock, assignments);
  const h1Count = await checkAndNotifyDeadlineH1(sock, assignments);

  return { newCount, h1Count };
}
