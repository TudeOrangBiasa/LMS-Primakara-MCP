import './helpers/multiUserEnv.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { FAKE_TOKEN, TEST_LMS_URL } from './helpers/multiUserEnv.js';

const rest = await import('../src/services/moodleRest.js');
const botEvents = await import('../src/services/moodleEvents.js');
const scraperEvents = await import('../scraper/src/moodleEvents.js');

after(() => rest.setFetchForTests(null));

function respond(json: unknown, calls: Array<{ url: string; body: string }> = []) {
  rest.setFetchForTests(async (url, init) => {
    calls.push({ url, body: init.body });
    return { ok: true, status: 200, json: async () => json };
  });
}

test('callWs menolak fungsi di luar whitelist (token = akses penuh app Moodle)', async () => {
  respond({});
  await assert.rejects(rest.callWs(FAKE_TOKEN, 'mod_assign_save_submission'), /tidak diizinkan/);
  await assert.rejects(rest.callWs(FAKE_TOKEN, 'core_message_send_instant_messages'), /tidak diizinkan/);
});

test('callWs kirim token & argumen ke REST server.php', async () => {
  const calls: Array<{ url: string; body: string }> = [];
  respond({ events: [] }, calls);
  await rest.getPendingAssignments(FAKE_TOKEN, Date.parse('2026-10-09T10:00:00Z'));
  assert.equal(calls[0].url, `${TEST_LMS_URL}/webservice/rest/server.php`);
  const params = new URLSearchParams(calls[0].body);
  assert.equal(params.get('wstoken'), FAKE_TOKEN);
  assert.equal(params.get('wsfunction'), 'core_calendar_get_action_events_by_timesort');
  assert.equal(params.get('moodlewsrestformat'), 'json');
  assert.equal(params.get('limitnum'), '50');
  assert.equal(params.get('timesortfrom'), String(Date.parse('2026-10-08T16:00:00Z') / 1000));
});

test('invalidtoken -> MoodleTokenError, error lain -> MoodleWsError', async () => {
  respond({ exception: 'moodle_exception', errorcode: 'invalidtoken', message: 'Invalid token - token expired' });
  await assert.rejects(rest.getSiteInfo(FAKE_TOKEN), rest.MoodleTokenError);
  respond({ exception: 'webservice_access_exception', errorcode: 'accessexception', message: 'Access control exception' });
  await assert.rejects(rest.getSiteInfo(FAKE_TOKEN), rest.MoodleWsError);
  rest.setFetchForTests(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await assert.rejects(rest.getSiteInfo(FAKE_TOKEN), /HTTP 503/);
});

test('mapping event di bot identik dengan versi scraper (fixture)', () => {
  const fixture = JSON.parse(fs.readFileSync(path.resolve('scraper/test/fixtures/action-events.json'), 'utf-8'));
  const events = fixture.events ?? fixture[0]?.data?.events ?? fixture.data?.events ?? fixture;
  assert.ok(Array.isArray(events) && events.length > 0);
  assert.deepEqual(botEvents.mapMoodleActionEvents(events), scraperEvents.mapMoodleActionEvents(events));
  assert.equal(botEvents.startOfTodayWitaSeconds(1_800_000_000_000), scraperEvents.startOfTodayWitaSeconds(1_800_000_000_000));
});
