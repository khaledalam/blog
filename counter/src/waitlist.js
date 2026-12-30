import { ADMIN_HTML } from './waitlist-admin.js';
// Newsletter for khaledalam.net, and the older list of people waiting for a book. It runs inside the blog-views Worker,
// stores in the same D1 database. Schema: ../waitlist-schema.sql.
//
// Public:
//   POST /waitlist/subscribe            { email, book, lang, source, consent, website }  (JSON or form)
//   GET  /waitlist/confirm?t=TOKEN      page with a confirm button (double opt-in)
//   POST /waitlist/confirm?t=TOKEN      confirm
//   GET  /waitlist/unsubscribe?t=TOKEN  page with an unsubscribe button
//   POST /waitlist/unsubscribe?t=TOKEN  unsubscribe (also the RFC 8058 one-click target)
// Admin (X-Admin-Token = the ADMIN_TOKEN secret):
//   GET  /waitlist/admin                admin page (noindex)
//   (paths keep the name /waitlist/ because emails already sent link to them)
//   GET  /waitlist/admin/stats          counts per list / language / status
//   GET  /waitlist/admin/export.csv     ?book=freedom  CSV download
//   POST /waitlist/admin/launch         { book, lang, confirm: "<book>:<lang>" }  launch announcement
//
// Nothing here sends email unless MAIL_MODE=live. Without it, signups are stored
// and become 'active' straight away, and /admin/launch only previews.
// No endpoint takes an address from the caller and sends to it. Emails here are fixed
// templates; the newsletter's own text is written and sent through src/newsletter.js.

// The lists. 'newsletter' is the general one on the homepage. A book has its own list of people who asked to
// hear about that book only: its form is gone from the website, but they can still get its launch email.
export const BOOKS = {
  newsletter: {
    newsletter: true,
    langs: ['ar', 'en'],
    title: { ar: 'النشرة البريدية', en: 'Newsletter' },
    url: { ar: 'https://khaledalam.net/ar/', en: 'https://khaledalam.net/' },
  },
  freedom: {
    langs: ['ar', 'en'],
    title: { ar: 'لا تكن عبداً لشيء', en: 'Do Not Be a Slave to Anything' },
    url: { ar: 'https://khaledalam.net/books/freedom/', en: 'https://khaledalam.net/en/books/freedom/' },
  },
};

const RATE_LIMIT = 5; // signup attempts per IP per window
const RATE_WINDOW = 10 * 60 * 1000;
const RESEND_CONFIRM_AFTER = 15 * 60 * 1000;
const LAUNCH_BATCH = 25; // emails per admin call; keeps well under the Worker subrequest limit
const SOURCE_HOSTS = new Set(['khaledalam.net', 'www.khaledalam.net', 'localhost', '127.0.0.1']);

// ---------- pure helpers (unit-tested) ----------

// Direction marks and zero-width characters get pasted into fields on RTL pages.
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function normalizeEmail(raw) {
  return String(raw ?? '').normalize('NFKC').replace(INVISIBLE, '').trim().toLowerCase();
}

// The WHATWG <input type=email> rule, plus a dot in the domain and length limits.
// The client uses the same expression (newsletter.js in the site repo).
const EMAIL_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isValidEmail(email) {
  if (typeof email !== 'string' || email.length > 254) return false;
  if (!EMAIL_RE.test(email)) return false;
  const [local, domain] = email.split('@');
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return /[a-z]{2,}$/i.test(domain); // TLD
}

export function cleanSource(raw) {
  try {
    const u = new URL(String(raw ?? ''));
    if (!['https:', 'http:'].includes(u.protocol) || !SOURCE_HOSTS.has(u.hostname)) return null;
    return (u.origin + u.pathname).slice(0, 300);
  } catch {
    return null;
  }
}

// Cells starting with = + - @ are formulas in Excel/Sheets: neutralize them.
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function toCsv(rows, columns) {
  return [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function randomToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : '');

// ---------- copy ----------

const COPY = {
  ar: {
    dir: 'rtl',
    confirmSubject: (t) => `أكّد بريدك لتعرف بصدور «${t}»`,
    confirmBody: (t) => `شكراً لتسجيلك. اضغط الزر لتأكيد بريدك الإلكتروني، وسنخبرك فور صدور كتاب «${t}».`,
    confirmButton: 'تأكيد البريد',
    confirmIgnore: 'إن لم تطلب ذلك، تجاهل هذه الرسالة ولن تصلك رسائل أخرى.',
    launchSubject: (t) => `صدر كتاب «${t}»`,
    launchBody: (t) => `سجّلت لتعرف أولاً بصدور «${t}»، وقد صدر الكتاب الآن.`,
    launchButton: 'صفحة الكتاب',
    unsubscribeLine: 'لا تريد رسائل أخرى؟',
    unsubscribe: 'إلغاء الاشتراك',
    pageConfirmTitle: 'تأكيد التسجيل',
    pageConfirmAsk: (t) => `اضغط لتأكيد رغبتك في معرفة موعد صدور «${t}».`,
    pageConfirmDone: 'تم تأكيد بريدك. سنخبرك فور صدور الكتاب.',
    pageUnsubAsk: (t) => `هل تريد إيقاف الرسائل عن كتاب «${t}»؟`,
    pageUnsubDone: 'تم إلغاء اشتراكك. لن تصلك رسائل أخرى عن هذا الكتاب.',
    pageInvalid: 'هذا الرابط غير صالح.',
    back: 'العودة إلى صفحة الكتاب',
  },
  en: {
    dir: 'ltr',
    confirmSubject: (t) => `Confirm to hear when “${t}” is out`,
    confirmBody: (t) => `Thanks for signing up. Confirm your email address and we will tell you the moment “${t}” is released.`,
    confirmButton: 'Confirm my email',
    confirmIgnore: 'If you did not ask for this, ignore this email and you will not hear from us again.',
    launchSubject: (t) => `“${t}” is out`,
    launchBody: (t) => `You asked to hear first when “${t}” was released. It is out now.`,
    launchButton: 'See the book',
    unsubscribeLine: 'Don’t want more emails?',
    unsubscribe: 'Unsubscribe',
    pageConfirmTitle: 'Confirm your signup',
    pageConfirmAsk: (t) => `Confirm that you want to hear when “${t}” is released.`,
    pageConfirmDone: 'Your email is confirmed. We will tell you as soon as the book is out.',
    pageUnsubAsk: (t) => `Stop emails about “${t}”?`,
    pageUnsubDone: 'You are unsubscribed and will not get more emails about this book.',
    pageInvalid: 'This link is not valid.',
    back: 'Back to the book',
  },
};

// The newsletter's own wording. Everything else is shared with the book lists.
const NEWSLETTER_COPY = {
  ar: {
    confirmSubject: () => 'أكّد اشتراكك في نشرة خالد علام',
    confirmBody: () => 'شكراً لاشتراكك. اضغط الزر لتأكيد بريدك الإلكتروني، وستصلك أخبار كتبي ومقالاتي ومشاريعي.',
    pageConfirmTitle: 'تأكيد الاشتراك',
    pageConfirmAsk: () => 'اضغط لتأكيد اشتراكك في نشرة خالد علام.',
    pageConfirmDone: 'تم تأكيد اشتراكك. شكراً لك.',
    pageUnsubAsk: () => 'هل تريد إلغاء اشتراكك في نشرة خالد علام؟',
    pageUnsubDone: 'تم إلغاء اشتراكك، ولن تصلك رسائل أخرى من النشرة.',
    back: 'العودة إلى الموقع',
  },
  en: {
    confirmSubject: () => 'Confirm your subscription to Khaled Alam’s newsletter',
    confirmBody: () => 'Thanks for signing up. Confirm your email address to get news about my books, articles and projects.',
    pageConfirmTitle: 'Confirm your subscription',
    pageConfirmAsk: () => 'Confirm that you want to get Khaled Alam’s newsletter.',
    pageConfirmDone: 'Your subscription is confirmed. Thank you.',
    pageUnsubAsk: () => 'Unsubscribe from Khaled Alam’s newsletter?',
    pageUnsubDone: 'You are unsubscribed and will not get this newsletter again.',
    back: 'Back to the website',
  },
};
const copyFor = (lang, book) => (BOOKS[book]?.newsletter ? { ...COPY[lang], ...NEWSLETTER_COPY[lang] } : COPY[lang]);

/** The card every email sits in. `inner` must already be safe HTML. */
export function emailFrame(lang, inner) {
  const c = COPY[lang];
  return `<!doctype html><html lang="${lang}" dir="${c.dir}"><body style="margin:0;background:#f6f1e4;padding:32px 16px">
<div style="max-width:520px;margin:0 auto;background:#fffdf7;border:1px solid #e4dcc6;border-radius:6px;padding:32px 28px;font-family:${
    lang === 'ar' ? "'Noto Naskh Arabic',Amiri,Tahoma,serif" : 'Georgia,serif'
  };color:#23262a;font-size:17px;line-height:1.8;text-align:${lang === 'ar' ? 'right' : 'left'}">
${inner}
</div></body></html>`;
}

export function emailHtml(lang, paragraphs, button, footer) {
  return emailFrame(lang, `${paragraphs.map((p) => `<p style="margin:0 0 18px">${esc(p)}</p>`).join('')}
<p style="margin:26px 0"><a href="${esc(button.href)}" style="display:inline-block;background:#1f3b2f;color:#f6f1e4;text-decoration:none;padding:12px 22px;border-radius:4px">${esc(button.label)}</a></p>
<p style="margin:24px 0 0;font-size:13px;color:#6b6b63">${footer}</p>`);
}

export function confirmEmail({ lang, book, link }) {
  const c = copyFor(lang, book);
  const t = BOOKS[book].title[lang];
  return {
    subject: c.confirmSubject(t),
    html: emailHtml(lang, [c.confirmBody(t)], { href: link, label: c.confirmButton }, esc(c.confirmIgnore)),
    text: `${c.confirmBody(t)}\n\n${c.confirmButton}: ${link}\n\n${c.confirmIgnore}\n`,
  };
}

export function launchEmail({ lang, book, unsubscribeUrl }) {
  const c = COPY[lang];
  const t = BOOKS[book].title[lang];
  const href = BOOKS[book].url[lang];
  return {
    subject: c.launchSubject(t),
    html: emailHtml(
      lang,
      [c.launchBody(t)],
      { href, label: c.launchButton },
      `${esc(c.unsubscribeLine)} <a href="${esc(unsubscribeUrl)}" style="color:#6b6b63">${esc(c.unsubscribe)}</a>`,
    ),
    text: `${c.launchBody(t)}\n\n${c.launchButton}: ${href}\n\n${c.unsubscribeLine} ${c.unsubscribe}: ${unsubscribeUrl}\n`,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

// ---------- mail ----------

function parseFrom(s) {
  const m = String(s || '').match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, ''), email: m[2] } : { name: '', email: String(s || '').trim() };
}

const mask = (e) => e.replace(/^(.).*(@.*)$/, '$1***$2');

// Returns { live, send(msg) -> { ok, id?, error? } }. Only MAIL_MODE=live sends.
export function makeMailer(env) {
  const dry = {
    live: false,
    async send(msg) {
      console.log('[mail dry-run]', msg.subject, '->', mask(msg.to));
      return { ok: true, id: 'dry-run' };
    },
  };
  if (env.MAIL_MODE !== 'live') return dry;
  const from = parseFrom(env.MAIL_FROM);
  if (!from.email) return { ...dry, configError: 'MAIL_FROM is not set' };

  if (env.MAIL_PROVIDER === 'resend') {
    if (!env.RESEND_API_KEY) return { ...dry, configError: 'RESEND_API_KEY is not set' };
    return {
      live: true,
      async send(msg) {
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            ...(msg.idempotencyKey ? { 'Idempotency-Key': msg.idempotencyKey } : {}),
          },
          body: JSON.stringify({
            from: from.name ? `${from.name} <${from.email}>` : from.email,
            to: [msg.to],
            subject: msg.subject,
            html: msg.html,
            text: msg.text,
            headers: msg.headers,
          }),
        });
        const out = await r.json().catch(() => ({}));
        return r.ok ? { ok: true, id: out.id || '' } : { ok: false, error: `${r.status} ${out.message || ''}`.trim() };
      },
    };
  }

  if (env.MAIL_PROVIDER === 'cloudflare') {
    if (!env.EMAIL) return { ...dry, configError: 'send_email binding EMAIL is missing' };
    return {
      live: true,
      async send(msg) {
        try {
          const out = await env.EMAIL.send({
            to: msg.to,
            from,
            subject: msg.subject,
            html: msg.html,
            text: msg.text,
            headers: msg.headers,
          });
          return { ok: true, id: out?.messageId || '' };
        } catch (e) {
          return { ok: false, error: String(e?.code || e?.message || e) };
        }
      },
    };
  }

  return { ...dry, configError: 'MAIL_PROVIDER must be "resend" or "cloudflare"' };
}

// ---------- pages ----------

export function page(lang, title, bodyHtml, status = 200) {
  const c = COPY[lang] || COPY.ar;
  return new Response(
    `<!doctype html><html lang="${lang}" dir="${c.dir}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f1e4;color:#23262a;padding:24px;
font:18px/1.9 ${lang === 'ar' ? "'Noto Naskh Arabic',Amiri,Tahoma,serif" : 'Georgia,serif'}}
main{max-width:460px;text-align:center}
h1{font-size:24px;font-weight:700;color:#1f3b2f;margin:0 0 12px}
button{font:inherit;font-size:16px;cursor:pointer;background:#1f3b2f;color:#f6f1e4;border:0;border-radius:4px;padding:10px 22px}
button:focus-visible,a:focus-visible{outline:2px solid #a8894c;outline-offset:3px}
a{color:#1f3b2f}
</style></head><body><main>${bodyHtml}</main></body></html>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' } },
  );
}

function tokenPage(sub, kind, done) {
  const lang = COPY[sub.lang] ? sub.lang : 'ar';
  const c = copyFor(lang, sub.book);
  const t = BOOKS[sub.book]?.title[lang] || '';
  const back = BOOKS[sub.book]?.url[lang];
  const title = kind === 'confirm' ? c.pageConfirmTitle : c.unsubscribe;
  if (done) {
    const msg = kind === 'confirm' ? c.pageConfirmDone : c.pageUnsubDone;
    return page(lang, title, `<h1>${esc(title)}</h1><p>${esc(msg)}</p>${back ? `<p><a href="${esc(back)}">${esc(c.back)}</a></p>` : ''}`);
  }
  const ask = kind === 'confirm' ? c.pageConfirmAsk(t) : c.pageUnsubAsk(t);
  const btn = kind === 'confirm' ? c.confirmButton : c.unsubscribe;
  // A button rather than acting on GET: mail scanners prefetch links.
  return page(
    lang,
    title,
    `<h1>${esc(title)}</h1><p>${esc(ask)}</p><form method="post"><input type="hidden" name="t" value="${esc(sub.token)}"><button type="submit">${esc(btn)}</button></form>`,
  );
}

// The admin page lives in admin/waitlist.html; npm run build:admin turns it into src/waitlist-admin.js.

// ---------- handler ----------

/**
 * Returns a Response for /waitlist/* paths, or null for anything else.
 * opts.notify(event) receives owner alerts; opts.mailer and opts.now exist for tests.
 */
export async function handleWaitlist(request, env, url, cors, opts = {}) {
  if (!url.pathname.startsWith('/waitlist/')) return null;
  const db = env.blog_views;
  const now = opts.now ? opts.now() : Date.now();
  const mailer = opts.mailer || makeMailer(env);
  const notify = opts.notify || (() => {});
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const path = url.pathname;
  const isAdmin = () => env.ADMIN_TOKEN && safeEqual(request.headers.get('X-Admin-Token') || '', env.ADMIN_TOKEN);

  // ----- subscribe -----
  if (path === '/waitlist/subscribe') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const ctype = request.headers.get('Content-Type') || '';
    const isForm = !ctype.includes('application/json');
    let p;
    try {
      p = isForm ? Object.fromEntries(await request.formData()) : await request.json();
    } catch {
      return json({ error: 'bad_request' }, 400);
    }
    // No-JS form posts get sent back to the page with the result in the hash.
    const reply = (obj, status = 200) => {
      if (!isForm) return json(obj, status);
      const back = cleanSource(p.source) || 'https://khaledalam.net/';
      return Response.redirect(`${back}#${obj.ok ? 'subscribed-' + obj.status : 'error-' + obj.error}`, 303);
    };

    const ip = request.headers.get('CF-Connecting-IP') || '';
    const ipHash = ip ? await sha256(ip + (env.ADMIN_TOKEN || 'salt')) : null;
    if (ipHash) {
      const row = await db
        .prepare('SELECT COUNT(*) AS n FROM waitlist_attempts WHERE ip_hash = ? AND created_at > ?')
        .bind(ipHash, now - RATE_WINDOW)
        .first();
      if ((row?.n ?? 0) >= RATE_LIMIT) return reply({ error: 'rate_limited' }, 429);
      await db.prepare('INSERT INTO waitlist_attempts (ip_hash, created_at) VALUES (?, ?)').bind(ipHash, now).run();
      if (Math.random() < 0.02) {
        await db.prepare('DELETE FROM waitlist_attempts WHERE created_at < ?').bind(now - 86400000).run();
      }
    }

    // Honeypot: looks like success to the bot, stores nothing.
    if (p.website) return reply({ ok: true, status: 'active' });

    const book = String(p.book ?? '');
    const lang = String(p.lang ?? '');
    if (!BOOKS[book] || !BOOKS[book].langs.includes(lang)) return reply({ error: 'bad_request' }, 400);
    const email = normalizeEmail(p.email);
    if (!isValidEmail(email)) return reply({ error: 'invalid_email' }, 400);
    if (!(p.consent === true || p.consent === 'true' || p.consent === '1' || p.consent === 1)) {
      return reply({ error: 'consent_required' }, 400);
    }

    const doubleOptIn = mailer.live && env.DOUBLE_OPT_IN !== 'off';
    const status = doubleOptIn ? 'pending' : 'active';
    const source = cleanSource(p.source);

    const existing = await db
      .prepare('SELECT id, status, token, confirm_sent_at FROM waitlist_subscribers WHERE book = ? AND email = ?')
      .bind(book, email)
      .first();

    let sub;
    let isNew = false; // a new or returning signup, as opposed to a resent confirmation
    if (!existing) {
      isNew = true;
      sub = { token: randomToken(), status };
      // ON CONFLICT covers two simultaneous submissions of the same address.
      const ins = await db
        .prepare(
          `INSERT INTO waitlist_subscribers
             (book, email, lang, status, source_url, consent, consent_at, created_at, confirmed_at, token, ip_hash)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
           ON CONFLICT (book, email) DO NOTHING`,
        )
        .bind(book, email, lang, status, source, now, now, status === 'active' ? now : null, sub.token, ipHash)
        .run();
      if (!ins.meta?.changes) return reply({ ok: true, status });
    } else if (existing.status === 'unsubscribed') {
      // Signing up again is fresh consent.
      isNew = 'returning';
      sub = { token: existing.token, status };
      await db
        .prepare(
          `UPDATE waitlist_subscribers SET status = ?, lang = ?, source_url = ?, consent = 1, consent_at = ?,
             confirmed_at = ?, unsubscribed_at = NULL WHERE id = ?`,
        )
        .bind(status, lang, source, now, status === 'active' ? now : null, existing.id)
        .run();
    } else if (existing.status === 'pending' && doubleOptIn && now - (existing.confirm_sent_at || 0) > RESEND_CONFIRM_AFTER) {
      sub = { token: existing.token, status: 'pending' }; // lost the email; send it again
    } else {
      // Already on the list: same answer as a new signup, nothing new stored.
      return reply({ ok: true, status: existing.status === 'active' ? 'active' : 'pending' });
    }

    if (sub.status === 'pending') {
      const link = `${url.origin}/waitlist/confirm?t=${sub.token}`;
      const res = await mailer.send({ to: email, ...confirmEmail({ lang, book, link }) });
      if (!res.ok) {
        console.log('[waitlist] confirmation failed', res.error);
        return reply({ error: 'server_error' }, 502);
      }
      await db.prepare('UPDATE waitlist_subscribers SET confirm_sent_at = ? WHERE token = ?').bind(now, sub.token).run();
    }
    if (isNew) notify({ kind: 'signup', book, lang, email, status: sub.status, source, resubscribed: isNew === 'returning' });
    return reply({ ok: true, status: sub.status });
  }

  // ----- confirm / unsubscribe -----
  const tm = path.match(/^\/waitlist\/(confirm|unsubscribe)$/);
  if (tm) {
    const kind = tm[1];
    let token = url.searchParams.get('t') || '';
    if (request.method === 'POST' && !token) {
      try { token = String((await request.formData()).get('t') || ''); } catch {}
    }
    const sub = /^[0-9a-f]{48}$/.test(token)
      ? await db.prepare('SELECT id, book, lang, status, token FROM waitlist_subscribers WHERE token = ?').bind(token).first()
      : null;
    if (!sub) return page('ar', COPY.ar.pageInvalid, `<h1>${esc(COPY.ar.pageInvalid)}</h1><p lang="en" dir="ltr">${esc(COPY.en.pageInvalid)}</p>`, 404);
    if (request.method === 'GET') return tokenPage(sub, kind, kind === 'confirm' ? sub.status === 'active' : sub.status === 'unsubscribed');
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (kind === 'confirm' && sub.status === 'pending') {
      await db.prepare("UPDATE waitlist_subscribers SET status = 'active', confirmed_at = ? WHERE id = ?").bind(now, sub.id).run();
    } else if (kind === 'unsubscribe' && sub.status !== 'unsubscribed') {
      await db.prepare("UPDATE waitlist_subscribers SET status = 'unsubscribed', unsubscribed_at = ? WHERE id = ?").bind(now, sub.id).run();
    }
    // Confirming an unsubscribed address does nothing; the page still reads as done.
    return tokenPage(sub, kind, true);
  }

  // ----- admin -----
  if (path === '/waitlist/admin') {
    return new Response(ADMIN_HTML, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src https: data:; frame-src 'self' about:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      },
    });
  }
  if (path.startsWith('/waitlist/admin/')) {
    if (!isAdmin()) return json({ error: 'unauthorized' }, 401);

    if (path === '/waitlist/admin/stats') {
      const counts = await db
        .prepare('SELECT book, lang, status, COUNT(*) AS n FROM waitlist_subscribers GROUP BY book, lang, status ORDER BY book, lang, status')
        .all();
      const campaigns = await db
        .prepare(
          `SELECT c.*, SUM(d.status = 'sent') AS sent, SUM(d.status = 'failed') AS failed
           FROM waitlist_campaigns c LEFT JOIN waitlist_deliveries d ON d.campaign_id = c.id GROUP BY c.id ORDER BY c.id`,
        )
        .all();
      // Signups per day for the last 30 days (UTC), for the chart.
      const since = now - 30 * 86400000;
      const daily = await db
        .prepare(
          `SELECT book, date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM waitlist_subscribers
           WHERE created_at >= ? GROUP BY book, day ORDER BY day`,
        )
        .bind(since)
        .all();
      return json({
        counts: counts.results,
        daily: daily.results,
        campaigns: campaigns.results.map((c) => ({ ...c, sent: c.sent || 0, failed: c.failed || 0 })),
        books: BOOKS,
        mail: { live: mailer.live, configError: mailer.configError || null },
      });
    }

    if (path === '/waitlist/admin/export.csv') {
      const book = url.searchParams.get('book') || '';
      if (!BOOKS[book]) return json({ error: 'unknown book' }, 400);
      const { results } = await db
        .prepare(
          `SELECT email, book, lang, status, consent, consent_at, created_at, confirmed_at, unsubscribed_at, source_url
           FROM waitlist_subscribers WHERE book = ? ORDER BY created_at`,
        )
        .bind(book)
        .all();
      const rows = results.map((r) => ({
        ...r,
        consent: r.consent ? 'yes' : 'no',
        consent_at: iso(r.consent_at),
        created_at: iso(r.created_at),
        confirmed_at: iso(r.confirmed_at),
        unsubscribed_at: iso(r.unsubscribed_at),
      }));
      const cols = ['email', 'book', 'lang', 'status', 'consent', 'consent_at', 'created_at', 'confirmed_at', 'unsubscribed_at', 'source_url'];
      return new Response('\uFEFF' + toCsv(rows, cols), {
        headers: {
          ...cors,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${book}-subscribers.csv"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    if (path === '/waitlist/admin/subscribers') {
      const book = url.searchParams.get('book') || '';
      if (!BOOKS[book]) return json({ error: 'unknown book' }, 400);
      const where = ['book = ?'];
      const args = [book];
      const lang = url.searchParams.get('lang');
      if (lang) { where.push('lang = ?'); args.push(lang); }
      const status = url.searchParams.get('status');
      if (status) { where.push('status = ?'); args.push(status); }
      const q = normalizeEmail(url.searchParams.get('q') || '').slice(0, 100);
      if (q) { where.push("email LIKE ? ESCAPE '\\'"); args.push('%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'); }
      const per = Math.min(100, Math.max(1, parseInt(url.searchParams.get('per'), 10) || 25));
      const pageNo = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
      const order = { newest: 'created_at DESC', oldest: 'created_at ASC', email: 'email ASC' }[url.searchParams.get('sort')] || 'created_at DESC';
      const w = where.join(' AND ');
      const total = await db.prepare(`SELECT COUNT(*) AS n FROM waitlist_subscribers WHERE ${w}`).bind(...args).first();
      const { results } = await db
        .prepare(
          `SELECT id, email, lang, status, source_url, created_at, confirmed_at, confirm_sent_at, unsubscribed_at
           FROM waitlist_subscribers WHERE ${w} ORDER BY ${order}, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...args, per, (pageNo - 1) * per)
        .all();
      return json({ rows: results, total: total?.n ?? 0, page: pageNo, per });
    }

    if (path === '/waitlist/admin/subscriber') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      let p;
      try { p = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
      const sub = await db.prepare('SELECT * FROM waitlist_subscribers WHERE id = ?').bind(Number(p.id) || 0).first();
      if (!sub) return json({ error: 'not_found' }, 404);
      if (p.action === 'unsubscribe') {
        await db.prepare("UPDATE waitlist_subscribers SET status = 'unsubscribed', unsubscribed_at = ? WHERE id = ?").bind(now, sub.id).run();
        return json({ ok: true });
      }
      if (p.action === 'delete') {
        // Erases the person completely (e.g. a data-deletion request), delivery log included.
        await db.batch([
          db.prepare('DELETE FROM waitlist_deliveries WHERE subscriber_id = ?').bind(sub.id),
          db.prepare('DELETE FROM newsletter_deliveries WHERE subscriber_id = ?').bind(sub.id),
          db.prepare('DELETE FROM waitlist_subscribers WHERE id = ?').bind(sub.id),
        ]);
        return json({ ok: true });
      }
      if (p.action === 'resend') {
        if (sub.status !== 'pending') return json({ error: 'only pending subscribers get a confirmation email' }, 400);
        if (!mailer.live) return json({ error: 'mail is not live' }, 400);
        const link = `${url.origin}/waitlist/confirm?t=${sub.token}`;
        const res = await mailer.send({ to: sub.email, ...confirmEmail({ lang: sub.lang, book: sub.book, link }) });
        if (!res.ok) return json({ error: 'send failed: ' + String(res.error).slice(0, 200) }, 502);
        await db.prepare('UPDATE waitlist_subscribers SET confirm_sent_at = ? WHERE id = ?').bind(now, sub.id).run();
        return json({ ok: true });
      }
      return json({ error: 'unknown action' }, 400);
    }

    if (path === '/waitlist/admin/launch') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      let p;
      try { p = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
      const book = String(p.book ?? '');
      const lang = String(p.lang ?? '');
      if (!BOOKS[book] || BOOKS[book].newsletter || !COPY[lang] || !BOOKS[book].url[lang]) return json({ error: 'unknown book or language' }, 400);

      const pendingSql = `FROM waitlist_subscribers s
        LEFT JOIN waitlist_deliveries d ON d.subscriber_id = s.id AND d.campaign_id = ?
        WHERE s.book = ? AND s.lang = ? AND s.status = 'active' AND (d.status IS NULL OR d.status = 'failed')`;
      const campaign = await db
        .prepare("SELECT * FROM waitlist_campaigns WHERE book = ? AND lang = ? AND kind = 'launch'")
        .bind(book, lang)
        .first();
      const remaining = await db.prepare(`SELECT COUNT(*) AS n ${pendingSql}`).bind(campaign?.id ?? -1, book, lang).first();
      const sample = launchEmail({ lang, book, unsubscribeUrl: `${url.origin}/waitlist/unsubscribe?t=…` });

      if (campaign?.completed_at) return json({ done: true, alreadySent: true, completedAt: iso(campaign.completed_at) });
      if (p.preview || !mailer.live) {
        return json({
          preview: true,
          wouldSendTo: remaining?.n ?? 0,
          mail: mailer.live ? 'live' : `dry-run — nothing will be sent${mailer.configError ? ' (' + mailer.configError + ')' : ''}`,
          sample,
        });
      }
      if (p.confirm !== `${book}:${lang}`) return json({ error: `confirm must be "${book}:${lang}"` }, 400);

      await db
        .prepare("INSERT INTO waitlist_campaigns (book, lang, kind, created_at) VALUES (?, ?, 'launch', ?) ON CONFLICT DO NOTHING")
        .bind(book, lang, now)
        .run();
      const camp = await db
        .prepare("SELECT id FROM waitlist_campaigns WHERE book = ? AND lang = ? AND kind = 'launch'")
        .bind(book, lang)
        .first();

      const { results: batch } = await db
        .prepare(`SELECT s.id, s.email, s.token ${pendingSql} ORDER BY s.id LIMIT ?`)
        .bind(camp.id, book, lang, LAUNCH_BATCH)
        .all();

      let sent = 0;
      let failed = 0;
      for (const s of batch) {
        // Claim the row first, so two admin tabs running at once cannot both send it.
        const claim = await db
          .prepare(
            `INSERT INTO waitlist_deliveries (campaign_id, subscriber_id, status, sent_at) VALUES (?, ?, 'sending', ?)
             ON CONFLICT (campaign_id, subscriber_id) DO UPDATE SET status = 'sending', error = NULL, sent_at = excluded.sent_at
             WHERE waitlist_deliveries.status = 'failed'`,
          )
          .bind(camp.id, s.id, now)
          .run();
        if (!claim.meta?.changes) continue;
        const msg = launchEmail({ lang, book, unsubscribeUrl: `${url.origin}/waitlist/unsubscribe?t=${s.token}` });
        const res = await mailer.send({ to: s.email, ...msg });
        await db
          .prepare('UPDATE waitlist_deliveries SET status = ?, provider_id = ?, error = ? WHERE campaign_id = ? AND subscriber_id = ?')
          .bind(res.ok ? 'sent' : 'failed', res.id || null, res.ok ? null : String(res.error).slice(0, 300), camp.id, s.id)
          .run();
        res.ok ? sent++ : failed++;
      }

      const left = await db.prepare(`SELECT COUNT(*) AS n ${pendingSql}`).bind(camp.id, book, lang).first();
      // Failed rows count as left; the campaign only completes once nobody is waiting.
      const done = (left?.n ?? 0) === 0;
      if (done) await db.prepare('UPDATE waitlist_campaigns SET completed_at = ? WHERE id = ?').bind(now, camp.id).run();
      return json({ sentThisBatch: sent, failedThisBatch: failed, remaining: left?.n ?? 0, done });
    }

    return json({ error: 'not found' }, 404);
  }

  return json({ error: 'not found' }, 404);
}
