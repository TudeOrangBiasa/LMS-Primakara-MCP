import type { AssignmentInfo } from '../types/index.js';

/**
 * Salinan logika `scraper/src/moodleEvents.ts` untuk dipakai bot (beda tsconfig rootDir).
 * Test `test/moodleRest.test.ts` memastikan hasilnya sama dengan versi scraper.
 */
export interface MoodleActionEvent {
  id: number;
  name: string;
  activityname?: string;
  modulename?: string;
  eventtype?: string;
  timesort: number;
  url?: string;
  viewurl?: string;
  course?: { id?: number; fullname?: string; shortname?: string };
  action?: { name?: string; url?: string; actionable?: boolean };
}

const DEADLINE_TIMEZONE = 'Asia/Makassar';
const WITA_OFFSET_SEC = 8 * 60 * 60;
const EXCLUDED_EVENT_TYPES = new Set(['open', 'gradingdue']);

export function startOfTodayWitaSeconds(nowMs: number = Date.now()): number {
  const nowSec = Math.floor(nowMs / 1000);
  return Math.floor((nowSec + WITA_OFFSET_SEC) / 86400) * 86400 - WITA_OFFSET_SEC;
}

export function formatDeadline(timestampSec: number): string {
  const formatted = new Date(timestampSec * 1000).toLocaleString('id-ID', {
    timeZone: DEADLINE_TIMEZONE,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${formatted} WITA`;
}

export function mapMoodleActionEvents(events: MoodleActionEvent[]): AssignmentInfo[] {
  if (!Array.isArray(events)) return [];
  return events
    .filter((ev) => ev && typeof ev.timesort === 'number')
    .filter((ev) => !EXCLUDED_EVENT_TYPES.has(ev.eventtype || ''))
    .sort((a, b) => a.timesort - b.timesort)
    .map((ev) => {
      const info: AssignmentInfo = {
        nama: (ev.activityname || ev.name || '').trim(),
        course: (ev.course?.fullname || ev.course?.shortname || '').trim(),
        deadline: formatDeadline(ev.timesort),
        deadlineTs: ev.timesort * 1000,
      };
      const url = ev.url || ev.viewurl || ev.action?.url;
      if (url) info.url = url;
      return info;
    })
    .filter((a) => a.nama.length > 0);
}
