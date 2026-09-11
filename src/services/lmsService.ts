import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';
import { promisify } from 'util';
import type { LMSData } from '../types/index.js';
import { logger } from '../utils/logger.js';

const execAsync = promisify(exec);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');

const CACHE_PATH = path.resolve(BOT_ROOT, 'scraper/storage/lms-latest.json');
const SCRAPER_DIR = path.resolve(BOT_ROOT, 'scraper');

let isScrapingInProgress = false;

const HARI_ORDER = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];

/**
 * Baca data dari cache file lms-latest.json.
 */
export async function getCachedLMSData(): Promise<LMSData | null> {
  try {
    if (!fsSync.existsSync(CACHE_PATH)) {
      return null;
    }
    const raw = await fs.readFile(CACHE_PATH, 'utf-8');
    return JSON.parse(raw) as LMSData;
  } catch (err) {
    logger.error(err, 'Gagal membaca cache LMS:');
    return null;
  }
}

/**
 * Jalankan scraper di child process untuk memperbarui data LMS.
 */
export async function refreshLMSData(): Promise<{ success: boolean; data?: LMSData; error?: string }> {
  if (isScrapingInProgress) {
    return { success: false, error: 'Proses sinkronisasi LMS sedang berjalan, silakan tunggu sebentar.' };
  }

  isScrapingInProgress = true;
  logger.info('Menjalankan sinkronisasi data LMS...');

  try {
    await execAsync('npx tsx src/scraper.ts', {
      cwd: SCRAPER_DIR,
      timeout: 120000,
      shell: process.env.SHELL || '/usr/bin/bash',
    });

    const data = await getCachedLMSData();
    if (!data) {
      throw new Error('Scraper selesai tetapi file data tidak ditemukan.');
    }

    logger.info('Sinkronisasi data LMS berhasil.');
    return { success: true, data };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err }, 'Gagal menjalankan scraper LMS:');
    return { success: false, error: errMsg };
  } finally {
    isScrapingInProgress = false;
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
      lines.push(`   Mata Kuliah: ${tugas.course}`);
      lines.push(`   Tenggat: ${tugas.deadline}`);
      lines.push('');
    });
  } else {
    lines.push('Tidak ada tugas pending saat ini.');
  }

  lines.push('--------------------------------');
  lines.push(`Terakhir diperbarui: ${new Date(data.scrapedAt).toLocaleString('id-ID', { timeZone: 'Asia/Makassar' })} WITA`);
  return lines.join('\n').trim();
}
