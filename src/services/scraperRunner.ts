import fsSync from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { logger } from '../utils/logger.js';
import { SCRAPER_DIR } from '../utils/paths.js';
import { createSerialQueue } from '../utils/serial.js';

const execFileAsync = promisify(execFile);
const LOCAL_TSX = path.resolve(SCRAPER_DIR, 'node_modules/.bin/tsx');

// Hanya satu proses scraper (Chrome) pada satu waktu: hemat RAM VM dan
// mencegah dua proses login/menulis session.json bersamaan.
const scraperQueue = createSerialQueue();

/** Ambil pesan error ringkas dari output scraper (baris "Fatal Error: ..."). */
export function summarizeScraperError(err: unknown, timeoutMs: number): string {
  const e = err as { killed?: boolean; signal?: string; code?: number | string; stderr?: string; stdout?: string };
  if (e?.killed || e?.signal === 'SIGTERM') {
    return `Proses scraper melebihi batas waktu (${Math.round(timeoutMs / 1000)} detik).`;
  }
  const output = `${e?.stderr || ''}\n${e?.stdout || ''}`;
  const fatal = output.match(/Fatal Error:\s*(.+)/);
  if (fatal) return fatal[1].trim();
  return `Scraper berhenti dengan error (kode ${e?.code ?? '?'}). Cek log server untuk detail.`;
}

/**
 * Jalankan `scraper/src/scraper.ts` dengan argumen tertentu.
 * Memakai tsx lokal (tanpa overhead npx) jika tersedia.
 * Error dilempar dengan pesan ringkas (aman ditampilkan di WhatsApp); detail ada di log.
 */
export function runScraper(args: string[], timeoutMs: number): Promise<void> {
  return scraperQueue(async () => {
    const [cmd, cmdArgs] = fsSync.existsSync(LOCAL_TSX)
      ? [LOCAL_TSX, ['src/scraper.ts', ...args]]
      : ['npx', ['tsx', 'src/scraper.ts', ...args]];
    try {
      await execFileAsync(cmd, cmdArgs, { cwd: SCRAPER_DIR, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    } catch (err) {
      const e = err as { stderr?: string; code?: number | string };
      logger.error({ code: e?.code, stderr: e?.stderr?.slice(-2000) }, 'Proses scraper gagal');
      throw new Error(summarizeScraperError(err, timeoutMs));
    }
  });
}
