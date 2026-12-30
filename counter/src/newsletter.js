// Writing and sending the newsletter, from the private dashboard. Schema: ../waitlist-schema.sql.
//
// Every route needs X-Newsletter-Token (the NEWSLETTER_TOKEN secret) or X-Admin-Token:
//   GET  /newsletter           issues, how many people get each language, whether mail works
//   POST /newsletter/preview   { lang, subject, body }               the finished email; stores nothing
//   POST /newsletter/save      { id?, version?, lang, subject, body }  a draft
//   POST /newsletter/delete    { id, version }                       a draft
//   POST /newsletter/test      { id, version }                       to NOTIFY_EMAIL only
//   POST /newsletter/send      { id, version, confirm: "send:<id>", retry? }  one batch; repeat until done
//
// No route takes an address: a newsletter goes to confirmed people on the 'newsletter' list and nobody else.
// The people on a book's list never get it. Addresses are never returned.

import { BOOKS, emailFrame, esc, makeMailer, safeEqual } from './waitlist.js';

const LIST = 'newsletter';
const BATCH = 10;
const PAUSE = 550; // ms between emails: Resend limits requests per second
const MAX_SUBJECT = 150;
const MAX_BODY = 20000;

const FOOTER = {
  ar: { why: 'وصلتك هذه الرسالة لأنك اشتركت في نشرة خالد علام على khaledalam.net.', stop: 'إلغاء الاشتراك' },
  en: { why: 'You got this email because you subscribed to Khaled Alam’s newsletter on khaledalam.net.', stop: 'Unsubscribe' },
};

// ---------- formatting ----------

const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"]+)/g;
const bold = (s) => esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
const anchor = (href, label, ltr) => `<a href="${esc(href)}"${ltr ? ' dir="ltr"' : ''} style="color:#1f3b2f">${label}</a>`;

function inline(text) {
  let out = '';
  let at = 0;
  for (const m of text.matchAll(LINK)) {
    out += bold(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[2]) out += anchor(m[2], bold(m[1]));
    else {
      const url = m[3].replace(/[.,;:!?)\]،؛؟»]+$/, ''); // punctuation after a link is not part of it
      out += anchor(url, esc(url), true) + esc(m[3].slice(url.length));
    }
  }
  return out + bold(text.slice(at));
}

/** Blank line: new paragraph. "## " heading, "- " list, **bold**, [text](https://link). Everything else is shown as typed. */
export function bodyHtml(body) {
  return body.replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/).map((block) => {
    const lines = block.split('\n');
    if (lines.length === 1 && lines[0].startsWith('## ')) return `<h2 style="margin:28px 0 12px;font-size:20px;line-height:1.5;color:#1f3b2f">${inline(lines[0].slice(3))}</h2>`;
    if (lines.every((l) => l.startsWith('- '))) return `<ul style="margin:0 0 18px;padding-inline-start:22px">${lines.map((l) => `<li style="margin:0 0 6px">${inline(l.slice(2))}</li>`).join('')}</ul>`;
    return `<p style="margin:0 0 18px">${lines.map(inline).join('<br>')}</p>`;
  }).join('');
}
export const bodyText = (body) =>
  body.replace(/\r\n?/g, '\n').trim().replace(/^## /gm, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1: $2');

export function newsletterEmail({ lang, subject, body, unsubscribeUrl }) {
  const f = FOOTER[lang];
  return {
    subject,
    html: emailFrame(lang, `${bodyHtml(body)}
<p style="margin:28px 0 0;padding-top:16px;border-top:1px solid #e4dcc6;font-size:13px;color:#6b6b63">${esc(f.why)} <a href="${esc(unsubscribeUrl)}" style="color:#6b6b63">${esc(f.stop)}</a></p>`),
    text: `${bodyText(body)}\n\n--\n${f.why}\n${f.stop}: ${unsubscribeUrl}\n`,
    headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}

// ---------- handler ----------

function readContent(p) {
  const lang = String(p.lang ?? '');
  const subject = String(p.subject ?? '').replace(/\s+/g, ' ').trim();
  const body = String(p.body ?? '').trim();
  if (!BOOKS[LIST].langs.includes(lang)) return { error: 'Choose Arabic or English.' };
  if (subject.length > MAX_SUBJECT) return { error: `The subject is longer than ${MAX_SUBJECT} characters.` };
  if (body.length > MAX_BODY) return { error: `The text is longer than ${MAX_BODY} characters.` };
  return { lang, subject, body };
}

/** Returns a Response for /newsletter paths, or null for anything else. opts.mailer, opts.now and opts.wait exist for tests. */
export async function handleNewsletter(request, env, url, opts = {}) {
  if (url.pathname !== '/newsletter' && !url.pathname.startsWith('/newsletter/')) return null;
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const fail = (error, status = 400) => json({ error }, status);
  const holds = (header, secret) => Boolean(secret) && safeEqual(request.headers.get(header) || '', secret);
  if (!holds('X-Newsletter-Token', env.NEWSLETTER_TOKEN) && !holds('X-Admin-Token', env.ADMIN_TOKEN)) return fail('unauthorized', 401);

  const db = env.blog_views;
  const now = opts.now || Date.now;
  const wait = opts.wait || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const mailer = opts.mailer || makeMailer(env);
  const path = url.pathname;

  if (path === '/newsletter') {
    if (request.method !== 'GET') return fail('method_not_allowed', 405);
    const [issues, people] = await db.batch([
      db.prepare(
        `SELECT i.*, COALESCE(SUM(d.status = 'sent'), 0) AS sent, COALESCE(SUM(d.status = 'failed'), 0) AS failed,
                COALESCE(SUM(d.status IN ('unknown', 'sending')), 0) AS unsure
         FROM newsletter_issues i LEFT JOIN newsletter_deliveries d ON d.issue_id = i.id
         GROUP BY i.id ORDER BY i.updated_at DESC, i.id DESC LIMIT 100`,
      ),
      db.prepare("SELECT lang, COUNT(*) AS n FROM waitlist_subscribers WHERE book = ? AND status = 'active' GROUP BY lang").bind(LIST),
    ]);
    const audience = Object.fromEntries(BOOKS[LIST].langs.map((l) => [l, people.results.find((r) => r.lang === l)?.n ?? 0]));
    return json({ issues: issues.results, audience, mail: { live: mailer.live, error: mailer.configError || null, test: Boolean(env.NOTIFY_EMAIL) } });
  }

  if (request.method !== 'POST') return fail('method_not_allowed', 405);
  let p;
  try { p = await request.json(); } catch { return fail('bad_request'); }
  if (!p || typeof p !== 'object') return fail('bad_request');

  if (path === '/newsletter/preview') {
    const c = readContent(p);
    if (c.error) return fail(c.error);
    const { subject, html, text } = newsletterEmail({ ...c, unsubscribeUrl: `${url.origin}/waitlist/unsubscribe?t=preview` });
    return json({ subject, html, text });
  }

  const id = Number(p.id) || 0;
  const version = Number(p.version) || 0;
  const load = () => db.prepare('SELECT * FROM newsletter_issues WHERE id = ?').bind(id).first();
  const CHANGED = 'This newsletter was changed somewhere else, or is no longer a draft. Reload the page.';

  if (path === '/newsletter/save') {
    const c = readContent(p);
    if (c.error) return fail(c.error);
    const t = now();
    const row = id
      ? await db
          .prepare(
            `UPDATE newsletter_issues SET lang = ?, subject = ?, body = ?, version = version + 1, updated_at = ?
             WHERE id = ? AND version = ? AND status = 'draft' RETURNING *`,
          )
          .bind(c.lang, c.subject, c.body, t, id, version)
          .first()
      : await db
          .prepare("INSERT INTO newsletter_issues (lang, subject, body, status, created_at, updated_at) VALUES (?, ?, ?, 'draft', ?, ?) RETURNING *")
          .bind(c.lang, c.subject, c.body, t, t)
          .first();
    return row ? json({ issue: row }) : fail(CHANGED, 409);
  }

  if (path === '/newsletter/delete') {
    const r = await db.prepare("DELETE FROM newsletter_issues WHERE id = ? AND version = ? AND status = 'draft'").bind(id, version).run();
    return r.meta?.changes ? json({ ok: true }) : fail(CHANGED, 409);
  }

  if (path !== '/newsletter/test' && path !== '/newsletter/send') return fail('not found', 404);

  const issue = await load();
  if (!issue) return fail('This newsletter does not exist.', 404);
  if (issue.version !== version) return fail(CHANGED, 409);
  if (!issue.subject || !issue.body) return fail('Write a subject and some text first.');
  if (!mailer.live) return fail(`Email is not turned on${mailer.configError ? `: ${mailer.configError}` : ''}.`);

  if (path === '/newsletter/test') {
    if (issue.status !== 'draft') return fail(CHANGED, 409);
    if (!env.NOTIFY_EMAIL) return fail('NOTIFY_EMAIL is not set, so there is no address for tests.');
    const { headers: _, ...msg } = newsletterEmail({ ...issue, unsubscribeUrl: `${url.origin}/waitlist/unsubscribe?t=test` });
    const res = await mailer.send({ to: env.NOTIFY_EMAIL, ...msg, subject: `[Test] ${msg.subject}` });
    if (!res.ok) return fail(`The test was not sent: ${String(res.error).slice(0, 200)}`, 502);
    await db.prepare('UPDATE newsletter_issues SET tested_version = ? WHERE id = ?').bind(version, id).run();
    return json({ ok: true });
  }

  // ----- send -----
  if (p.confirm !== `send:${id}`) return fail(`confirm must be "send:${id}"`);
  if (issue.tested_version !== version) return fail('Send yourself a test of this version first.');
  const retry = p.retry === true;
  if (retry && issue.status !== 'sent') return fail('Finish sending first.');
  if (!retry && issue.status === 'sent') return json({ done: true, alreadySent: true, sent: 0, failed: 0, remaining: 0 });

  if (issue.status === 'draft') {
    const any = await db.prepare("SELECT 1 FROM waitlist_subscribers WHERE book = ? AND lang = ? AND status = 'active' LIMIT 1").bind(LIST, issue.lang).first();
    if (!any) return fail('Nobody is subscribed in this language yet.');
    // From here the text is frozen. The version check stops a save that lands at the same moment.
    const r = await db
      .prepare("UPDATE newsletter_issues SET status = 'sending', started_at = ? WHERE id = ? AND version = ? AND status = 'draft'")
      .bind(now(), id, version)
      .run();
    if (!r.meta?.changes) return fail(CHANGED, 409);
  }
  const { started_at: startedAt } = await load();
  const due = `FROM waitlist_subscribers s LEFT JOIN newsletter_deliveries d ON d.subscriber_id = s.id AND d.issue_id = ?
    WHERE s.book = '${LIST}' AND s.lang = ? AND s.status = 'active' AND s.confirmed_at <= ? AND ${retry ? "d.status = 'failed'" : 'd.status IS NULL'}`;
  const { results: batch } = await db.prepare(`SELECT s.id, s.email, s.token ${due} ORDER BY d.sent_at, s.id LIMIT ?`).bind(id, issue.lang, startedAt, BATCH).all();

  let sent = 0;
  let failed = 0;
  let paused = null;
  for (const [i, s] of batch.entries()) {
    if (i) await wait(PAUSE);
    // Claim the person first, so two tabs sending at once cannot both email them. The status is checked again
    // because they may have unsubscribed since the batch was read.
    const claim = await db
      .prepare(
        `INSERT INTO newsletter_deliveries (issue_id, subscriber_id, status, sent_at)
         SELECT ?, id, 'sending', ? FROM waitlist_subscribers WHERE id = ? AND status = 'active'
         ON CONFLICT (issue_id, subscriber_id) DO UPDATE SET status = 'sending', error = NULL, sent_at = excluded.sent_at
         WHERE newsletter_deliveries.status = 'failed' AND ?`,
      )
      .bind(id, now(), s.id, retry ? 1 : 0)
      .run();
    if (!claim.meta?.changes) continue;
    const msg = newsletterEmail({ ...issue, unsubscribeUrl: `${url.origin}/waitlist/unsubscribe?t=${s.token}` });
    let res;
    try {
      res = await mailer.send({ to: s.email, ...msg, idempotencyKey: `newsletter-${id}-${s.id}` });
    } catch (e) {
      // No answer: it may have been delivered, so it is never repeated.
      res = { ok: false, unknown: true, error: String(e?.message || e) };
    }
    if (!res.ok && /^429\b/.test(String(res.error))) {
      // The mail service's limit. Nothing went out: put the person back and stop.
      await (retry
        ? db.prepare("UPDATE newsletter_deliveries SET status = 'failed', error = 'mail limit reached' WHERE issue_id = ? AND subscriber_id = ?").bind(id, s.id)
        : db.prepare('DELETE FROM newsletter_deliveries WHERE issue_id = ? AND subscriber_id = ?').bind(id, s.id)
      ).run();
      paused = 'limit';
      break;
    }
    const status = res.ok ? 'sent' : res.unknown ? 'unknown' : 'failed';
    await db
      .prepare('UPDATE newsletter_deliveries SET status = ?, provider_id = ?, error = ? WHERE issue_id = ? AND subscriber_id = ?')
      .bind(status, res.id || null, res.ok ? null : String(res.error).slice(0, 300), id, s.id)
      .run();
    if (res.ok) sent++;
    else failed++;
  }

  const left = (await db.prepare(`SELECT COUNT(*) AS n ${due}`).bind(id, issue.lang, startedAt).first())?.n ?? 0;
  const done = retry || left === 0;
  if (done && !retry) await db.prepare("UPDATE newsletter_issues SET status = 'sent', completed_at = ? WHERE id = ? AND status = 'sending'").bind(now(), id).run();
  return json({ sent, failed, remaining: left, done, paused });
}
