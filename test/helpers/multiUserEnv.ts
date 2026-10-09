import fs from 'fs';
import os from 'os';
import path from 'path';

/** Env untuk test multi-user. Harus di-import SEBELUM modul src (config dibaca saat import). */
export const TEST_KEY_B64 = Buffer.alloc(32, 7).toString('base64');
export const TEST_LMS_URL = 'https://lms.example.test';
export const ALLOWED_PN = '628111000111@s.whatsapp.net';
export const OTHER_PN = '628222000222@s.whatsapp.net';

process.env.MULTI_USER_ENABLED = 'true';
process.env.USER_TOKEN_KEY = TEST_KEY_B64;
process.env.LMS_URL = TEST_LMS_URL;
process.env.MULTI_USER_ALLOWED_NUMBERS = '628111000111,628333000333';
process.env.ADMIN_NUMBERS = '628999000999';
process.env.USER_SYNC_STAGGER_MS = '30000';
process.env.LOG_LEVEL = 'silent';

export function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lmsping-test-'));
}

/** Token palsu (bukan kredensial asli). */
export const FAKE_TOKEN = '0123456789abcdef0123456789abcdef';

export function launchLink(siteId: string, token = FAKE_TOKEN, privateToken?: string): string {
  const raw = [siteId, token, ...(privateToken ? [privateToken] : [])].join(':::');
  return `moodlemobile://token=${Buffer.from(raw).toString('base64')}`;
}

export interface SentMessage {
  jid: string;
  text: string;
}

export function fakeSock(sent: SentMessage[]) {
  return {
    user: { id: 'bot@s.whatsapp.net' },
    sendMessage: async (jid: string, content: { text?: string }) => {
      sent.push({ jid, text: content.text ?? '' });
      return { key: { id: `m${sent.length}` } };
    },
  } as never;
}
