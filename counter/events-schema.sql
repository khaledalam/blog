-- Interest in the books: page views and presses on "where to buy" (src/events.js).
-- Apply with:
--   npx wrangler d1 execute blog-views --remote --file=events-schema.sql
-- Safe to re-run.

-- One row per day and combination, holding a count. Nothing here identifies a visitor.
CREATE TABLE IF NOT EXISTS book_events (
  day     TEXT    NOT NULL,              -- YYYY-MM-DD, Cairo time
  book    TEXT    NOT NULL,
  event   TEXT    NOT NULL,              -- 'view' | 'details' | 'shop'
  target  TEXT    NOT NULL DEFAULT '',   -- the shop, for 'shop'
  lang    TEXT    NOT NULL,              -- language of the page
  source  TEXT    NOT NULL,              -- 'instagram', 'google', 'direct', ...
  country TEXT    NOT NULL,              -- two letters from Cloudflare, or 'XX'
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, book, event, target, lang, source, country)
);
