import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.MULTI_USER_ENABLED;
process.env.USER_TOKEN_KEY = '';
process.env.LOG_LEVEL = 'silent';

const { config } = await import('../src/config/index.js');
const auth = await import('../src/services/userAuth.js');

test('default: MULTI_USER_ENABLED mati, alur akun bersama tidak berubah', async () => {
  assert.equal(config.multiUserEnabled, false);
  assert.equal(auth.isMultiUserActive(), false);
  const r = await auth.completeLogin('628111000111@s.whatsapp.net', 'moodlemobile://token=abc');
  assert.equal(!r.ok && r.reason, 'disabled');
});

test('flag nyala tapi USER_TOKEN_KEY kosong -> fitur tetap mati (tanpa kunci default)', () => {
  (config as { multiUserEnabled: boolean }).multiUserEnabled = true;
  assert.equal(auth.isMultiUserActive(), false);
  assert.match(auth.getTokenKey().error!, /USER_TOKEN_KEY/);
});
