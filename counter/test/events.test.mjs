// Interest counts: what is stored, what is refused, and who may read it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { handleEvents, cairoDay } from '../src/events.js';

const dir = mkdtempSync(join(tmpdir(), 'events-test-'));
const NOW = Date.parse('2026-12-30T10:00:00Z');
let proxy, db;
before(async () => {
  proxy = await getPlatformProxy({ configPath: new URL('../wrangler.toml', import.meta.url).pathname, persist: { path: dir } });
  db = proxy.env.blog_views;
  for (const f of ['events-schema.sql', 'waitlist-schema.sql']) {
    const sql = readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const s of sql) await db.prepare(s).run();
  }
});
after(async () => { await proxy?.dispose(); rmSync(dir, { recursive: true, force: true }); });

function call(path, { method = 'POST', body, origin = 'https://khaledalam.net', headers = {}, country = 'EG', now = NOW, env = {} } = {}) {
  const url = new URL('https://views.khaledalam.net' + path);
  const req = new Request(url, { method, headers: { Origin: origin, ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  Object.defineProperty(req, 'cf', { value: { country } });
  return handleEvents(req, { blog_views: db, ADMIN_TOKEN: 'admin', STATS_TOKEN: 'stats', ...env }, url, {}, { now: () => now });
}
const press = { book: 'freedom', lang: 'ar', event: 'details', source: 'instagram' };
const total = async () => (await db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM book_events').first()).n;

test('days follow Cairo time', () => assert.equal(cairoDay(Date.parse('2026-12-30T22:30:00Z')), '2026-12-31'));

test('twenty presses at once are all counted, in one row', async () => {
  const rs = await Promise.all(Array.from({ length: 20 }, () => call('/events', { body: press })));
  assert.ok(rs.every((r) => r.status === 200));
  const { results } = await db.prepare('SELECT * FROM book_events').all();
  assert.deepEqual(results, [{ day: '2026-12-30', book: 'freedom', event: 'details', target: '', lang: 'ar', source: 'instagram', country: 'EG', count: 20 }]);
});

test('refuses other websites and unknown values, and stores nothing', async () => {
  const before = await total();
  const cases = [
    [{ body: press, origin: 'https://evil.example' }, 403],
    [{ body: '{' }, 400], [{ body: 'null' }, 400],
    [{ body: { ...press, book: 'nope' } }, 400], [{ body: { ...press, book: 'constructor' } }, 400], [{ body: { ...press, book: 'newsletter' } }, 400],
    [{ body: { ...press, event: 'x' } }, 400], [{ body: { ...press, lang: 'fr' } }, 400],
    [{ body: { ...press, event: 'shop', target: '<b>' } }, 400], [{ body: { ...press, event: 'shop' } }, 400],
    [{ method: 'GET' }, 405],
  ];
  for (const [opt, status] of cases) assert.equal((await call('/events', opt)).status, status, JSON.stringify(opt));
  assert.equal(await total(), before);
});

test('an unknown source or country is kept as "other" and "XX"', async () => {
  await call('/events', { body: { ...press, event: 'shop', target: 'wazn-cairo', source: 'me@example.com' }, country: '' });
  const r = await db.prepare("SELECT source, country, target FROM book_events WHERE event = 'shop'").first();
  assert.deepEqual(r, { source: 'other', country: 'XX', target: 'wazn-cairo' });
});

test('totals need the token and never include addresses', async () => {
  const old = NOW - 40 * 86400000;
  await call('/events', { body: { ...press, event: 'view' }, now: old });
  await db.prepare("INSERT INTO waitlist_subscribers (book, email, lang, status, created_at, token) VALUES ('newsletter', 'a@example.com', 'ar', 'active', 1, 't')").run();
  const get = (headers, env) => call('/events/stats', { method: 'GET', headers, env });
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ 'X-Stats-Token': 'wrong' })).status, 401);
  assert.equal((await get({ 'X-Stats-Token': '' }, { STATS_TOKEN: '' })).status, 401);
  assert.equal((await get({ 'X-Admin-Token': 'admin' })).status, 200);
  const r = await get({ 'X-Stats-Token': 'stats' });
  const text = await r.text();
  assert.ok(!text.includes('@'));
  const d = JSON.parse(text);
  assert.equal(d.today, '2026-12-30');
  assert.equal(d.since, '2026-11-20');
  assert.deepEqual(d.daily.find((x) => x.event === 'details'), { day: '2026-12-30', book: 'freedom', event: 'details', n: 20 });
  assert.deepEqual([d.by.find((x) => x.event === 'view').n, d.by.find((x) => x.event === 'view').recent], [1, 0]);
  assert.deepEqual(d.subscribers, [{ list: 'newsletter', status: 'active', n: 1 }]);
});

test('other paths are left alone', async () => assert.equal(await call('/get/x', { method: 'GET' }), null));
