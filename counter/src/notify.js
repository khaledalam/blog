// Owner alerts: a Slack message and an email to the site owner when someone
// joins a waitlist or buys a book.
//
// Secrets (each channel is off until its secret is set):
//   SLACK_WEBHOOK_URL   Slack incoming-webhook URL for the alerts channel
//   NOTIFY_EMAIL        address that receives alert emails (sent with the waitlist mailer)
//
// Alerts never throw and never block the visitor: handlers hand the promise to
// ctx.waitUntil, so a slow or failing Slack/mail call cannot break a signup or
// a checkout.

import { BOOKS, esc, makeMailer } from './waitlist.js';

const LANG_NAME = { ar: 'Arabic', en: 'English' };

function money(amount, currency) {
  if (amount == null || !currency) return '';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(amount / 100);
  } catch {
    return `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;
  }
}

const bookTitle = (book, lang) => BOOKS[book]?.title?.[lang] || BOOKS[book]?.title?.en || book;

// Builds the alert text for an event. Exported for tests.
export function alertFor(event) {
  const edition = `${bookTitle(event.book, event.lang)} (${LANG_NAME[event.lang] || event.lang})`;
  if (event.kind === 'purchase') {
    const price = money(event.amount, event.currency);
    return {
      subject: `New sale: ${edition}${price ? ' · ' + price : ''}`,
      lines: [
        ['Book', edition],
        ['Buyer', event.email],
        ['Amount', price || 'unknown'],
        ['Stripe session', event.sessionId],
      ],
      emoji: ':moneybag:',
      title: 'New book sale',
    };
  }
  return {
    subject: `New waitlist signup: ${edition}`,
    lines: [
      ['Book', edition],
      ['Email', event.email],
      ['Status', event.status === 'pending' ? 'pending (confirmation email sent)' : event.status],
      ['From', event.source || 'unknown'],
    ],
    emoji: ':envelope_with_arrow:',
    title: event.resubscribed ? 'Waitlist signup (came back)' : 'New waitlist signup',
  };
}

async function toSlack(env, fetcher, a) {
  const text = `${a.emoji} *${a.title}*\n` + a.lines.map(([k, v]) => `*${k}:* ${v}`).join('\n');
  const r = await fetcher(env.SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
  });
  if (!r.ok) throw new Error(`slack ${r.status} ${(await r.text().catch(() => '')).slice(0, 100)}`);
}

async function toEmail(env, mailer, a) {
  const rows = a.lines
    .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#6b6b63">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`)
    .join('');
  const res = await mailer.send({
    to: env.NOTIFY_EMAIL,
    subject: a.subject,
    html: `<div style="font-family:system-ui,sans-serif;font-size:15px;color:#1f2a24"><p><strong>${esc(a.title)}</strong></p><table>${rows}</table></div>`,
    text: `${a.title}\n\n` + a.lines.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n',
  });
  if (!res.ok) throw new Error('mail ' + res.error);
}

/**
 * Sends the alert on every configured channel. Resolves to { slack, email },
 * each 'sent' | 'off' | 'failed'. Never rejects.
 * opts.fetcher and opts.mailer exist for tests.
 */
export async function notifyOwner(env, event, opts = {}) {
  const a = alertFor(event);
  const fetcher = opts.fetcher || fetch;
  const mailer = opts.mailer || makeMailer(env);
  const run = async (on, fn, name) => {
    if (!on) return 'off';
    try {
      await fn();
      return 'sent';
    } catch (e) {
      console.log(`[notify] ${name} failed`, e.message);
      return 'failed';
    }
  };
  const [slack, email] = await Promise.all([
    run(env.SLACK_WEBHOOK_URL, () => toSlack(env, fetcher, a), 'slack'),
    run(env.NOTIFY_EMAIL, () => toEmail(env, mailer, a), 'email'),
  ]);
  return { slack, email };
}
