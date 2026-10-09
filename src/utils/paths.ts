import path from 'path';
import { fileURLToPath } from 'url';

/** Root project bot (berlaku untuk src/ via tsx maupun dist/ hasil build). */
export const BOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SCRAPER_DIR = path.resolve(BOT_ROOT, 'scraper');
export const STORAGE_DIR = path.resolve(SCRAPER_DIR, 'storage');
