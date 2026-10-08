import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSerialQueue } from '../src/utils/serial.js';
import { summarizeScraperError } from '../src/services/scraperRunner.js';

test('createSerialQueue: tugas berjalan berurutan, error tidak memutus antrian', async () => {
  const enqueue = createSerialQueue();
  const order: string[] = [];
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const a = enqueue(async () => { order.push('a:start'); await wait(20); order.push('a:end'); return 1; });
  const b = enqueue(async () => { order.push('b'); throw new Error('gagal'); });
  const c = enqueue(async () => { order.push('c'); return 3; });

  assert.equal(await a, 1);
  await assert.rejects(b, /gagal/);
  assert.equal(await c, 3);
  assert.deepEqual(order, ['a:start', 'a:end', 'b', 'c']);
});

test('summarizeScraperError: ringkas, tanpa command line / stack', () => {
  const err = Object.assign(new Error('Command failed: tsx src/scraper.ts\n...stack...'), {
    code: 1,
    stderr: '[RETRY] ...\nFatal Error: SSO Login gagal. Kredensial (email / password) salah.\n',
  });
  assert.equal(summarizeScraperError(err, 180000), 'SSO Login gagal. Kredensial (email / password) salah.');
  assert.match(summarizeScraperError({ killed: true, signal: 'SIGTERM' }, 180000), /batas waktu \(180 detik\)/);
  assert.match(summarizeScraperError({ code: 2, stderr: 'boom' }, 1000), /kode 2/);
});
