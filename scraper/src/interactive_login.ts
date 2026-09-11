import puppeteer from 'puppeteer';
import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BOT_ROOT = path.resolve(__dirname, '../..');

// Parsing argumen
const args = process.argv.slice(2);
let userJid = '';
let userLabel = '';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--jid' && args[i + 1]) userJid = args[++i];
  else if (args[i] === '--label' && args[i + 1]) userLabel = args[++i];
}

if (!userJid) {
  userJid = 'user_web_login@s.whatsapp.net';
}

const cleanJid = userJid.replace(/[^a-zA-Z0-9_-]/g, '_');
const userStorageDir = path.resolve(BOT_ROOT, `scraper/storage/users/${cleanJid}`);
const sessionFilePath = path.resolve(userStorageDir, 'cookies.json');
const usersDbPath = path.resolve(BOT_ROOT, 'scraper/storage/users.json');

async function runInteractiveLogin() {
  console.log('========================================================');
  console.log('        LOGIN INTERAKTIF LMS PRIMAKARA (BROWSER)        ');
  console.log('========================================================');
  console.log(`Target User JID : ${userJid}`);
  console.log(`Penyimpanan Sesi: ${sessionFilePath}\n`);
  console.log('Membuka browser di layar Anda...');

  await fs.mkdir(userStorageDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: false, // Buka browser visual di layar
    defaultViewport: null,
    args: [
      '--start-maximized',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  try {
    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());

    await page.setUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    console.log('\n[PETUNJUK]');
    console.log('1. Jendela browser telah terbuka di layar Anda.');
    console.log('2. Silakan klik "Login with Google" atau ketik akun di browser tersebut.');
    console.log('3. Selesaikan login hingga masuk ke Dashboard LMS (lms.primakara.ac.id/my/).');
    console.log('4. Script ini akan mendeteksi otomatis saat login berhasil.\n');

    await page.goto('https://sso.primakara.ac.id/login', {
      waitUntil: 'networkidle2',
      timeout: 60000,
    });

    console.log('[STATUS] Menunggu Anda menyelesaikan login di browser...');

    // Loop polling sampai user berhasil masuk ke dashboard LMS
    let loggedIn = false;
    let detectedUsername = userLabel || 'Akun Google / SSO';
    const startTime = Date.now();
    const MAX_WAIT_MS = 5 * 60 * 1000; // 5 menit

    while (!loggedIn && Date.now() - startTime < MAX_WAIT_MS) {
      await new Promise((r) => setTimeout(r, 2000));

      const currentUrl = page.url();

      if (currentUrl.includes('lms.primakara.ac.id') && !currentUrl.includes('/login/')) {
        // Cek elemen dashboard atau usermenu
        const dashboardCheck = await page
          .evaluate(() => {
            const hasUserMenu = !!document.querySelector('.usermenu, .userbutton, [data-region="usermenu"]');
            const hasDashboard = !!document.querySelector(
              "[data-region='myoverview'], .block_myoverview, .dashboard-card-deck, .page-header-headings"
            );
            const userEl = document.querySelector('.usertext, .userbutton .usertext, .user-name');
            const name = userEl?.textContent?.trim() || '';
            return { ok: hasUserMenu || hasDashboard, name };
          })
          .catch(() => ({ ok: false, name: '' }));

        if (dashboardCheck.ok) {
          loggedIn = true;
          if (dashboardCheck.name) {
            detectedUsername = dashboardCheck.name;
          }
          break;
        }
      }
    }

    if (!loggedIn) {
      console.log('\n[TIMEOUT / BATAL] Login tidak terdeteksi dalam waktu 5 menit.');
      return;
    }

    console.log(`\n[SUKSES] Login terdeteksi! Nama/Akun: ${detectedUsername}`);
    console.log('[PROSES] Mengekstrak cookie session...');

    const cookies = await page.cookies();
    await fs.writeFile(sessionFilePath, JSON.stringify(cookies, null, 2), 'utf-8');
    console.log(`[SIMPAN] Cookies berhasil disimpan ke: ${sessionFilePath}`);

    // Update database user
    let usersDb: Record<string, any> = {};
    try {
      if (fsSync.existsSync(usersDbPath)) {
        usersDb = JSON.parse(await fs.readFile(usersDbPath, 'utf-8'));
      }
    } catch {}

    const now = new Date().toISOString();
    usersDb[userJid] = {
      jid: userJid,
      username: detectedUsername,
      encryptedPassword: '',
      isLoggedIn: true,
      authMethod: 'browser_google',
      createdAt: usersDb[userJid]?.createdAt || now,
      updatedAt: now,
    };

    await fs.writeFile(usersDbPath, JSON.stringify(usersDb, null, 2), 'utf-8');
    console.log(`[DATABASE] User ${userJid} berhasil didaftarkan sebagai user aktif.`);

    console.log('\nSesi telah aktif. Menutup jendela browser dalam 3 detik...');
    await new Promise((r) => setTimeout(r, 3000));
  } finally {
    await browser.close().catch(() => {});
  }

  console.log('\n========================================================');
  console.log('              LOGIN INTERAKTIF SELESAI                  ');
  console.log('Akun Anda sekarang siap digunakan pada bot WhatsApp!');
  console.log('========================================================');
}

runInteractiveLogin().catch((err) => {
  console.error('\n[ERROR]', err instanceof Error ? err.message : err);
  process.exit(1);
});
