import './helpers/multiUserEnv.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import crypto from 'crypto';
import { ALLOWED_PN, TEST_LMS_URL, fakeSock, launchLink, makeTmpDir, type SentMessage } from './helpers/multiUserEnv.js';

const store = await import('../src/services/userStore.js');
const rest = await import('../src/services/moodleRest.js');
const auth = await import('../src/services/userAuth.js');
const { initializeCommands } = await import('../src/commands/index.js');
const { handleIncomingMessage } = await import('../src/handlers/messageHandler.js');

const dir = makeTmpDir();
store.setUserStoreDir(dir);
initializeCommands();
rest.setFetchForTests(async () => ({ ok: true, status: 200, json: async () => ({ userid: 7, fullname: 'Uji', username: 'u' }) }));
after(() => {
  rest.setFetchForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');
let n = 0;
async function send(remoteJid: string, text: string, participant?: string) {
  const sent: SentMessage[] = [];
  await handleIncomingMessage(fakeSock(sent), {
    type: 'notify',
    messages: [{ key: { remoteJid, participant, id: `in${n++}` }, message: { conversation: text } } as never],
  });
  return sent;
}

test('.login di grup ditolak dan diarahkan ke chat pribadi', async () => {
  const sent = await send('120363000@g.us', '.login', ALLOWED_PN);
  assert.match(sent[0].text, /chat pribadi/);
  assert.equal(auth.getPendingPassportForTests(ALLOWED_PN), undefined);
});

test('link token yang ditempel di grup tidak disimpan + peringatan', async () => {
  auth.createLoginRequest(ALLOWED_PN);
  const passport = auth.getPendingPassportForTests(ALLOWED_PN)!;
  const sent = await send('120363000@g.us', launchLink(md5(TEST_LMS_URL + passport)), ALLOWED_PN);
  assert.match(sent[0].text, /tidak disimpan/);
  assert.equal(await store.getUser(ALLOWED_PN), undefined);
});

test('alur pribadi: .login -> persetujuan -> .login setuju -> tempel link -> .logout', async () => {
  let sent = await send(ALLOWED_PN, '.login');
  assert.match(sent[0].text, /\.login setuju/);

  sent = await send(ALLOWED_PN, '.login setuju');
  const url = sent[0].text.match(/https:\/\/\S+/)![0];
  const passport = new URL(url).searchParams.get('passport')!;

  sent = await send(ALLOWED_PN, launchLink(md5(TEST_LMS_URL + passport)));
  assert.match(sent[0].text, /Berhasil terhubung sebagai \*Uji\*/);
  assert.equal((await store.getUser(ALLOWED_PN))!.moodleUserId, 7);

  sent = await send(ALLOWED_PN, '.logout');
  assert.match(sent[0].text, /sudah dihapus/);
  assert.equal(await store.getUser(ALLOWED_PN), undefined);
});
