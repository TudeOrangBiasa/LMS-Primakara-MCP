import fs from 'fs/promises';
import path from 'path';

/**
 * Tulis JSON secara atomik (tulis ke file sementara lalu rename), supaya file
 * tracker/cache tidak korup jika proses mati di tengah penulisan.
 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}
