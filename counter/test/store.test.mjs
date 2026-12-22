// Book sales: the real handler against a throwaway local D1 + KV, with a fake
// Stripe API and a fake mailer. Nothing is charged and nothing is sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { handleStore, verifyStripeSignature, hmacHex, formEncode, saleStatus } from '../src/store.js';

const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
let proxy, db, kv;
const ADMIN = 'test-admin-token';
const WHSEC = 'whsec_test_secret';
const ORIGIN = 'https://views.khaledalam.net';
const NOW = 1_800_000_000_000;
const ENV = () => ({
  blog_views: db, BOOK_FILES: kv, ADMIN_TOKEN: ADMIN,
  STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_PRICE_FREEDOM_AR: 'price_ar',
});

before(async () => {
  proxy = await getPlatformProxy({ configPath: new URL('../wrangler.toml', import.meta.url).pathname, persist: { path: dir } });
  db = proxy.env.blog_views;
  kv = proxy.env.BOOK_FILES;
  const sql = readFileSync(new URL('../store-schema.sql', import.meta.url), 'utf8').replace(/--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean);
  for (const s of sql) await db.prepare(s).run();
  await kv.put('freedom/ar', new TextEncoder().encode('%PDF-fake-book'));
});
after(async () => {
  await proxy?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function fakeMailer() {
  const sent = [];
  return { live: true, sent, async send(m) { sent.push(m); return { ok: true, id: 'm' + sent.length }; } };
}

// A tiny Stripe: records calls, creates sessions, returns them by id.
let sessionN = 0;
const firstSession = (stripe) => [...stripe.sessions.keys()][0];
function fakeStripe() {
  const sessions = new Map();
  const calls = [];
  const fetch = async (u, init) => {
    const url = new URL(u);
    calls.push({ method: init.method, path: url.pathname, body: init.body ? new URLSearchParams(init.body) : null, auth: init.headers.Authorization });
    if (init.method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const id = 'cs_test_' + ++sessionN;
      const b = new URLSearchParams(init.body);
      const s = { id, url: 'https://checkout.stripe.com/c/pay/' + id, payment_status: 'unpaid', metadata: { book: b.get('metadata[book]'), lang: b.get('metadata[lang]') } };
      sessions.set(id, s);
      return Response.json(s);
    }
    const m = url.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
    if (init.method === 'GET' && m && sessions.has(m[1])) return Response.json(sessions.get(m[1]));
    return Response.json({ error: { message: 'No such thing' } }, { status: 404 });
  };
  const pay = (id, email = 'Buyer@Example.com') => Object.assign(sessions.get(id), {
    payment_status: 'paid', customer_details: { email }, amount_total: 1500, currency: 'usd', payment_intent: 'pi_' + id,
  });
  return { fetch, calls, sessions, pay };
}

async function call(path, { method = 'GET', body, form, admin, headers = {}, raw, stripe = fakeStripe(), mailer = fakeMailer(), env = {}, notify } = {}) {
  let payload;
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  if (raw !== undefined) payload = raw;
  if (admin) headers['X-Admin-Token'] = admin;
  const url = new URL(ORIGIN + path);
  const req = new Request(url, { method, headers, body: payload, redirect: 'manual' });
  return handleStore(req, { ...ENV(), ...env }, url, {}, { fetch: stripe.fetch, mailer, now: () => NOW, notify });
}

async function webhook(event, { stripe, mailer, notify, secret = WHSEC, t = Math.floor(NOW / 1000) } = {}) {
  const raw = JSON.stringify(event);
  const sig = `t=${t},v1=${await hmacHex(secret, `${t}.${raw}`)}`;
  return call('/store/webhook', { method: 'POST', raw, headers: { 'Stripe-Signature': sig, 'Content-Type': 'application/json' }, stripe, mailer, notify });
}
const order = (sid) => db.prepare('SELECT * FROM store_orders WHERE session_id = ?').bind(sid).first();

test('formEncode uses Stripe’s nested keys', () => {
  const f = formEncode({ mode: 'payment', line_items: [{ price: 'p', quantity: 1 }], metadata: { book: 'x' }, skip: null });
  assert.equal(f.toString(), 'mode=payment&line_items%5B0%5D%5Bprice%5D=p&line_items%5B0%5D%5Bquantity%5D=1&metadata%5Bbook%5D=x');
});

test('webhook signatures: valid, tampered, wrong secret, stale', async () => {
  const t = 1_800_000_000;
  const body = '{"a":1}';
  const good = `t=${t},v1=${await hmacHex(WHSEC, `${t}.${body}`)}`;
  assert.ok(await verifyStripeSignature(good, body, WHSEC, t));
  assert.ok(await verifyStripeSignature(`t=${t},v1=deadbeef,v1=${await hmacHex(WHSEC, `${t}.${body}`)}`, body, WHSEC, t), 'any v1 may match');
  assert.ok(!(await verifyStripeSignature(good, '{"a":2}', WHSEC, t)));
  assert.ok(!(await verifyStripeSignature(good, body, 'whsec_other', t)));
  assert.ok(!(await verifyStripeSignature(good, body, WHSEC, t + 301)));
  assert.ok(!(await verifyStripeSignature(null, body, WHSEC, t)));
});

test('sale status names what is missing', () => {
  assert.deepEqual(saleStatus({}).missing, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  const s = saleStatus(ENV());
  assert.ok(s.ready && s.testMode);
  assert.equal(s.editions.find((e) => e.lang === 'ar').price, 'price_ar');
  assert.equal(s.editions.find((e) => e.lang === 'en').price, null);
});

test('checkout: form post redirects to Stripe with the edition’s price; unpriced editions are not on sale', async () => {
  const stripe = fakeStripe();
  const r = await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  assert.equal(r.status, 303);
  assert.match(r.headers.get('Location'), /^https:\/\/checkout.stripe.com\//);
  const b = stripe.calls[0].body;
  assert.equal(stripe.calls[0].auth, 'Bearer sk_test_123');
  assert.equal(b.get('line_items[0][price]'), 'price_ar');
  assert.equal(b.get('mode'), 'payment');
  assert.equal(b.get('metadata[book]'), 'freedom');
  assert.equal(b.get('success_url'), ORIGIN + '/store/thanks?session_id={CHECKOUT_SESSION_ID}');
  assert.equal(b.get('cancel_url'), 'https://khaledalam.net/books/freedom/');
  assert.equal(b.get('automatic_tax[enabled]'), null, 'Stripe Tax only when STRIPE_TAX=on');

  assert.equal((await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'en' } })).status, 404);
  assert.equal((await call('/store/checkout', { method: 'POST', body: { book: 'nope', lang: 'ar' } })).status, 404);
  assert.equal((await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, env: { STRIPE_SECRET_KEY: '' } })).status, 404);
  const taxed = fakeStripe();
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe: taxed, env: { STRIPE_TAX: 'on' } });
  assert.equal(taxed.calls[0].body.get('automatic_tax[enabled]'), 'true');
});

test('paid webhook: one order, one email, even when Stripe retries', async () => {
  const stripe = fakeStripe();
  const mailer = fakeMailer();
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  const sid = firstSession(stripe);
  const s = stripe.pay(sid);
  const ev = { id: 'evt_1', type: 'checkout.session.completed', data: { object: s } };
  const alerts = [];
  const notify = (e) => alerts.push(e);
  assert.equal((await webhook(ev, { stripe, mailer, notify })).status, 200);
  assert.equal((await webhook(ev, { stripe, mailer, notify })).status, 200);
  assert.equal(alerts.length, 1, 'one owner alert per order, not per retry');
  assert.deepEqual({ kind: alerts[0].kind, email: alerts[0].email, amount: alerts[0].amount }, { kind: 'purchase', email: 'buyer@example.com', amount: 1500 });
  const o = await order(sid);
  assert.equal(o.email, 'buyer@example.com');
  assert.equal(o.status, 'paid');
  assert.equal(o.amount, 1500);
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0].text, new RegExp(`/store/download\\?t=${o.token}`));
  assert.match(mailer.sent[0].subject, /لا تكن عبداً لشيء/);
  assert.ok(o.email_sent_at);
});

test('webhook rejects bad signatures and ignores unpaid or foreign sessions', async () => {
  const mailer = fakeMailer();
  const ev = { type: 'checkout.session.completed', data: { object: { id: 'cs_test_x', payment_status: 'paid', metadata: { book: 'freedom', lang: 'ar' }, customer_details: { email: 'a@b.co' } } } };
  assert.equal((await webhook(ev, { mailer, secret: 'whsec_wrong' })).status, 400);
  assert.equal((await webhook(ev, { mailer, t: Math.floor(NOW / 1000) - 3600 })).status, 400);
  assert.equal(await order('cs_test_x'), null);
  await webhook({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_unpaid', payment_status: 'unpaid', metadata: { book: 'freedom', lang: 'ar' } } } }, { mailer });
  await webhook({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_other', payment_status: 'paid', metadata: {} } } }, { mailer });
  assert.equal(await order('cs_test_unpaid'), null);
  assert.equal(await order('cs_test_other'), null);
  assert.equal(mailer.sent.length, 0);
});

test('thanks page fulfils from Stripe when the webhook is late, and shows the download button', async () => {
  const stripe = fakeStripe();
  const mailer = fakeMailer();
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  // not paid yet: "confirming" page that refreshes
  const sid = firstSession(stripe);
  let r = await call('/store/thanks?session_id=' + sid, { stripe, mailer });
  assert.match(await r.text(), /http-equiv="refresh"/);
  stripe.pay(sid, 'late@example.com');
  r = await call('/store/thanks?session_id=' + sid, { stripe, mailer });
  const html = await r.text();
  assert.match(html, /شكراً لشرائك/);
  assert.match(html, /action="\/store\/download"/);
  assert.equal(mailer.sent.length, 1);
  // the webhook arriving afterwards does not send a second email
  await webhook({ type: 'checkout.session.completed', data: { object: stripe.sessions.get(sid) } }, { stripe, mailer });
  assert.equal(mailer.sent.length, 1);
  assert.equal((await call('/store/thanks?session_id=bogus')).status, 404);
});

test('download: GET shows a button, POST serves the file, counts, stops at the limit', async () => {
  const stripe = fakeStripe();
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  await webhook({ type: 'checkout.session.completed', data: { object: { ...stripe.pay(firstSession(stripe)), id: 'cs_test_dl' } } }, { stripe });
  const o = await order('cs_test_dl');

  const page = await call('/store/download?t=' + o.token);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post"/);
  assert.equal((await order('cs_test_dl')).downloads, 0, 'GET (mail scanners) does not count');

  const f = await call('/store/download', { method: 'POST', form: { t: o.token } });
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('Content-Type'), 'application/pdf');
  assert.match(f.headers.get('Content-Disposition'), /attachment; filename="la-takun-abdan-lishay.pdf"/);
  assert.equal(await f.text(), '%PDF-fake-book');
  assert.equal((await order('cs_test_dl')).downloads, 1);

  await db.prepare('UPDATE store_orders SET downloads = 10 WHERE id = ?').bind(o.id).run();
  assert.equal((await call('/store/download', { method: 'POST', form: { t: o.token } })).status, 429);
  assert.equal((await call('/store/download?t=' + 'f'.repeat(48))).status, 404);
  assert.equal((await call('/store/download?t=nope')).status, 404);
});

test('refund turns the link off', async () => {
  const stripe = fakeStripe();
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  await webhook({ type: 'checkout.session.completed', data: { object: { ...stripe.pay(firstSession(stripe)), id: 'cs_test_rf', payment_intent: 'pi_rf' } } }, { stripe });
  await webhook({ type: 'charge.refunded', data: { object: { refunded: true, payment_intent: 'pi_rf' } } });
  const o = await order('cs_test_rf');
  assert.equal(o.status, 'refunded');
  assert.equal((await call('/store/download', { method: 'POST', form: { t: o.token } })).status, 410);
});

test('missing file gives a helpful page, not a crash', async () => {
  const stripe = fakeStripe();
  await db.prepare(`INSERT INTO store_orders (session_id, book, lang, email, status, created_at, token) VALUES ('cs_test_en', 'freedom', 'en', 'e@x.co', 'paid', 1, ?)`).bind('a'.repeat(48)).run();
  const r = await call('/store/download', { method: 'POST', form: { t: 'a'.repeat(48) }, stripe });
  assert.equal(r.status, 503);
  assert.match(await r.text(), /not available right now/);
});

test('admin: orders list and actions need the token', async () => {
  assert.equal((await call('/store/admin/orders')).status, 401);
  const d = await (await call('/store/admin/orders', { admin: ADMIN })).json();
  assert.ok(d.orders.length >= 3);
  assert.ok(d.orders.every((o) => !('token' in o)), 'download tokens stay private');
  assert.equal(d.maxDownloads, 10);
  const paid = d.orders.find((o) => o.status === 'paid' && o.session_id === 'cs_test_dl');
  assert.equal((await call('/store/admin/order', { method: 'POST', body: { id: paid.id, action: 'reset' } })).status, 401);
  assert.equal((await call('/store/admin/order', { method: 'POST', body: { id: paid.id, action: 'reset' }, admin: ADMIN })).status, 200);
  assert.equal((await order('cs_test_dl')).downloads, 0);
  const mailer = fakeMailer();
  assert.equal((await call('/store/admin/order', { method: 'POST', body: { id: paid.id, action: 'resend' }, admin: ADMIN, mailer })).status, 200);
  assert.equal(mailer.sent.length, 1);
  const refunded = d.orders.find((o) => o.status === 'refunded');
  assert.equal((await call('/store/admin/order', { method: 'POST', body: { id: refunded.id, action: 'resend' }, admin: ADMIN })).status, 400);
});

test('problems alert the owner: email not sent, checkout failed, file missing', async () => {
  // Paid, but the download email bounces.
  const stripe = fakeStripe();
  const failing = { live: true, sent: [], async send() { return { ok: false, error: 'mail provider down' }; } };
  await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe });
  const sid = [...stripe.sessions.keys()].pop();
  const alerts = [];
  const notify = (e) => alerts.push(e);
  assert.equal((await webhook({ id: 'evt_p1', type: 'checkout.session.completed', data: { object: stripe.pay(sid, 'p1@example.com') } }, { stripe, mailer: failing, notify })).status, 200);
  const p = alerts.find((a) => a.kind === 'problem');
  assert.equal(p.what, 'Download email not sent');
  assert.equal(p.email, 'p1@example.com');
  assert.equal(p.error, 'mail provider down');
  assert.ok(alerts.some((a) => a.kind === 'purchase'), 'the sale is still reported');

  // Stripe refuses to create a session.
  const broken = { fetch: async () => Response.json({ error: { message: 'Invalid API Key' } }, { status: 401 }), calls: [], sessions: new Map() };
  const a2 = [];
  assert.equal((await call('/store/checkout', { method: 'POST', form: { book: 'freedom', lang: 'ar' }, stripe: broken, notify: (e) => a2.push(e) })).status, 502);
  assert.equal(a2[0].what, 'Checkout failed');
  assert.match(a2[0].error, /Invalid API Key/);

  // A buyer tries to download, but the file is gone.
  const o = await order(sid);
  await kv.delete('freedom/ar');
  const a3 = [];
  const form = new URLSearchParams({ t: o.token });
  const res = await call('/store/download', { method: 'POST', raw: form.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, notify: (e) => a3.push(e) });
  await kv.put('freedom/ar', new TextEncoder().encode('%PDF-fake-book'));
  assert.equal(res.status, 503);
  assert.equal(a3[0].what, 'Book file missing');
});
