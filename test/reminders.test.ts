import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AssignmentInfo } from '../src/types/index.js';
import {
  formatRemaining,
  getNotifiedStages,
  parseReminderStages,
  planReminders,
  selectReminderStage,
  stageLabel,
  type TrackedAssignment,
} from '../src/services/reminders.js';

const H = 60 * 60 * 1000;
const NOW = new Date('2026-10-08T06:00:00Z');
const STAGES = [72, 24];

function task(nama: string, hoursLeft: number, extra: Partial<AssignmentInfo> = {}): AssignmentInfo {
  return { nama, course: 'Basis Data', deadline: 'x', deadlineTs: NOW.getTime() + hoursLeft * H, ...extra };
}
function tracked(nama: string, extra: Partial<TrackedAssignment> = {}): TrackedAssignment {
  return { id: `basis data::${nama}`, nama, course: 'Basis Data', deadline: 'x', firstSeenAt: NOW.toISOString(), h1Notified: false, ...extra };
}
function plan(pairs: Array<[AssignmentInfo, TrackedAssignment]>, now = NOW) {
  return planReminders(
    pairs.map(([a, t]) => ({ assignment: a, tracked: t, deadline: a.deadlineTs ? new Date(a.deadlineTs) : null })),
    STAGES,
    now
  );
}

test('parseReminderStages: default, urut menurun, abaikan nilai invalid', () => {
  assert.deepEqual(parseReminderStages(undefined), [72, 24]);
  assert.deepEqual(parseReminderStages('24, 72,abc,-5,72'), [72, 24]);
  assert.deepEqual(parseReminderStages('6'), [6]);
  assert.deepEqual(parseReminderStages(''), [72, 24]);
});

test('selectReminderStage: pilih tahap terkecil yang memuat sisa waktu', () => {
  assert.equal(selectReminderStage(100 * H, STAGES, []), null); // belum masuk jendela
  assert.equal(selectReminderStage(50 * H, STAGES, []), 72);
  assert.equal(selectReminderStage(72 * H, STAGES, []), 72);
  assert.equal(selectReminderStage(10 * H, STAGES, []), 24);
  assert.equal(selectReminderStage(10 * H, STAGES, [72]), 24);
  assert.equal(selectReminderStage(10 * H, STAGES, [72, 24]), null); // sudah dikirim
  assert.equal(selectReminderStage(-1 * H, STAGES, []), null); // sudah lewat
});

test('planReminders: dikelompokkan per tahap, tiap tahap sekali per tugas', () => {
  const a = task('A', 50);
  const b = task('B', 60);
  const c = task('C', 5);
  const d = task('D', -2);
  const ta = tracked('A');
  const tb = tracked('B');
  const tc = tracked('C');
  const td = tracked('D');

  const first = plan([[a, ta], [b, tb], [c, tc], [d, td]]);
  assert.deepEqual([...first.byStage.keys()].sort(), [24, 72]);
  assert.deepEqual(first.byStage.get(72)!.map((e) => e.assignment.nama), ['A', 'B']); // urut deadline terdekat
  assert.deepEqual(first.byStage.get(24)!.map((e) => e.assignment.nama), ['C']);
  assert.deepEqual(tc.notifiedStages, [72, 24]); // H-3 dilewati karena sudah < 24 jam
  assert.equal(tc.h1Notified, true);

  // Jam berikutnya: tidak ada yang dikirim ulang
  const again = plan([[a, ta], [b, tb], [c, tc]], new Date(NOW.getTime() + H));
  assert.equal(again.byStage.size, 0);

  // Saat A masuk < 24 jam, H-1 terkirim
  const later = plan([[a, ta]], new Date(NOW.getTime() + 30 * H));
  assert.deepEqual(later.byStage.get(24)!.map((e) => e.assignment.nama), ['A']);
});

test('kompatibilitas tracker lama: h1Notified=true tidak menerima pengingat lagi', () => {
  const old = tracked('Lama', { h1Notified: true });
  assert.deepEqual(getNotifiedStages(old, STAGES), [72, 24]);
  const r1 = plan([[task('Lama', 10), old]]);
  assert.equal(r1.byStage.size, 0);
  // deadlineTs dicatat (tanpa reset) untuk deteksi perubahan berikutnya
  assert.equal(old.deadlineTs, NOW.getTime() + 10 * H);

  const old2 = tracked('Lama2', { h1Notified: true });
  const r2 = plan([[task('Lama2', 50), old2]]);
  assert.equal(r2.byStage.size, 0);
});

test('deadline diundur: catatan tahap direset sehingga pengingat dikirim lagi', () => {
  const t = tracked('Undur');
  const first = plan([[task('Undur', 10), t]]);
  assert.equal(first.byStage.get(24)?.length, 1);

  const extended = plan([[task('Undur', 60), t]], NOW);
  assert.deepEqual(extended.byStage.get(72)!.map((e) => e.assignment.nama), ['Undur']);
  assert.deepEqual(t.notifiedStages, [72]);
});

test('tanpa deadlineTs (data lama / fallback DOM): pakai deadline hasil parseDeadline', () => {
  const a: AssignmentInfo = { nama: 'DOM', course: 'Web', deadline: 'Besok, 10:00' };
  const t = tracked('DOM');
  const r = planReminders([{ assignment: a, tracked: t, deadline: new Date(NOW.getTime() + 20 * H) }], STAGES, NOW);
  assert.equal(r.byStage.get(24)?.length, 1);
  assert.equal(t.deadlineTs, undefined);
});

test('formatRemaining & stageLabel', () => {
  assert.equal(formatRemaining(2 * 24 * H + 5 * H + 10 * 60000), '2 hari 5 jam lagi');
  assert.equal(formatRemaining(3 * 24 * H), '3 hari lagi');
  assert.equal(formatRemaining(3 * H + 10 * 60000), '3 jam 10 menit lagi');
  assert.equal(formatRemaining(45 * 60000), '45 menit lagi');
  assert.equal(formatRemaining(10), '1 menit lagi');
  assert.equal(stageLabel(72), 'H-3');
  assert.equal(stageLabel(24), 'H-1');
  assert.equal(stageLabel(6), '6 jam');
});
