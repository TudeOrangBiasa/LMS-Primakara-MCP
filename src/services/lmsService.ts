import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { LMSData } from '../types/index.js';
import { logger } from '../utils/logger.js';
import { getUser, getUserPaths, getDecryptedPassword } from './userStore.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');

const DEFAULT_CACHE_PATH = path.resolve(BOT_ROOT, 'scraper/storage/lms-latest.json');
const SCRAPER_DIR = path.resolve(BOT_ROOT, 'scraper');

const activeUserScrapes = new Set<string>();

const HARI_ORDER = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];

/**
 * Baca data dari cache file LMS milik user atau fallback default.
 */
export async function getCachedLMSData(jid?: string): Promise<LMSData | null> {
  try {
    const targetPath = jid ? getUserPaths(jid).dataFile : DEFAULT_CACHE_PATH;
    if (!fsSync.existsSync(targetPath)) {
      return null;
    }
    const raw = await fs.readFile(targetPath, 'utf-8');
    return JSON.parse(raw) as LMSData;
  } catch (err) {
    logger.error({ err, jid }, 'Gagal membaca cache LMS:');
    return null;
  }
}

/**
 * Validasi kredensial login LMS user via SSO Primakara.
 */
export async function verifyUserLogin(
  username: string,
  plainPassword: string,
  jid?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const args = ['tsx', 'src/scraper.ts', '--username', username, '--password', plainPassword, '--check-only'];
    if (jid) {
      const paths = getUserPaths(jid);
      args.push('--session', paths.sessionFile);
    }

    await execFileAsync('npx', args, {
      cwd: SCRAPER_DIR,
      timeout: 120000,
    });

    return { success: true };
  } catch (err: any) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: errMsg, username }, 'Verifikasi kredensial LMS gagal');

    if (err?.killed || err?.signal === 'SIGTERM' || errMsg.includes('timed out') || errMsg.includes('ETIMEDOUT')) {
      return { success: false, error: 'Koneksi ke server LMS/SSO timeout (proses terlalu lama). Silakan coba lagi.' };
    }

    return { success: false, error: 'Email atau password SSO LMS salah.' };
  }
}

/**
 * Jalankan scraper untuk memperbarui data LMS user tertentu atau default.
 */
export async function refreshLMSData(
  jid?: string
): Promise<{ success: boolean; data?: LMSData; error?: string }> {
  const lockKey = jid || 'global';
  if (activeUserScrapes.has(lockKey)) {
    return { success: false, error: 'Proses sinkronisasi LMS sedang berjalan, silakan tunggu sebentar.' };
  }

  activeUserScrapes.add(lockKey);
  logger.info({ jid: lockKey }, 'Menjalankan sinkronisasi data LMS...');

  try {
    const args = ['tsx', 'src/scraper.ts'];

    if (jid) {
      const user = await getUser(jid);
      if (!user) {
        return { success: false, error: 'Akun Anda belum terdaftar. Silakan login terlebih dahulu.' };
      }
      const plainPassword = getDecryptedPassword(user);
      const paths = getUserPaths(jid);

      args.push(
        '--username',
        user.username,
        '--password',
        plainPassword,
        '--session',
        paths.sessionFile,
        '--data',
        paths.dataFile
      );
    }

    await execFileAsync('npx', args, {
      cwd: SCRAPER_DIR,
      timeout: 180000,
    });

    const data = await getCachedLMSData(jid);
    if (!data) {
      throw new Error('Scraper selesai tetapi file data tidak ditemukan.');
    }

    logger.info({ jid: lockKey }, 'Sinkronisasi data LMS berhasil.');
    return { success: true, data };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err, jid: lockKey }, 'Gagal menjalankan scraper LMS:');
    return { success: false, error: errMsg };
  } finally {
    activeUserScrapes.delete(lockKey);
  }
}


function cleanCourseName(fullName: string): string {
  const parts = fullName.split('-');
  if (parts.length > 1) {
    return parts[0].trim();
  }
  return fullName.replace(/\(.*?\)/g, '').trim();
}

/**
 * Format data jadwal untuk tampilan WhatsApp.
 */
export function formatJadwalMessage(data: LMSData, filterHari?: string): string {
  const normalizedFilter = filterHari ? filterHari.toLowerCase().trim() : '';

  const hariIniIndex = new Date().getDay();
  const hariIniName = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'][hariIniIndex];

  let targetHari: string | null = null;
  let showAll = false;

  if (!normalizedFilter || normalizedFilter === 'hari ini' || normalizedFilter === 'today') {
    targetHari = hariIniName;
  } else if (normalizedFilter === 'semua' || normalizedFilter === 'all') {
    showAll = true;
  } else if (HARI_ORDER.map((h) => h.toLowerCase()).includes(normalizedFilter)) {
    targetHari = normalizedFilter;
  } else {
    return [
      '*FORMAT PERINTAH JADWAL*',
      '--------------------------------',
      'Gunakan format berikut:',
      '- .jadwal (jadwal hari ini)',
      '- .jadwal semua (seluruh jadwal)',
      '- .jadwal [hari] (contoh: .jadwal senin)',
    ].join('\n');
  }

  if (!showAll && targetHari && (targetHari === 'sabtu' || targetHari === 'minggu')) {
    return [
      '*JADWAL KULIAH HARI INI*',
      '--------------------------------',
      `Hari ini (${targetHari.toUpperCase()}) tidak ada jadwal perkuliahan / libur.`,
      '',
      'Ketik *.jadwal semua* untuk melihat seluruh jadwal kuliah.',
    ].join('\n');
  }

  if (targetHari) {
    const filteredKelas = data.kelas.filter((k) =>
      k.jadwal.some((j) => j.toLowerCase().includes(targetHari!))
    );

    const titleHari = targetHari.charAt(0).toUpperCase() + targetHari.slice(1);

    if (filteredKelas.length === 0) {
      return [
        `*JADWAL KULIAH - ${titleHari.toUpperCase()}*`,
        '--------------------------------',
        `Tidak ada jadwal mata kuliah pada hari ${titleHari}.`,
        '',
        'Ketik *.jadwal semua* untuk melihat jadwal lengkap.',
      ].join('\n');
    }

    const lines: string[] = [
      `*JADWAL KULIAH - ${titleHari.toUpperCase()}*`,
      '--------------------------------',
    ];

    for (const k of filteredKelas) {
      const namaRingkas = cleanCourseName(k.nama);
      const jadwalHari = k.jadwal.filter((j) => j.toLowerCase().includes(targetHari!)).join(', ');
      lines.push(`*${namaRingkas}*`);
      lines.push(`- Waktu: ${jadwalHari || '-'}`);
      lines.push(`- Ruang: ${k.ruangan || 'TBA'}`);
      lines.push(`- Dosen: ${k.dosen || '-'}`);
      if (k.progress) lines.push(`- Progress: ${k.progress}`);
      lines.push('');
    }

    lines.push('--------------------------------');
    lines.push(`Terakhir diperbarui: ${new Date(data.scrapedAt).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA`);
    return lines.join('\n').trim();
  }

  const lines: string[] = [
    '*JADWAL KULIAH LENGKAP PRIMAKARA*',
    '--------------------------------',
  ];

  let totalDitemukan = 0;

  for (const hari of HARI_ORDER) {
    const kelasDiHari = data.kelas.filter((k) =>
      k.jadwal.some((j) => j.toLowerCase().includes(hari.toLowerCase()))
    );

    if (kelasDiHari.length === 0) continue;

    totalDitemukan += kelasDiHari.length;
    lines.push(`*[ ${hari.toUpperCase()} ]*`);

    for (const k of kelasDiHari) {
      const namaRingkas = cleanCourseName(k.nama);
      const jam = k.jadwal.filter((j) => j.toLowerCase().includes(hari.toLowerCase())).join(', ');
      lines.push(`- *${namaRingkas}*`);
      lines.push(`  Waktu : ${jam}`);
      lines.push(`  Ruang : ${k.ruangan || 'TBA'}`);
      lines.push(`  Dosen : ${k.dosen || '-'}`);
    }
    lines.push('');
  }

  lines.push('--------------------------------');
  lines.push(`Total: ${totalDitemukan} perkuliahan terdaftar.`);
  lines.push(`Terakhir diperbarui: ${new Date(data.scrapedAt).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA`);
  return lines.join('\n').trim();
}

/**
 * Format data pending assignments untuk tampilan WhatsApp.
 */
export function formatTugasMessage(data: LMSData): string {
  const lines: string[] = [
    '*PEMBERITAHUAN TUGAS LMS*',
    '--------------------------------',
  ];

  if (typeof data.pendingAssignments === 'string') {
    lines.push(`Status: ${data.pendingAssignments}`);
  } else if (Array.isArray(data.pendingAssignments) && data.pendingAssignments.length > 0) {
    lines.push(`Ditemukan ${data.pendingAssignments.length} tugas pending:`);
    lines.push('');

    data.pendingAssignments.forEach((tugas, idx) => {
      lines.push(`${idx + 1}. *${tugas.nama}*`);
      lines.push(`   Mata Kuliah: ${tugas.course || '-'}`);
      lines.push(`   Tenggat: ${tugas.deadline || '-'}`);
      lines.push('');
    });
  } else {
    lines.push('Tidak ada tugas pending saat ini.');
  }

  lines.push('--------------------------------');
  lines.push(`Terakhir diperbarui: ${new Date(data.scrapedAt).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA`);
  return lines.join('\n').trim();
}
