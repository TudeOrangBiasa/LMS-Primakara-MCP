import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mapMoodleActionEvents, startOfTodayWitaSeconds, type MoodleActionEvent } from "../src/moodleEvents.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(__dirname, "fixtures/action-events.json"), "utf-8"));
const events: MoodleActionEvent[] = fixture[0].data.events;

test("mapMoodleActionEvents: isi nama, mata kuliah & deadline", () => {
  const result = mapMoodleActionEvents(events);

  // Event "open" (kuis dibuka) dan "gradingdue" (khusus dosen) dibuang
  assert.equal(result.length, 2);

  // Diurutkan dari deadline terdekat
  assert.equal(result[0].nama, "Kuis 3");
  assert.equal(result[0].course, "Basis Data - B");
  assert.equal(result[0].deadlineTs, 1791475140 * 1000);
  assert.match(result[0].deadline, /WITA$/);

  assert.equal(result[1].nama, "Laporan Kelompok Sprint 2");
  assert.equal(result[1].course, "Rekayasa Perangkat Lunak - A");
  assert.equal(result[1].url, "https://lms.primakara.ac.id/mod/assign/view.php?id=4411");
  // 1791561540 = Jumat, 9 Oktober 2026 23.59 WITA
  assert.match(result[1].deadline, /9 Oktober 2026/);
  assert.match(result[1].deadline, /23[.:]59/);
});

test("mapMoodleActionEvents: input kosong / bukan array", () => {
  assert.deepEqual(mapMoodleActionEvents([]), []);
  assert.deepEqual(mapMoodleActionEvents(undefined as unknown as MoodleActionEvent[]), []);
});

test("startOfTodayWitaSeconds: 00:00 WITA", () => {
  // 8 Okt 2026 13:16 WITA = 05:16 UTC
  const now = Date.UTC(2026, 9, 8, 5, 16);
  // 8 Okt 2026 00:00 WITA = 7 Okt 2026 16:00 UTC
  assert.equal(startOfTodayWitaSeconds(now), Date.UTC(2026, 9, 7, 16, 0) / 1000);
});
