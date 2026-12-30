import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { allPosts as posts, postLangs } from './src/lib/posts.mjs';
import { LANGS, TOPICS, topicsOf, topicPath } from './src/lib/ui.mjs';

const indexes = postLangs.map(l => LANGS[l].path);

// Per-URL lastmod so crawlers re-fetch changed posts instead of guessing.
// Keys are the decoded pathnames the build emits (Arabic slugs included).
const lastmod = new Map(
  posts.map(p => [decodeURIComponent(p.path), new Date(p.modified || p.date).toISOString()]),
);
const newest = posts
  .map(p => new Date(p.modified || p.date).getTime())
  .sort((a, b) => b - a)[0];

// Topic pages change when one of their posts does.
const topicmod = new Map(
  postLangs.flatMap(l => Object.keys(TOPICS).map(k => [
    topicPath(k, l),
    new Date(Math.max(...posts.filter(p => p.lang === l && topicsOf(p.categories).includes(k)).map(p => new Date(p.modified || p.date).getTime()))).toISOString(),
  ])),
);

// Old WordPress categories, tags and archives that Google still asks for: send each to the closest page.
const OLD = {
  '/category/ai/': ['category/openai', 'category/llm', 'category/rag', 'category/microsoft', 'category/searching', 'tag/ai'],
  '/category/php/': ['category/open-source', 'category/recursion'],
  '/category/projects/': ['category/saas'],
  '/category/howto/': ['category/howto/page/2', 'category/api', 'category/javascript', 'category/json', 'category/algorithm', 'category/python', 'category/google', 'category/sheet',
    'category/expo', 'category/ios', 'category/iphone', 'category/android', 'category/react-native', 'category/nextjs', 'category/vercel', 'category/optimization', 'category/security', 'category/netwroking', 'tag/apple'],
  '/category/leadership/': ['category/management', 'category/cto', 'category/dubai', 'category/uae', 'category/real-estate', 'category/interviews', 'category/hr'],
  '/ir-led-sensor/': ['category/sensor', 'tag/ir', 'tag/ic'],
  '/hardware-microcontroller-automation/': ['category/hardware', 'category/microcontroller', 'category/c-2', 'category/c'],
  '/': ['category/software', 'category/software/page/2', 'category/software/page/3', 'category/uncategorized', 'author/khaledalam', 'author/writer', 'page/2', 'page/3'],
};
const oldUrls = Object.fromEntries(Object.entries(OLD).flatMap(([to, from]) => from.map(f => [`/${f}`, to])));

// Static blog for blog.khaledalam.net — migrated off WordPress/DigitalOcean.
export default defineConfig({
  site: 'https://blog.khaledalam.net',
  trailingSlash: 'always',          // match WordPress permalinks: /<slug>/
  build: { format: 'directory' },   // emit /<slug>/index.html
  // Renamed posts: keep the old URLs working for backlinks.
  redirects: {
    ...oldUrls,
    '/from-prompt-engineers-to-brain-data-trainers-the-rise-of-eeg-fmri-slaves':
      '/from-prompt-engineers-to-brain-data-trainers-the-rise-of-neural-data-labor/',
  },
  integrations: [
    sitemap({
      filter: page => !page.includes('/404'),
      serialize(item) {
        const path = decodeURIComponent(new URL(item.url).pathname);
        if (indexes.includes(path)) {
          item.lastmod = new Date(newest).toISOString();
          item.changefreq = 'weekly';
          item.priority = 1.0;
        } else if (topicmod.has(path)) {
          item.lastmod = topicmod.get(path);
          item.changefreq = 'weekly';
          item.priority = 0.7;
        } else if (lastmod.has(path)) {
          item.lastmod = lastmod.get(path);
          item.changefreq = 'monthly';
          item.priority = 0.8;
        }
        return item;
      },
    }),
  ],
});
