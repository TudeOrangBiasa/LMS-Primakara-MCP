import type { AssignmentInfo } from "./types.js";

/**
 * Bentuk (sebagian) event dari web service Moodle
 * `core_calendar_get_action_events_by_timesort`.
 * Hanya field yang dipakai yang didefinisikan, sisanya diabaikan.
 */
export interface MoodleActionEvent {
  id: number;
  name: string;
  activityname?: string;
  modulename?: string;
  eventtype?: string;
  timesort: number; // detik (epoch)
  timestart?: number;
  overdue?: boolean;
  url?: string;
  viewurl?: string;
  course?: {
    id?: number;
    fullname?: string;
    shortname?: string;
  };
  action?: {
    name?: string;
    url?: string;
    actionable?: boolean;
  };
}

/** Zona waktu tampilan deadline (WITA, tanpa DST). */
export const DEADLINE_TIMEZONE = "Asia/Makassar";
const WITA_OFFSET_SEC = 8 * 60 * 60;

/**
 * Event yang bukan "tenggat" bagi mahasiswa:
 * - open: waktu kuis/aktivitas dibuka (bukan deadline)
 * - gradingdue: pengingat penilaian untuk dosen
 */
const EXCLUDED_EVENT_TYPES = new Set(["open", "gradingdue"]);

/**
 * Awal hari ini (00:00 WITA) dalam detik epoch, dipakai sebagai `timesortfrom`
 * supaya tugas yang deadline-nya nanti malam tetap ikut terambil.
 */
export function startOfTodayWitaSeconds(nowMs: number = Date.now()): number {
  const nowSec = Math.floor(nowMs / 1000);
  return Math.floor((nowSec + WITA_OFFSET_SEC) / 86400) * 86400 - WITA_OFFSET_SEC;
}

/**
 * Format timestamp (detik) ke string deadline bahasa Indonesia, WITA.
 * Contoh: "Jumat, 9 Oktober 2026 pukul 23.59 WITA".
 * Format ini juga tetap bisa dibaca oleh parseDeadline() di bot.
 */
export function formatDeadline(timestampSec: number): string {
  const formatted = new Date(timestampSec * 1000).toLocaleString("id-ID", {
    timeZone: DEADLINE_TIMEZONE,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${formatted} WITA`;
}

/**
 * Ubah daftar action event Moodle menjadi AssignmentInfo.
 *
 * Catatan pemilihan event: Moodle hanya mengembalikan "action event" yang masih
 * perlu ditindaklanjuti user (tugas yang sudah dikumpulkan / aktivitas yang sudah
 * selesai otomatis tidak ikut). Event dengan `action.actionable === false`
 * (misal tugas belum dibuka) tetap disimpan karena masih termasuk tugas pending.
 */
export function mapMoodleActionEvents(events: MoodleActionEvent[]): AssignmentInfo[] {
  if (!Array.isArray(events)) return [];

  return events
    .filter((ev) => ev && typeof ev.timesort === "number")
    .filter((ev) => !EXCLUDED_EVENT_TYPES.has(ev.eventtype || ""))
    .sort((a, b) => a.timesort - b.timesort)
    .map((ev) => {
      const info: AssignmentInfo = {
        nama: (ev.activityname || ev.name || "").trim(),
        course: (ev.course?.fullname || ev.course?.shortname || "").trim(),
        deadline: formatDeadline(ev.timesort),
        deadlineTs: ev.timesort * 1000,
      };
      const url = ev.url || ev.viewurl || ev.action?.url;
      if (url) info.url = url;
      return info;
    })
    .filter((a) => a.nama.length > 0);
}
