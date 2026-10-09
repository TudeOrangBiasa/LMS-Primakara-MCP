import type { WASocket } from '@whiskeysockets/baileys';
import type { AssignmentInfo } from '../types/index.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { getPendingAssignments, MoodleTokenError } from './moodleRest.js';
import { decryptUserToken, isMultiUserActive } from './userAuth.js';
import {
  listUsers,
  readUserTugas,
  updateUser,
  userTrackerPath,
  writeUserTugas,
  type LinkedUser,
  type UserTugasCache,
} from './userStore.js';
import { checkUserAssignmentAlerts } from './notificationService.js';

/** Cache .tugas dianggap segar selama ini (tidak memanggil LMS). */
export const TUGAS_CACHE_FRESH_MS = 10 * 60 * 1000;
/** Batas refresh manual per user (anti spam ke LMS). */
export const MANUAL_REFRESH_MIN_MS = 5 * 60 * 1000;

export const EXPIRED_MESSAGE =
  'Sesi LMS pribadi kamu sudah tidak berlaku (token kedaluwarsa atau dicabut). Ketik *.login* di chat ini untuk menghubungkan lagi. ' +
  'Sementara itu .tugas memakai data akun bersama.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let sleepImpl: (ms: number) => Promise<unknown> = sleep;

/** Hanya untuk test. */
export function setSleepForTests(fn: ((ms: number) => Promise<unknown>) | null): void {
  sleepImpl = fn ?? sleep;
}

export type SyncResult =
  | { ok: true; data: UserTugasCache }
  | { ok: false; expired: boolean; error: string };

/** Ambil tugas user dari LMS pakai token-nya, simpan cache. Token tidak valid -> status expired. */
export async function syncUser(user: LinkedUser, sock?: WASocket): Promise<SyncResult> {
  let token: string;
  try {
    token = decryptUserToken(user);
  } catch (err) {
    const error = `Gagal dekripsi token: ${err instanceof Error ? err.message : String(err)}`;
    await updateUser(user.pnJid, { lastError: error });
    return { ok: false, expired: false, error };
  }

  try {
    const pendingAssignments: AssignmentInfo[] = await getPendingAssignments(token);
    const data: UserTugasCache = { scrapedAt: new Date().toISOString(), pendingAssignments };
    await writeUserTugas(user.moodleUserId, data);
    await updateUser(user.pnJid, { lastSyncAt: data.scrapedAt, lastError: undefined, status: 'active' });
    return { ok: true, data };
  } catch (err) {
    if (err instanceof MoodleTokenError) {
      const updated = await updateUser(user.pnJid, { status: 'expired', lastError: err.errorcode });
      logger.warn({ pnJid: user.pnJid, code: err.errorcode }, 'Token LMS user tidak berlaku lagi');
      if (sock && updated && !updated.expiredNotified) {
        try {
          await sock.sendMessage(user.pnJid, { text: EXPIRED_MESSAGE });
          await updateUser(user.pnJid, { expiredNotified: true });
        } catch (sendErr) {
          logger.error({ err: sendErr }, 'Gagal mengirim DM token kedaluwarsa');
        }
      }
      return { ok: false, expired: true, error: err.errorcode };
    }
    const error = err instanceof Error ? err.message : String(err);
    await updateUser(user.pnJid, { lastError: error });
    return { ok: false, expired: false, error };
  }
}

/**
 * Data .tugas untuk user: pakai cache jika masih segar atau baru saja di-refresh,
 * selain itu ambil dari LMS (dibatasi MANUAL_REFRESH_MIN_MS per user).
 */
export async function getUserTugas(
  user: LinkedUser,
  sock?: WASocket,
  now: number = Date.now()
): Promise<{ data: UserTugasCache | null; error?: string; expired?: boolean }> {
  const cached = await readUserTugas(user.moodleUserId);
  const cacheAge = cached ? now - Date.parse(cached.scrapedAt) : Infinity;
  const lastManual = user.lastManualRefreshAt ? now - Date.parse(user.lastManualRefreshAt) : Infinity;

  if (cached && (cacheAge < TUGAS_CACHE_FRESH_MS || lastManual < MANUAL_REFRESH_MIN_MS)) {
    return { data: cached };
  }

  await updateUser(user.pnJid, { lastManualRefreshAt: new Date(now).toISOString() });
  const res = await syncUser(user, sock);
  if (res.ok) return { data: res.data };
  return { data: cached, error: res.error, expired: res.expired };
}

let running = false;

/**
 * Sinkron semua user aktif SATU PER SATU dengan jeda (config.userSyncStaggerMs + jitter),
 * lalu kirim pengingat per user via DM. Tidak pernah paralel.
 */
export async function syncAllUsers(sock?: WASocket): Promise<{ synced: number; failed: number }> {
  if (!isMultiUserActive()) return { synced: 0, failed: 0 };
  if (running) {
    logger.warn('Sinkron per user sebelumnya masih berjalan, giliran ini dilewati.');
    return { synced: 0, failed: 0 };
  }
  running = true;
  let synced = 0;
  let failed = 0;
  try {
    const users = (await listUsers()).filter((u) => u.status === 'active');
    for (let i = 0; i < users.length; i++) {
      if (i > 0) {
        const jitter = Math.floor(Math.random() * Math.min(15000, config.userSyncStaggerMs / 2));
        await sleepImpl(config.userSyncStaggerMs + jitter);
      }
      const user = users[i];
      const res = await syncUser(user, sock);
      if (res.ok) {
        synced++;
        if (sock) await runUserAlerts(sock, user, res.data.pendingAssignments);
      } else {
        failed++;
      }
    }
  } finally {
    running = false;
  }
  logger.info({ synced, failed }, 'Sinkron tugas per user selesai.');
  return { synced, failed };
}

async function runUserAlerts(sock: WASocket, user: LinkedUser, assignments: AssignmentInfo[]): Promise<void> {
  try {
    await checkUserAssignmentAlerts(sock, assignments, {
      trackerPath: userTrackerPath(user.moodleUserId),
      target: user.pnJid,
    });
  } catch (err) {
    logger.error({ err, pnJid: user.pnJid }, 'Gagal memproses pengingat per user');
  }
}

/** Cek pengingat per user dari CACHE saja (dipanggil tiap jam, tanpa request ke LMS). */
export async function checkAllUserReminders(sock: WASocket): Promise<void> {
  if (!isMultiUserActive()) return;
  for (const user of await listUsers()) {
    if (user.status !== 'active') continue;
    const cached = await readUserTugas(user.moodleUserId);
    if (cached) await runUserAlerts(sock, user, cached.pendingAssignments);
  }
}
