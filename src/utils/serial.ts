/**
 * Antrian serial: tugas async dijalankan satu per satu sesuai urutan panggilan.
 * Dipakai untuk mencegah read-modify-write file tracker berjalan bersamaan.
 */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}
