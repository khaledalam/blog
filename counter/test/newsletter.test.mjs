// Runs the real handler against a throwaway local D1 database. Mail goes to an in-memory fake: nothing is ever sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { handleWaitlist, makeMailer } from '../src/waitlist.js';
import { bodyHtml, bodyText, handleNewsletter, newsletterEmail } from '../src/newsletter.js';

const dir = mkdtempSync(join(tmpdir(), 'newsletter-test-'));
const ORIGIN = 'https://views.khaledalam.net';
const ENV = { NEWSLETTER_TOKEN: 'letter-token', ADMIN_TOKEN: 'admin-token', NOTIFY_EMAIL: 'owner@example.com' };
let proxy, db;
before(async () => {
  proxy = await getPlatformProxy({ configPath: new URL('../wrangler.toml', import.meta.url).pathname, persist: { path: dir } });
  db = proxy.env.blog_views;
  const sql = readFileSync(new URL('../waitlist-schema.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
  for (const s of sql) await db.prepare(s).run();
});
after(async () => { await proxy?.dispose(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => { for (const t of ['newsletter_deliveries', 'newsletter_issues', 'waitlist_subscribers']) await db.prepare(`DELETE FROM ${t}`).run(); });

function fakeMailer(answer = () => ({ ok: true, id: 'x' }), live = true) {
  const sent = [];
  return { live, sent, async send(m) { const r = await answer(m); if (r.ok) sent.push(m); return r; } };
}
async function call(path, body, { token = 'letter-token', mailer = fakeMailer(), env = {}, method } = {}) {
  const url = new URL(ORIGIN + path);
  const req = new Request(url, { method: method || (body ? 'POST' : 'GET'), headers: { 'X-Newsletter-Token': token }, body: body && JSON.stringify(body) });
  const r = await handleNewsletter(req, { blog_views: db, ...ENV, ...env }, url, { mailer, wait: async () => {} });
  return { status: r.status, ...(await r.json()) };
}
let n = 0;
async function person(email, { lang = 'en', book = 'newsletter', status = 'active', confirmed = 1 } = {}) {
  await db.prepare('INSERT INTO waitlist_subscribers (book, email, lang, status, consent, created_at, confirmed_at, token) VALUES (?, ?, ?, ?, 1, 1, ?, ?)')
    .bind(book, email, lang, status, status === 'pending' ? null : confirmed, (++n).toString(16).padStart(48, '0')).run();
}
const text = { lang: 'en', subject: 'Hello', body: 'First **line**' };
async function ready(extra = {}) {
  const { issue } = await call('/newsletter/save', { ...text, ...extra });
  await call('/newsletter/test', issue);
  return { id: issue.id, version: issue.version, confirm: `send:${issue.id}` };
}

test('formatting is small and safe', () => {
  assert.equal(bodyText('## Hi\n\n**a** [b](https://x.com/1)'), 'Hi\n\na b: https://x.com/1');
  const h = bodyHtml('## Title\n\none\ntwo **bold**\n\n- a\n- [b](https://x.com/?a=1&b=2)\n\nSee https://x.com/p.');
  assert.match(h, /<h2[^>]*>Title<\/h2>/);
  assert.match(h, /one<br>two <strong>bold<\/strong>/);
  assert.match(h, /<li[^>]*>a<\/li>/);
  assert.match(h, /href="https:\/\/x\.com\/\?a=1&amp;b=2"/);
  assert.match(h, /href="https:\/\/x\.com\/p"[^>]*>https:\/\/x\.com\/p<\/a>\./);
  const bad = bodyHtml('<script>x</script> [c](javascript:alert(1)) [d](https://x.com/"onclick="y)');
  assert.doesNotMatch(bad, /<script|href="javascript|" ?onclick=/);
});

test('an Arabic email reads right to left and can be unsubscribed from', () => {
  const m = newsletterEmail({ lang: 'ar', subject: 'س', body: 'مرحباً', unsubscribeUrl: 'https://u/?t=1' });
  assert.match(m.html, /dir="rtl"/);
  assert.match(m.html, /إلغاء الاشتراك/);
  assert.match(m.text, /https:\/\/u\/\?t=1/);
  assert.equal(m.headers['List-Unsubscribe'], '<https://u/?t=1>');
});

test('every route needs the token, and an unset secret opens nothing', async () => {
  for (const [p, b] of [['/newsletter'], ['/newsletter/preview', text], ['/newsletter/save', text], ['/newsletter/send', { id: 1 }], ['/newsletter/test', { id: 1 }], ['/newsletter/delete', { id: 1 }]]) {
    assert.equal((await call(p, b, { token: 'wrong' })).status, 401);
    assert.equal((await call(p, b, { token: '', env: { NEWSLETTER_TOKEN: undefined, ADMIN_TOKEN: undefined } })).status, 401);
  }
});

test('drafts: save, change, refuse an old version, delete', async () => {
  const a = (await call('/newsletter/save', text)).issue;
  const b = (await call('/newsletter/save', { ...text, id: a.id, version: a.version, subject: 'New' })).issue;
  assert.equal(b.subject, 'New');
  assert.equal(b.version, 2);
  assert.equal((await call('/newsletter/save', { ...text, id: a.id, version: 1 })).status, 409);
  assert.equal((await call('/newsletter/delete', { id: a.id, version: 1 })).status, 409);
  assert.equal((await call('/newsletter/delete', { id: a.id, version: 2 })).status, 200);
  assert.equal((await call('/newsletter')).issues.length, 0);
  assert.equal((await call('/newsletter/save', { ...text, lang: 'fr' })).status, 400);
  assert.equal((await call('/newsletter/save', { ...text, subject: 'x'.repeat(151) })).status, 400);
});

test('a test goes to the owner only, and only the tested version can be sent', async () => {
  await person('a@example.com');
  const m = fakeMailer();
  const { issue } = await call('/newsletter/save', text);
  const go = { id: issue.id, version: 1, confirm: `send:${issue.id}` };
  assert.match((await call('/newsletter/send', go, { mailer: m })).error, /test/);
  await call('/newsletter/test', { ...go, to: 'victim@example.com' }, { mailer: m });
  assert.deepEqual(m.sent.map((x) => [x.to, x.subject]), [['owner@example.com', '[Test] Hello']]);
  const v2 = (await call('/newsletter/save', { ...text, id: issue.id, version: 1, body: 'changed' })).issue;
  assert.match((await call('/newsletter/send', { ...go, version: v2.version }, { mailer: m })).error, /test/);
  assert.equal(m.sent.length, 1);
});

test('sends once to confirmed newsletter people of that language, and nobody else', async () => {
  for (let i = 0; i < 23; i++) await person(`p${i}@example.com`);
  await person('arabic@example.com', { lang: 'ar' });
  await person('book@example.com', { book: 'freedom' });
  await person('waiting@example.com', { status: 'pending' });
  await person('gone@example.com', { status: 'unsubscribed' });
  await person('later@example.com', { confirmed: Date.now() + 1e9 });
  const go = await ready();
  const m = fakeMailer();
  assert.equal((await call('/newsletter/send', { ...go, confirm: 'yes' }, { mailer: m })).status, 400);
  assert.equal(m.sent.length, 0);
  // Two tabs at once.
  let r;
  do { [r] = await Promise.all([call('/newsletter/send', go, { mailer: m }), call('/newsletter/send', go, { mailer: m })]); } while (!r.done);
  assert.deepEqual(m.sent.map((x) => x.to).sort(), Array.from({ length: 23 }, (_, i) => `p${i}@example.com`).sort());
  assert.equal(new Set(m.sent.map((x) => x.headers['List-Unsubscribe'])).size, 23, 'everyone has their own unsubscribe link');
  assert.equal(new Set(m.sent.map((x) => x.idempotencyKey)).size, 23);
  assert.equal((await call('/newsletter/send', go, { mailer: m })).alreadySent, true);
  assert.equal(m.sent.length, 23);
  const o = await call('/newsletter');
  assert.deepEqual([o.issues[0].status, o.issues[0].sent, o.issues[0].failed, o.issues[0].unsure], ['sent', 23, 0, 0]);
  assert.deepEqual(o.audience, { ar: 1, en: 24 });
  assert.ok(!JSON.stringify(o).includes('@'), 'no addresses are returned');
  assert.equal((await call('/newsletter/save', { ...text, id: go.id, version: go.version })).status, 409, 'a sent newsletter cannot change');
  assert.equal((await call('/newsletter/delete', go)).status, 409);
});

test('someone who unsubscribes during sending is skipped', async () => {
  await person('a@example.com'); await person('b@example.com');
  const go = await ready();
  const m = fakeMailer(async () => { await db.prepare("UPDATE waitlist_subscribers SET status = 'unsubscribed' WHERE email = 'b@example.com'").run(); return { ok: true }; });
  assert.equal((await call('/newsletter/send', go, { mailer: m })).done, true);
  assert.deepEqual(m.sent.map((x) => x.to), ['a@example.com']);
});

test('the mail limit pauses sending, and it continues where it stopped', async () => {
  for (const x of 'abcd') await person(`${x}@example.com`);
  const go = await ready();
  let left = 2;
  const m = fakeMailer(() => (left-- > 0 ? { ok: true } : { ok: false, error: '429 daily quota' }));
  const r = await call('/newsletter/send', go, { mailer: m });
  assert.deepEqual([r.sent, r.failed, r.remaining, r.done, r.paused], [2, 0, 2, false, 'limit']);
  left = 9;
  assert.equal((await call('/newsletter/send', go, { mailer: m })).done, true);
  assert.deepEqual(m.sent.map((x) => x.to), ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']);
});

test('a refused address can be tried again; one with no answer is never repeated', async () => {
  for (const x of ['ok', 'refused', 'silent']) await person(`${x}@example.com`);
  const go = await ready();
  const m = fakeMailer((x) => { if (x.to.startsWith('silent')) throw new Error('timeout'); return x.to.startsWith('refused') ? { ok: false, error: '422 no' } : { ok: true }; });
  assert.equal((await call('/newsletter/send', go, { mailer: m })).done, true);
  const [i] = (await call('/newsletter')).issues;
  assert.deepEqual([i.status, i.sent, i.failed, i.unsure], ['sent', 1, 1, 1]);
  const again = fakeMailer();
  assert.equal((await call('/newsletter/send', { ...go, retry: true }, { mailer: again })).sent, 1);
  assert.deepEqual(again.sent.map((x) => x.to), ['refused@example.com']);
});

test('nothing is sent when mail is off or nobody is subscribed, and the draft stays a draft', async () => {
  const go = await ready();
  assert.match((await call('/newsletter/send', go)).error, /Nobody/);
  assert.match((await call('/newsletter/send', go, { mailer: fakeMailer(undefined, false) })).error, /not turned on/);
  assert.equal((await call('/newsletter')).issues[0].status, 'draft');
});

test('deleting a person also removes their newsletter history', async () => {
  await person('a@example.com');
  await call('/newsletter/send', await ready());
  const { id } = await db.prepare("SELECT id FROM waitlist_subscribers WHERE email = 'a@example.com'").first();
  const url = new URL(ORIGIN + '/waitlist/admin/subscriber');
  await handleWaitlist(new Request(url, { method: 'POST', headers: { 'X-Admin-Token': 'admin-token' }, body: JSON.stringify({ id, action: 'delete' }) }), { blog_views: db, ...ENV }, url, {}, { mailer: fakeMailer() });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM newsletter_deliveries').first()).n, 0);
});

test('Resend gets the idempotency key', async () => {
  const real = globalThis.fetch;
  let seen;
  globalThis.fetch = async (_, o) => { seen = o.headers; return Response.json({ id: '1' }); };
  try {
    const m = makeMailer({ MAIL_MODE: 'live', MAIL_PROVIDER: 'resend', MAIL_FROM: 'A <a@x.com>', RESEND_API_KEY: 'k' });
    await m.send({ to: 'b@x.com', idempotencyKey: 'newsletter-1-2' });
    assert.equal(seen['Idempotency-Key'], 'newsletter-1-2');
  } finally { globalThis.fetch = real; }
});
