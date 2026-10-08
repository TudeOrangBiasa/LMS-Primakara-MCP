import puppeteer, { type Page, type Browser } from "puppeteer";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs/promises";
import fsSync from "fs";
import type {
  KelasInfo,
  AssignmentInfo,
  CalendarEvent,
  CalendarData,
  UserProfile,
  LMSData,
  ScraperOptions,
} from "./types.js";
import { mapMoodleActionEvents, startOfTodayWitaSeconds, type MoodleActionEvent } from "./moodleEvents.js";
import { scrapeMateri, downloadMateriFile, type MateriData, type MateriDownloadResult } from "./materi.js";

export interface MateriCliOptions extends ScraperOptions {
  /** File output JSON (katalog materi / hasil unduh). */
  dataFile?: string;
  /** Tracker materi milik bot (seenKeys). Tidak ada = baseline. */
  trackerFile?: string;
  filesDir?: string;
  maxPerRun?: number;
  maxMb?: number;
}

export * from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SCRAPER_ENV = path.resolve(PROJECT_ROOT, ".env");
const PARENT_ENV = path.resolve(PROJECT_ROOT, "../.env");

if (fsSync.existsSync(SCRAPER_ENV)) {
  dotenv.config({ path: SCRAPER_ENV });
} else if (fsSync.existsSync(PARENT_ENV)) {
  dotenv.config({ path: PARENT_ENV });
} else {
  dotenv.config();
}

const LMS_URL = process.env.LMS_URL || "https://lms.primakara.ac.id";
const LMS_USERNAME = process.env.LMS_USERNAME || "";
const LMS_PASSWORD = process.env.LMS_PASSWORD || "";


/**
 * Cek apakah halaman saat ini sudah dalam keadaan login di dashboard LMS.
 */
async function isLoggedIn(page: Page): Promise<boolean> {
  const url = page.url();
  if (!url.includes("lms.primakara.ac.id") || url.includes("/login/")) {
    return false;
  }

  return await page.evaluate(() => {
    const text = document.body.textContent || "";
    if (text.includes("guest access") || text.includes("Log in")) {
      return false;
    }
    const hasUserMenu = !!document.querySelector(".usermenu, .userbutton, [data-region='usermenu']");
    const hasDashboard = !!document.querySelector("[data-region='myoverview'], .block_myoverview, .dashboard-card-deck");
    return hasUserMenu || hasDashboard;
  });
}

/**
 * Simpan cookie session ke file lokal.
 */
async function saveCookies(page: Page, filePath: string): Promise<void> {
  try {
    const cookies = await page.cookies();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(cookies, null, 2), "utf-8");
  } catch (err) {
    console.warn("[SESSION] Gagal menyimpan cookies:", err instanceof Error ? err.message : err);
  }
}

/**
 * Load cookie session dari file lokal ke browser page.
 */
async function loadCookies(page: Page, filePath: string): Promise<boolean> {
  try {
    if (!fsSync.existsSync(filePath)) return false;
    const content = await fs.readFile(filePath, "utf-8");
    const cookies = JSON.parse(content);
    if (!Array.isArray(cookies) || cookies.length === 0) return false;
    await page.setCookie(...cookies);
    return true;
  } catch (err) {
    console.warn("[SESSION] Gagal memuat cookies:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Optimasi request Puppeteer: blokir aset berat (gambar, font, media)
 * untuk menghemat bandwidth & mempercepat loading secara drastis di VM.
 */
async function setupPageOptimizations(page: Page): Promise<void> {
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    const resourceType = req.resourceType();
    if (["image", "media", "font"].includes(resourceType)) {
      req.abort();
    } else {
      req.continue();
    }
  });
}

/**
 * Login ke LMS via SSO Primakara.
 * Flow: LMS /login/index.php -> redirect ke SSO -> isi form -> redirect balik ke LMS.
 */
async function loginViaSSO(
  page: Page,
  username: string = LMS_USERNAME,
  password: string = LMS_PASSWORD
): Promise<void> {
  console.log(`[LOGIN] Navigasi ke login LMS untuk user ${username ? username.replace(/(?<=.{3}).(?=.*@)/g, '*') : 'default'}...`);
  
  await page.goto(`${LMS_URL}/login/index.php`, {
    waitUntil: "domcontentloaded",
    timeout: 30000,
  });

  let currentUrl = page.url();

  if (currentUrl.includes("lms.primakara.ac.id")) {
    const ssoLink = await page.$(
      'a[href*="auth/oidc"], a[href*="oauth2"], .potentialidp a, a[title*="SSO"], .login-identityproviders a, a[href*="auth/sso"]'
    );

    if (ssoLink) {
      await ssoLink.click();
      await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      currentUrl = page.url();
    } else {
      const ssoHref = await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll("a"));
        const sso = links.find(
          (a) =>
            a.href.includes("sso") ||
            a.href.includes("oauth") ||
            a.href.includes("oidc") ||
            (a.textContent || "").toLowerCase().includes("sso")
        );
        return sso?.href || "";
      });

      if (ssoHref) {
        await page.goto(ssoHref, { waitUntil: "domcontentloaded", timeout: 30000 });
        currentUrl = page.url();
      }
    }
  }

  if (currentUrl.includes("sso.primakara.ac.id")) {
    await page.waitForSelector("#email", { timeout: 15000 });
    await page.type("#email", username);
    await page.type("#password", password);
    await page.click('button[type="submit"]');

    await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));

    currentUrl = page.url();
    if (currentUrl.includes("sso.primakara.ac.id/login")) {
      throw new Error("SSO Login gagal. Kredensial (email / password) salah.");
    }

    let retries = 0;
    while (retries < 6 && !currentUrl.includes("/my/")) {
      await new Promise((r) => setTimeout(r, 1500));
      currentUrl = page.url();
      if (currentUrl.includes("/my/") || currentUrl.includes("lms.primakara.ac.id")) break;
      retries++;
    }
  }

  if (!page.url().includes("/my/")) {
    await page.goto(`${LMS_URL}/my/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await new Promise((r) => setTimeout(r, 1500));
  }

  const authenticated = await isLoggedIn(page);
  if (!authenticated) {
    throw new Error("Gagal autentikasi ke LMS. Masih berstatus guest atau belum login.");
  }

  console.log("[LOGIN] Berhasil masuk ke dashboard LMS via SSO.");
}

/**
 * Bersihkan teks jadwal dari karakter atau teks tambahan.
 */
function cleanJadwal(text: string): string {
  return text
    .replace(/\+\d+\s*lainnya\s*[^\w]*/gi, "")
    .replace(/[\u25BC\u25B2]/g, "")
    .trim();
}

/**
 * Pisahkan teks jadwal dan ruangan yang tergabung.
 */
function splitJadwalRuangan(text: string): { jadwal: string; ruangan: string } {
  const match = text.match(/^(.+?\d{2}[.:]\d{2})\s*(Ruang\s+\S+|Laboratorium\s+\S+(?:\s+\S+)?|Online|Lab\s+\S+)?$/i);
  if (match) {
    return {
      jadwal: match[1].trim(),
      ruangan: (match[2] || "").trim(),
    };
  }
  return { jadwal: text.trim(), ruangan: "" };
}

/**
 * Scrape data semua kelas yang terdaftar.
 */
export async function scrapeKelas(page: Page): Promise<KelasInfo[]> {
  console.log("[KELAS] Mengambil data kelas...");

  if (!page.url().includes("/my/")) {
    await page.goto(`${LMS_URL}/my/`, { waitUntil: "domcontentloaded", timeout: 30000 });
  }

  try {
    await page.waitForSelector('a.course-card[data-course-id]', { timeout: 15000 });
  } catch {
    console.log("[KELAS] Menunggu elemen course cards timeout, mencoba ekstrak elemen yang ada...");
  }
  await new Promise((r) => setTimeout(r, 2500));

  const rawKelas = await page.evaluate(() => {
    const result: {
      nama: string;
      semester: string;
      kategori: string;
      dosen: string;
      rawTexts: string[];
      progress: string;
    }[] = [];

    const courseCards = document.querySelectorAll('a.course-card[data-course-id]');
    if (courseCards.length === 0) return result;

    courseCards.forEach((card) => {
      const multilineEl = card.querySelector('span.multiline');
      const nama = multilineEl?.getAttribute('title') || multilineEl?.textContent?.trim() || "";
      if (!nama) return;

      const categoryEl = card.querySelector('span.categoryname');
      const semester = categoryEl?.textContent?.trim() || "";

      const kategoriEl = card.querySelector('.text-card-p');
      const kategori = kategoriEl?.textContent?.trim() || "";

      let dosen = "";
      let progress = "";

      const rawTexts: string[] = [];
      const allParagraphs = card.querySelectorAll('p');
      allParagraphs.forEach((p) => {
        const text = p.textContent?.trim() || "";
        if (!text || text === kategori) return;

        if (text.match(/^[A-Z\s]+$/) && text.length > 5 && !dosen) {
          dosen = text;
          return;
        }

        rawTexts.push(text);
      });

      const progressEl = card.querySelector('.progress-text, [class*="progress"]');
      if (progressEl) {
        const pText = progressEl.textContent?.trim() || "";
        const percentMatch = pText.match(/(\d+)%/);
        progress = percentMatch ? `${percentMatch[1]}%` : "";
      }

      result.push({ nama, semester, kategori, dosen, rawTexts, progress });
    });

    return result;
  });

  const kelas: KelasInfo[] = rawKelas.map((raw) => {
    const jadwal: string[] = [];
    let ruangan = "";

    for (const text of raw.rawTexts) {
      const cleaned = cleanJadwal(text);
      if (!cleaned) continue;

      if (cleaned.match(/senin|selasa|rabu|kamis|jumat|sabtu|minggu/i) && cleaned.match(/\d{2}[.:]\d{2}/)) {
        const parsed = splitJadwalRuangan(cleaned);
        jadwal.push(parsed.jadwal);
        if (parsed.ruangan && !ruangan) ruangan = parsed.ruangan;
      } else if (/ruang|laboratorium|lab\s|online/i.test(cleaned)) {
        if (!ruangan) ruangan = cleaned;
      }
    }

    return {
      nama: raw.nama,
      semester: raw.semester,
      kategori: raw.kategori,
      dosen: raw.dosen,
      jadwal,
      ruangan,
      progress: raw.progress,
    };
  });

  console.log(`[KELAS] Ditemukan ${kelas.length} kelas.`);
  return kelas;
}

const TUGAS_API_FUNCTION = "core_calendar_get_action_events_by_timesort";
const TUGAS_API_LIMIT = 50; // batas maksimum limitnum di Moodle

/**
 * Ambil tugas pending via web service AJAX bawaan Moodle
 * (`core_calendar_get_action_events_by_timesort`, sama seperti block Timeline).
 * Dipanggil dari dalam halaman yang sudah login supaya cookie session & sesskey ikut.
 * Mengembalikan null jika API tidak tersedia / gagal, supaya bisa fallback ke scrape DOM.
 */
async function fetchAssignmentsViaApi(page: Page): Promise<AssignmentInfo[] | null> {
  const timesortfrom = startOfTodayWitaSeconds();

  const response = await page.evaluate(
    async (lmsUrl: string, fnName: string, from: number, limit: number) => {
      const M = (window as unknown as { M?: { cfg?: { sesskey?: string; wwwroot?: string } } }).M;
      const sesskey = M?.cfg?.sesskey;
      if (!sesskey) {
        return { ok: false as const, error: "sesskey (M.cfg.sesskey) tidak ditemukan di halaman" };
      }
      const root = M?.cfg?.wwwroot || lmsUrl;

      try {
        const res = await fetch(
          `${root}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${fnName}`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([
              { index: 0, methodname: fnName, args: { timesortfrom: from, limitnum: limit } },
            ]),
          }
        );
        if (!res.ok) {
          return { ok: false as const, error: `HTTP ${res.status}` };
        }
        const json = await res.json();
        const first = Array.isArray(json) ? json[0] : json;
        if (!first || first.error) {
          const msg = first?.exception?.message || first?.exception?.errorcode || "respon error tanpa pesan";
          return { ok: false as const, error: String(msg) };
        }
        return { ok: true as const, events: (first.data?.events || []) as MoodleActionEvent[] };
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
    },
    LMS_URL,
    TUGAS_API_FUNCTION,
    timesortfrom,
    TUGAS_API_LIMIT
  );

  if (!response.ok) {
    console.warn(`[TUGAS] API Moodle gagal: ${response.error}`);
    return null;
  }

  const assignments = mapMoodleActionEvents(response.events);
  console.log(`[TUGAS] API Moodle mengembalikan ${response.events.length} event, ${assignments.length} dipakai sebagai tugas.`);
  return assignments;
}

/**
 * Fallback lama: scrape block "pending assignments" dari DOM dashboard.
 * Selector Primakara bisa berubah, jadi dipakai hanya jika API Moodle gagal.
 */
async function scrapeAssignmentsFromDom(page: Page): Promise<AssignmentInfo[] | string> {
  return await page.evaluate(() => {
    const allBlocks = document.querySelectorAll('.block, [data-block], aside .card, .card');

    for (const block of allBlocks) {
      const header = block.querySelector('h5, .card-title, .header-text, .card-header');
      const headerText = header?.textContent?.trim() || "";

      if (headerText.toLowerCase().includes("pending") || headerText.toLowerCase().includes("assignment")) {
        const blockText = block.textContent || "";

        if (blockText.includes("Hooray") || blockText.includes("submitted all")) {
          return "Semua tugas sudah dikumpulkan.";
        }

        const items = block.querySelectorAll('li, .event-list-item, [data-region="event-list-item"]');
        const assignments: AssignmentInfo[] = [];

        items.forEach((item) => {
          const namaEl = item.querySelector('.event-name a, h6 a, a, .event-name');
          const deadlineEl = item.querySelector('time, .date, small.text-right, .text-nowrap, .text-muted');
          const courseEl = item.querySelector('.course-name, .coursename, .dimmed, small.mb-0, .event-name + small');

          // Format Timeline Moodle: "Assignment is due · Nama Mata Kuliah"
          let course = courseEl?.textContent?.trim() || "";
          if (course.includes("·")) {
            course = course.split("·").pop()?.trim() || course;
          }

          const nama = namaEl?.textContent?.trim() || "";
          if (nama) {
            assignments.push({
              nama,
              deadline: deadlineEl?.getAttribute("datetime") || deadlineEl?.textContent?.trim() || "",
              course,
            });
          }
        });

        if (assignments.length > 0) return assignments;
      }
    }

    const bodyText = document.body.textContent || "";
    if (bodyText.includes("Hooray") && bodyText.includes("submitted all")) {
      return "Semua tugas sudah dikumpulkan.";
    }

    return "Tidak ada data pending assignments ditemukan.";
  });
}

/**
 * Scrape status pending assignments.
 * Utama: API Moodle (nama, mata kuliah & deadline akurat). Fallback: scrape DOM.
 */
export async function scrapePendingAssignments(page: Page): Promise<AssignmentInfo[] | string> {
  console.log("[TUGAS] Mengambil data pending assignments...");

  let result: AssignmentInfo[] | string;
  const apiResult = await fetchAssignmentsViaApi(page).catch((err) => {
    console.warn("[TUGAS] API Moodle error:", err instanceof Error ? err.message : err);
    return null;
  });

  if (apiResult !== null) {
    console.log("[TUGAS] Sumber data: API Moodle (core_calendar_get_action_events_by_timesort).");
    result = apiResult.length > 0 ? apiResult : "Tidak ada tugas pending saat ini.";
  } else {
    console.log("[TUGAS] Sumber data: fallback scrape DOM dashboard.");
    result = await scrapeAssignmentsFromDom(page);
  }

  console.log(`[TUGAS] ${typeof result === "string" ? result : `Ditemukan ${result.length} tugas pending.`}`);
  return result;
}

/**
 * Scrape data kalender bulan ini.
 */
export async function scrapeCalendar(page: Page): Promise<CalendarData> {
  console.log("[KALENDER] Mengambil data calendar...");

  const calendar = await page.evaluate(() => {
    const events: CalendarEvent[] = [];

    const monthEl = document.querySelector(
      '.calendar-controls .current, .calendarwrapper .current, [data-region="calendar"] .current'
    );
    const bulan = monthEl?.textContent?.trim() || "";

    const dayLinks = document.querySelectorAll('.calendarmonth td a, .minicalendar td a, td[data-day] a');
    dayLinks.forEach((link) => {
      const title = link.getAttribute("title") || "";
      const day = link.textContent?.trim() || "";
      if (title || day) {
        events.push({ tanggal: day, event: title || "Ada event" });
      }
    });

    return { bulan, events };
  });

  console.log(`[KALENDER] Bulan: ${calendar.bulan}, ${calendar.events.length} events.`);
  return calendar;
}

/**
 * Scrape data profil pengguna (Nama Lengkap dan NIM) dari LMS.
 */
export async function scrapeProfile(page: Page, fallbackNim?: string): Promise<UserProfile> {
  console.log("[PROFIL] Mengambil data profil pengguna...");

  const profile = await page.evaluate((defaultNim) => {
    const userTextEl = document.querySelector(
      '.usertext, .userbutton .usertext, .user-name, [data-region="usermenu"] .usertext'
    );
    let fullName = userTextEl?.textContent?.trim() || "";

    if (!fullName) {
      const avatarEl = document.querySelector('.userbutton .avatars, img.userpicture');
      fullName = avatarEl?.getAttribute('alt') || "";
    }

    let nim = defaultNim || "";
    const nimMatch = fullName.match(/\b(2\d{9})\b/);
    if (nimMatch) {
      nim = nimMatch[1];
      fullName = fullName
        .replace(nimMatch[1], "")
        .replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "")
        .trim();
    }

    return {
      nama: fullName || "Mahasiswa Primakara",
      nim: nim || defaultNim || "-",
    };
  }, fallbackNim || "");

  console.log(`[PROFIL] Terdeteksi: ${profile.nama} (${profile.nim})`);
  return profile;
}

/**
 * Validasi login user ke LMS via SSO Primakara (cepat tanpa scraping konten).
 */

export async function validateCredentials(
  username: string,
  password: string,
  sessionFile?: string
): Promise<boolean> {
  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = await browser.newPage();
    await setupPageOptimizations(page);
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    );

    await loginViaSSO(page, username, password);

    if (sessionFile) {
      await saveCookies(page, sessionFile);
    }
    return true;
  } catch (err) {
    console.error("[VALIDATE] Login gagal:", err instanceof Error ? err.message : err);
    return false;
  } finally {
    await browser.close().catch(() => {});
  }
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Buka browser, login (pakai session cache jika valid), lalu jalankan `task` dengan page yang sudah login.
 * Jika gagal, coba ulang sekali tanpa session cache.
 */
async function withLoggedInPage<T>(
  options: ScraperOptions,
  task: (page: Page) => Promise<T>
): Promise<T> {
  const {
    headless = true,
    useSessionCache = true,
    storageDir = path.resolve(PROJECT_ROOT, "storage"),
    retryCount = 1,
  } = options;

  const username = options.username || LMS_USERNAME;
  const password = options.password || LMS_PASSWORD;

  if (!username || !password) {
    throw new Error("Kredensial username dan password LMS belum diberikan.");
  }

  const sessionFile = options.sessionFile || path.resolve(storageDir, "session.json");

  let browser: Browser | null = null;

  const runOnce = async (isRetry = false): Promise<T> => {
    browser = await puppeteer.launch({
      headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });

    const page = await browser.newPage();
    await setupPageOptimizations(page);
    await page.setViewport({ width: 1280, height: 900 });
    await page.setUserAgent(DEFAULT_USER_AGENT);

    let loggedIn = false;

    // Coba gunakan session cache jika diaktifkan dan bukan retry paksa
    if (useSessionCache && !isRetry) {
      const hasCookies = await loadCookies(page, sessionFile);
      if (hasCookies) {
        console.log("[SESSION] Mencoba autentikasi menggunakan session cache...");
        await page.goto(`${LMS_URL}/my/`, { waitUntil: "domcontentloaded", timeout: 30000 });
        loggedIn = await isLoggedIn(page);

        if (loggedIn) {
          console.log("[SESSION] Session cache valid. Login SSO dilewati.");
        } else {
          console.log("[SESSION] Session cache kadaluarsa, perlu login ulang via SSO.");
        }
      }
    }

    // Jika belum login, jalankan flow login SSO
    if (!loggedIn) {
      await loginViaSSO(page, username, password);
      if (useSessionCache) {
        await saveCookies(page, sessionFile);
        console.log("[SESSION] Session cookies berhasil disimpan.");
      }
    }

    return await task(page);
  };

  try {
    return await runOnce(false);
  } catch (err) {
    if (browser) {
      await (browser as Browser).close().catch(() => {});
      browser = null;
    }

    if (retryCount > 0) {
      console.warn(`[RETRY] Scraping gagal (${err instanceof Error ? err.message : err}). Mencoba ulang tanpa cache session...`);
      // Hapus session file jika ada kemungkinan session corrupt
      try {
        if (fsSync.existsSync(sessionFile)) {
          await fs.unlink(sessionFile);
        }
      } catch {}

      return await runOnce(true);
    }

    throw err;
  } finally {
    if (browser) {
      await (browser as Browser).close().catch(() => {});
    }
  }
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
}

/**
 * Main scraper function yang dapat di-import dan dipanggil oleh module lain.
 */
export async function scrapeLMS(options: ScraperOptions = {}): Promise<LMSData> {
  const {
    saveDataCache = true,
    storageDir = path.resolve(PROJECT_ROOT, "storage"),
  } = options;
  const cacheFile = options.cacheFile || path.resolve(storageDir, "lms-latest.json");

  return await withLoggedInPage(options, async (page) => {
    // Ekstraksi data
    const [profile, kelas, pendingAssignments, calendar] = await Promise.all([
      scrapeProfile(page, options.username || LMS_USERNAME),
      scrapeKelas(page),
      scrapePendingAssignments(page),
      scrapeCalendar(page),
    ]);

    const result: LMSData = {
      scrapedAt: new Date().toISOString(),
      profile,
      kelas,
      pendingAssignments,
      calendar,
    };

    // Simpan hasil scraping ke data cache
    if (saveDataCache) {
      try {
        await writeJsonFile(cacheFile, result);
        console.log(`[STORAGE] Data berhasil disimpan ke ${cacheFile}`);
      } catch (err) {
        console.warn("[STORAGE] Gagal menyimpan cache data:", err instanceof Error ? err.message : err);
      }
    }

    return result;
  });
}

/**
 * Baca daftar key materi yang sudah dikenal dari tracker bot.
 * null = tracker belum ada (baseline).
 */
async function readKnownMateriKeys(trackerFile: string): Promise<Set<string> | null> {
  if (!fsSync.existsSync(trackerFile)) return null;
  try {
    const parsed = JSON.parse(await fs.readFile(trackerFile, "utf-8"));
    return new Set(Array.isArray(parsed?.seenKeys) ? parsed.seenKeys : []);
  } catch (err) {
    console.warn("[MATERI] Tracker tidak bisa dibaca, dianggap baseline:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Scrape katalog materi + unduh file untuk materi baru.
 */
export async function scrapeMateriLMS(options: MateriCliOptions): Promise<MateriData> {
  const storageDir = options.storageDir || path.resolve(PROJECT_ROOT, "storage");
  const dataFile = options.dataFile || path.resolve(storageDir, "materi-latest.json");
  const trackerFile = options.trackerFile || path.resolve(storageDir, "materi-tracker.json");
  const filesDir = options.filesDir || path.resolve(storageDir, "materi-files");
  const knownKeys = await readKnownMateriKeys(trackerFile);

  const data = await withLoggedInPage(options, (page) =>
    scrapeMateri(page, {
      lmsUrl: LMS_URL,
      knownKeys,
      maxPerRun: options.maxPerRun ?? 10,
      maxBytes: (options.maxMb ?? 50) * 1024 * 1024,
      filesDir,
      userAgent: DEFAULT_USER_AGENT,
    })
  );

  await writeJsonFile(dataFile, data);
  console.log(`[STORAGE] Data materi disimpan ke ${dataFile}`);
  return data;
}

/**
 * Unduh satu file materi (untuk perintah .materi kirim) dan simpan hasilnya ke resultFile.
 */
export async function downloadMateriLMS(
  options: MateriCliOptions & { fileUrl: string }
): Promise<MateriDownloadResult> {
  const storageDir = options.storageDir || path.resolve(PROJECT_ROOT, "storage");
  const filesDir = options.filesDir || path.resolve(storageDir, "materi-files");
  const resultFile = options.dataFile || path.resolve(storageDir, "materi-download.json");

  const result = await withLoggedInPage(options, (page) =>
    downloadMateriFile(page, options.fileUrl, filesDir, (options.maxMb ?? 50) * 1024 * 1024, DEFAULT_USER_AGENT)
  );

  await writeJsonFile(resultFile, result);
  console.log(`[MATERI] Unduh file: ${result.status}${result.error ? ` (${result.error})` : ""}`);
  return result;
}

// Eksekusi CLI jika file dijalankan langsung
const isMain = process.argv[1]?.endsWith("scraper.ts") || process.argv[1]?.endsWith("scraper.js");
if (isMain) {
  const cliArgs = process.argv.slice(2);
  let cliUsername = "";
  let cliPassword = "";
  let cliSession = "";
  let cliData = "";
  let cliCheckOnly = false;
  let cliMateri = false;
  let cliMateriDownload = "";
  let cliKnown = "";
  let cliFilesDir = "";
  let cliMaxPerRun: number | undefined;
  let cliMaxMb: number | undefined;

  for (let i = 0; i < cliArgs.length; i++) {
    if (cliArgs[i] === "--username" && cliArgs[i + 1]) cliUsername = cliArgs[++i];
    else if (cliArgs[i] === "--password" && cliArgs[i + 1]) cliPassword = cliArgs[++i];
    else if (cliArgs[i] === "--session" && cliArgs[i + 1]) cliSession = cliArgs[++i];
    else if (cliArgs[i] === "--data" && cliArgs[i + 1]) cliData = cliArgs[++i];
    else if (cliArgs[i] === "--check-only") cliCheckOnly = true;
    else if (cliArgs[i] === "--materi") cliMateri = true;
    else if (cliArgs[i] === "--materi-download" && cliArgs[i + 1]) cliMateriDownload = cliArgs[++i];
    else if (cliArgs[i] === "--known" && cliArgs[i + 1]) cliKnown = cliArgs[++i];
    else if (cliArgs[i] === "--files-dir" && cliArgs[i + 1]) cliFilesDir = cliArgs[++i];
    else if (cliArgs[i] === "--max-per-run" && cliArgs[i + 1]) cliMaxPerRun = Number(cliArgs[++i]);
    else if (cliArgs[i] === "--max-mb" && cliArgs[i + 1]) cliMaxMb = Number(cliArgs[++i]);
  }

  const targetUser = cliUsername || LMS_USERNAME;
  const targetPass = cliPassword || LMS_PASSWORD;

  console.log("=== LMS Primakara Scraper ===");
  console.log(`Target: ${LMS_URL}`);
  console.log(`User: ${targetUser ? targetUser.replace(/(?<=.{3}).(?=.*@)/g, '*') : '(kosong)'}\n`);

  const materiOptions: MateriCliOptions = {
    username: targetUser,
    password: targetPass,
    sessionFile: cliSession || undefined,
    dataFile: cliData || undefined,
    trackerFile: cliKnown || undefined,
    filesDir: cliFilesDir || undefined,
    maxPerRun: Number.isFinite(cliMaxPerRun) ? cliMaxPerRun : undefined,
    maxMb: Number.isFinite(cliMaxMb) ? cliMaxMb : undefined,
  };

  if (cliMateriDownload) {
    downloadMateriLMS({ ...materiOptions, fileUrl: cliMateriDownload })
      .then((result) => process.exit(result.status === "failed" ? 1 : 0))
      .catch((err) => {
        console.error("Fatal Error:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
  } else if (cliMateri) {
    scrapeMateriLMS(materiOptions)
      .then((data) => {
        console.log(`\n=== HASIL MATERI ===\n${data.courses.length} course, ${data.items.length} materi.`);
        process.exit(0);
      })
      .catch((err) => {
        console.error("Fatal Error:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
  } else if (cliCheckOnly) {
    validateCredentials(targetUser, targetPass, cliSession || undefined)
      .then((isValid) => {
        if (isValid) {
          console.log("[RESULT] AUTH_SUCCESS");
          process.exit(0);
        } else {
          console.log("[RESULT] AUTH_FAILED");
          process.exit(1);
        }
      })
      .catch((err) => {
        console.error("Fatal Error:", err instanceof Error ? err.message : err);
        process.exit(1);
      });
  } else {
    scrapeLMS({
      username: targetUser,
      password: targetPass,
      sessionFile: cliSession || undefined,
      cacheFile: cliData || undefined,
    })
      .then((data) => {
        console.log("\n=== HASIL SCRAPING ===\n");
        console.log(`Berhasil mengambil ${data.kelas.length} kelas.`);
        process.exit(0);
      })
      .catch((error) => {
        console.error("Fatal Error:", error instanceof Error ? error.message : error);
        process.exit(1);
      });
  }
}

