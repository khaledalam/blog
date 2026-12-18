// Every page of the blog, originals and translations, in one list.
//
// Originals come from src/data/posts.json and keep their URLs (/<slug>/).
// Translations live in src/data/i18n/<lang>/<post id>.json and are served at
//   /ar/<original slug>/   Arabic versions of English posts
//   /en/<own slug>/        English versions of Arabic posts (an English slug reads better)
// A translation holds the translated title, description, alt text and the text segments of
// the body (see segments.mjs); code blocks and images always come from the original.
//
// Read with fs (not a bundler import) so astro.config.mjs can use the same list for the sitemap.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { extract, apply, hashOf } from './segments.mjs';

const ROOT = process.cwd();
const originals = JSON.parse(readFileSync(join(ROOT, 'src/data/posts.json'), 'utf8'));

// Upper-case %XX so URLs match the sitemap byte for byte (Arabic slugs).
const enc = (s) => s.replace(/%[0-9a-f]{2}/g, (x) => x.toUpperCase());

function readTranslations() {
  const dir = join(ROOT, 'src/data/i18n');
  const out = [];
  if (!existsSync(dir)) return out;
  for (const lang of readdirSync(dir)) {
    for (const f of readdirSync(join(dir, lang)).filter((n) => n.endsWith('.json'))) {
      out.push({ lang, file: `src/data/i18n/${lang}/${f}`, ...JSON.parse(readFileSync(join(dir, lang, f), 'utf8')) });
    }
  }
  return out;
}

export const stale = [];

// In right-to-left text a Latin name ending in brackets, like inNamespace(), shows its brackets
// on the wrong side. A left-to-right mark after the closing bracket keeps them in place.
// Applied to text only: never inside tags or <code> spans (copied code must stay byte-exact).
const LRM = '\u200E';
const fixLatinBrackets = (text) => text.replace(/([A-Za-z_][\w:$\\>-]*\([^()\u0600-\u06FF]*\))(?!\u200E)/g, `$1${LRM}`);
export function bidi(html) {
  return html.replace(/(<code\b[\s\S]*?<\/code>|<[^>]+>)|([^<]+)/g, (m, keep, text) => (keep ? keep : fixLatinBrackets(text)));
}

// A segment translated as "" removes that paragraph (e.g. a stray note left in the original).
const dropEmpty = (html) => html.replace(/<p>\s*<\/p>\n?/g, '');
const rtl = (lang, text) => (lang === 'ar' && text ? fixLatinBrackets(text) : text);

function build() {
  const list = originals.map((p) => ({ ...p, path: `/${p.slug}/`, key: p.slug, translationOf: null }));
  const byId = new Map(list.map((p) => [p.id, p]));
  for (const t of readTranslations()) {
    const src = byId.get(t.of);
    if (!src) { stale.push(`${t.file}: no post with id ${t.of}`); continue; }
    const { segs } = extract(src.html);
    if (segs.length !== t.segments.length || hashOf(segs) !== t.source) {
      // The original changed after it was translated: leave the translation out rather
      // than publish a page that no longer matches its source.
      stale.push(`${t.file}: "${src.title}" changed since it was translated (${segs.length} segments now, ${t.segments.length} translated)`);
      continue;
    }
    const slug = t.slug || src.slug;
    const path = `/${t.lang}/${slug}/`;
    list.push({
      ...src,
      id: `${src.id}-${t.lang}`,
      slug,
      path,
      key: `${t.lang}/${slug}`,
      lang: t.lang,
      dir: t.lang === 'ar' ? 'rtl' : 'ltr',
      title: rtl(t.lang, t.title),
      seoTitle: rtl(t.lang, t.seoTitle || t.title),
      description: rtl(t.lang, t.description),
      keyphrase: t.keyphrase || '',
      heroAlt: rtl(t.lang, t.heroAlt ?? src.heroAlt),
      html: dropEmpty(t.lang === 'ar' ? bidi(apply(src.html, t.segments)) : apply(src.html, t.segments)),
      tags: t.tags || src.tags,
      readingMinutes: t.readingMinutes || src.readingMinutes,
      modified: t.modified || src.modified,
      views: 0,
      translationOf: src.id,
    });
  }
  // Each page knows its other-language twin, for hreflang and the language switch.
  for (const p of list) {
    const rootId = p.translationOf ?? p.id;
    p.alternates = list
      .filter((q) => (q.translationOf ?? q.id) === rootId)
      .map((q) => ({ lang: q.lang, path: q.path }));
  }
  // Links between posts inside a translation go to the same-language version when there is one.
  const twinOf = new Map();
  for (const p of list) if (p.translationOf) twinOf.set(`${p.lang} ${byId.get(p.translationOf).path}`, p.path);
  for (const p of list) {
    if (!p.translationOf) continue;
    p.html = p.html.replace(/href="(?:https:\/\/blog\.khaledalam\.net)?(\/[^"#?]*\/)(#[^"]*)?"/g, (m, path, hash = '') => {
      const to = twinOf.get(`${p.lang} ${path}`);
      return to ? `href="${to}${hash}"` : m;
    });
  }
  // And links to khaledalam.net pages that have an Arabic version go to that version.
  const SITE_AR = { '/': '/ar/', '/cv/': '/ar/cv/', '/books/': '/ar/books/', '/inflation-rate/': '/ar/inflation-rate/', '/mini-command/': '/mini-command/ar/' };
  for (const p of list) {
    if (p.lang !== 'ar' || !p.translationOf) continue;
    p.html = p.html.replace(/href="https:\/\/khaledalam\.net(\/[^"#?]*)(#[^"]*)?"/g, (m, path, hash = '') =>
      SITE_AR[path] ? `href="https://khaledalam.net${SITE_AR[path]}${hash}"` : m,
    );
  }
  if (stale.length) console.warn('[i18n] translations left out:\n  ' + stale.join('\n  '));
  return list;
}

export const allPosts = build();
export const url = (site, path) => enc(new URL(path, site).href);
