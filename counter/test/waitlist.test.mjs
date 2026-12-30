// node --test test/   (from counter/)
// Runs the real handler against a throwaway local D1 database via wrangler's
// getPlatformProxy. Mail goes to an in-memory fake: nothing is ever sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import {
  handleWaitlist, normalizeEmail, isValidEmail, cleanSource, csvCell, makeMailer,
} from '../src/waitlist.js';

const dir = mkdtempSync(join(tmpdir(), 'waitlist-test-'));
let proxy, db;
const ADMIN = 'test-admin-token';
const ORIGIN = 'https://views.khaledalam.net';

before(async () => {
  proxy = await getPlatformProxy({ configPath: new URL('../wrangler.toml', import.meta.url).pathname, persist: { path: dir } });
  db = proxy.env.blog_views;
  const sql = readFileSync(new URL('../waitlist-schema.sql', import.meta.url), 'utf8')
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of sql) await db.prepare(s).run();
});
after(async () => {
  await proxy?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function fakeMailer(live = true, failFor = new Set()) {
  const sent = [];
  return {
    live,
    sent,
    async send(msg) {
      if (failFor.has(msg.to)) return { ok: false, error: 'boom' };
      sent.push(msg);
      return { ok: true, id: 'fake-' + sent.length };
    },
  };
}

let ipCounter = 0;
async function call(path, { method = 'GET', body, form, ip, admin, mailer = fakeMailer(false), env = {}, notify } = {}) {
  const headers = { 'CF-Connecting-IP': ip || `10.0.0.${++ipCounter}` };
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  if (admin) headers['X-Admin-Token'] = admin;
  const url = new URL(ORIGIN + path);
  const req = new Request(url, { method, headers, body: payload, redirect: 'manual' });
  return handleWaitlist(req, { blog_views: db, ADMIN_TOKEN: ADMIN, ...env }, url, {}, { mailer, notify });
}
const sub = (email, extra = {}) => ({ email, book: 'freedom', lang: 'ar', consent: true, source: 'https://khaledalam.net/books/freedom/?utm=x', ...extra });
const row = (email) => db.prepare('SELECT * FROM waitlist_subscribers WHERE email = ?').bind(email).first();

// ---------- pure validation ----------

test('normalizeEmail trims, lowercases and strips direction marks', () => {
  assert.equal(normalizeEmail('  Reader@Example.COM \u200F'), 'reader@example.com');
  assert.equal(normalizeEmail('\u202Bname@site.org\u202C'), 'name@site.org');
  assert.equal(normalizeEmail('ｎａｍｅ@example.com'), 'name@example.com'); // full-width
  assert.equal(normalizeEmail(undefined), '');
});

test('isValidEmail accepts real addresses and rejects junk', () => {
  for (const ok of ['a@b.co', 'first.last+tag@sub.example.org', "o'neil@example.ie"]) assert.ok(isValidEmail(ok), ok);
  for (const bad of ['', 'plain', 'a@b', 'a@b.c', '@x.com', 'a@.com', 'a..b@x.com', '.a@x.com', 'a.@x.com',
    'a b@x.com', 'a@x_y.com', '<a@x.com>', 'a@x.com,b@y.com', 'x'.repeat(65) + '@x.com', 'a@' + 'x'.repeat(250) + '.com']) {
    assert.ok(!isValidEmail(bad), bad);
  }
});

test('cleanSource keeps own pages only and drops query strings', () => {
  assert.equal(cleanSource('https://khaledalam.net/books/freedom/?utm=a#x'), 'https://khaledalam.net/books/freedom/');
  assert.equal(cleanSource('http://localhost:8099/books/freedom/'), 'http://localhost:8099/books/freedom/');
  assert.equal(cleanSource('https://evil.example/books/'), null);
  assert.equal(cleanSource('javascript:alert(1)'), null);
  assert.equal(cleanSource(''), null);
});

test('csvCell quotes and neutralizes formulas', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell('plain@x.com'), 'plain@x.com');
});

test('makeMailer is dry-run unless MAIL_MODE=live and fully configured', () => {
  assert.equal(makeMailer({}).live, false);
  assert.equal(makeMailer({ MAIL_MODE: 'live', MAIL_PROVIDER: 'resend', MAIL_FROM: 'A <a@x.com>' }).live, false);
  assert.match(makeMailer({ MAIL_MODE: 'live', MAIL_PROVIDER: 'resend' }).configError, /MAIL_FROM/);
  assert.equal(makeMailer({ MAIL_MODE: 'live', MAIL_PROVIDER: 'resend', MAIL_FROM: 'A <a@x.com>', RESEND_API_KEY: 'k' }).live, true);
});

// ---------- endpoint ----------

test('subscribe stores a normalized, consented, active row (no mail configured)', async () => {
  const r = await call('/waitlist/subscribe', { method: 'POST', body: sub('  New.Reader@Example.com ') });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, status: 'active' });
  const s = await row('new.reader@example.com');
  assert.equal(s.status, 'active');
  assert.equal(s.lang, 'ar');
  assert.equal(s.consent, 1);
  assert.ok(s.consent_at > 0 && s.created_at > 0);
  assert.equal(s.source_url, 'https://khaledalam.net/books/freedom/');
  assert.match(s.token, /^[0-9a-f]{48}$/);
});

test('duplicate signup answers the same and does not add a row', async () => {
  await call('/waitlist/subscribe', { method: 'POST', body: sub('dup@example.com') });
  const r = await call('/waitlist/subscribe', { method: 'POST', body: sub('DUP@example.com') });
  assert.deepEqual(await r.json(), { ok: true, status: 'active' });
  const n = await db.prepare("SELECT COUNT(*) AS n FROM waitlist_subscribers WHERE email = 'dup@example.com'").first();
  assert.equal(n.n, 1);
});

test('concurrent duplicate signups still store one row', async () => {
  await Promise.all(Array.from({ length: 8 }, () => call('/waitlist/subscribe', { method: 'POST', body: sub('race@example.com') })));
  const n = await db.prepare("SELECT COUNT(*) AS n FROM waitlist_subscribers WHERE email = 'race@example.com'").first();
  assert.equal(n.n, 1);
});

test('rejects bad email, unknown book or language, and missing consent', async () => {
  const cases = [
    [sub('not-an-email'), 'invalid_email'],
    [sub('ok@example.com', { book: 'nope' }), 'bad_request'],
    [sub('ok@example.com', { lang: 'fr' }), 'bad_request'],
    [sub('ok@example.com', { lang: 'fr' }), 'bad_request'], // no French edition
    [sub('ok@example.com', { consent: false }), 'consent_required'],
  ];
  for (const [body, error] of cases) {
    const r = await call('/waitlist/subscribe', { method: 'POST', body });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, error);
  }
  assert.equal(await row('ok@example.com'), null);
  const bad = await handleWaitlist(
    new Request(ORIGIN + '/waitlist/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' }),
    { blog_views: db }, new URL(ORIGIN + '/waitlist/subscribe'), {}, { mailer: fakeMailer(false) });
  assert.equal(bad.status, 400);
});

test('honeypot looks like success but stores nothing', async () => {
  const r = await call('/waitlist/subscribe', { method: 'POST', body: sub('bot@example.com', { website: 'http://spam' }) });
  assert.equal(r.status, 200);
  assert.equal(await row('bot@example.com'), null);
});

test('rate limit: sixth attempt from one IP in ten minutes gets 429', async () => {
  const codes = [];
  for (let i = 0; i < 6; i++) {
    const r = await call('/waitlist/subscribe', { method: 'POST', body: sub(`rl${i}@example.com`), ip: '203.0.113.9' });
    codes.push(r.status);
  }
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
  assert.equal(await row('rl5@example.com'), null);
});

test('no-JS form post redirects back to the page with the result', async () => {
  const r = await call('/waitlist/subscribe', {
    method: 'POST',
    form: { email: 'form@example.com', book: 'freedom', lang: 'ar', consent: '1', source: 'https://khaledalam.net/books/freedom/' },
  });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('Location'), 'https://khaledalam.net/books/freedom/#subscribed-active');
  const e = await call('/waitlist/subscribe', { method: 'POST', form: { email: 'x', book: 'freedom', lang: 'ar', consent: '1', source: 'https://khaledalam.net/books/freedom/' } });
  assert.equal(e.headers.get('Location'), 'https://khaledalam.net/books/freedom/#error-invalid_email');
});

test('double opt-in: pending until confirmed, confirmation mail sent, resend throttled', async () => {
  const m = fakeMailer(true);
  const r = await call('/waitlist/subscribe', { method: 'POST', body: sub('optin@example.com'), mailer: m });
  assert.deepEqual(await r.json(), { ok: true, status: 'pending' });
  assert.equal(m.sent.length, 1);
  assert.equal(m.sent[0].to, 'optin@example.com');
  const s = await row('optin@example.com');
  assert.equal(s.status, 'pending');
  assert.ok(m.sent[0].text.includes(`/waitlist/confirm?t=${s.token}`));

  await call('/waitlist/subscribe', { method: 'POST', body: sub('optin@example.com'), mailer: m });
  assert.equal(m.sent.length, 1, 'no second confirmation within 15 minutes');

  const page = await call(`/waitlist/confirm?t=${s.token}`);
  assert.equal(page.status, 200);
  assert.equal((await row('optin@example.com')).status, 'pending', 'GET alone does not confirm (link scanners)');

  await call(`/waitlist/confirm?t=${s.token}`, { method: 'POST' });
  const after = await row('optin@example.com');
  assert.equal(after.status, 'active');
  assert.ok(after.confirmed_at > 0);
});

test('DOUBLE_OPT_IN=off with live mail makes signups active immediately', async () => {
  const m = fakeMailer(true);
  const r = await call('/waitlist/subscribe', { method: 'POST', body: sub('single@example.com'), mailer: m, env: { DOUBLE_OPT_IN: 'off' } });
  assert.deepEqual(await r.json(), { ok: true, status: 'active' });
  assert.equal(m.sent.length, 0);
});

test('unsubscribe, then re-subscribing restores with fresh consent', async () => {
  await call('/waitlist/subscribe', { method: 'POST', body: sub('leaver@example.com') });
  const { token } = await row('leaver@example.com');
  await call(`/waitlist/unsubscribe?t=${token}`, { method: 'POST' });
  const u = await row('leaver@example.com');
  assert.equal(u.status, 'unsubscribed');
  assert.ok(u.unsubscribed_at > 0);
  await call('/waitlist/subscribe', { method: 'POST', body: sub('leaver@example.com') });
  const back = await row('leaver@example.com');
  assert.equal(back.status, 'active');
  assert.equal(back.unsubscribed_at, null);
});

test('bad tokens get a 404 page', async () => {
  assert.equal((await call('/waitlist/unsubscribe?t=nope')).status, 404);
  assert.equal((await call('/waitlist/confirm?t=' + 'a'.repeat(48), { method: 'POST' })).status, 404);
});

test('admin routes need the token', async () => {
  assert.equal((await call('/waitlist/admin/stats')).status, 401);
  assert.equal((await call('/waitlist/admin/export.csv?book=freedom', { admin: 'wrong' })).status, 401);
  assert.equal((await call('/waitlist/admin/launch', { method: 'POST', body: { book: 'freedom', lang: 'ar' } })).status, 401);
});

test('CSV export has every subscriber and no secrets', async () => {
  const r = await call('/waitlist/admin/export.csv?book=freedom', { admin: ADMIN });
  assert.equal(r.status, 200);
  const csv = await r.text();
  const lines = csv.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'email,book,lang,status,consent,consent_at,created_at,confirmed_at,unsubscribed_at,source_url');
  const n = await db.prepare("SELECT COUNT(*) AS n FROM waitlist_subscribers WHERE book = 'freedom'").first();
  assert.equal(lines.length - 1, n.n);
  assert.ok(!csv.includes('token') && !/[0-9a-f]{48}/.test(csv));
});

test('launch: preview without live mail sends nothing and records nothing', async () => {
  const m = fakeMailer(false);
  const r = await call('/waitlist/admin/launch', { method: 'POST', admin: ADMIN, mailer: m, body: { book: 'freedom', lang: 'ar', confirm: 'freedom:ar' } });
  const d = await r.json();
  assert.equal(d.preview, true);
  assert.ok(d.wouldSendTo > 0);
  assert.equal(m.sent.length, 0);
  const c = await db.prepare('SELECT COUNT(*) AS n FROM waitlist_campaigns').first();
  assert.equal(c.n, 0);
});

test('launch: needs the typed confirmation, sends once to active subscribers only, never twice', async () => {
  const failing = 'flaky@example.com';
  await call('/waitlist/subscribe', { method: 'POST', body: sub(failing) });
  await call('/waitlist/subscribe', { method: 'POST', body: sub('stillpending@example.com'), mailer: fakeMailer(true) });
  await call('/waitlist/subscribe', { method: 'POST', body: sub('gone@example.com') });
  await call(`/waitlist/unsubscribe?t=${(await row('gone@example.com')).token}`, { method: 'POST' });
  const m = fakeMailer(true, new Set([failing]));
  const opts = { method: 'POST', admin: ADMIN, mailer: m };

  const noConfirm = await call('/waitlist/admin/launch', { ...opts, body: { book: 'freedom', lang: 'ar' } });
  assert.equal(noConfirm.status, 400);
  assert.equal(m.sent.length, 0);

  const active = (await db.prepare("SELECT COUNT(*) AS n FROM waitlist_subscribers WHERE status = 'active' AND book = 'freedom' AND lang = 'ar'").first()).n;
  let d;
  do {
    d = await (await call('/waitlist/admin/launch', { ...opts, body: { book: 'freedom', lang: 'ar', confirm: 'freedom:ar' } })).json();
  } while (d.sentThisBatch > 0);
  assert.equal(m.sent.length, active - 1, 'everyone active except the failing address');
  assert.equal(d.done, false, 'a failed delivery keeps the campaign open');
  assert.equal(d.remaining, 1);
  assert.ok(!m.sent.some((x) => x.to === 'stillpending@example.com'), 'unconfirmed is skipped');
  assert.ok(!m.sent.some((x) => x.to === 'gone@example.com'), 'unsubscribed is skipped');
  for (const msg of m.sent) {
    assert.match(msg.headers['List-Unsubscribe'], /^<https:\/\/views\.khaledalam\.net\/waitlist\/unsubscribe\?t=[0-9a-f]{48}>$/);
    assert.ok(msg.text.includes('/waitlist/unsubscribe?t='));
  }
  assert.equal(new Set(m.sent.map((x) => x.to)).size, m.sent.length, 'nobody got it twice');

  // The failure clears; a retry delivers only to that address and completes the campaign.
  const m2 = fakeMailer(true);
  const d2 = await (await call('/waitlist/admin/launch', { method: 'POST', admin: ADMIN, mailer: m2, body: { book: 'freedom', lang: 'ar', confirm: 'freedom:ar' } })).json();
  assert.deepEqual(m2.sent.map((x) => x.to), [failing]);
  assert.equal(d2.done, true);

  // Done means done: another call sends nothing.
  const m3 = fakeMailer(true);
  const d3 = await (await call('/waitlist/admin/launch', { method: 'POST', admin: ADMIN, mailer: m3, body: { book: 'freedom', lang: 'ar', confirm: 'freedom:ar' } })).json();
  assert.equal(d3.alreadySent, true);
  assert.equal(m3.sent.length, 0);

  const log = await db.prepare("SELECT status, COUNT(*) AS n FROM waitlist_deliveries GROUP BY status").all();
  assert.deepEqual(log.results, [{ status: 'sent', n: active }]);
});

test('launch skips pending and unsubscribed subscribers', async () => {
  const sentTo = await db
    .prepare(`SELECT s.status FROM waitlist_deliveries d JOIN waitlist_subscribers s ON s.id = d.subscriber_id`)
    .all();
  assert.ok(sentTo.results.every((r) => r.status === 'active'));
});

// ---------- admin dashboard ----------

test('admin page is current with admin/waitlist.html and locked down', async () => {
  const { source } = await import('../scripts/build-admin.mjs');
  assert.equal(readFileSync(new URL('../src/waitlist-admin.js', import.meta.url), 'utf8'), source, 'run npm run build:admin');
  const r = await call('/waitlist/admin');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.match(await r.text(), /Newsletter/);
});

test('admin subscriber list: token, filters, search, paging', async () => {
  for (const e of ['list-a@example.com', 'list-b@example.com', 'list_c@example.com']) await call('/waitlist/subscribe', { method: 'POST', body: sub(e) });
  await call('/waitlist/subscribe', { method: 'POST', body: sub('list-en@example.com', { lang: 'en' }) });
  assert.equal((await call('/waitlist/admin/subscribers?book=freedom')).status, 401);
  const get = async (qs) => (await call('/waitlist/admin/subscribers?book=freedom&' + qs, { admin: ADMIN })).json();

  const all = await get('q=list');
  assert.equal(all.total, 4);
  assert.ok(all.rows.every((r) => !('token' in r) && !('ip_hash' in r)), 'no secrets in the list');
  assert.equal((await get('q=list&lang=en')).total, 1);
  assert.equal((await get('q=list_')).total, 1, 'underscore is literal, not a wildcard');
  assert.equal((await get('q=%25')).total, 0, 'percent is literal');
  const p1 = await get('q=list&per=3&page=1&sort=email');
  const p2 = await get('q=list&per=3&page=2&sort=email');
  assert.equal(p1.rows.length, 3); assert.equal(p2.rows.length, 1);
  assert.equal(p1.rows[0].email, 'list-a@example.com');
  assert.equal((await call('/waitlist/admin/subscribers?book=nope', { admin: ADMIN })).status, 400);

  const stats = await (await call('/waitlist/admin/stats', { admin: ADMIN })).json();
  assert.ok(stats.daily.some((d) => d.book === 'freedom' && d.n >= 4));
});

test('admin actions: unsubscribe, delete, resend', async () => {
  await call('/waitlist/subscribe', { method: 'POST', body: sub('act-1@example.com') });
  await call('/waitlist/subscribe', { method: 'POST', body: sub('act-2@example.com') });
  const id1 = (await row('act-1@example.com')).id;
  const id2 = (await row('act-2@example.com')).id;
  const post = (body, mailer) => call('/waitlist/admin/subscriber', { method: 'POST', body, admin: ADMIN, mailer });

  assert.equal((await call('/waitlist/admin/subscriber', { method: 'POST', body: { id: id1, action: 'delete' } })).status, 401);
  assert.equal((await post({ id: id1, action: 'unsubscribe' })).status, 200);
  assert.equal((await row('act-1@example.com')).status, 'unsubscribed');
  assert.equal((await post({ id: id2, action: 'delete' })).status, 200);
  assert.equal(await row('act-2@example.com'), null);
  assert.equal((await post({ id: 999999, action: 'delete' })).status, 404);
  assert.equal((await post({ id: id1, action: 'explode' })).status, 400);

  // resend only for pending, only with live mail
  const live = fakeMailer(true);
  await call('/waitlist/subscribe', { method: 'POST', body: sub('act-3@example.com'), mailer: live });
  const id3 = (await row('act-3@example.com')).id;
  assert.equal((await post({ id: id3, action: 'resend' }, fakeMailer(false))).status, 400);
  const before = live.sent.length;
  assert.equal((await post({ id: id3, action: 'resend' }, live)).status, 200);
  assert.equal(live.sent.length, before + 1);
  assert.equal((await post({ id: id1, action: 'resend' }, live)).status, 400, 'not for unsubscribed');
});

test('owner alert: one per new or returning signup, none for duplicates', async () => {
  const alerts = [];
  const notify = (e) => alerts.push(e);
  const body = { email: 'Alert.Me@Example.com', book: 'freedom', lang: 'en', consent: true, source: 'https://khaledalam.net/en/books/freedom/' };
  await call('/waitlist/subscribe', { method: 'POST', body, ip: '10.9.0.1', notify });
  await call('/waitlist/subscribe', { method: 'POST', body, ip: '10.9.0.2', notify });
  assert.equal(alerts.length, 1);
  assert.deepEqual(
    { kind: alerts[0].kind, email: alerts[0].email, lang: alerts[0].lang, resubscribed: alerts[0].resubscribed },
    { kind: 'signup', email: 'alert.me@example.com', lang: 'en', resubscribed: false },
  );
  await call('/waitlist/subscribe', { method: 'POST', body: { ...body, website: 'spam' }, ip: '10.9.0.3', notify });
  assert.equal(alerts.length, 1, 'honeypot hits do not alert');
});

// ---------- newsletter ----------

test('newsletter: its own list, its own wording, and no book launch email', async () => {
  const m = fakeMailer(true);
  const body = { email: 'news@example.com', book: 'newsletter', lang: 'en', consent: true, source: 'https://khaledalam.net/es/' };
  const r = await call('/waitlist/subscribe', { method: 'POST', body, mailer: m });
  assert.deepEqual(await r.json(), { ok: true, status: 'pending' });
  assert.match(m.sent[0].subject, /newsletter/);
  assert.doesNotMatch(m.sent[0].text + m.sent[0].html, /Do Not Be a Slave|the book is/);
  const s = await row('news@example.com');
  assert.equal(s.book, 'newsletter');
  assert.equal(s.source_url, 'https://khaledalam.net/es/');
  assert.match(await (await call(`/waitlist/confirm?t=${s.token}`)).text(), /Khaled Alam’s newsletter/);
  assert.match(await (await call(`/waitlist/confirm?t=${s.token}`, { method: 'POST' })).text(), /confirmed/);
  assert.equal((await row('news@example.com')).status, 'active');
  assert.match(await (await call(`/waitlist/unsubscribe?t=${s.token}`)).text(), /Unsubscribe from Khaled/);

  const launch = await call('/waitlist/admin/launch', { method: 'POST', admin: ADMIN, mailer: m, body: { book: 'newsletter', lang: 'en', confirm: 'newsletter:en' } });
  assert.equal(launch.status, 400);
  assert.equal(m.sent.length, 1);

  const ar = await call('/waitlist/subscribe', { method: 'POST', body: { ...body, email: 'nashra@example.com', lang: 'ar' }, mailer: m });
  assert.equal(ar.status, 200);
  assert.match(m.sent[1].subject, /نشرة خالد علام/);
});

test('one person can be on the newsletter and on a book list', async () => {
  await call('/waitlist/subscribe', { method: 'POST', body: sub('both@example.com') });
  await call('/waitlist/subscribe', { method: 'POST', body: sub('both@example.com', { book: 'newsletter' }) });
  const { results } = await db.prepare("SELECT book FROM waitlist_subscribers WHERE email = 'both@example.com' ORDER BY book").all();
  assert.deepEqual(results.map((x) => x.book), ['freedom', 'newsletter']);
});
