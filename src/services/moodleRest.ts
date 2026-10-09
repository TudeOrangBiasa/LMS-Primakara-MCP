import { config } from '../config/index.js';
import { mapMoodleActionEvents, startOfTodayWitaSeconds, type MoodleActionEvent } from './moodleEvents.js';
import type { AssignmentInfo } from '../types/index.js';

/**
 * Klien REST web service Moodle untuk token per user.
 * Token user setara akses app Moodle (bisa kumpul tugas, kirim pesan, dll.), jadi bot
 * HANYA boleh memanggil fungsi baca di daftar ini.
 */
export const ALLOWED_FUNCTIONS = new Set([
  'core_webservice_get_site_info',
  'core_calendar_get_action_events_by_timesort',
]);

/** Error yang berarti token tidak berlaku lagi (user harus .login ulang). */
const TOKEN_ERROR_CODES = new Set(['invalidtoken', 'invalidtokensession', 'usernotfullysetup', 'suspended']);

export class MoodleTokenError extends Error {
  constructor(public readonly errorcode: string, message: string) {
    super(message);
  }
}

export class MoodleWsError extends Error {
  constructor(public readonly errorcode: string, message: string) {
    super(message);
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

let fetchImpl: FetchLike = (url, init) => fetch(url, init);

/** Hanya untuk test: ganti implementasi fetch. */
export function setFetchForTests(fn: FetchLike | null): void {
  fetchImpl = fn ?? ((url, init) => fetch(url, init));
}

function flattenArgs(args: Record<string, string | number | boolean>, params: URLSearchParams): void {
  for (const [k, v] of Object.entries(args)) {
    params.append(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
}

export async function callWs<T>(
  token: string,
  wsfunction: string,
  args: Record<string, string | number | boolean> = {},
  timeoutMs = 20000
): Promise<T> {
  if (!ALLOWED_FUNCTIONS.has(wsfunction)) {
    throw new Error(`Fungsi Moodle tidak diizinkan: ${wsfunction}`);
  }
  const params = new URLSearchParams();
  params.append('wstoken', token);
  params.append('wsfunction', wsfunction);
  params.append('moodlewsrestformat', 'json');
  flattenArgs(args, params);

  const res = await fetchImpl(`${config.lmsUrl}/webservice/rest/server.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new MoodleWsError(`http${res.status}`, `HTTP ${res.status} dari LMS`);
  }
  const json = (await res.json()) as { exception?: string; errorcode?: string; message?: string } | T;
  if (json && typeof json === 'object' && 'exception' in json && (json as { exception?: string }).exception) {
    const err = json as { errorcode?: string; message?: string };
    const code = err.errorcode || 'unknown';
    const msg = err.message || code;
    if (TOKEN_ERROR_CODES.has(code)) throw new MoodleTokenError(code, msg);
    throw new MoodleWsError(code, msg);
  }
  return json as T;
}

export interface SiteInfo {
  userid: number;
  fullname: string;
  username: string;
  siteurl?: string;
}

export function getSiteInfo(token: string): Promise<SiteInfo> {
  return callWs<SiteInfo>(token, 'core_webservice_get_site_info');
}

/** Tugas pending milik pemilik token (Moodle hanya mengembalikan yang masih perlu dikerjakan user itu). */
export async function getPendingAssignments(token: string, nowMs: number = Date.now()): Promise<AssignmentInfo[]> {
  const res = await callWs<{ events?: MoodleActionEvent[] }>(token, 'core_calendar_get_action_events_by_timesort', {
    timesortfrom: startOfTodayWitaSeconds(nowMs),
    limitnum: 50,
  });
  return mapMoodleActionEvents(res.events || []);
}
