import type { AssignmentInfo } from '../types/index.js';

/**
 * Logika murni pengingat deadline bertahap (misal H-3 & H-1), tanpa I/O.
 */

export const DEFAULT_REMINDER_STAGES_HOURS = [72, 24];
const HOUR_MS = 60 * 60 * 1000;

export interface TrackedAssignment {
  id: string;
  nama: string;
  course: string;
  deadline: string;
  firstSeenAt: string;
  /** Field lama: true = pengingat H-1 sudah dikirim (tracker sebelum pengingat bertahap). */
  h1Notified: boolean;
  /** Tahap pengingat (jam) yang sudah dikirim, misal [72, 24]. */
  notifiedStages?: number[];
  /** Deadline (epoch ms) saat pengingat terakhir dicatat; berubah = deadline diundur/dimajukan. */
  deadlineTs?: number;
}

/** Parsing "72,24" -> [72, 24] (unik, positif, urut menurun). Kosong/invalid -> default. */
export function parseReminderStages(raw: string | undefined): number[] {
  const stages = (raw || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const unique = Array.from(new Set(stages)).sort((a, b) => b - a);
  return unique.length > 0 ? unique : [...DEFAULT_REMINDER_STAGES_HOURS];
}

/** Label tahap: 72 -> "H-3", 24 -> "H-1", 6 -> "6 jam". */
export function stageLabel(hours: number): string {
  return hours % 24 === 0 ? `H-${hours / 24}` : `${hours} jam`;
}

/** Durasi jendela tahap untuk kalimat pesan: 72 -> "3 hari", 24 -> "24 jam". */
export function stageWindowText(hours: number): string {
  return hours >= 48 && hours % 24 === 0 ? `${hours / 24} hari` : `${hours} jam`;
}

/** Sisa waktu yang mudah dibaca: "2 hari 5 jam lagi", "3 jam 10 menit lagi", "45 menit lagi". */
export function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(1, Math.floor(ms / 60000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return hours > 0 ? `${days} hari ${hours} jam lagi` : `${days} hari lagi`;
  if (hours > 0) return minutes > 0 ? `${hours} jam ${minutes} menit lagi` : `${hours} jam lagi`;
  return `${minutes} menit lagi`;
}

/**
 * Tahap yang sudah dikirim untuk entry tracker. Entry lama dengan `h1Notified: true`
 * (tanpa `notifiedStages`) dianggap sudah menerima pengingat terakhir, jadi semua tahap
 * ditandai terkirim supaya tidak ada pengingat ulang.
 */
export function getNotifiedStages(tracked: TrackedAssignment, stages: number[]): number[] {
  if (Array.isArray(tracked.notifiedStages)) return tracked.notifiedStages;
  return tracked.h1Notified ? [...stages] : [];
}

/**
 * Pilih tahap pengingat untuk sisa waktu `diffMs`: tahap terkecil yang jendelanya
 * memuat sisa waktu (misal sisa 30 jam -> 72; sisa 10 jam -> 24). null jika deadline
 * sudah lewat, belum masuk jendela mana pun, atau tahap itu sudah dikirim.
 */
export function selectReminderStage(diffMs: number, stages: number[], notified: number[]): number | null {
  if (!(diffMs > 0)) return null;
  const inWindow = stages.filter((s) => diffMs <= s * HOUR_MS);
  if (inWindow.length === 0) return null;
  const stage = Math.min(...inWindow);
  return notified.includes(stage) ? null : stage;
}

export interface ReminderEntry {
  assignment: AssignmentInfo;
  deadline: Date;
  remainingMs: number;
}

/**
 * Tentukan pengingat yang harus dikirim, dikelompokkan per tahap, dan perbarui
 * entry tracker (mutasi) untuk tahap yang dikirim.
 * Saat tahap S dikirim, tahap yang lebih besar ikut ditandai (tidak dikirim mundur).
 * Jika deadlineTs berubah dari yang tercatat, catatan tahap direset.
 */
export function planReminders(
  items: Array<{ assignment: AssignmentInfo; tracked: TrackedAssignment; deadline: Date | null }>,
  stages: number[],
  now: Date
): { byStage: Map<number, ReminderEntry[]>; changed: boolean } {
  const byStage = new Map<number, ReminderEntry[]>();
  let changed = false;

  for (const { assignment, tracked, deadline } of items) {
    if (!deadline) continue;
    const deadlineTs = deadline.getTime();

    if (typeof assignment.deadlineTs === 'number') {
      if (typeof tracked.deadlineTs === 'number' && tracked.deadlineTs !== assignment.deadlineTs) {
        tracked.notifiedStages = [];
        tracked.h1Notified = false;
        changed = true;
      }
      if (tracked.deadlineTs !== assignment.deadlineTs) {
        tracked.deadlineTs = assignment.deadlineTs;
        changed = true;
      }
    }

    const notified = getNotifiedStages(tracked, stages);
    const remainingMs = deadlineTs - now.getTime();
    const stage = selectReminderStage(remainingMs, stages, notified);
    if (stage === null) continue;

    const list = byStage.get(stage) ?? [];
    list.push({ assignment, deadline, remainingMs });
    byStage.set(stage, list);

    const updated = new Set([...notified, ...stages.filter((s) => s >= stage)]);
    tracked.notifiedStages = Array.from(updated).sort((a, b) => b - a);
    // Tetap isi field lama supaya kompatibel jika kode lama dijalankan lagi
    if (stage === Math.min(...stages)) tracked.h1Notified = true;
    changed = true;
  }

  for (const list of byStage.values()) {
    list.sort((a, b) => a.remainingMs - b.remainingMs);
  }
  return { byStage, changed };
}
