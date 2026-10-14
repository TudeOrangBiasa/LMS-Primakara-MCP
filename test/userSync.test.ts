import './helpers/multiUserEnv.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { ALLOWED_PN, fakeSock, makeTmpDir, type SentMessage } from './helpers/multiUserEnv.js';

const store = await import('../src/services/userStore.js');
const rest = await import('../src/services/moodleRest.js');
const auth = await import('../src/services/userAuth.js');
const sync = await import('../src/services/userSync.js');
const { encryptSecret } = await import('../src/utils/secretBox.js');

const dir = makeTmpDir();
store.setUserStoreDir(dir);
after(() => {
  rest.setFetchForTests(null);
  sync.setSleepForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const PN2 = '628333000333@s.whatsapp.net';
const HOUR = 3600 * 1000;

async function addUser(pnJid: string, id: number, token: string) {
  await store.saveUser({
    pnJid,
    moodleUserId: id,
    fullname: `User ${id}`,
    tokenEnc: encryptSecret(token, auth.getTokenKey().key!),
    tokenFingerprint: 'x',
    linkedAt: new Date().toISOString(),
    status: 'active',
    consentVersion: 1,
  });
}

/** LMS palsu: token -> daftar event, 'badtoken' -> invalidtoken. Catat urutan & paralelisme. */
let inFlight = 0;
let maxInFlight = 0;
const callsByToken: string[] = [];
function fakeLms(eventsByToken: Record<string, unknown[]>) {
  rest.setFetchForTests(async (_url, init) => {
    const token = new URLSearchParams(init.body).get('wstoken')!;
    callsByToken.push(token);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    if (token === 'badtokenbadtoken1234') {
      return { ok: true, status: 200, json: async () => ({ exception: 'x', errorcode: 'invalidtoken', message: 'Invalid token' }) };
    }
    return { ok: true, status: 200, json: async () => ({ events: eventsByToken[token] ?? [] }) };
  });
}

beforeEach(async () => {
  for (const u of await store.listUsers()) await store.removeUser(u.pnJid);
  callsByToken.length = 0;
  maxInFlight = 0;
});

test('syncAllUsers: berurutan dengan jeda antar user, tidak paralel', async () => {
  const sleeps: number[] = [];
  sync.setSleepForTests(async (ms) => { sleeps.push(ms); });
  await addUser(ALLOWED_PN, 1, 'tokenuserA00000001');
  await addUser(PN2, 2, 'tokenuserB00000002');
  fakeLms({});
  const res = await sync.syncAllUsers();
  assert.deepEqual(res, { synced: 2, failed: 0 });
  assert.equal(maxInFlight, 1);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 30000, `jeda ${sleeps[0]} harus >= USER_SYNC_STAGGER_MS`);
});

test('tugas per user: tiap user dapat data dari token-nya sendiri + pengingat via DM', async () => {
  sync.setSleepForTests(async () => undefined);
  const soon = Math.floor((Date.now() + 10 * HOUR) / 1000);
  const later = Math.floor((Date.now() + 200 * HOUR) / 1000);
  await addUser(ALLOWED_PN, 1, 'tokenuserA00000001');
  await addUser(PN2, 2, 'tokenuserB00000002');
  fakeLms({
    tokenuserA00000001: [{ id: 1, name: 'Essay A', activityname: 'Essay A', eventtype: 'due', timesort: soon, course: { fullname: 'Etika' } }],
    tokenuserB00000002: [{ id: 2, name: 'Kuis B', activityname: 'Kuis B', eventtype: 'due', timesort: later, course: { fullname: 'Basis Data' } }],
  });
  const sent: SentMessage[] = [];
  await sync.syncAllUsers(fakeSock(sent));

  assert.deepEqual((await store.readUserTugas(1))!.pendingAssignments.map((a) => a.nama), ['Essay A']);
  assert.deepEqual((await store.readUserTugas(2))!.pendingAssignments.map((a) => a.nama), ['Kuis B']);

  // Login pertama = baseline: tidak ada spam "tugas baru", tapi H-1 tetap dikirim ke DM user A saja
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, ALLOWED_PN);
  assert.match(sent[0].text, /PENGINGAT DEADLINE TUGAS KAMU \(H-1\)/);
  assert.match(sent[0].text, /Essay A/);
  assert.ok(fs.existsSync(store.userTrackerPath(2)), 'baseline tracker dibuat walau belum ada pengingat');

  // Cek per jam dari cache: tidak mengirim ulang, tidak memanggil LMS
  const before = callsByToken.length;
  await sync.checkAllUserReminders(fakeSock(sent));
  assert.equal(sent.length, 1);
  assert.equal(callsByToken.length, before);
});

test('token tidak berlaku -> status expired, DM sekali, tidak disinkron lagi', async () => {
  sync.setSleepForTests(async () => undefined);
  await addUser(ALLOWED_PN, 1, 'badtokenbadtoken1234');
  fakeLms({});
  const sent: SentMessage[] = [];
  const r1 = await sync.syncAllUsers(fakeSock(sent));
  assert.deepEqual(r1, { synced: 0, failed: 1 });
  assert.equal((await store.getUser(ALLOWED_PN))!.status, 'expired');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\.login/);

  const calls = callsByToken.length;
  await sync.syncAllUsers(fakeSock(sent));
  assert.equal(callsByToken.length, calls, 'user expired tidak dipanggil lagi');
  assert.equal(sent.length, 1);
});

test('getUserTugas: pakai cache segar & batasi refresh manual', async () => {
  await addUser(ALLOWED_PN, 1, 'tokenuserA00000001');
  fakeLms({});
  const now = Date.now();
  let user = (await store.getUser(ALLOWED_PN))!;
  await sync.getUserTugas(user, undefined, now);
  assert.equal(callsByToken.length, 1);

  user = (await store.getUser(ALLOWED_PN))!;
  await sync.getUserTugas(user, undefined, now + 60 * 1000); // cache 1 menit: segar
  assert.equal(callsByToken.length, 1);

  user = (await store.getUser(ALLOWED_PN))!;
  await sync.getUserTugas(user, undefined, now + sync.TUGAS_CACHE_FRESH_MS + 1000);
  assert.equal(callsByToken.length, 2);
});
