import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MateriItem } from '../src/types/index.js';
import { ListingStore, normalizeText, searchMateri } from '../src/services/materiSearch.js';

function item(key: string, course: string, moduleName: string, filename?: string, type: 'file' | 'url' = 'file'): MateriItem {
  return {
    key, courseId: course.length, course, cmid: 1, moduleName, viewUrl: 'https://lms/x',
    modType: type === 'url' ? 'url' : 'resource', type, filename,
    externalUrl: type === 'url' ? 'https://youtu.be/x' : undefined,
  };
}

const items: MateriItem[] = [
  item('1', 'Basis Data - B', 'Modul Pertemuan 1', 'Modul_1_ERD.pdf'),
  item('2', 'Basis Data - B', 'Slide Normalisasi', 'normalisasi.pptx'),
  item('3', 'Pemrograman Web', 'Video Flexbox', undefined, 'url'),
  item('4', 'Matemátika Diskrit', 'Latihan Soal', 'latihan.pdf'),
  item('5', 'Pemrograman Web', 'Modul ERD untuk Web', 'erd-web.pdf'),
];

test('normalizeText: huruf kecil, tanpa aksen, tanda baca jadi spasi', () => {
  assert.equal(normalizeText('Modul_1 Básis-Data.PDF'), 'modul 1 basis data pdf');
});

test('searchMateri: case/aksen-insensitive, semua kata harus cocok', () => {
  assert.deepEqual(searchMateri(items, 'MATEMATIKA').results.map((i) => i.key), ['4']);
  assert.deepEqual(searchMateri(items, 'modul erd').results.map((i) => i.key), ['1', '5']);
  assert.deepEqual(searchMateri(items, 'erd basis').results.map((i) => i.key), ['1']); // kata kedua dari nama matkul
  assert.deepEqual(searchMateri(items, 'erd kalkulus').results, []);
  assert.deepEqual(searchMateri(items, '   ').results, []);
});

test('searchMateri: cocok di judul diurutkan sebelum cocok di nama matkul, dibatasi limit', () => {
  const r = searchMateri(items, 'web');
  assert.deepEqual(r.results.map((i) => i.key), ['5', '3']); // '5' cocok di judul, '3' hanya di matkul
  const limited = searchMateri(items, 'pdf', 1);
  assert.equal(limited.results.length, 1);
  assert.equal(limited.total, 3);
});

test('ListingStore: kirim <n> merujuk hasil terakhir per chat, dengan TTL', () => {
  const store = new ListingStore(1000);
  const results = searchMateri(items, 'modul erd').results;
  store.set('grupA', 'pencarian "modul erd"', results, 0);
  store.set('grupB', 'Basis Data - B', [items[1]], 0);

  const r2 = store.resolve('grupA', 2, 500);
  assert.ok(r2.ok && r2.item.key === '5');
  const rb = store.resolve('grupB', 1, 500);
  assert.ok(rb.ok && rb.item.key === '2');

  const bad = store.resolve('grupA', 9, 500);
  assert.deepEqual(bad, { ok: false, reason: 'invalid_number', label: 'pencarian "modul erd"', count: 2 });
  assert.deepEqual(store.resolve('grupA', 1, 1501), { ok: false, reason: 'no_listing' }); // kedaluwarsa
  assert.deepEqual(store.resolve('grupC', 1, 0), { ok: false, reason: 'no_listing' });
});
