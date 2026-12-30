-- Book waitlist (khaledalam.net/books/*). Same D1 database as views + comments.
-- Apply with:
--   npx wrangler d1 execute blog-views --remote --file=waitlist-schema.sql
-- Safe to re-run.

-- One row per (book, email). Status:
--   pending       signed up, waiting for the double opt-in confirmation click
--   active        will receive the launch announcement
--   unsubscribed  never emailed again
CREATE TABLE IF NOT EXISTS waitlist_subscribers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  book            TEXT    NOT NULL,
  email           TEXT    NOT NULL,          -- normalized: trimmed + lowercased
  lang            TEXT    NOT NULL,          -- language of the signup page: 'ar' | 'en'
  status          TEXT    NOT NULL,
  source_url      TEXT,
  consent         INTEGER NOT NULL DEFAULT 0,
  consent_at      INTEGER,                   -- ms since epoch
  created_at      INTEGER NOT NULL,
  confirmed_at    INTEGER,
  confirm_sent_at INTEGER,                   -- last confirmation email; throttles resends
  unsubscribed_at INTEGER,
  token           TEXT    NOT NULL UNIQUE,   -- secret for confirm / unsubscribe links
  ip_hash         TEXT,                      -- salted SHA-256, never the raw IP
  UNIQUE (book, email)
);
CREATE INDEX IF NOT EXISTS idx_waitlist_send ON waitlist_subscribers (book, lang, status);

-- Every signup attempt, accepted or not, for per-IP rate limiting.
CREATE TABLE IF NOT EXISTS waitlist_attempts (
  ip_hash    TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_waitlist_attempts ON waitlist_attempts (ip_hash, created_at);

-- One launch announcement per (book, lang), ever. The UNIQUE constraint is what
-- stops a second announcement going out.
CREATE TABLE IF NOT EXISTS waitlist_campaigns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  book         TEXT    NOT NULL,
  lang         TEXT    NOT NULL,
  kind         TEXT    NOT NULL,             -- 'launch'
  created_at   INTEGER NOT NULL,
  completed_at INTEGER,
  UNIQUE (book, lang, kind)
);

-- Delivery log. The primary key means a subscriber can get a campaign once.
CREATE TABLE IF NOT EXISTS waitlist_deliveries (
  campaign_id   INTEGER NOT NULL,
  subscriber_id INTEGER NOT NULL,
  status        TEXT    NOT NULL,            -- 'sent' | 'failed' | 'dry-run'
  provider_id   TEXT,
  error         TEXT,
  sent_at       INTEGER NOT NULL,
  PRIMARY KEY (campaign_id, subscriber_id)
);

-- Newsletters written in the private dashboard (src/newsletter.js). Only a draft can change.
CREATE TABLE IF NOT EXISTS newsletter_issues (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  lang           TEXT    NOT NULL,           -- 'ar' | 'en': who gets it
  subject        TEXT    NOT NULL,
  body           TEXT    NOT NULL,           -- plain text with a little formatting
  status         TEXT    NOT NULL,           -- 'draft' | 'sending' | 'sent'
  version        INTEGER NOT NULL DEFAULT 1, -- grows with every save
  tested_version INTEGER,                    -- the version last sent as a test; only that one can go out
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  started_at     INTEGER,                    -- people who confirm after this do not get it
  completed_at   INTEGER
);

-- The primary key means a subscriber can get a newsletter once.
CREATE TABLE IF NOT EXISTS newsletter_deliveries (
  issue_id      INTEGER NOT NULL,
  subscriber_id INTEGER NOT NULL,
  status        TEXT    NOT NULL,            -- 'sending' | 'sent' | 'failed' | 'unknown'
  provider_id   TEXT,
  error         TEXT,
  sent_at       INTEGER NOT NULL,
  PRIMARY KEY (issue_id, subscriber_id)
);
