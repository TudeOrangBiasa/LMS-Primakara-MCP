import './helpers/multiUserEnv.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { ALLOWED_PN, OTHER_PN, FAKE_TOKEN, TEST_LMS_URL, launchLink, makeTmpDir } from './helpers/multiUserEnv.js';

const store = await import('../src/services/userStore.js');
const rest = await import('../src/services/moodleRest.js');
const auth = await import('../src/services/userAuth.js');

const dir = makeTmpDir();
store.setUserStoreDir(dir);
rest.setFetchForTests(async () => ({
  ok: true,
  status: 200,
  json: async () => ({ userid: 4242, fullname: 'Mahasiswa Uji', username: 'uji' }),
}));
after(() => {
  rest.setFetchForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const md5 = (s: string) => crypto.createHash('md5').update(s).digest('hex');

test('multi-user aktif hanya dengan flag + kunci valid', () => {
  assert.equal(auth.isMultiUserActive(), true);
});

test('link launch memakai alur SSO aplikasi Moodle', () => {
  const url = new URL(auth.buildLaunchUrl('abc'));
  assert.equal(url.origin + url.pathname, `${TEST_LMS_URL}/admin/tool/mobile/launch.php`);
  assert.equal(url.searchParams.get('service'), 'moodle_mobile_app');
  assert.equal(url.searchParams.get('passport'), 'abc');
  assert.equal(url.searchParams.get('urlscheme'), 'moodlemobile');
  assert.equal(url.searchParams.get('confirmed'), '1');
  assert.equal(url.searchParams.get('oauthsso'), '3');
});

test('parseLaunchToken: ambil token, buang privatetoken, tolak sampah', () => {
  const site = md5('x');
  assert.deepEqual(auth.parseLaunchToken(`Ini linknya ${launchLink(site, FAKE_TOKEN, 'PRIVATEtoken123456')} ya`), { siteId: site, token: FAKE_TOKEN });
  assert.deepEqual(auth.parseLaunchToken(launchLink(site)), { siteId: site, token: FAKE_TOKEN });
  assert.equal(auth.parseLaunchToken('moodlemobile://token=!!!'), null);
  assert.equal(auth.parseLaunchToken(`moodlemobile://token=${Buffer.from('tanpa-pemisah').toString('base64')}`), null);
  assert.equal(auth.parseLaunchToken('halo'), null);
  assert.equal(auth.containsLaunchToken(launchLink(site)), true);
});

test('completeLogin: tanpa .login sebelumnya ditolak', async () => {
  const r = await auth.completeLogin(ALLOWED_PN, launchLink(md5('x')));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, 'no-pending');
});

test('completeLogin: nomor di luar whitelist ditolak', async () => {
  auth.createLoginRequest(OTHER_PN);
  const passport = auth.getPendingPassportForTests(OTHER_PN)!;
  const r = await auth.completeLogin(OTHER_PN, launchLink(md5(TEST_LMS_URL + passport)));
  assert.equal(r.ok, false);
  assert.equal(auth.isAllowedToLogin(OTHER_PN), false);
  assert.equal(auth.isAllowedToLogin('628999000999@s.whatsapp.net'), true); // admin
});

test('completeLogin: passport tidak cocok ditolak (token orang lain / link lama)', async () => {
  auth.createLoginRequest(ALLOWED_PN);
  const r = await auth.completeLogin(ALLOWED_PN, launchLink(md5(TEST_LMS_URL + 'passport-lain')));
  assert.equal(!r.ok && r.reason, 'mismatch');
});

test('completeLogin: kedaluwarsa setelah 15 menit', async () => {
  const t0 = Date.now();
  auth.createLoginRequest(ALLOWED_PN, t0);
  const passport = auth.getPendingPassportForTests(ALLOWED_PN)!;
  const r = await auth.completeLogin(ALLOWED_PN, launchLink(md5(TEST_LMS_URL + passport)), t0 + auth.LOGIN_TTL_MS + 1);
  assert.equal(!r.ok && r.reason, 'expired');
});

test('completeLogin sukses: token disimpan terenkripsi, passport sekali pakai', async () => {
  auth.createLoginRequest(ALLOWED_PN);
  const passport = auth.getPendingPassportForTests(ALLOWED_PN)!;
  const link = launchLink(md5(TEST_LMS_URL + passport), FAKE_TOKEN, 'PRIVATEtoken123456');
  const r = await auth.completeLogin(ALLOWED_PN, link);
  assert.equal(r.ok, true);
  assert.ok(r.ok && r.user.moodleUserId === 4242);

  const raw = fs.readFileSync(path.join(dir, 'users.json'), 'utf-8');
  assert.ok(!raw.includes(FAKE_TOKEN), 'token plaintext tidak boleh ada di disk');
  assert.ok(!raw.includes('PRIVATEtoken123456'));
  assert.equal((fs.statSync(path.join(dir, 'users.json')).mode & 0o777), 0o600);

  const user = await store.getUser(ALLOWED_PN);
  assert.equal(auth.decryptUserToken(user!), FAKE_TOKEN);

  const again = await auth.completeLogin(ALLOWED_PN, link);
  assert.equal(!again.ok && again.reason, 'no-pending');
});

test('removeUser menghapus record dan folder data', async () => {
  const user = await store.getUser(ALLOWED_PN);
  fs.mkdirSync(store.userDataDir(user!.moodleUserId), { recursive: true });
  fs.writeFileSync(store.userTrackerPath(user!.moodleUserId), '{}');
  assert.equal(await store.removeUser(ALLOWED_PN), true);
  assert.equal(await store.getUser(ALLOWED_PN), undefined);
  assert.equal(fs.existsSync(store.userDataDir(user!.moodleUserId)), false);
});
