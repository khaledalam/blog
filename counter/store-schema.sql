-- Book sales through Stripe Checkout (src/store.js). Same D1 database as views, comments and the waitlist.
-- Apply with:
--   npx wrangler d1 execute blog-views --remote --file=store-schema.sql
-- Safe to re-run.

-- One row per paid Stripe Checkout Session. Stripe is the record of the payment;
-- this table exists to deliver the book and to show orders in the admin page.
CREATE TABLE IF NOT EXISTS store_orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id       TEXT    NOT NULL UNIQUE,    -- Stripe Checkout Session (cs_...): makes fulfilment idempotent
  payment_intent   TEXT,                       -- pi_...: links refunds back to the order
  book             TEXT    NOT NULL,
  lang             TEXT    NOT NULL,
  email            TEXT    NOT NULL,
  amount           INTEGER,                    -- smallest currency unit, as Stripe reports it
  currency         TEXT,
  status           TEXT    NOT NULL,           -- 'paid' | 'refunded'
  created_at       INTEGER NOT NULL,           -- ms since epoch
  refunded_at      INTEGER,
  token            TEXT    NOT NULL UNIQUE,    -- secret for the download link
  downloads        INTEGER NOT NULL DEFAULT 0,
  last_download_at INTEGER,
  email_sent_at    INTEGER,
  email_error      TEXT
);
CREATE INDEX IF NOT EXISTS idx_store_orders_pi ON store_orders (payment_intent);
CREATE INDEX IF NOT EXISTS idx_store_orders_created ON store_orders (created_at);
