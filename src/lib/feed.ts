import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { SITE } from '../config';
import { allPosts } from './posts.mjs';
import { ui } from './ui.mjs';

// RSS for one language: /feed.xml (English originals, as before) and /ar/feed.xml (Arabic).
// Description-only on purpose: full-text items get scraped and republished,
// which competes with the canonical post in search results.
export function feed(context: APIContext, lang: 'en' | 'ar') {
  const site = context.site?.href ?? `${SITE.url}/`;
  const t = ui(lang);
  const posts = (lang === 'ar' ? allPosts.filter((p) => p.lang === 'ar') : allPosts.filter((p) => !p.translationOf))
    .slice()
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const newest = posts.map((p) => new Date(p.modified || p.date).getTime()).sort((a, b) => b - a)[0];
  return rss({
    title: t.siteTitle,
    description: t.description,
    site: new URL(t.home, site).href,
    xmlns: { atom: 'http://www.w3.org/2005/Atom' },
    items: posts.slice(0, 30).map((p) => ({
      title: p.title,
      link: p.path,
      pubDate: new Date(p.date),
      description: p.description,
      categories: [...p.categories, ...p.tags],
      author: t.author,
    })),
    customData: [
      `<language>${lang}</language>`,
      `<lastBuildDate>${new Date(newest).toUTCString()}</lastBuildDate>`,
      `<atom:link href="${new URL(t.feed.slice(1), site).href}" rel="self" type="application/rss+xml" />`,
    ].join(''),
  });
}
