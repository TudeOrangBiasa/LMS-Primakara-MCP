import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { decryptSecret, encryptSecret, fingerprint, parseSecretKey, SecretKeyError } from '../src/utils/secretBox.js';

const KEY = crypto.randomBytes(32);

test('parseSecretKey: wajib diisi, tanpa kunci default', () => {
  assert.throws(() => parseSecretKey(''), SecretKeyError);
  assert.throws(() => parseSecretKey(undefined), SecretKeyError);
  assert.throws(() => parseSecretKey('pendek'), SecretKeyError);
  assert.throws(() => parseSecretKey(Buffer.alloc(16).toString('base64')), SecretKeyError);
});

test('parseSecretKey: terima base64 dan hex 32 byte', () => {
  assert.deepEqual(parseSecretKey(KEY.toString('base64')), KEY);
  assert.deepEqual(parseSecretKey(KEY.toString('hex')), KEY);
  assert.deepEqual(parseSecretKey(KEY.toString('base64url')), KEY);
});

test('encrypt/decrypt round-trip, ciphertext tidak memuat plaintext, IV acak', () => {
  const a = encryptSecret('rahasia-token', KEY);
  const b = encryptSecret('rahasia-token', KEY);
  assert.ok(a.startsWith('v1:'));
  assert.notEqual(a, b);
  assert.ok(!a.includes('rahasia-token'));
  assert.equal(decryptSecret(a, KEY), 'rahasia-token');
});

test('decrypt gagal jika data diubah atau kunci salah', () => {
  const box = encryptSecret('rahasia-token', KEY);
  const parts = box.split(':');
  const ct = Buffer.from(parts[3], 'base64url');
  ct[0] ^= 1;
  parts[3] = ct.toString('base64url');
  assert.throws(() => decryptSecret(parts.join(':'), KEY));
  assert.throws(() => decryptSecret(box, crypto.randomBytes(32)));
  assert.throws(() => decryptSecret('v0:a:b:c', KEY));
});

test('fingerprint pendek dan bukan token', () => {
  const fp = fingerprint('abc');
  assert.equal(fp.length, 8);
  assert.notEqual(fp, 'abc');
});
