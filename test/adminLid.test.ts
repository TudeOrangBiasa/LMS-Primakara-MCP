import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.ADMIN_NUMBERS = '6281234567890';
const { isAdmin } = await import('../src/utils/adminAuth.js');
const { resolveSenderJid } = await import('../src/handlers/messageHandler.js');

test('LID sender di grup pakai participantPn', () => {
  const s = resolveSenderJid({ participant: '123456789012345@lid', participantPn: '6281234567890@s.whatsapp.net' }, 'x@g.us');
  assert.equal(s, '6281234567890@s.whatsapp.net');
  assert.equal(isAdmin(s), true);
});

test('LID tanpa nomor HP tetap ditolak kalau LID bukan admin', () => {
  const s = resolveSenderJid({ participant: '123456789012345@lid' }, 'x@g.us');
  assert.equal(isAdmin(s), false);
});

test('JID nomor HP biasa tidak berubah', () => {
  const s = resolveSenderJid({ participant: '6281234567890:12@s.whatsapp.net' }, 'x@g.us');
  assert.equal(isAdmin(s), true);
});
