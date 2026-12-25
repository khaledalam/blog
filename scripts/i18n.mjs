// Translation helper for the blog. Run from the site root.
//
//   node scripts/i18n.mjs segments <post id>      print the post's text segments as JSON
//   node scripts/i18n.mjs stamp <lang> <post id>  record the source hash in src/data/i18n/<lang>/<id>.json
//   node scripts/i18n.mjs compact <post id>       the same, one per line with short markup, for translating
//   node scripts/i18n.mjs import <file>           write translations from such lines (see below)
//   node scripts/i18n.mjs check                   validate every translation (exit 1 on problems)
//   node scripts/i18n.mjs status                  which posts have which translations
//
// Import file: a line "@@ <lang> <post id>", then one line each for title, seoTitle, description, heroAlt
// and every segment, in the order `compact` prints them. A line "=" keeps the original text
// (for seoTitle: use the title). <a1> is the segment's first tag that has attributes, <c1> its first <code> span;
// they are filled in from the original, so links and code cannot change in translation.
// A line "~old→new¦old→new" keeps the original text with only those words replaced.
//
// A translation file: { of, lang, slug?, title, seoTitle?, description, heroAlt?, tags?, segments: [...], source }

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { extract, hashOf } from '../src/lib/segments.mjs';

const posts = JSON.parse(readFileSync('src/data/posts.json', 'utf8'));
const byId = new Map(posts.map((p) => [String(p.id), p]));
const [cmd, a, b] = process.argv.slice(2);
const file = (lang, id) => `src/data/i18n/${lang}/${id}.json`;

// Inline markup must survive translation: same tags, same code spans, same link targets.
const tags = (s) => (s.match(/<\/?[a-z][^>]*>/gi) || []).map((t) => t.replace(/\s(?:class|id|style)="[^"]*"/g, '')).sort();
const codes = (s) => (s.match(/<code>[\s\S]*?<\/code>/gi) || []).sort();

function problems(lang, id) {
  const out = [];
  const t = JSON.parse(readFileSync(file(lang, id), 'utf8'));
  const p = byId.get(String(t.of));
  if (!p) return [`no post ${t.of}`];
  const { segs } = extract(p.html);
  if (t.segments.length !== segs.length) out.push(`segments: ${t.segments.length} translated, post has ${segs.length}`);
  else if (t.source !== hashOf(segs)) out.push('source hash differs (post edited, or not stamped)');
  for (const k of ['title', 'description']) if (!t[k]) out.push(`missing ${k}`);
  segs.forEach((s, i) => {
    const tr = t.segments[i];
    if (tr == null) return;
    if (JSON.stringify(tags(s)) !== JSON.stringify(tags(tr))) out.push(`#${i} markup differs:\n      en: ${s.slice(0, 140)}\n      ${lang}: ${tr.slice(0, 140)}`);
    if (JSON.stringify(codes(s)) !== JSON.stringify(codes(tr))) out.push(`#${i} <code> spans differ`);
    const words = s.replace(/<code>[\s\S]*?<\/code>/g, '').replace(/<[^>]+>/g, '').replace(/https?:\/\/\S+/g, '');
    if (lang !== 'en' && tr === s && !(t.keep || []).includes(i) && /[a-z]{4,}/i.test(words)) out.push(`#${i} left untranslated: ${s.slice(0, 100)}`);
  });
  return out;
}

// Short markup: tags with attributes become <a1>, <a2>…, code spans <c1>, <c2>…
const CODE = /<code\b[^>]*>[\s\S]*?<\/code>/gi;
const ATTR = /<([a-z][a-z0-9]*)\s[^>]*>/gi;
function compact(s) {
  let c = 0, a = 0;
  return s.replace(CODE, (m) => `<c${++c}>\u0004${m.replace(/<[^>]+>/g, '')}\u0005`).replace(/(\u0004[^\u0005]*\u0005)|<([a-z][a-z0-9]*)\s[^>]*>/gi, (m, code) => (code ? `{${code.slice(1, -1)}}` : `<a${++a}>`)).replace(/\n/g, ' ');
}
function expand(line, original, alt) {
  const code = original.match(CODE) || [];
  const attr = original.replace(CODE, '').match(ATTR) || [];
  let out = line.replace(/&(?!#?\w+;)/g, '&amp;')
    .replace(/<a(\d+)>/g, (m, n) => attr[n - 1] ?? m)
    .replace(/<c(\d+)>/g, (m, n) => code[n - 1] ?? m);
  return alt ? out.replace(/"/g, '&quot;') : out;
}

// "~preprint→preimpresión¦Link→Enlace": the original line with only these words replaced (reference lists).
function swap(row, original) {
  return row.slice(1).split('¦').reduce((out, pair) => {
    const [from, to] = pair.split('→');
    if (!out.includes(from)) throw new Error(`"${from}" not in: ${original.slice(0, 100)}`);
    return out.replace(from, () => to);
  }, original);
}

if (cmd === 'compact') {
  const p = byId.get(a);
  const { segs, left } = extract(p.html);
  console.log([p.title, p.seoTitle, p.description, p.heroAlt || '=', ...segs.map(compact)].join('\n') + (left ? `\n!! outside segments: ${left}` : ''));
} else if (cmd === 'import') {
  const blocks = readFileSync(a, 'utf8').split(/^@@ /m).slice(1);
  for (const block of blocks) {
    const [head, ...rows] = block.replace(/\n+$/, '').split('\n');
    const [lang, id] = head.trim().split(/\s+/);
    const p = byId.get(id);
    const { segs, alts } = extract(p.html);
    if (rows.length !== segs.length + 4) { console.log(`${lang} ${id}: ${rows.length} lines, expected ${segs.length + 4}`); process.exitCode = 1; continue; }
    const keep = [];
    const segments = rows.slice(4).map((r, i) => (r === '=' || (r === segs[i] && r.length < 20) ? (keep.push(i), segs[i]) : r[0] === '~' ? swap(r, segs[i]) : expand(r, segs[i], alts.has(i))));
    const t = { of: p.id, lang, title: rows[0], ...(rows[1] === '=' ? {} : { seoTitle: rows[1] }), description: rows[2], ...(rows[3] === '=' ? {} : { heroAlt: rows[3] }), ...(keep.length ? { keep } : {}), segments, source: hashOf(segs) };
    mkdirSync(`src/data/i18n/${lang}`, { recursive: true });
    writeFileSync(file(lang, id), JSON.stringify(t, null, 1) + '\n');
    const pr = problems(lang, id);
    if (pr.length) { process.exitCode = 1; console.log(`${lang} ${id}:\n  ${pr.join('\n  ')}`); } else console.log(`${lang} ${id} ok (${segments.length} segments)`);
  }
} else if (cmd === 'segments') {
  const p = byId.get(a);
  if (!p) throw new Error('no post ' + a);
  const { segs, left } = extract(p.html);
  console.log(JSON.stringify({ id: p.id, title: p.title, seoTitle: p.seoTitle, description: p.description, heroAlt: p.heroAlt, tags: p.tags, segments: segs, left }, null, 1));
} else if (cmd === 'stamp') {
  const t = JSON.parse(readFileSync(file(a, b), 'utf8'));
  t.source = hashOf(extract(byId.get(String(t.of)).html).segs);
  writeFileSync(file(a, b), JSON.stringify(t, null, 1) + '\n');
  const pr = problems(a, b);
  console.log(pr.length ? pr.join('\n') : `${file(a, b)} ok (${t.segments.length} segments)`);
  process.exitCode = pr.length ? 1 : 0;
} else if (cmd === 'check' || cmd === 'status') {
  let bad = 0;
  const have = {};
  for (const lang of existsSync('src/data/i18n') ? readdirSync('src/data/i18n') : []) {
    for (const f of readdirSync(`src/data/i18n/${lang}`).filter((n) => n.endsWith('.json'))) {
      const id = f.slice(0, -5);
      (have[id] ||= []).push(lang);
      const pr = problems(lang, id);
      if (pr.length) { bad++; console.log(`${file(lang, id)}:\n  ${pr.join('\n  ')}`); }
    }
  }
  if (cmd === 'status') for (const p of posts) console.log(p.id, p.lang, (have[p.id] || []).join(',') || '-', p.title.slice(0, 70));
  console.log(bad ? `${bad} translation file(s) with problems` : 'all translations ok');
  process.exitCode = bad ? 1 : 0;
}
