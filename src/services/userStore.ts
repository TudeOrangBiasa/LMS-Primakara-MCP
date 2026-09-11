import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { UserData, UserSessionPaths } from '../types/index.js';
import { encrypt, decrypt } from '../utils/cryptoUtils.js';
import { logger } from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');

const USERS_DB_FILE = path.resolve(BOT_ROOT, 'scraper/storage/users.json');
const USERS_STORAGE_DIR = path.resolve(BOT_ROOT, 'scraper/storage/users');

/**
 * Normalisasi JID agar aman dijadikan nama direktori
 */
export function sanitizeJid(jid: string): string {
  return jid.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Mendapatkan lokasi file sesi dan data LMS untuk user tertentu
 */
export function getUserPaths(jid: string): UserSessionPaths {
  const cleanId = sanitizeJid(jid);
  const userDir = path.resolve(USERS_STORAGE_DIR, cleanId);
  return {
    userDir,
    sessionFile: path.resolve(userDir, 'cookies.json'),
    dataFile: path.resolve(userDir, 'lms-latest.json'),
  };
}

/**
 * Membaca seluruh data user dari file JSON
 */
export async function getAllUsers(): Promise<Record<string, UserData>> {
  try {
    if (!fsSync.existsSync(USERS_DB_FILE)) {
      return {};
    }
    const raw = await fs.readFile(USERS_DB_FILE, 'utf-8');
    return JSON.parse(raw) as Record<string, UserData>;
  } catch (err) {
    logger.error({ err }, 'Gagal membaca basis data users:');
    return {};
  }
}

/**
 * Menyimpan seluruh data user ke file JSON
 */
async function saveAllUsers(data: Record<string, UserData>): Promise<void> {
  await fs.mkdir(path.dirname(USERS_DB_FILE), { recursive: true });
  await fs.writeFile(USERS_DB_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Ambil data user berdasarkan JID
 */
export async function getUser(jid: string): Promise<UserData | null> {
  const users = await getAllUsers();
  return users[jid] || null;
}

/**
 * Cek apakah user sudah login dan aktif
 */
export async function isUserLoggedIn(jid: string): Promise<boolean> {
  const user = await getUser(jid);
  return !!(user && user.isLoggedIn);
}

/**
 * Simpan atau perbarui kredensial user
 */
export async function saveUserCredentials(
  jid: string,
  username: string,
  plainPassword: string
): Promise<UserData> {
  const users = await getAllUsers();
  const now = new Date().toISOString();

  const encryptedPassword = encrypt(plainPassword);
  const existing = users[jid];

  const userData: UserData = {
    jid,
    username,
    encryptedPassword,
    isLoggedIn: true,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  users[jid] = userData;
  await saveAllUsers(users);

  // Buat folder storage khusus user
  const paths = getUserPaths(jid);
  await fs.mkdir(paths.userDir, { recursive: true });

  return userData;
}

/**
 * Ambil password asli (didekripsi) untuk proses login LMS
 */
export function getDecryptedPassword(user: UserData): string {
  return decrypt(user.encryptedPassword);
}

/**
 * Perbarui status login user
 */
export async function setUserLoginStatus(jid: string, isLoggedIn: boolean): Promise<void> {
  const users = await getAllUsers();
  if (users[jid]) {
    users[jid].isLoggedIn = isLoggedIn;
    users[jid].updatedAt = new Date().toISOString();
    await saveAllUsers(users);
  }
}

/**
 * Logout dan hapus sesi user
 */
export async function logoutUser(jid: string): Promise<boolean> {
  const users = await getAllUsers();
  if (!users[jid]) return false;

  delete users[jid];
  await saveAllUsers(users);

  const paths = getUserPaths(jid);
  if (fsSync.existsSync(paths.userDir)) {
    await fs.rm(paths.userDir, { recursive: true, force: true }).catch(() => {});
  }

  return true;
}
