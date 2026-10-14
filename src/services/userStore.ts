import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import type { AssignmentInfo } from '../types/index.js';
import { STORAGE_DIR } from '../utils/paths.js';
import { writeJsonAtomic } from '../utils/fsUtils.js';
import { createSerialQueue } from '../utils/serial.js';

/**
 * Penyimpanan user yang login per orang. Token HANYA disimpan terenkripsi (tokenEnc).
 * Struktur:
 *   storage/users/users.json              daftar user (kunci = JID nomor HP)
 *   storage/users/<moodleUserId>/tugas.json   cache tugas per user
 *   storage/users/<moodleUserId>/tracker.json status pengingat per user
 */
export interface LinkedUser {
  pnJid: string;
  lidJid?: string;
  moodleUserId: number;
  fullname: string;
  tokenEnc: string;
  tokenFingerprint: string;
  linkedAt: string;
  lastSyncAt?: string;
  lastManualRefreshAt?: string;
  lastError?: string;
  status: 'active' | 'expired';
  expiredNotified?: boolean;
  consentVersion: number;
}

export interface UserTugasCache {
  scrapedAt: string;
  pendingAssignments: AssignmentInfo[];
}

let baseDir = path.resolve(STORAGE_DIR, 'users');
const queue = createSerialQueue();

/** Hanya untuk test. */
export function setUserStoreDir(dir: string): void {
  baseDir = dir;
}

export function getUserStoreDir(): string {
  return baseDir;
}

const usersFile = () => path.resolve(baseDir, 'users.json');

export function userDataDir(moodleUserId: number): string {
  return path.resolve(baseDir, String(Math.trunc(moodleUserId)));
}

export function userTrackerPath(moodleUserId: number): string {
  return path.resolve(userDataDir(moodleUserId), 'tracker.json');
}

async function readAll(): Promise<Record<string, LinkedUser>> {
  if (!fsSync.existsSync(usersFile())) return {};
  const raw = await fs.readFile(usersFile(), 'utf-8');
  return JSON.parse(raw) as Record<string, LinkedUser>;
}

async function writeAll(data: Record<string, LinkedUser>): Promise<void> {
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  await writeJsonAtomic(usersFile(), data);
  await fs.chmod(usersFile(), 0o600).catch(() => undefined);
}

export async function listUsers(): Promise<LinkedUser[]> {
  return Object.values(await readAll());
}

export async function getUser(pnJid: string): Promise<LinkedUser | undefined> {
  return (await readAll())[pnJid];
}

/** Cari user dari JID apa pun (nomor HP atau LID). */
export async function findUser(...jids: Array<string | null | undefined>): Promise<LinkedUser | undefined> {
  const all = Object.values(await readAll());
  const ids = jids.filter((j): j is string => !!j);
  return all.find((u) => ids.includes(u.pnJid) || (!!u.lidJid && ids.includes(u.lidJid)));
}

export function saveUser(user: LinkedUser): Promise<void> {
  return queue(async () => {
    const all = await readAll();
    // Satu akun Moodle hanya boleh terhubung ke satu nomor
    for (const [jid, u] of Object.entries(all)) {
      if (jid !== user.pnJid && u.moodleUserId === user.moodleUserId) delete all[jid];
    }
    all[user.pnJid] = user;
    await writeAll(all);
  });
}

export function updateUser(pnJid: string, patch: Partial<LinkedUser>): Promise<LinkedUser | undefined> {
  return queue(async () => {
    const all = await readAll();
    const current = all[pnJid];
    if (!current) return undefined;
    const next = { ...current, ...patch, pnJid: current.pnJid };
    all[pnJid] = next;
    await writeAll(all);
    return next;
  });
}

/** Hapus user beserta seluruh datanya (cache tugas & tracker). */
export function removeUser(pnJid: string): Promise<boolean> {
  return queue(async () => {
    const all = await readAll();
    const user = all[pnJid];
    if (!user) return false;
    delete all[pnJid];
    await writeAll(all);
    await fs.rm(userDataDir(user.moodleUserId), { recursive: true, force: true });
    return true;
  });
}

export async function readUserTugas(moodleUserId: number): Promise<UserTugasCache | null> {
  const file = path.resolve(userDataDir(moodleUserId), 'tugas.json');
  if (!fsSync.existsSync(file)) return null;
  return JSON.parse(await fs.readFile(file, 'utf-8')) as UserTugasCache;
}

export async function writeUserTugas(moodleUserId: number, data: UserTugasCache): Promise<void> {
  await fs.mkdir(userDataDir(moodleUserId), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(path.resolve(userDataDir(moodleUserId), 'tugas.json'), data);
}
