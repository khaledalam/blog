// Selling the books' ebooks through Stripe Checkout, and delivering them.
//
//   POST /store/checkout          { book, lang } (form or JSON) -> 303 to Stripe Checkout
//   GET  /store/thanks?session_id Stripe sends the buyer here after paying; shows the download button
//   POST /store/webhook           Stripe events: payment done -> order + download email; refund -> link off
//   GET  /store/download?t=       download page (a button, since mail scanners prefetch links)
//   POST /store/download          the file itself, from the private BOOK_FILES KV namespace
//   GET  /store/admin/orders      orders for the admin page            (X-Admin-Token)
//   POST /store/admin/order       { id, action: 'resend' | 'reset' }   (X-Admin-Token)
//
// Nothing here knows a price: the price is a Stripe Price, named by the secret
// STRIPE_PRICE_<BOOK>_<LANG> (e.g. STRIPE_PRICE_FREEDOM_AR). An edition without
// one is not on sale. Card data never touches this Worker; Stripe hosts the payment page.
//
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_<BOOK>_<LANG>,
// optional STRIPE_TAX=on (Stripe Tax). Emails use the waitlist mailer (MAIL_*).

import { BOOKS, esc, randomToken, safeEqual, page, emailHtml, makeMailer, normalizeEmail } from './waitlist.js';

// The file sold for each edition, stored in KV under `${book}/${lang}`.
export const FILES = {
  freedom: {
    ar: { name: 'la-takun-abdan-lishay.pdf', type: 'application/pdf' },
    en: { name: 'do-not-be-a-slave-to-anything.pdf', type: 'application/pdf' },
  },
};

const MAX_DOWNLOADS = 10;
const SIGNATURE_TOLERANCE = 5 * 60; // seconds

const COPY = {
  ar: {
    dir: 'rtl',
    thanksTitle: 'شكراً لشرائك',
    thanksBody: (t) => `اكتملت عملية الدفع. كتاب «${t}» جاهز للتنزيل، وأرسلنا رابط التنزيل إلى بريدك أيضاً.`,
    pendingTitle: 'جارٍ تأكيد الدفع',
    pendingBody: 'نتحقق من عملية الدفع. ستُحدَّث هذه الصفحة تلقائياً، وسيصلك رابط التنزيل على بريدك.',
    download: 'تنزيل الكتاب',
    downloadTitle: 'تنزيل الكتاب',
    downloadBody: (t) => `اضغط الزر لتنزيل نسختك من كتاب «${t}».`,
    left: (n) => `يمكنك تنزيل الملف ${n} مرات أخرى بهذا الرابط.`,
    limit: 'وصل هذا الرابط إلى الحد الأقصى لمرات التنزيل. راسلنا وسنرسل لك رابطاً جديداً.',
    refunded: 'تم استرداد قيمة هذا الطلب، لذلك لم يعد رابط التنزيل يعمل.',
    notReady: 'الملف غير متاح الآن. راسلنا وسنرسله إليك.',
    invalid: 'هذا الرابط غير صالح.',
    notOnSale: 'هذا الكتاب غير متاح للشراء بعد.',
    error: 'تعذّر بدء عملية الدفع الآن. يرجى المحاولة بعد قليل.',
    emailSubject: (t) => `نسختك من «${t}»`,
    emailBody: (t) => `شكراً لشرائك كتاب «${t}». اضغط الزر لتنزيل الكتاب.`,
    emailNote: `يعمل الرابط ${MAX_DOWNLOADS} مرات. احتفظ بهذه الرسالة، ولا تشارك الرابط مع أحد.`,
    contact: 'للمساعدة راسلنا على',
    back: 'العودة إلى صفحة الكتاب',
  },
  en: {
    dir: 'ltr',
    thanksTitle: 'Thank you for your purchase',
    thanksBody: (t) => `Your payment is complete. “${t}” is ready to download, and we have emailed you the download link too.`,
    pendingTitle: 'Confirming your payment',
    pendingBody: 'We are confirming your payment. This page refreshes by itself, and the download link is on its way to your email.',
    download: 'Download the book',
    downloadTitle: 'Download the book',
    downloadBody: (t) => `Press the button to download your copy of “${t}”.`,
    left: (n) => `This link works ${n} more time${n === 1 ? '' : 's'}.`,
    limit: 'This link has reached its download limit. Email us and we will send you a new one.',
    refunded: 'This order was refunded, so the download link no longer works.',
    notReady: 'The file is not available right now. Email us and we will send it to you.',
    invalid: 'This link is not valid.',
    notOnSale: 'This book is not on sale yet.',
    error: 'We could not start the checkout right now. Please try again in a moment.',
    emailSubject: (t) => `Your copy of “${t}”`,
    emailBody: (t) => `Thank you for buying “${t}”. Press the button to download the book.`,
    emailNote: `The link works ${MAX_DOWNLOADS} times. Keep this email, and please don’t share the link.`,
    contact: 'Need help? Email',
    back: 'Back to the book',
  },
};

const SUPPORT = 'khaledalam.net@gmail.com';

const priceEnv = (book, lang) => `STRIPE_PRICE_${book.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${lang.toUpperCase()}`;

// What is on sale right now, for the admin page and the checkout route.
export function saleStatus(env) {
  const editions = [];
  for (const [book, b] of Object.entries(BOOKS)) {
    for (const lang of b.langs) {
      if (!FILES[book]?.[lang]) continue;
      editions.push({ book, lang, priceEnv: priceEnv(book, lang), price: env[priceEnv(book, lang)] || null });
    }
  }
  const missing = [];
  if (!env.STRIPE_SECRET_KEY) missing.push('STRIPE_SECRET_KEY');
  if (!env.STRIPE_WEBHOOK_SECRET) missing.push('STRIPE_WEBHOOK_SECRET');
  return { ready: missing.length === 0, missing, testMode: /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || ''), editions };
}

// ---------- Stripe ----------

// Stripe's form encoding: nested keys as a[b][0][c]=v.
export function formEncode(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function stripe(env, fetcher, method, path, body) {
  const r = await fetcher('https://api.stripe.com/v1' + path, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': '2024-06-20',
    },
    body: body ? formEncode(body).toString() : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error?.message || `Stripe HTTP ${r.status}`);
  return d;
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
}

// Stripe-Signature: t=<unix seconds>,v1=<hex hmac of "t.body">[,v1=...]
export async function verifyStripeSignature(header, body, secret, nowSeconds) {
  if (!header || !secret) return false;
  let t = null;
  const sigs = [];
  for (const piece of header.split(',')) {
    const [k, v] = piece.split('=');
    if (k === 't') t = Number(v);
    if (k === 'v1' && v) sigs.push(v);
  }
  if (!t || !sigs.length || Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE) return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  return sigs.some((s) => safeEqual(s, expected));
}

// ---------- emails ----------

export function downloadEmail({ lang, book, link }) {
  const c = COPY[lang];
  const t = BOOKS[book].title[lang];
  return {
    subject: c.emailSubject(t),
    html: emailHtml(lang, [c.emailBody(t), c.emailNote], { href: link, label: c.download }, `${esc(c.contact)} <a href="mailto:${SUPPORT}" style="color:#6b6b63">${SUPPORT}</a>`),
    text: `${c.emailBody(t)}\n\n${c.download}: ${link}\n\n${c.emailNote}\n\n${c.contact} ${SUPPORT}\n`,
  };
}

// ---------- handler ----------

export async function handleStore(request, env, url, cors, opts = {}) {
  if (!url.pathname.startsWith('/store/')) return null;
  const db = env.blog_views;
  const now = opts.now ? opts.now() : Date.now();
  const fetcher = opts.fetch || fetch;
  const mailer = opts.mailer || makeMailer(env);
  const notify = opts.notify || (() => {});
  const path = url.pathname;
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const isAdmin = () => env.ADMIN_TOKEN && safeEqual(request.headers.get('X-Admin-Token') || '', env.ADMIN_TOKEN);
  const langOf = (l) => (COPY[l] ? l : 'ar');
  const msgPage = (lang, title, body, status = 200, extraHead = '') => {
    return page(langOf(lang), title, `${extraHead}<h1>${esc(title)}</h1>${body}`, status);
  };
  const backLink = (order) => {
    const href = BOOKS[order.book]?.url[order.lang];
    return href ? `<p><a href="${esc(href)}">${esc(COPY[langOf(order.lang)].back)}</a></p>` : '';
  };
  const downloadForm = (order) => {
    const c = COPY[langOf(order.lang)];
    return `<form method="post" action="/store/download"><input type="hidden" name="t" value="${esc(order.token)}"><button type="submit">${esc(c.download)}</button></form>
<p style="font-size:14px;color:#6b6b63">${esc(c.left(Math.max(0, MAX_DOWNLOADS - order.downloads)))}</p>`;
  };

  // Records a paid session and emails the link. Safe to call any number of times for one session.
  async function fulfil(session) {
    if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return null;
    const book = session.metadata?.book;
    const lang = session.metadata?.lang;
    const email = normalizeEmail(session.customer_details?.email || session.customer_email || '');
    if (!BOOKS[book] || !FILES[book]?.[lang] || !email) throw new Error('session is missing book, lang or email');
    const pi = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id || null;
    const ins = await db
      .prepare(
        `INSERT INTO store_orders (session_id, payment_intent, book, lang, email, amount, currency, status, created_at, token)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?) ON CONFLICT (session_id) DO NOTHING`,
      )
      .bind(session.id, pi, book, lang, email, session.amount_total ?? null, session.currency || null, now, randomToken())
      .run();
    const order = await db.prepare('SELECT * FROM store_orders WHERE session_id = ?').bind(session.id).first();
    if (ins.meta?.changes) {
      const sent = await sendDownloadEmail(order);
      if (!sent.ok) {
        notify({ kind: 'problem', what: 'Download email not sent', book, lang, email, sessionId: session.id, error: sent.error,
          action: 'The buyer paid but has no link. Resend it from the admin page (views.khaledalam.net/admin).' });
      }
      notify({ kind: 'purchase', book, lang, email, amount: order.amount, currency: order.currency, sessionId: session.id });
    }
    return order;
  }

  async function sendDownloadEmail(order) {
    const link = `${url.origin}/store/download?t=${order.token}`;
    const res = await mailer.send({ to: order.email, ...downloadEmail({ lang: order.lang, book: order.book, link }) });
    await db
      .prepare('UPDATE store_orders SET email_sent_at = ?, email_error = ? WHERE id = ?')
      .bind(res.ok ? now : order.email_sent_at ?? null, res.ok ? null : String(res.error || 'failed').slice(0, 300), order.id)
      .run();
    return res;
  }

  // ----- checkout -----
  if (path === '/store/checkout') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const isForm = !(request.headers.get('Content-Type') || '').includes('application/json');
    let p;
    try { p = isForm ? Object.fromEntries(await request.formData()) : await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
    const book = String(p.book || '');
    const lang = String(p.lang || '');
    const price = BOOKS[book] && FILES[book]?.[lang] ? env[priceEnv(book, lang)] : null;
    if (!price || !env.STRIPE_SECRET_KEY) {
      return isForm ? msgPage(lang, COPY[langOf(lang)].notOnSale, '', 404) : json({ error: 'not_on_sale' }, 404);
    }
    try {
      const session = await stripe(env, fetcher, 'POST', '/checkout/sessions', {
        mode: 'payment',
        line_items: [{ price, quantity: 1 }],
        success_url: `${url.origin}/store/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: BOOKS[book].url[lang],
        metadata: { book, lang },
        payment_intent_data: { metadata: { book, lang } },
        allow_promotion_codes: 'true',
        locale: 'auto',
        ...(env.STRIPE_TAX === 'on' ? { automatic_tax: { enabled: 'true' }, billing_address_collection: 'required' } : {}),
      });
      return isForm ? Response.redirect(session.url, 303) : json({ url: session.url });
    } catch (e) {
      console.log('[store] checkout failed', e.message);
      notify({ kind: 'problem', what: 'Checkout failed', book, lang, error: e.message,
        action: 'A visitor could not reach the payment page. Check the Stripe key and price.' });
      return isForm ? msgPage(lang, COPY[langOf(lang)].error, '', 502) : json({ error: 'checkout_failed' }, 502);
    }
  }

  // ----- after payment -----
  if (path === '/store/thanks') {
    const id = url.searchParams.get('session_id') || '';
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return msgPage('ar', COPY.ar.invalid, '', 404);
    let order = await db.prepare('SELECT * FROM store_orders WHERE session_id = ?').bind(id).first();
    if (!order && env.STRIPE_SECRET_KEY) {
      // The webhook may not have arrived yet: ask Stripe directly. fulfil() is idempotent.
      try {
        order = await fulfil(await stripe(env, fetcher, 'GET', '/checkout/sessions/' + encodeURIComponent(id)));
      } catch (e) {
        console.log('[store] thanks lookup failed', e.message);
      }
    }
    if (!order) {
      const lang = 'ar';
      return msgPage(lang, COPY[lang].pendingTitle, `<p>${esc(COPY[lang].pendingBody)}</p><p dir="ltr" lang="en" style="font-size:15px">${esc(COPY.en.pendingBody)}</p>`, 200,
        '<meta http-equiv="refresh" content="4">');
    }
    const c = COPY[langOf(order.lang)];
    if (order.status !== 'paid') return msgPage(order.lang, c.refunded, backLink(order));
    return msgPage(order.lang, c.thanksTitle, `<p>${esc(c.thanksBody(BOOKS[order.book].title[order.lang]))}</p>${downloadForm(order)}${backLink(order)}`);
  }

  // ----- Stripe webhook -----
  if (path === '/store/webhook') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const body = await request.text();
    const ok = await verifyStripeSignature(request.headers.get('Stripe-Signature'), body, env.STRIPE_WEBHOOK_SECRET, Math.floor(now / 1000));
    if (!ok) return json({ error: 'bad_signature' }, 400);
    let event;
    try { event = JSON.parse(body); } catch { return json({ error: 'bad_request' }, 400); }
    try {
      const obj = event.data?.object || {};
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
        if (obj.metadata?.book) await fulfil(obj); // sessions without our metadata belong to something else
      } else if (event.type === 'charge.refunded' && obj.refunded && obj.payment_intent) {
        await db
          .prepare("UPDATE store_orders SET status = 'refunded', refunded_at = ? WHERE payment_intent = ? AND status = 'paid'")
          .bind(now, obj.payment_intent)
          .run();
      }
    } catch (e) {
      console.log('[store] webhook failed', event.type, e.message);
      const o = event.data?.object || {};
      notify({ kind: 'problem', what: `Stripe webhook failed (${event.type})`, book: o.metadata?.book, lang: o.metadata?.lang,
        email: o.customer_details?.email, sessionId: o.object === 'checkout.session' ? o.id : undefined, error: e.message,
        action: 'Stripe will retry. If this repeats, the order may not be recorded.' });
      return json({ error: 'failed' }, 500); // Stripe retries
    }
    return json({ received: true });
  }

  // ----- download -----
  if (path === '/store/download') {
    let token = url.searchParams.get('t') || '';
    if (request.method === 'POST') {
      try { token = String((await request.formData()).get('t') || ''); } catch { token = ''; }
    }
    const order = /^[0-9a-f]{48}$/.test(token) ? await db.prepare('SELECT * FROM store_orders WHERE token = ?').bind(token).first() : null;
    if (!order) return msgPage('ar', COPY.ar.invalid, `<p dir="ltr" lang="en">${esc(COPY.en.invalid)}</p>`, 404);
    const c = COPY[langOf(order.lang)];
    if (order.status !== 'paid') return msgPage(order.lang, c.refunded, backLink(order), 410);
    if (order.downloads >= MAX_DOWNLOADS) {
      return msgPage(order.lang, c.downloadTitle, `<p>${esc(c.limit)}</p><p><a href="mailto:${SUPPORT}">${SUPPORT}</a></p>`, 429);
    }
    if (request.method !== 'POST') {
      return msgPage(order.lang, c.downloadTitle, `<p>${esc(c.downloadBody(BOOKS[order.book].title[order.lang]))}</p>${downloadForm(order)}`);
    }
    const file = FILES[order.book]?.[order.lang];
    const obj = file && env.BOOK_FILES ? await env.BOOK_FILES.get(`${order.book}/${order.lang}`, { type: 'arrayBuffer' }) : null;
    if (!obj) {
      notify({ kind: 'problem', what: 'Book file missing', book: order.book, lang: order.lang, email: order.email, sessionId: order.session_id,
        error: `no ${order.book}/${order.lang} in BOOK_FILES`, action: 'A buyer tried to download. Upload the file: npm run upload-book.' });
    }
    if (!obj) return msgPage(order.lang, c.downloadTitle, `<p>${esc(c.notReady)}</p><p><a href="mailto:${SUPPORT}">${SUPPORT}</a></p>`, 503);
    const counted = await db
      .prepare('UPDATE store_orders SET downloads = downloads + 1, last_download_at = ? WHERE id = ? AND downloads < ?')
      .bind(now, order.id, MAX_DOWNLOADS)
      .run();
    if (!counted.meta?.changes) return msgPage(order.lang, c.downloadTitle, `<p>${esc(c.limit)}</p>`, 429);
    return new Response(obj, {
      headers: {
        'Content-Type': file.type,
        'Content-Disposition': `attachment; filename="${file.name}"`,
        'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // ----- admin -----
  if (path.startsWith('/store/admin/')) {
    if (!isAdmin()) return json({ error: 'unauthorized' }, 401);
    if (path === '/store/admin/orders') {
      const { results } = await db
        .prepare(
          `SELECT id, session_id, payment_intent, book, lang, email, amount, currency, status, created_at, refunded_at,
                  downloads, last_download_at, email_sent_at, email_error FROM store_orders ORDER BY created_at DESC LIMIT 500`,
        )
        .all();
      return json({ orders: results, sale: saleStatus(env), maxDownloads: MAX_DOWNLOADS, mail: { live: mailer.live } });
    }
    if (path === '/store/admin/order') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      let p;
      try { p = await request.json(); } catch { return json({ error: 'bad_request' }, 400); }
      const order = await db.prepare('SELECT * FROM store_orders WHERE id = ?').bind(Number(p.id) || 0).first();
      if (!order) return json({ error: 'not_found' }, 404);
      if (order.status !== 'paid') return json({ error: 'order is refunded' }, 400);
      if (p.action === 'reset') {
        await db.prepare('UPDATE store_orders SET downloads = 0 WHERE id = ?').bind(order.id).run();
        return json({ ok: true });
      }
      if (p.action === 'resend') {
        const res = await sendDownloadEmail(order);
        return res.ok ? json({ ok: true, live: mailer.live }) : json({ error: 'send failed: ' + String(res.error).slice(0, 200) }, 502);
      }
      return json({ error: 'unknown action' }, 400);
    }
    return json({ error: 'not found' }, 404);
  }

  return json({ error: 'not found' }, 404);
}
