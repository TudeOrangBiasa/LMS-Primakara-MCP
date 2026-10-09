import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MateriItem } from '../src/types/index.js';
import {
  buildMateriOutgoing,
  findCourses,
  markMateriSeen,
  planMateriNotifications,
} from '../src/services/materiDiff.js';

const base = { courseId: 1, course: 'Basis Data - B', cmid: 10, viewUrl: 'https://lms.primakara.ac.id/mod/resource/view.php?id=10' };
const items: MateriItem[] = [
  { ...base, key: 'file:10:a', moduleName: 'Modul 1', modType: 'resource', type: 'file', filename: 'Modul 1.pdf', fileurl: 'https://x/a' },
  { ...base, key: 'file:11:b', moduleName: 'Slide', modType: 'folder', type: 'file', filename: 'Slide.pptx', fileurl: 'https://x/b' },
  { ...base, key: 'url:12:c', moduleName: 'Video', modType: 'url', type: 'url', externalUrl: 'https://youtu.be/abc' },
];

test('planMateriNotifications: tanpa tracker = baseline, tidak ada yang dikirim', () => {
  const plan = planMateriNotifications(items, null, 10);
  assert.equal(plan.baseline, true);
  assert.equal(plan.toSend.length, 0);
});

test('planMateriNotifications: hanya item baru, dibatasi maxPerRun', () => {
  const tracker = markMateriSeen(null, ['file:10:a'], new Date('2026-10-08T00:00:00Z'));
  const plan = planMateriNotifications(items, tracker, 1);
  assert.equal(plan.baseline, false);
  assert.deepEqual(plan.toSend.map((i) => i.key), ['file:11:b']);
  assert.equal(plan.remaining, 1);

  const after = markMateriSeen(tracker, ['file:11:b', 'url:12:c']);
  assert.equal(after.initializedAt, '2026-10-08T00:00:00.000Z');
  assert.equal(planMateriNotifications(items, after, 10).toSend.length, 0);
});

test('buildMateriOutgoing: dokumen, terlalu besar, dan link', () => {
  const doc = buildMateriOutgoing(
    { ...items[0], filesize: 2048, mimetype: 'application/pdf', download: { status: 'ok', localPath: '/tmp/a.pdf' } },
    50
  );
  assert.equal(doc.kind, 'document');
  if (doc.kind === 'document') {
    assert.equal(doc.fileName, 'Modul 1.pdf');
    assert.equal(doc.mimetype, 'application/pdf');
    assert.match(doc.caption, /Mata Kuliah: Basis Data - B/);
  }

  const big = buildMateriOutgoing({ ...items[1], filesize: 80 * 1024 * 1024, download: { status: 'too_large' } }, 50);
  assert.equal(big.kind, 'text');
  if (big.kind === 'text') {
    assert.match(big.text, /melebihi batas 50 MB/);
    assert.match(big.text, /harus login/);
  }

  const link = buildMateriOutgoing(items[2], 50);
  assert.equal(link.kind, 'text');
  if (link.kind === 'text') assert.match(link.text, /Link: https:\/\/youtu\.be\/abc/);
});

test('findCourses: partial match tanpa beda huruf besar/kecil', () => {
  const courses = [
    { id: 1, nama: 'Basis Data - B' },
    { id: 2, nama: 'Pemrograman Web' },
    { id: 3, nama: 'Pemrograman Mobile' },
  ];
  assert.deepEqual(findCourses(courses, 'basis').map((c) => c.id), [1]);
  assert.deepEqual(findCourses(courses, 'pemrograman').map((c) => c.id), [2, 3]);
  assert.deepEqual(findCourses(courses, 'kalkulus'), []);
});
