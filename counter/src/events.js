// Counts interest in the books on khaledalam.net/books/*. Schema: ../events-schema.sql.
//
//   POST /events         { book, lang, event, target, source }   from the book page (books/interest.js)
//   GET  /events/stats   totals for the private dashboard   (X-Stats-Token = STATS_TOKEN, or X-Admin-Token)
//
// Only daily totals are stored: no IP address, no cookie, no visitor id.

import { BOOKS, safeEqual } from './waitlist.js';

const EVENTS = new Set(['view', 'details', 'shop']);
const SITES = new Set(['https://khaledalam.net', 'http://localhost:8099']);
export const SOURCES = new Set(['instagram', 'tiktok', 'facebook', 'youtube', 'linkedin', 'x', 'whatsapp', 'telegram', 'google', 'bing', 'chatgpt', 'blog', 'website', 'direct', 'other']);

export const cairoDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(ms));

/** Returns a Response for /events paths, or null for anything else. opts.now exists for tests. */
export async function handleEvents(request, env, url, cors, opts = {}) {
  if (url.pathname !== '/events' && url.pathname !== '/events/stats') return null;
  const db = env.blog_views;
  const now = opts.now ? opts.now() : Date.now();
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

  if (url.pathname === '/events') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (!SITES.has(request.headers.get('Origin') || '')) return json({ error: 'forbidden' }, 403);
    let p;
    try { p = JSON.parse(await request.text()); } catch { return json({ error: 'bad_request' }, 400); }
    const book = String(p?.book ?? '');
    const lang = String(p?.lang ?? '');
    const event = String(p?.event ?? '');
    const target = event === 'shop' ? String(p.target ?? '') : '';
    if (!Object.hasOwn(BOOKS, book) || BOOKS[book].newsletter || !BOOKS[book].langs.includes(lang) || !EVENTS.has(event)) return json({ error: 'bad_request' }, 400);
    if (event === 'shop' && !/^[a-z0-9-]{1,40}$/.test(target)) return json({ error: 'bad_request' }, 400);
    const source = SOURCES.has(p.source) ? p.source : 'other';
    const country = /^[A-Z]{2}$/.test(request.cf?.country || '') ? request.cf.country : 'XX';
    // One atomic statement, so simultaneous visitors are all counted.
    await db
      .prepare(
        `INSERT INTO book_events (day, book, event, target, lang, source, country, count) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (day, book, event, target, lang, source, country) DO UPDATE SET count = count + 1`,
      )
      .bind(cairoDay(now), book, event, target, lang, source, country)
      .run();
    return json({ ok: true });
  }

  const stats = env.STATS_TOKEN && safeEqual(request.headers.get('X-Stats-Token') || '', env.STATS_TOKEN);
  const admin = env.ADMIN_TOKEN && safeEqual(request.headers.get('X-Admin-Token') || '', env.ADMIN_TOKEN);
  if (!stats && !admin) return json({ error: 'unauthorized' }, 401);
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
  const since = cairoDay(now - 364 * 86400000);
  const [daily, by, first, people] = await db.batch([
    db.prepare('SELECT day, book, event, SUM(count) AS n FROM book_events WHERE day >= ? GROUP BY day, book, event ORDER BY day').bind(since),
    db.prepare(
      `SELECT book, event, target, lang, source, country, SUM(count) AS n,
              SUM(CASE WHEN day >= ? THEN count ELSE 0 END) AS recent
       FROM book_events WHERE day >= ? GROUP BY book, event, target, lang, source, country`,
    ).bind(cairoDay(now - 27 * 86400000), since),
    db.prepare('SELECT MIN(day) AS day FROM book_events'),
    // Totals only: addresses never leave the newsletter admin page.
    db.prepare('SELECT book AS list, status, COUNT(*) AS n FROM waitlist_subscribers GROUP BY book, status'),
  ]);
  return json({ today: cairoDay(now), since: first.results[0]?.day ?? null, daily: daily.results, by: by.results, subscribers: people.results });
}
