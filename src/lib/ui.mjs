// Interface text. English and Arabic are written out here; the other languages are plain
// strings in src/data/ui.json ({n} is a number). Post text itself comes from posts.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const json = (f) => JSON.parse(readFileSync(join(process.cwd(), 'src/data', f), 'utf8'));
// Every language of both sites, in menu order. Copied from khaledalam.net's _i18n/languages.json.
export const LANGS = json('languages.json');

const UI = {
  en: {
    home: '/',
    homeLink: 'Home',
    blog: 'Blog',
    about: 'About',
    aboutUrl: 'https://khaledalam.net',
    role: 'Software Specialist',
    place: 'Dubai, UAE',
    cv: 'CV',
    cvUrl: 'https://khaledalam.net/cv/',
    feed: '/feed.xml',
    siteTitle: 'Khaled Alam Blog',
    homeTitle: 'Khaled Alam Blog: PHP Internals, AI and Software Engineering',
    description:
      'Articles by Khaled Alam on PHP core and RFCs, Laravel and Symfony, React, AI and LLM tools, and the side projects he builds and ships.',
    bio: (n) => `Writing on PHP internals and RFCs, AI and LLM tools, and the things I build and ship. ${n} posts.`,
    topics: { '': 'All', PHP: 'PHP', AI: 'AI', Projects: 'Projects', 'How-to': 'How-to', Leadership: 'Leadership' },
    filter: 'Filter by topic',
    read: 'Read',
    minRead: (n) => `${n} min read`,
    views: (n) => `${n} views`,
    noViews: '— views',
    updated: 'Updated',
    onThisPage: 'On this page',
    related: 'Related posts',
    relatedLabel: 'Related posts',
    crumbs: 'Breadcrumb',
    author: 'Khaled Alam',
    authorBio:
      'Software Specialist in Dubai with 10+ years building production SaaS, PropTech, FinTech and e-commerce products. Author of a PHP RFC merged into PHP 8.6.',
    aboutMe: 'About me',
    toggleTheme: 'Toggle dark mode',
    anchor: 'Link to this section',
    translated: 'English translation of the original Arabic post.',
    dateLocale: 'en-US',
    elsewhere: 'Elsewhere',
    site: 'Site',
    software: 'Software',
    hardware: 'Hardware',
  },
  ar: {
    home: '/ar/',
    homeLink: 'الرئيسية',
    blog: 'المدونة',
    about: 'نبذة عني',
    aboutUrl: 'https://khaledalam.net/ar/',
    role: 'متخصص برمجيات',
    place: 'دبي، الإمارات',
    cv: 'السيرة الذاتية',
    cvUrl: 'https://khaledalam.net/ar/cv/',
    feed: '/ar/feed.xml',
    siteTitle: 'مدونة خالد علام',
    homeTitle: 'مدونة خالد علام: نواة PHP والذكاء الاصطناعي وهندسة البرمجيات',
    description:
      'مقالات خالد علام عن نواة PHP ومقترحات RFC، وLaravel وSymfony وReact، وأدوات الذكاء الاصطناعي والنماذج اللغوية، والمشاريع الجانبية التي يبنيها ويطلقها.',
    bio: (n) => `أكتب عن نواة PHP ومقترحات RFC، وأدوات الذكاء الاصطناعي والنماذج اللغوية، وعن المشاريع التي أبنيها وأطلقها. ${n} ${n >= 3 && n <= 10 ? 'مقالات' : 'مقالاً'}.`,
    topics: { '': 'الكل', PHP: 'PHP', AI: 'الذكاء الاصطناعي', Projects: 'مشاريع', 'How-to': 'شروحات', Leadership: 'القيادة' },
    filter: 'تصفية حسب الموضوع',
    read: 'اقرأ',
    minRead: (n) => `${n} ${n <= 2 ? (n === 1 ? 'دقيقة' : 'دقيقتان') : n <= 10 ? 'دقائق' : 'دقيقة'} قراءة`,
    views: (n) => `${n} مشاهدة`,
    noViews: '— مشاهدة',
    updated: 'حُدِّث في',
    onThisPage: 'المحتويات',
    related: 'مقالات ذات صلة',
    relatedLabel: 'مقالات ذات صلة',
    crumbs: 'مسار التنقل',
    author: 'خالد علام',
    authorBio:
      'متخصص برمجيات في دبي، بخبرة تزيد على 10 سنوات في بناء منتجات SaaS وPropTech وFinTech والتجارة الإلكترونية. صاحب مقترح RFC دُمج في PHP 8.6.',
    aboutMe: 'نبذة عني',
    toggleTheme: 'تبديل الوضع الداكن',
    anchor: 'رابط إلى هذا القسم',
    translated: 'ترجمة عربية للمقال الإنجليزي الأصلي.',
    dateLocale: 'ar-u-nu-latn',
    elsewhere: 'روابط أخرى',
    site: 'الموقع',
    software: 'برمجيات',
    hardware: 'عتاد',
  },
};

UI.en.comments = { title: 'Comments', empty: 'No comments yet — be the first.', name: 'Name', comment: 'Comment', post: 'Post comment',
  reviewed: 'Comments are reviewed before they appear.', fill: 'Please fill in your name and a comment.', sending: 'Sending…',
  thanks: 'Thanks — your comment is awaiting review.', wrong: 'Something went wrong. Please try again.', offline: 'Could not reach the server. Please try again.', locale: undefined };
UI.ar.comments = { title: 'التعليقات', empty: 'لا توجد تعليقات بعد. كن أول من يعلّق.', name: 'الاسم', comment: 'التعليق', post: 'أرسل التعليق',
  reviewed: 'تُراجَع التعليقات قبل نشرها.', fill: 'يرجى كتابة اسمك وتعليقك.', sending: 'جارٍ الإرسال…',
  thanks: 'شكراً، تعليقك بانتظار المراجعة.', wrong: 'حدث خطأ ما. يرجى المحاولة مرة أخرى.', offline: 'تعذّر الوصول إلى الخادم. يرجى المحاولة مرة أخرى.', locale: 'ar-u-nu-latn' };

for (const [lang, s] of Object.entries(json('ui.json'))) {
  const L = LANGS[lang];
  const site = `https://khaledalam.net${L.path}`;
  const n = (text) => (v) => text.replace('{n}', v);
  const t = { ...s, home: L.path, aboutUrl: site, cvUrl: `${site}cv/`, feed: `${L.path}feed.xml`, author: 'Khaled Alam', relatedLabel: s.related, dateLocale: `${L.tag}-u-nu-latn` };
  for (const k of ['bio', 'minRead', 'views']) t[k] = n(s[k]);
  t.topics = { '': s.t0, PHP: 'PHP', AI: s.AI, Projects: s.Projects, 'How-to': s['How-to'], Leadership: s.Leadership };
  t.comments = { locale: t.dateLocale };
  for (const k of Object.keys(s)) if (k.startsWith('c.')) t.comments[k.slice(2)] = s[k];
  UI[lang] = t;
}

// Topics group a few WordPress categories. They drive the filter on the post list and every post's label.
export const TOPICS = {
  PHP: ['php', 'open source'],
  AI: ['ai'],
  Projects: ['projects', 'saas'],
  'How-to': ['howto', 'api', 'javascript', 'algorithm'],
  Leadership: ['cto', 'management', 'dubai'],
};
// Each topic has a page per language, at the address the old WordPress category had.
export const TOPIC_SLUGS = { PHP: 'php', AI: 'ai', Projects: 'projects', 'How-to': 'howto', Leadership: 'leadership' };
export const topicPath = (topic, lang) => `${LANGS[lang].path}category/${TOPIC_SLUGS[topic]}/`;
// [title, description] of a topic page, from src/data/topics.json.
const TOPIC_TEXT = json('topics.json');
export const topicText = (topic, lang) => {
  const text = TOPIC_TEXT[lang]?.[topic];
  if (!text) throw new Error(`no text for topic "${topic}" in "${lang}"`);
  return { title: text[0], description: text[1] };
};
export const topicsOf = (cats) =>
  Object.keys(TOPICS).filter(k => cats.some(c => TOPICS[k].includes(c)));
// One label per post, in the page's language.
export const labelOf = (cats, t) => {
  const topic = topicsOf(cats)[0];
  if (topic) return t.topics[topic];
  const cat = cats.find(c => !['software', 'Uncategorized'].includes(c));
  return cat ? t[cat] ?? cat : t.software;
};

export const ui = (lang) => {
  if (!UI[lang]) throw new Error(`no interface text for "${lang}"`);
  return UI[lang];
};
export const fmtDate = (d, lang) =>
  new Date(d).toLocaleDateString(ui(lang).dateLocale, { year: 'numeric', month: 'short', day: 'numeric' });
