// Splits a post's HTML into translatable text segments and puts translations back.
//
// A segment is the inner HTML of a block that holds text and no other block: a paragraph,
// heading, list item, caption, table cell, summary, or an image's alt text. <pre> blocks are
// never segments, so code in a translation is always the original code. Inline markup
// (<strong>, <code>, <a>) stays inside the segment and is translated around.
//
// A translation file stores the segment count and a hash of the English segments, so a post
// edited after it was translated is detected instead of silently mixing old and new text.

import { createHash } from 'node:crypto';

const BLOCK = 'p|h[1-6]|li|figcaption|td|th|dt|dd|summary|blockquote';
// The inner part may not open another block, so an outer element never swallows the
// paragraphs inside it: the match fails there and the scan moves on to the inner ones.
const TEXT_EL = new RegExp(
  `<(${BLOCK})(\\b[^>]*)>((?:(?!<(?:${BLOCK}|ul|ol|table|pre|div|figure|details)\\b)[\\s\\S])*?)</\\1>`,
  'gi',
);

// Hide <pre> blocks behind markers so nothing inside them is ever touched.
function shield(html) {
  const pres = [];
  const out = html.replace(/<pre\b[\s\S]*?<\/pre>/gi, (m) => `\u0000PRE${pres.push(m) - 1}\u0000`);
  return { out, restore: (s) => s.replace(/\u0000PRE(\d+)\u0000/g, (_, i) => pres[+i]) };
}

const visible = (s) => s.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').trim();

function walk(html, onSegment) {
  const { out, restore } = shield(html);
  // Innermost blocks first: repeat until no element with only inline content is left.
  let s = out;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    s = s.replace(TEXT_EL, (m, tag, attrs, inner) => {
      if (inner.includes('\u0001')) return m;
      changed = true;
      const text = visible(inner) ? onSegment(inner) : inner;
      return `<${tag}${attrs}>\u0001${text}\u0002</${tag}>`;
    });
    if (!changed) break;
  }
  // WordPress file blocks: the "Download" button text.
  s = s.replace(/(<a\b[^>]*class="wp-block-file__button[^"]*"[^>]*>)([^<]+)(<\/a>)/gi, (m, a, t, b) => `${a}\u0001${onSegment(t)}\u0002${b}`);
  s = s.replace(/<img\b([^>]*?)\salt="([^"]*)"/gi, (m, a, alt) => (alt.trim() ? `<img${a} alt="\u0001${onSegment(alt, true)}\u0002"` : m));
  return { s, restore };
}

export function extract(html) {
  const segs = [];
  const alts = new Set(); // indexes that sit inside an alt="" attribute
  const { s } = walk(html, (inner, alt) => (alt && alts.add(segs.length), segs.push(inner), inner));
  // Anything visible left outside a segment would stay in the original language.
  const left = s
    .replace(/\u0000PRE\d+\u0000/g, ' ')
    .replace(/\u0001[\s\S]*?\u0002/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { segs, left, alts };
}

export const hashOf = (segs) => createHash('sha256').update(segs.join('\u0003')).digest('hex').slice(0, 16);

export function apply(html, translated) {
  let i = 0;
  const { s, restore } = walk(html, () => translated[i++]);
  if (i !== translated.length) throw new Error(`segment count ${i} != ${translated.length}`);
  return restore(s.replace(/[\u0001\u0002]/g, ''));
}
