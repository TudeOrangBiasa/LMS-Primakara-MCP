import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import type { WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import type { AssignmentInfo, LMSData } from '../types/index.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { STORAGE_DIR } from '../utils/paths.js';
import { writeJsonAtomic } from '../utils/fsUtils.js';
import { createSerialQueue } from '../utils/serial.js';
import { getCachedLMSData } from './lmsService.js';
import { formatWita } from '../utils/time.js';
import {
  formatRemaining,
  planReminders,
  stageLabel,
  stageWindowText,
  type TrackedAssignment,
} from './reminders.js';

const TRACKER_PATH = path.resolve(STORAGE_DIR, 'assignment-tracker.json');

export type { TrackedAssignment };

export interface TrackerData {
  knownAssignments: TrackedAssignment[];
}

/**
 * Opsi target notifikasi. Default = perilaku lama (tracker bersama, kirim ke grup ter-ACC).
 * Untuk user yang login per orang: tracker per user + DM ke nomor user.
 */
export interface AlertOptions {
  trackerPath?: string;
  targets?: string[];
  /** Pesan untuk satu orang (kata "kamu"), bukan grup. */
  personal?: boolean;
  /** Catat tugas baru tanpa mengirim pesan (baseline saat user baru login). */
  silentNew?: boolean;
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
  return { tracked: legacy, migrated: true };
}

export async function loadTracker(trackerPath: string = TRACKER_PATH): Promise<TrackerData> {
  try {
    if (!fsSync.existsSync(trackerPath)) {
      return { knownAssignments: [] };
    }
    const raw = await fs.readFile(trackerPath, 'utf-8');
    return JSON.parse(raw) as TrackerData;
  } catch (err) {
    logger.error(err, 'Gagal membaca assignment-tracker.json:');
    return { knownAssignments: [] };
  }
}

export async function saveTracker(data: TrackerData, trackerPath: string = TRACKER_PATH): Promise<void> {
  try {
    await writeJsonAtomic(trackerPath, data);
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
export async function sendNotification(
  sock: WASocket,
  message: string | AnyMessageContent,
  explicitTargets?: string[]
): Promise<void> {
  const targets = explicitTargets ?? getNotificationTargets();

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
  assignments: AssignmentInfo[],
  opts: AlertOptions = {}
): Promise<number> {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return 0;
  }

  const tracker = await loadTracker(opts.trackerPath);
  const knownMap = new Map(tracker.knownAssignments.map((a) => [a.id, a]));
  const newAssignments: AssignmentInfo[] = [];
  let migratedAny = false;

  for (const a of assignments) {
    const id = generateAssignmentId(a.course, a.nama);
    const { tracked: existing, migrated } = findTrackedAssignment(knownMap, a);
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
    await saveTracker(tracker, opts.trackerPath);
  }

  if (newAssignments.length > 0 && !opts.silentNew) {
    const lines: string[] = [
      opts.personal ? '*TUGAS BARU KAMU DI LMS*' : '*PEMBERITAHUAN TUGAS BARU LMS*',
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

    await sendNotification(sock, lines.join('\n').trim(), opts.targets);
    logger.info(`Terkirim notifikasi ${newAssignments.length} tugas baru.`);
  }

  return newAssignments.length;
}

/**
 * Pengingat deadline bertahap (default H-3 & H-1, atur via REMINDER_STAGES_HOURS).
 * Tiap tugas menerima tiap tahap maksimal sekali; tugas dengan tahap sama digabung dalam satu pesan.
 */
export async function checkAndNotifyDeadlineReminders(
  sock: WASocket,
  assignments: AssignmentInfo[],
  now: Date = new Date(),
  opts: AlertOptions = {}
): Promise<number> {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return 0;
  }

  const tracker = await loadTracker(opts.trackerPath);
  const knownMap = new Map(tracker.knownAssignments.map((a) => [a.id, a]));
  let updated = false;

  const items = assignments.map((a) => {
    const found = findTrackedAssignment(knownMap, a);
    let tracked = found.tracked;
    if (found.migrated) updated = true;

    if (!tracked) {
      tracked = {
        id: generateAssignmentId(a.course, a.nama),
        nama: a.nama,
        course: a.course,
        deadline: a.deadline,
        firstSeenAt: now.toISOString(),
        h1Notified: false,
      };
      tracker.knownAssignments.push(tracked);
      knownMap.set(tracked.id, tracked);
      updated = true;
    }
    return { assignment: a, tracked, deadline: getDeadlineDate(a) };
  });

  const stages = config.reminderStagesHours;
  const { byStage, changed } = planReminders(items, stages, now);

  if (updated || changed) {
    await saveTracker(tracker, opts.trackerPath);
  }

  let total = 0;
  // Kirim dari tahap paling mendesak (jam terkecil) dulu
  for (const stage of [...byStage.keys()].sort((x, y) => x - y)) {
    const entries = byStage.get(stage)!;
    const lines: string[] = [
      `*PENGINGAT DEADLINE TUGAS${opts.personal ? ' KAMU' : ''} (${stageLabel(stage)})*`,
      '--------------------------------',
      `${opts.personal ? 'Tugas kamu yang belum dikumpulkan' : 'Tugas berikut'} tenggatnya kurang dari ${stageWindowText(stage)}:`,
      '',
    ];

    entries.forEach(({ assignment: a, deadline, remainingMs }, idx) => {
      lines.push(`${idx + 1}. *${a.nama}*`);
      lines.push(`   - Mata Kuliah: ${a.course || '-'}`);
      lines.push(`   - Tenggat: ${formatWita(deadline)}`);
      lines.push(`   - Sisa Waktu: ${formatRemaining(remainingMs)}`);
      if (a.url) lines.push(`   - Link: ${a.url}`);
      lines.push('');
    });

    lines.push('--------------------------------');
    lines.push('Pastikan sudah mengunggah jawaban ke LMS sebelum portal ditutup.');

    await sendNotification(sock, lines.join('\n').trim(), opts.targets);
    logger.info(`Terkirim pengingat ${stageLabel(stage)} untuk ${entries.length} tugas.`);
    total += entries.length;
  }

  return total;
}

// Cek alert dipanggil dari scheduler per jam, setelah sync, dan .updatelms; dijalankan
// berurutan supaya tracker tidak ditulis bersamaan (bisa memicu ping ganda).
const alertQueue = createSerialQueue();

/**
 * Memeriksa seluruh alert tugas (tugas baru & pengingat deadline) berdasarkan data LMS cache.
 */
export function checkAllAssignmentAlerts(
  sock: WASocket,
  data?: LMSData
): Promise<{ newCount: number; reminderCount: number }> {
  return alertQueue(() => runAssignmentAlerts(sock, data));
}

/**
 * Alert tugas untuk SATU user (tracker per user, kirim via DM). Antrian sama dengan alert
 * grup supaya pengiriman WA tetap berurutan.
 */
export function checkUserAssignmentAlerts(
  sock: WASocket,
  assignments: AssignmentInfo[],
  opts: { trackerPath: string; target: string; now?: Date }
): Promise<{ newCount: number; reminderCount: number }> {
  return alertQueue(async () => {
    const silentNew = !fsSync.existsSync(opts.trackerPath);
    const base: AlertOptions = { trackerPath: opts.trackerPath, targets: [opts.target], personal: true };
    const newCount = await checkAndNotifyNewAssignments(sock, assignments, { ...base, silentNew });
    const reminderCount = await checkAndNotifyDeadlineReminders(sock, assignments, opts.now ?? new Date(), base);
    if (silentNew && !fsSync.existsSync(opts.trackerPath)) {
      // Tandai baseline sudah dibuat walau belum ada tugas, supaya tugas berikutnya dikabari.
      await saveTracker({ knownAssignments: [] }, opts.trackerPath);
    }
    return { newCount: silentNew ? 0 : newCount, reminderCount };
  });
}

async function runAssignmentAlerts(
  sock: WASocket,
  data?: LMSData
): Promise<{ newCount: number; reminderCount: number }> {
  const currentData = data || (await getCachedLMSData());
  if (!currentData || !Array.isArray(currentData.pendingAssignments)) {
    return { newCount: 0, reminderCount: 0 };
  }

  if (!config.groupRemindersEnabled) {
    return { newCount: 0, reminderCount: 0 };
  }

  const assignments = currentData.pendingAssignments;
  const newCount = await checkAndNotifyNewAssignments(sock, assignments);
  const reminderCount = await checkAndNotifyDeadlineReminders(sock, assignments);

  return { newCount, reminderCount };
}
