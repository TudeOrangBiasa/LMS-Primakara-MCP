import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { WASocket, AnyMessageContent } from '@whiskeysockets/baileys';
import type { MateriData, MateriDownloadResult, MateriItem } from '../types/index.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { sendNotification } from './notificationService.js';
import {
  buildMateriOutgoing,
  markMateriSeen,
  planMateriNotifications,
  type MateriOutgoing,
  type MateriTracker,
} from './materiDiff.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');
const SCRAPER_DIR = path.resolve(BOT_ROOT, 'scraper');
const STORAGE_DIR = path.resolve(SCRAPER_DIR, 'storage');

const MATERI_DATA_PATH = path.resolve(STORAGE_DIR, 'materi-latest.json');
const MATERI_TRACKER_PATH = path.resolve(STORAGE_DIR, 'materi-tracker.json');
const MATERI_FILES_DIR = path.resolve(STORAGE_DIR, 'materi-files');
const MATERI_ONDEMAND_DIR = path.resolve(STORAGE_DIR, 'materi-ondemand');
const MATERI_DOWNLOAD_RESULT_PATH = path.resolve(STORAGE_DIR, 'materi-download.json');

const MATERI_SCRAPE_TIMEOUT_MS = 10 * 60 * 1000;
const MATERI_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

let materiJobRunning = false;

export interface MateriSyncResult {
  success: boolean;
  baseline?: boolean;
  total?: number;
  sent?: number;
  remaining?: number;
  error?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function getCachedMateriData(): Promise<MateriData | null> {
  try {
    if (!fsSync.existsSync(MATERI_DATA_PATH)) return null;
    return JSON.parse(await fs.readFile(MATERI_DATA_PATH, 'utf-8')) as MateriData;
  } catch (err) {
    logger.error({ err }, 'Gagal membaca cache materi:');
    return null;
  }
}

async function loadMateriTracker(): Promise<MateriTracker | null> {
  try {
    if (!fsSync.existsSync(MATERI_TRACKER_PATH)) return null;
    const parsed = JSON.parse(await fs.readFile(MATERI_TRACKER_PATH, 'utf-8')) as MateriTracker;
    return Array.isArray(parsed?.seenKeys) ? parsed : null;
  } catch (err) {
    logger.error({ err }, 'Gagal membaca materi-tracker.json:');
    return null;
  }
}

async function saveMateriTracker(tracker: MateriTracker): Promise<void> {
  await fs.mkdir(path.dirname(MATERI_TRACKER_PATH), { recursive: true });
  await fs.writeFile(MATERI_TRACKER_PATH, JSON.stringify(tracker, null, 2), 'utf-8');
}

function toMessageContent(out: MateriOutgoing): AnyMessageContent {
  if (out.kind === 'document') {
    return {
      document: { url: out.path },
      fileName: out.fileName,
      mimetype: out.mimetype,
      caption: out.caption,
    };
  }
  return { text: out.text };
}

/**
 * Jalankan scraper mode materi (katalog + unduh file materi baru).
 */
async function runMateriScraper(): Promise<MateriData> {
  const args = [
    'tsx',
    'src/scraper.ts',
    '--materi',
    '--data',
    MATERI_DATA_PATH,
    '--known',
    MATERI_TRACKER_PATH,
    '--files-dir',
    MATERI_FILES_DIR,
    '--max-per-run',
    String(config.materiMaxPerRun),
    '--max-mb',
    String(config.materiMaxMb),
  ];
  await execFileAsync('npx', args, { cwd: SCRAPER_DIR, timeout: MATERI_SCRAPE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 });
  const data = await getCachedMateriData();
  if (!data) throw new Error('Scraper materi selesai tetapi file data tidak ditemukan.');
  return data;
}

/**
 * Sinkronisasi materi: scrape, lalu kirim materi baru ke grup ter-ACC.
 * Run pertama (tracker belum ada) hanya mencatat semua materi tanpa mengirim (baseline).
 */
export async function syncAndNotifyMateri(sock: WASocket): Promise<MateriSyncResult> {
  if (materiJobRunning) {
    return { success: false, error: 'Proses materi lain sedang berjalan, silakan tunggu.' };
  }
  materiJobRunning = true;

  try {
    logger.info('Menjalankan sinkronisasi materi LMS...');
    const data = await runMateriScraper();
    const tracker = await loadMateriTracker();
    const plan = planMateriNotifications(data.items, tracker, config.materiMaxPerRun);

    if (plan.baseline) {
      await saveMateriTracker(markMateriSeen(null, data.items.map((i) => i.key)));
      logger.info(`Materi baseline: ${data.items.length} materi dicatat tanpa dikirim.`);
      return { success: true, baseline: true, total: data.items.length, sent: 0, remaining: 0 };
    }

    let current = tracker;
    let sent = 0;
    for (const item of plan.toSend) {
      const out = buildMateriOutgoing(item, config.materiMaxMb);
      await sendNotification(sock, toMessageContent(out));
      sent++;
      // Tandai terlihat setelah dikirim (juga untuk file yang gagal/terlalu besar, supaya tidak spam ulang)
      current = markMateriSeen(current, [item.key]);
      await saveMateriTracker(current);
      if (out.kind === 'document') await fs.unlink(out.path).catch(() => {});
      if (config.materiSendDelayMs > 0) await sleep(config.materiSendDelayMs);
    }

    if (plan.remaining > 0) {
      await sendNotification(
        sock,
        `Masih ada ${plan.remaining} materi baru lainnya di LMS. Akan dikirim pada sinkronisasi berikutnya.`
      );
    }

    if (data.errors.length > 0) {
      logger.warn({ errors: data.errors.slice(0, 10) }, `Sinkronisasi materi: ${data.errors.length} error saat scraping.`);
    }
    logger.info(`Sinkronisasi materi selesai: ${sent} dikirim, ${plan.remaining} ditunda.`);
    return { success: true, baseline: false, total: data.items.length, sent, remaining: plan.remaining };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err }, 'Gagal sinkronisasi materi LMS:');
    return { success: false, error: errMsg };
  } finally {
    materiJobRunning = false;
  }
}

/**
 * Unduh satu file materi on-demand (perintah .materi kirim).
 */
export async function downloadMateriItem(item: MateriItem): Promise<MateriItem> {
  if (item.type !== 'file' || !item.fileurl) return item;
  if (materiJobRunning) {
    throw new Error('Proses materi lain sedang berjalan, silakan coba lagi sebentar.');
  }
  materiJobRunning = true;

  try {
    await fs.rm(MATERI_ONDEMAND_DIR, { recursive: true, force: true }).catch(() => {});
    const args = [
      'tsx',
      'src/scraper.ts',
      '--materi-download',
      item.fileurl,
      '--data',
      MATERI_DOWNLOAD_RESULT_PATH,
      '--files-dir',
      MATERI_ONDEMAND_DIR,
      '--max-mb',
      String(config.materiMaxMb),
    ];
    // Exit code 1 = gagal unduh; hasil tetap dibaca dari file JSON
    await execFileAsync('npx', args, { cwd: SCRAPER_DIR, timeout: MATERI_DOWNLOAD_TIMEOUT_MS }).catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err }, 'Scraper unduh materi selesai dengan error');
    });

    let result: MateriDownloadResult = { status: 'failed', error: 'Hasil unduhan tidak ditemukan' };
    if (fsSync.existsSync(MATERI_DOWNLOAD_RESULT_PATH)) {
      result = JSON.parse(await fs.readFile(MATERI_DOWNLOAD_RESULT_PATH, 'utf-8')) as MateriDownloadResult;
      await fs.unlink(MATERI_DOWNLOAD_RESULT_PATH).catch(() => {});
    }

    return {
      ...item,
      filename: result.filename || item.filename,
      filesize: result.filesize ?? item.filesize,
      mimetype: result.mimetype || item.mimetype,
      timemodified: result.timemodified ?? item.timemodified,
      download: { status: result.status, localPath: result.localPath, error: result.error },
    };
  } finally {
    materiJobRunning = false;
  }
}

export { toMessageContent as materiMessageContent };
