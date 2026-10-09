/**
 * Helper murni (tanpa Puppeteer) untuk fitur materi: parsing URL pluginfile,
 * pembentukan item materi, dan pemilihan item baru. Dipisah supaya bisa dites offline.
 */

/** Jenis modul Moodle yang dipantau sebagai materi. */
export type MateriModType = "resource" | "folder" | "assign" | "url";
export const MATERI_MODTYPES: ReadonlySet<string> = new Set(["resource", "folder", "assign", "url"]);

export interface MateriCourse {
  id: number;
  nama: string;
}

export interface MateriDownload {
  status: "ok" | "too_large" | "failed";
  localPath?: string;
  error?: string;
}

export interface MateriItem {
  /** ID unik & stabil untuk tracker anti-spam. */
  key: string;
  courseId: number;
  course: string;
  cmid: number;
  /** Nama aktivitas di halaman course (misal "Modul Pertemuan 3"). */
  moduleName: string;
  section?: string;
  /** Asal materi: resource (File), folder, assign (lampiran tugas), url (Link). */
  modType: MateriModType;
  /** file = bisa diunduh (pluginfile), url = link eksternal. */
  type: "file" | "url";
  filename?: string;
  /** URL pluginfile LMS (hanya bisa dibuka jika login). */
  fileurl?: string;
  /** URL eksternal untuk mod_url (YouTube, Drive, dll). */
  externalUrl?: string;
  /** Link halaman aktivitas di LMS. */
  viewUrl: string;
  filesize?: number;
  /** Epoch milidetik dari header Last-Modified (jika sudah diunduh). */
  timemodified?: number;
  mimetype?: string;
  download?: MateriDownload;
}

export interface MateriData {
  scrapedAt: string;
  /** true = tracker belum ada, semua item hanya dicatat (tidak dikirim). */
  baseline: boolean;
  courseSource: "api" | "dom";
  courses: MateriCourse[];
  items: MateriItem[];
  errors: string[];
}

/** Hasil mentah dari halaman course (course/view.php). */
export interface RawCourseModule {
  cmid: number;
  modtype: string;
  name: string;
  section: string;
  viewUrl: string;
}

export interface RawLink {
  url: string;
  tag: string;
}

/** Hasil mentah dari halaman aktivitas (mod/xxx/view.php). */
export interface RawModuleDetail {
  links: RawLink[];
  externalUrl: string;
  directFile: string;
}

export interface PluginfileInfo {
  contextId: string;
  component: string;
  area: string;
  itemId: string;
  /** Path file setelah itemid, misal "/sub/Modul 1.pdf". */
  filePath: string;
  filename: string;
}

/**
 * Parsing URL pluginfile Moodle:
 * /pluginfile.php/<contextid>/<component>/<filearea>/<itemid>/<path>/<filename>
 */
export function parsePluginfileUrl(rawUrl: string): PluginfileInfo | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const marker = "/pluginfile.php/";
  const idx = url.pathname.indexOf(marker);
  if (idx < 0) return null;

  const parts = url.pathname.slice(idx + marker.length).split("/").filter((p) => p.length > 0);
  if (parts.length < 5) return null;

  const [contextId, component, area, itemId, ...rest] = parts;
  const decoded = rest.map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });

  return {
    contextId,
    component,
    area,
    itemId,
    filePath: "/" + decoded.join("/"),
    filename: decoded[decoded.length - 1] || "",
  };
}

/** Hilangkan query (?forcedownload=1 dll) supaya URL file konsisten. */
export function cleanFileUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return rawUrl;
  }
}

/**
 * Key file: cmid + component/area + path tanpa itemid. Itemid pada mod_resource &
 * mod_folder adalah nomor revisi yang naik setiap ada perubahan, jadi tidak dipakai
 * (supaya satu file tambahan di folder tidak membuat semua file dianggap baru).
 */
export function materiFileKey(cmid: number, info: PluginfileInfo): string {
  return `file:${cmid}:${info.component}/${info.area}${info.filePath}`.toLowerCase();
}

export function materiUrlKey(cmid: number, externalUrl: string): string {
  return `url:${cmid}:${externalUrl}`;
}

/** Filter link pluginfile yang relevan untuk tiap jenis modul. */
function isRelevantFile(modtype: string, info: PluginfileInfo, tag: string): boolean {
  switch (modtype) {
    case "resource":
      return info.component === "mod_resource" && info.area === "content";
    case "folder":
      return info.component === "mod_folder" && info.area === "content";
    case "assign":
      // Lampiran tugas dari dosen; file di deskripsi hanya jika berupa link (bukan gambar inline)
      return (
        info.component === "mod_assign" &&
        (info.area === "introattachment" || (info.area === "intro" && tag === "a"))
      );
    default:
      return false;
  }
}

/**
 * Gabungkan modul course + detail halaman aktivitas menjadi daftar MateriItem.
 */
export function buildMateriItems(
  course: MateriCourse,
  modules: RawCourseModule[],
  details: Map<number, RawModuleDetail>
): MateriItem[] {
  const items: MateriItem[] = [];
  const seen = new Set<string>();

  for (const mod of modules) {
    if (!MATERI_MODTYPES.has(mod.modtype)) continue;
    const detail = details.get(mod.cmid);
    if (!detail) continue;

    const base = {
      courseId: course.id,
      course: course.nama,
      cmid: mod.cmid,
      moduleName: mod.name,
      section: mod.section || undefined,
      modType: mod.modtype as MateriModType,
      viewUrl: mod.viewUrl,
    };

    if (mod.modtype === "url") {
      if (!detail.externalUrl) continue;
      const key = materiUrlKey(mod.cmid, detail.externalUrl);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...base, key, type: "url", externalUrl: detail.externalUrl });
      continue;
    }

    const candidates: RawLink[] = [...detail.links];
    if (detail.directFile) candidates.unshift({ url: detail.directFile, tag: "a" });

    for (const link of candidates) {
      const info = parsePluginfileUrl(link.url);
      if (!info || !info.filename || !isRelevantFile(mod.modtype, info, link.tag)) continue;
      const key = materiFileKey(mod.cmid, info);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        ...base,
        key,
        type: "file",
        filename: info.filename,
        fileurl: cleanFileUrl(link.url),
      });
    }
  }

  return items;
}

/**
 * Pilih item yang belum pernah dilihat (urutan dipertahankan), maksimal `maxPerRun`.
 * knownKeys null = baseline (tracker belum ada) -> tidak ada yang dipilih.
 */
export function selectNewItems<T extends { key: string }>(
  items: T[],
  knownKeys: Set<string> | null,
  maxPerRun: number
): T[] {
  if (knownKeys === null) return [];
  return items.filter((i) => !knownKeys.has(i.key)).slice(0, Math.max(0, maxPerRun));
}

/** Ambil nama file dari header Content-Disposition (mendukung filename*=UTF-8''...). */
export function filenameFromContentDisposition(header: string | null | undefined): string {
  if (!header) return "";
  const star = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      return star[1].trim();
    }
  }
  const plain = header.match(/filename\s*=\s*"?([^";]+)"?/);
  return plain ? plain[1].trim() : "";
}

/** Nama file aman untuk disimpan di disk. */
export function safeFilename(name: string): string {
  const cleaned = name.replace(/[\/\\?%*:|"<>\x00-\x1f]/g, "_").trim();
  return cleaned.slice(0, 150) || "materi";
}
