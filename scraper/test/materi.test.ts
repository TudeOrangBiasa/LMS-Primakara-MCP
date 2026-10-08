import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  buildMateriItems,
  filenameFromContentDisposition,
  parsePluginfileUrl,
  selectNewItems,
  materiFileKey,
  type RawModuleDetail,
} from "../src/materiUtils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(path.join(__dirname, "fixtures/materi-raw.json"), "utf-8"));
const details = new Map<number, RawModuleDetail>(
  Object.entries(raw.details as Record<string, RawModuleDetail>).map(([k, v]) => [Number(k), v])
);

test("parsePluginfileUrl: komponen, area, itemid & nama file ter-decode", () => {
  const info = parsePluginfileUrl("https://lms.primakara.ac.id/pluginfile.php/9002/mod_folder/content/7/sub/Slide%202.pdf?forcedownload=1");
  assert.ok(info);
  assert.equal(info.component, "mod_folder");
  assert.equal(info.area, "content");
  assert.equal(info.itemId, "7");
  assert.equal(info.filePath, "/sub/Slide 2.pdf");
  assert.equal(info.filename, "Slide 2.pdf");
  assert.equal(parsePluginfileUrl("https://lms.primakara.ac.id/mod/resource/view.php?id=1"), null);
});

test("materiFileKey: revisi (itemid) tidak memengaruhi key", () => {
  const a = parsePluginfileUrl("https://x/pluginfile.php/9/mod_folder/content/7/a.pdf")!;
  const b = parsePluginfileUrl("https://x/pluginfile.php/9/mod_folder/content/8/a.pdf")!;
  assert.equal(materiFileKey(1, a), materiFileKey(1, b));
});

test("buildMateriItems: file resource/folder/lampiran tugas & link url", () => {
  const items = buildMateriItems(raw.course, raw.modules, details);

  assert.deepEqual(
    items.map((i) => [i.modType, i.type, i.filename ?? i.externalUrl]),
    [
      ["resource", "file", "Modul 1 Basis Data.pdf"], // duplikat object+a jadi 1, logo tema dibuang
      ["folder", "file", "Slide 1.pptx"],
      ["folder", "file", "Slide 2.pdf"],
      ["assign", "file", "Soal ERD.docx"], // gambar inline & file submission mahasiswa dibuang
      ["url", "url", "https://youtu.be/abc123"],
    ]
  );

  const modul = items[0];
  assert.equal(modul.course, "Basis Data - B");
  assert.equal(modul.moduleName, "Modul Pertemuan 1");
  assert.equal(modul.fileurl, "https://lms.primakara.ac.id/pluginfile.php/9001/mod_resource/content/3/Modul%201%20Basis%20Data.pdf");
  assert.equal(new Set(items.map((i) => i.key)).size, items.length);
});

test("selectNewItems: baseline tidak memilih apa pun, lalu batasi per run", () => {
  const items = buildMateriItems(raw.course, raw.modules, details);
  assert.deepEqual(selectNewItems(items, null, 10), []);

  const known = new Set([items[0].key, items[1].key]);
  const picked = selectNewItems(items, known, 2);
  assert.deepEqual(picked.map((i) => i.key), [items[2].key, items[3].key]);
});

test("filenameFromContentDisposition", () => {
  assert.equal(filenameFromContentDisposition('attachment; filename="Modul 1.pdf"'), "Modul 1.pdf");
  assert.equal(filenameFromContentDisposition("inline; filename*=UTF-8''Slide%20Bab%202.pptx"), "Slide Bab 2.pptx");
  assert.equal(filenameFromContentDisposition(null), "");
});
