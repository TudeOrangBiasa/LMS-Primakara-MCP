import type { WASocket } from '@whiskeysockets/baileys';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { refreshLMSData } from './lmsService.js';
import { checkAllAssignmentAlerts } from './notificationService.js';
import { syncAndNotifyMateri } from './materiService.js';
import { isMultiUserActive, getTokenKey } from './userAuth.js';
import { syncAllUsers, checkAllUserReminders } from './userSync.js';

let updateTimer: NodeJS.Timeout | null = null;
let deadlineTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let userSyncTimer: NodeJS.Timeout | null = null;
let userStartupTimer: NodeJS.Timeout | null = null;
let syncRunning = false;

/** Sinkron tugas per user (login pribadi): berkala + pengingat per jam dari cache. */
function startUserScheduler(sock: WASocket | undefined, intervalMs: number): void {
  if (!config.multiUserEnabled) return;
  if (!isMultiUserActive()) {
    logger.error(`MULTI_USER_ENABLED=true tapi fitur dimatikan: ${getTokenKey().error}`);
    return;
  }
  logger.info(`Login per user aktif: sinkron tugas pribadi tiap ${config.autoUpdateHours} jam, jeda antar user ${config.userSyncStaggerMs} ms.`);
  const run = () =>
    syncAllUsers(sock).catch((err) => logger.error({ err }, 'Scheduler: gagal sinkron tugas per user.'));
  userSyncTimer = setInterval(run, intervalMs);
  // Mulai 2 menit setelah startup supaya tidak bertabrakan dengan sinkron akun bersama
  userStartupTimer = setTimeout(() => {
    userStartupTimer = null;
    run();
  }, 2 * 60 * 1000);
}

export function startScheduler(sock?: WASocket): void {
  stopScheduler();

  const intervalMs = config.autoUpdateHours * 60 * 60 * 1000;
  logger.info(`Scheduler auto-update LMS aktif: setiap ${config.autoUpdateHours} jam.`);

  // Scheduler sinkronisasi berkala (default 12 jam)
  updateTimer = setInterval(async () => {
    if (syncRunning) {
      logger.warn('Scheduler: Sinkronisasi sebelumnya masih berjalan, giliran ini dilewati.');
      return;
    }
    syncRunning = true;
    logger.info('Scheduler: Memulai sinkronisasi otomatis LMS...');
    try {
      const result = await refreshLMSData();
      if (result.success) {
        logger.info('Scheduler: Sinkronisasi otomatis LMS berhasil.');
        if (sock && result.data) {
          await checkAllAssignmentAlerts(sock, result.data);
        }
        // Fitur materi: cek materi baru setelah sinkronisasi (jika diaktifkan)
        if (sock && config.materiEnabled) {
          const materi = await syncAndNotifyMateri(sock);
          if (!materi.success) {
            logger.error({ error: materi.error }, 'Scheduler: Gagal sinkronisasi materi LMS.');
          }
        }
      } else {
        logger.error({ error: result.error }, 'Scheduler: Gagal sinkronisasi data LMS.');
      }
    } catch (err) {
      logger.error({ err }, 'Scheduler: Terjadi error tidak terduga saat sinkronisasi.');
    } finally {
      syncRunning = false;
    }
  }, intervalMs);

  // Scheduler pengecekan H-1 deadline setiap 1 jam
  if (sock) {
    const HOURLY_MS = 60 * 60 * 1000;
    deadlineTimer = setInterval(async () => {
      try {
        await checkAllAssignmentAlerts(sock);
        await checkAllUserReminders(sock);
      } catch (err) {
        logger.error({ err }, 'Scheduler: Error saat pengecekan pengingat H-1 deadline.');
      }
    }, HOURLY_MS);

    // Cek satu kali saat startup setelah bot siap
    startupTimer = setTimeout(async () => {
      startupTimer = null;
      try {
        await checkAllAssignmentAlerts(sock);
      } catch (err) {
        logger.error({ err }, 'Scheduler: Error saat inisial alert check.');
      }
    }, 5000);
  }

  startUserScheduler(sock, intervalMs);
}

export function stopScheduler(): void {
  if (updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
  if (deadlineTimer) {
    clearInterval(deadlineTimer);
    deadlineTimer = null;
  }
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (userSyncTimer) {
    clearInterval(userSyncTimer);
    userSyncTimer = null;
  }
  if (userStartupTimer) {
    clearTimeout(userStartupTimer);
    userStartupTimer = null;
  }
  logger.info('Scheduler LMS dinonaktifkan.');
}

