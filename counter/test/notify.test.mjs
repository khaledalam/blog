// Owner alerts: message content, channel selection, and failure isolation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyOwner, alertFor } from '../src/notify.js';

const HOOK = 'https://hooks.slack.com/services/T/B/x';
function fakeFetch(status = 200, reply = 'ok') {
  const calls = [];
  return { calls, fetch: async (u, init) => (calls.push({ u, init, body: JSON.parse(init.body) }), new Response(reply, { status })) };
}
function fakeMailer(ok = true) {
  const sent = [];
  return { live: true, sent, async send(m) { sent.push(m); return ok ? { ok: true } : { ok: false, error: 'boom' }; } };
}
const sale = { kind: 'purchase', book: 'freedom', lang: 'ar', email: 'buyer@example.com', amount: 1500, currency: 'usd', sessionId: 'cs_1' };
const signup = { kind: 'signup', book: 'freedom', lang: 'en', email: 'reader@example.com', status: 'pending', source: 'https://khaledalam.net/en/books/freedom/' };

test('alert text names the edition, the person and the price', () => {
  const a = alertFor(sale);
  assert.match(a.subject, /New sale: لا تكن عبداً لشيء \(Arabic\) · \$15\.00/);
  assert.ok(a.lines.some(([k, v]) => k === 'Buyer' && v === 'buyer@example.com'));
  const b = alertFor(signup);
  assert.match(b.subject, /New waitlist signup: Do Not Be a Slave to Anything \(English\)/);
  assert.ok(b.lines.some(([, v]) => /pending/.test(v)));
});

test('sends to Slack and email when both are configured', async () => {
  const f = fakeFetch();
  const m = fakeMailer();
  const r = await notifyOwner({ SLACK_WEBHOOK_URL: HOOK, NOTIFY_EMAIL: 'owner@example.com' }, sale, { fetcher: f.fetch, mailer: m });
  assert.deepEqual(r, { slack: 'sent', email: 'sent' });
  assert.equal(f.calls[0].u, HOOK);
  assert.match(f.calls[0].body.text, /New book sale[\s\S]*buyer@example\.com[\s\S]*\$15\.00/);
  assert.equal(m.sent[0].to, 'owner@example.com');
  assert.match(m.sent[0].html, /buyer@example\.com/);
});

test('each channel is off without its secret', async () => {
  const f = fakeFetch();
  const m = fakeMailer();
  assert.deepEqual(await notifyOwner({}, signup, { fetcher: f.fetch, mailer: m }), { slack: 'off', email: 'off' });
  assert.equal(f.calls.length + m.sent.length, 0);
});

test('a failing channel never throws and does not stop the other', async () => {
  const r = await notifyOwner({ SLACK_WEBHOOK_URL: HOOK, NOTIFY_EMAIL: 'o@example.com' }, signup, { fetcher: fakeFetch(500).fetch, mailer: fakeMailer(true) });
  assert.deepEqual(r, { slack: 'failed', email: 'sent' });
  const r2 = await notifyOwner({ SLACK_WEBHOOK_URL: HOOK, NOTIFY_EMAIL: 'o@example.com' }, signup, { fetcher: async () => { throw new Error('net'); }, mailer: fakeMailer(false) });
  assert.deepEqual(r2, { slack: 'failed', email: 'failed' });
});

test('alert email escapes what visitors typed', async () => {
  const m = fakeMailer();
  await notifyOwner({ NOTIFY_EMAIL: 'o@example.com' }, { ...signup, source: '<script>x</script>' }, { mailer: m });
  assert.doesNotMatch(m.sent[0].html, /<script>/);
  assert.match(m.sent[0].html, /&lt;script&gt;/);
});

test('bot token posts to the channel with chat.postMessage, and reads Slack’s ok:false', async () => {
  const env = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_CHANNEL: 'C123' };
  const f = fakeFetch(200, JSON.stringify({ ok: true }));
  assert.deepEqual(await notifyOwner(env, sale, { fetcher: f.fetch, mailer: fakeMailer() }), { slack: 'sent', email: 'off' });
  assert.equal(f.calls[0].u, 'https://slack.com/api/chat.postMessage');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer xoxb-test');
  assert.equal(f.calls[0].body.channel, 'C123');
  const bad = fakeFetch(200, JSON.stringify({ ok: false, error: 'not_in_channel' }));
  assert.deepEqual(await notifyOwner(env, sale, { fetcher: bad.fetch, mailer: fakeMailer() }), { slack: 'failed', email: 'off' });
});

test('problem alerts say what broke and what to do', () => {
  const a = alertFor({ kind: 'problem', what: 'Download email not sent', book: 'freedom', lang: 'ar', email: 'b@x.com', error: 'down', action: 'Resend it.' });
  assert.equal(a.subject, 'Store problem: Download email not sent');
  assert.equal(a.emoji, ':x:');
  const keys = Object.fromEntries(a.lines);
  assert.equal(keys.Buyer, 'b@x.com');
  assert.equal(keys.Error, 'down');
  assert.equal(keys.Action, 'Resend it.');
  assert.ok(!('Stripe session' in keys), 'empty fields are left out');
});
