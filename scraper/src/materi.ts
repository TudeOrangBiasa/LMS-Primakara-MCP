import type { Page } from "puppeteer";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import crypto from "crypto";
import {
  MATERI_MODTYPES,
  buildMateriItems,
  filenameFromContentDisposition,
  parsePluginfileUrl,
  safeFilename,
  selectNewItems,
  type MateriCourse,
  type MateriData,
  type MateriItem,
  type RawCourseModule,
  type RawLink,
  type RawModuleDetail,
} from "./materiUtils.js";

export * from "./materiUtils.js";

/*
 * Catatan fungsi Moodle (dicek dari db/services.php Moodle):
 * - core_course_get_enrolled_courses_by_timeline_classification -> 'ajax' => true (dipakai block Course overview)
 * - core_course_get_contents, mod_assign_get_assignments, mod_resource/folder/url_get_*_by_courses
 *   -> TIDAK ajax-enabled (hanya web service token / mobile app), jadi tidak bisa dipanggil dari sesi browser.
 * Karena itu isi course diambil dari HTML course/view.php dan halaman tiap aktivitas.
 *
 * PENTING: callback page.evaluate tidak boleh berisi function bernama/const arrow
 * (tsx memakai esbuild keepNames yang menyisipkan helper __name yang tidak ada di browser).
 */

export interface MateriScrapeOptions {
  lmsUrl: string;
  /** null = baseline (tracker belum ada): tidak ada file yang diunduh. */
  knownKeys: Set<string> | null;
  maxPerRun: number;
  maxBytes: number;
  filesDir: string;
  userAgent?: string;
}

export interface MateriDownloadResult {
  status: "ok" | "too_large" | "failed";
  localPath?: string;
  filename?: string;
  filesize?: number;
  mimetype?: string;
  timemodified?: number;
  error?: string;
}

/** Jalankan tugas async dengan batas paralel. Urutan hasil = urutan input. */
async function runWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Panggil web service AJAX Moodle dari halaman yang sudah login (sesskey dari M.cfg).
 */
async function callMoodleAjax<T>(page: Page, lmsUrl: string, methodname: string, args: Record<string, unknown>): Promise<T> {
  const response = await page.evaluate(
    async (fallbackRoot: string, fnName: string, fnArgs: Record<string, unknown>) => {
      const M = (window as unknown as { M?: { cfg?: { sesskey?: string; wwwroot?: string } } }).M;
      const sesskey = M?.cfg?.sesskey;
      if (!sesskey) return { ok: false as const, error: "sesskey (M.cfg.sesskey) tidak ditemukan di halaman" };
      const root = M?.cfg?.wwwroot || fallbackRoot;
      try {
        const res = await fetch(`${root}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${fnName}`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify([{ index: 0, methodname: fnName, args: fnArgs }]),
        });
        if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}` };
        const json = await res.json();
        const first = Array.isArray(json) ? json[0] : json;
        if (!first || first.error) {
          return { ok: false as const, error: String(first?.exception?.message || first?.exception?.errorcode || "respon error") };
        }
        return { ok: true as const, data: first.data as unknown };
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
      }
    },
    lmsUrl,
    methodname,
    args
  );

  if (!response.ok) throw new Error(`${methodname}: ${response.error}`);
  return response.data as T;
}

/**
 * Daftar course yang sedang diikuti. Utama via AJAX, fallback dari kartu course di dashboard.
 */
export async function fetchEnrolledCourses(page: Page, lmsUrl: string): Promise<{ courses: MateriCourse[]; source: "api" | "dom" }> {
  try {
    const data = await callMoodleAjax<{ courses?: { id: number; fullname?: string; shortname?: string }[] }>(
      page,
      lmsUrl,
      "core_course_get_enrolled_courses_by_timeline_classification",
      { classification: "inprogress", limit: 0, offset: 0 }
    );
    const courses = (data.courses || [])
      .filter((c) => typeof c.id === "number")
      .map((c) => ({ id: c.id, nama: (c.fullname || c.shortname || `Course ${c.id}`).trim() }));
    console.log(`[MATERI] Daftar course via API Moodle: ${courses.length} course.`);
    return { courses, source: "api" };
  } catch (err) {
    console.warn(`[MATERI] API daftar course gagal (${err instanceof Error ? err.message : err}), fallback ke kartu course dashboard.`);
  }

  await page.waitForSelector("[data-course-id]", { timeout: 15000 }).catch(() => {});
  const courses = await page.evaluate(() => {
    const result: { id: number; nama: string }[] = [];
    const seenIds = new Set<number>();
    document.querySelectorAll("[data-course-id]").forEach((el) => {
      const id = parseInt(el.getAttribute("data-course-id") || "", 10);
      if (!id || seenIds.has(id)) return;
      const nameEl = el.querySelector("span.multiline, .coursename, .course-title");
      const nama = nameEl?.getAttribute("title") || nameEl?.textContent?.trim() || `Course ${id}`;
      seenIds.add(id);
      result.push({ id, nama: nama.replace(/\s+/g, " ").trim() });
    });
    return result;
  });
  console.log(`[MATERI] Daftar course via DOM dashboard: ${courses.length} course.`);
  return { courses, source: "dom" };
}

/** Parsing halaman course di browser (DOMParser). */
const parseCoursePageInBrowser = async (pageUrl: string) => {
  const res = await fetch(pageUrl, { credentials: "same-origin" });
  if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}`, modules: [], sectionLinks: [] as string[] };
  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");

  const modules: { cmid: number; modtype: string; name: string; section: string; viewUrl: string }[] = [];
  const seenCm = new Set<number>();

  doc.querySelectorAll('li.activity[id^="module-"], [data-for="cmitem"]').forEach((el) => {
    const idAttr = el.getAttribute("data-id") || (el.id || "").replace("module-", "");
    const cmid = parseInt(idAttr, 10);
    if (!cmid || seenCm.has(cmid)) return;

    const linkEl = el.querySelector('a.aalink, a[href*="/mod/"]');
    const rawHref = linkEl?.getAttribute("href") || "";
    let viewUrl = "";
    try {
      viewUrl = rawHref ? new URL(rawHref, pageUrl).href : "";
    } catch {
      viewUrl = "";
    }

    const clsMatch = (el.getAttribute("class") || "").match(/modtype_(\w+)/);
    const hrefMatch = viewUrl.match(/\/mod\/(\w+)\/view\.php/);
    const modtype = clsMatch ? clsMatch[1] : hrefMatch ? hrefMatch[1] : "";

    let name = el.getAttribute("data-activityname") || el.querySelector("[data-activityname]")?.getAttribute("data-activityname") || "";
    if (!name) {
      const inst = el.querySelector(".instancename");
      if (inst) {
        const clone = inst.cloneNode(true) as Element;
        clone.querySelectorAll(".accesshide").forEach((h) => h.remove());
        name = clone.textContent || "";
      }
    }

    const sectionEl = el.closest('li.section, [data-for="section"]');
    const sectionTitle = sectionEl?.querySelector('.sectionname, [data-for="section_title"], h3');
    const section = (sectionTitle?.textContent || "").replace(/\s+/g, " ").trim();

    seenCm.add(cmid);
    modules.push({ cmid, modtype, name: name.replace(/\s+/g, " ").trim(), section, viewUrl });
  });

  const sectionLinks: string[] = [];
  if (modules.length === 0) {
    doc.querySelectorAll('a[href*="course/view.php?id="][href*="section="], a[href*="/course/section.php?id="]').forEach((a) => {
      try {
        const href = new URL(a.getAttribute("href") || "", pageUrl).href;
        if (!sectionLinks.includes(href)) sectionLinks.push(href);
      } catch {
        // abaikan link tidak valid
      }
    });
  }

  return { ok: true as const, error: "", modules, sectionLinks };
};

/**
 * Ambil daftar aktivitas sebuah course dari course/view.php (termasuk format "satu section per halaman").
 */
export async function fetchCourseModules(page: Page, lmsUrl: string, courseId: number): Promise<RawCourseModule[]> {
  const first = await page.evaluate(parseCoursePageInBrowser, `${lmsUrl}/course/view.php?id=${courseId}`);
  if (!first.ok) throw new Error(`course ${courseId}: ${first.error}`);

  const modules: RawCourseModule[] = [...first.modules];
  if (modules.length === 0 && first.sectionLinks.length > 0) {
    const pages = await runWithConcurrency(first.sectionLinks.slice(0, 40), 3, (url) =>
      page.evaluate(parseCoursePageInBrowser, url).catch(() => null)
    );
    const seen = new Set<number>();
    for (const p of pages) {
      if (!p || !p.ok) continue;
      for (const m of p.modules) {
        if (seen.has(m.cmid)) continue;
        seen.add(m.cmid);
        modules.push(m);
      }
    }
  }

  return modules.map((m) => ({
    ...m,
    viewUrl: m.viewUrl || `${lmsUrl}/mod/${m.modtype}/view.php?id=${m.cmid}`,
  }));
}

/** Parsing halaman aktivitas di browser: kumpulkan link pluginfile & URL eksternal. */
const parseModulePageInBrowser = async (pageUrl: string, modtype: string, lmsHost: string) => {
  const res = await fetch(pageUrl, { credentials: "same-origin" });
  if (!res.ok) return { ok: false as const, error: `HTTP ${res.status}`, links: [], externalUrl: "", directFile: "" };

  const ctype = res.headers.get("content-type") || "";
  if (!ctype.includes("text/html")) {
    // Moodle langsung mengarahkan ke file (display "force download")
    try {
      await res.body?.cancel();
    } catch {
      // abaikan
    }
    return { ok: true as const, error: "", links: [], externalUrl: "", directFile: res.url };
  }

  const html = await res.text();
  const doc = new DOMParser().parseFromString(html, "text/html");
  const links: { url: string; tag: string }[] = [];

  doc.querySelectorAll("a[href], object[data], iframe[src], embed[src], frame[src], img[src]").forEach((el) => {
    const raw = el.getAttribute("href") || el.getAttribute("data") || el.getAttribute("src") || "";
    if (!raw.includes("/pluginfile.php/")) return;
    try {
      links.push({ url: new URL(raw, pageUrl).href, tag: el.tagName.toLowerCase() });
    } catch {
      // abaikan
    }
  });

  let externalUrl = "";
  if (modtype === "url") {
    externalUrl = doc.querySelector(".urlworkaround a[href]")?.getAttribute("href") || "";
    if (!externalUrl) {
      doc.querySelectorAll('[role="main"] iframe[src], [role="main"] object[data], [role="main"] a[href]').forEach((el) => {
        if (externalUrl) return;
        const raw = el.getAttribute("src") || el.getAttribute("data") || el.getAttribute("href") || "";
        try {
          const u = new URL(raw, pageUrl);
          if (/^https?:$/.test(u.protocol) && u.host !== lmsHost) externalUrl = u.href;
        } catch {
          // abaikan
        }
      });
    }
  }

  return { ok: true as const, error: "", links, externalUrl, directFile: "" };
};

export async function fetchModuleDetail(page: Page, lmsUrl: string, mod: RawCourseModule): Promise<RawModuleDetail> {
  // forceview=1: tampilkan halaman aktivitas, jangan redirect ke file/link eksternal
  const url = new URL(mod.viewUrl);
  if (mod.modtype === "resource" || mod.modtype === "url") url.searchParams.set("forceview", "1");
  const lmsHost = new URL(lmsUrl).host;

  const result = await page.evaluate(parseModulePageInBrowser, url.href, mod.modtype, lmsHost);
  if (!result.ok) throw new Error(`cm ${mod.cmid}: ${result.error}`);
  return { links: result.links as RawLink[], externalUrl: result.externalUrl, directFile: result.directFile };
}

/**
 * Unduh file pluginfile memakai cookie session Puppeteer (Node fetch, streaming ke disk).
 * File lebih besar dari maxBytes tidak diunduh (status too_large).
 */
export async function downloadMateriFile(
  page: Page,
  fileUrl: string,
  filesDir: string,
  maxBytes: number,
  userAgent?: string
): Promise<MateriDownloadResult> {
  const cookies = await page.cookies(fileUrl);
  const headers: Record<string, string> = {
    Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; "),
  };
  if (userAgent) headers["User-Agent"] = userAgent;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5 * 60 * 1000);

  try {
    const res = await fetch(fileUrl, { headers, redirect: "follow", signal: controller.signal });
    if (!res.ok) return { status: "failed", error: `HTTP ${res.status}` };

    const mimetype = (res.headers.get("content-type") || "").split(";")[0].trim();
    if (mimetype === "text/html") {
      await res.body?.cancel().catch(() => {});
      return { status: "failed", error: "Respon berupa halaman HTML (kemungkinan sesi login habis)" };
    }

    const lastModified = Date.parse(res.headers.get("last-modified") || "");
    const timemodified = Number.isNaN(lastModified) ? undefined : lastModified;
    const info = parsePluginfileUrl(fileUrl);
    const filename = filenameFromContentDisposition(res.headers.get("content-disposition")) || info?.filename || "materi";

    const declared = Number(res.headers.get("content-length") || "0");
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return { status: "too_large", filename, filesize: declared, mimetype, timemodified };
    }
    if (!res.body) return { status: "failed", error: "Body respon kosong" };

    await fs.mkdir(filesDir, { recursive: true });
    const hash = crypto.createHash("sha1").update(fileUrl).digest("hex").slice(0, 10);
    const localPath = path.join(filesDir, `${hash}-${safeFilename(filename)}`);
    const handle = await fs.open(localPath, "w");
    let total = 0;
    let tooLarge = false;

    try {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          tooLarge = true;
          await reader.cancel().catch(() => {});
          break;
        }
        await handle.write(value);
      }
    } finally {
      await handle.close();
    }

    if (tooLarge) {
      await fs.unlink(localPath).catch(() => {});
      return { status: "too_large", filename, filesize: total, mimetype, timemodified };
    }

    return { status: "ok", localPath, filename, filesize: total, mimetype, timemodified };
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function applyDownload(item: MateriItem, result: MateriDownloadResult): void {
  if (result.filename) item.filename = result.filename;
  if (result.filesize !== undefined) item.filesize = result.filesize;
  if (result.mimetype) item.mimetype = result.mimetype;
  if (result.timemodified !== undefined) item.timemodified = result.timemodified;
  item.download = { status: result.status, localPath: result.localPath, error: result.error };
}

/**
 * Kumpulkan katalog materi semua course, lalu unduh file untuk item baru (maks maxPerRun).
 */
export async function scrapeMateri(page: Page, opts: MateriScrapeOptions): Promise<MateriData> {
  const errors: string[] = [];
  const { courses, source } = await fetchEnrolledCourses(page, opts.lmsUrl);

  const perCourse = await runWithConcurrency(courses, 2, async (course) => {
    try {
      const modules = (await fetchCourseModules(page, opts.lmsUrl, course.id)).filter((m) => MATERI_MODTYPES.has(m.modtype));
      const details = new Map<number, RawModuleDetail>();
      await runWithConcurrency(modules, 4, async (mod) => {
        try {
          details.set(mod.cmid, await fetchModuleDetail(page, opts.lmsUrl, mod));
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      });
      const items = buildMateriItems(course, modules, details);
      console.log(`[MATERI] ${course.nama}: ${modules.length} aktivitas, ${items.length} materi.`);
      return items;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      return [] as MateriItem[];
    }
  });

  const items = perCourse.flat();
  const baseline = opts.knownKeys === null;

  // Bersihkan file unduhan lama (sudah terkirim / tidak terpakai)
  if (fsSync.existsSync(opts.filesDir)) {
    await fs.rm(opts.filesDir, { recursive: true, force: true }).catch(() => {});
  }

  const toDownload = selectNewItems(items, opts.knownKeys, opts.maxPerRun).filter((i) => i.type === "file" && i.fileurl);
  for (const item of toDownload) {
    const result = await downloadMateriFile(page, item.fileurl!, opts.filesDir, opts.maxBytes, opts.userAgent);
    applyDownload(item, result);
    console.log(`[MATERI] Unduh "${item.filename}": ${result.status}${result.error ? ` (${result.error})` : ""}`);
  }

  if (baseline) {
    console.log(`[MATERI] Tracker belum ada: mode baseline, ${items.length} materi hanya dicatat (tanpa unduh).`);
  }
  if (errors.length > 0) {
    console.warn(`[MATERI] ${errors.length} error saat mengambil materi (lihat field errors).`);
  }

  return {
    scrapedAt: new Date().toISOString(),
    baseline,
    courseSource: source,
    courses,
    items,
    errors,
  };
}
