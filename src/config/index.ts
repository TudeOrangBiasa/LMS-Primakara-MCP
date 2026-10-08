import dotenv from 'dotenv';
import path from 'path';
import { parseReminderStages } from '../services/reminders.js';

dotenv.config();

export interface AppConfig {
  prefix: string;
  sessionDir: string;
  logLevel: string;
  authMode: 'qr' | 'pairing';
  pairingPhoneNumber?: string;
  adminNumbers: string[];
  allowedGroupIds: string[];
  autoUpdateHours: number;
  reminderStagesHours: number[];
  materiEnabled: boolean;
  materiMaxMb: number;
  materiMaxPerRun: number;
  materiSendDelayMs: number;
}

const parseAdminNumbers = (raw: string | undefined): string[] => {
  if (!raw) return [];
  return raw
    .split(',')
    .map((num) => num.replace(/[^0-9]/g, '').trim())
    .filter((num) => num.length > 0);
};

const parseGroupIds = (raw: string | undefined): string[] => {
  if (!raw) return [];
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
};

const parsedGroupIds = parseGroupIds(process.env.ALLOWED_GROUP_ID);

export const config: AppConfig = {
  prefix: process.env.BOT_PREFIX || '.',
  sessionDir: path.resolve(process.cwd(), process.env.SESSION_NAME || 'session_lms'),
  logLevel: process.env.LOG_LEVEL || 'info',
  authMode: (process.env.AUTH_MODE as 'qr' | 'pairing') || 'qr',
  pairingPhoneNumber: process.env.PAIRING_PHONE_NUMBER || undefined,
  adminNumbers: parseAdminNumbers(process.env.ADMIN_NUMBERS),
  allowedGroupIds: parsedGroupIds,
  autoUpdateHours: Math.max(1, Number(process.env.AUTO_UPDATE_HOURS) || 12),
  // Tahap pengingat deadline dalam jam (default 72,24 = H-3 & H-1)
  reminderStagesHours: parseReminderStages(process.env.REMINDER_STAGES_HOURS),
  // Fitur materi (default nonaktif)
  materiEnabled: (process.env.MATERI_ENABLED || '').toLowerCase() === 'true',
  materiMaxMb: Math.max(1, Number(process.env.MATERI_MAX_MB) || 50),
  materiMaxPerRun: Math.max(1, Number(process.env.MATERI_MAX_PER_RUN) || 10),
  materiSendDelayMs: Math.max(0, Number(process.env.MATERI_SEND_DELAY_MS ?? 3000) || 0),
};

