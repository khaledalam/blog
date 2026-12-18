# blog-views — Cloudflare Worker backend

Free backend for blog.khaledalam.net: **per-post view counts** and
**self-hosted comments**. Cloudflare Workers + D1, all on the free tier.

Served from **https://views.khaledalam.net** (a Workers custom domain) rather
than `*.workers.dev`, which ad blockers and corporate networks routinely block —
that would silently undercount views and break the comment form for those readers.

View counts were seeded with the 77,516 views migrated from the WordPress Post
Views Counter plugin.

## Why D1 and not KV

It used to be KV. **KV has no atomic increment**, so the Worker did
read-then-write and simultaneous visitors overwrote each other — ten concurrent
hits recorded **one** view. Every sequential test passed, which is why it went
unnoticed for a while.

D1 does the whole increment in one statement, so concurrent visits each count:

```sql
INSERT INTO views (slug, count) VALUES (?, 1)
ON CONFLICT(slug) DO UPDATE SET count = count + 1
RETURNING count
```

Always test a counter change **concurrently**, never sequentially:

```bash
for i in $(seq 1 25); do curl -sX POST "$API/hit/__test__" >/dev/null & done; wait
curl -s "$API/get/__test__"      # must be exactly 25
```

The KV namespace is still bound but unused — it holds the original migrated
counts as a fallback. Don't delete it yet.

## Deploy

```bash
cd counter
npx wrangler login     # browser OAuth; cannot be done from the CLI
./deploy.sh            # everything else is automated
```

`deploy.sh` creates the KV namespace, writes the id into `wrangler.toml`, seeds,
deploys, and prints the URL for `COUNTER_URL` in `../src/config.ts`.

For a D1 schema change:

```bash
npx wrangler d1 execute blog-views --remote --file=schema.sql           # views
npx wrangler d1 execute blog-views --remote --file=comments-schema.sql  # comments
npx wrangler deploy
```

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/hit/:slug` | increment, return `{ slug, views }` |
| GET | `/get/:slug` | read without incrementing |
| GET | `/get?slugs=a,b` | batch read (used by the blog index) |
| GET | `/comments/:slug` | **approved** comments only |
| POST | `/comments/:slug` | submit `{ name, body, token, hp }` → stored **pending** |
| GET | `/admin` | moderation UI + top posts (token-gated, `noindex`) |
| GET | `/admin/feed.xml?token=` | RSS of pending comments (how you find out one arrived) |
| GET | `/admin/list` | pending + approved, needs `X-Admin-Token` |
| POST | `/admin/approve/:id` | needs `X-Admin-Token` |
| POST | `/admin/delete/:id` | needs `X-Admin-Token` |

**Never `decodeURIComponent` in the batch route.** `searchParams.get()` already
decodes once, and stored slugs are themselves percent-encoded for Arabic posts.
Decoding twice produced keys that never matched, so Arabic posts read back as 0.

## Comments

Self-hosted, no GitHub account required. **Every comment is held for approval** —
nothing a reader submits is publicly visible until approved at `/admin`.

Spam defence is three independent layers:

1. **Turnstile** (managed mode) — sitekey is public in `src/config.ts`, secret is
   the Worker secret `TURNSTILE_SECRET`
2. **Honeypot** — a `website` field positioned off-screen rather than
   `display:none`, which bots skip; a filled one is silently swallowed
3. **Rate limit** — 5 comments per IP per 10 minutes, IPs stored only as salted
   SHA-256 hashes

Comment bodies are rendered as **text nodes, never HTML**, so a comment cannot
inject markup or script.

### Secrets

```bash
npx wrangler secret put TURNSTILE_SECRET   # from the Turnstile widget
npx wrangler secret put ADMIN_TOKEN        # moderation password
```

Neither is in this repo. To test the comment flow without a real browser, swap in
Cloudflare's always-pass test keys (sitekey `1x00000000000000000000AA`, secret
`1x0000000000000000000000000000000AA`), then **restore the real ones**.

## Free-tier limits

Workers 100,000 requests/day. D1 5 GB storage, 5 M rows read/day, 100 k rows
written/day. One row written per counted view; the blog is far under this.

## Verify data

```bash
npx wrangler d1 execute blog-views --remote \
  --command="SELECT COUNT(*) posts, SUM(count) total FROM views;"   # 32 / 77528+
npx wrangler d1 execute blog-views --remote \
  --command="SELECT approved, COUNT(*) FROM comments GROUP BY approved;"
```

## Being told about new comments

There is no email or webhook notification: Cloudflare Email Sending is not
onboarded on this account (`wrangler email sending enable` returns Unauthorized
with the current OAuth token), so it needs a Dashboard step first.

Until then, subscribe a feed reader to:

```
https://views.khaledalam.net/admin/feed.xml?token=<ADMIN_TOKEN>
```

Pending comments appear as feed items, so the reader notifies you. The token is
in the query string because feed readers cannot send headers — treat that URL as
a secret. The `/admin` tab title also shows the pending count.

## Book waitlist (khaledalam.net/books/*)

`src/waitlist.js`, schema in `waitlist-schema.sql`, tests in `test/` (`npm test`;
they run against a throwaway local D1 database with a fake mailer, so nothing is sent).

| Method | Path | Purpose |
|---|---|---|
| POST | `/waitlist/subscribe` | `{ email, book, lang, source, consent, website }`, JSON or a plain form post |
| GET/POST | `/waitlist/confirm?t=` | double opt-in confirmation (GET shows a button; POST confirms) |
| GET/POST | `/waitlist/unsubscribe?t=` | unsubscribe; POST is also the RFC 8058 one-click target |
| GET | `/waitlist/admin` | admin page: counts, CSV export, launch announcement (token-gated) |
| GET | `/waitlist/admin/stats` | needs `X-Admin-Token` |
| GET | `/waitlist/admin/export.csv?book=` | needs `X-Admin-Token` |
| POST | `/waitlist/admin/launch` | `{ book, lang, confirm: "<book>:<lang>" }`, needs `X-Admin-Token` |

- Emails are trimmed, NFKC-normalized, lowercased, with RTL/zero-width marks
  stripped. One row per (book, email), so duplicates are a no-op and the reply
  is the same as for a new signup.
- Spam: honeypot field `website` (accepted silently, never stored) and 5 attempts
  per IP per 10 minutes. IPs are stored only as salted hashes.
- Stored per subscriber: email, book, page language, status
  (`pending`/`active`/`unsubscribed`), source URL, consent + consent time,
  signup / confirmed / unsubscribed times.

### Mail is off until you turn it on

With no configuration the Worker **sends nothing**: signups become `active`
immediately and the launch button only shows a preview. To send:

```bash
npx wrangler d1 execute blog-views --remote --file=waitlist-schema.sql   # once
npx wrangler secret put MAIL_MODE        # live
npx wrangler secret put MAIL_PROVIDER    # resend  (or cloudflare)
npx wrangler secret put MAIL_FROM        # Khaled Alam <books@khaledalam.net>
npx wrangler secret put RESEND_API_KEY   # only for resend
npx wrangler deploy
```

- **resend**: needs a Resend account with `khaledalam.net` verified (SPF/DKIM
  DNS records in Cloudflare). The free tier is 3,000 emails a month and 100 a day.
- **cloudflare**: Cloudflare Email Service. Needs `npx wrangler email sending
  enable khaledalam.net` (currently fails as Unauthorized: it needs a Dashboard
  step) and `[[send_email]] name = "EMAIL"` in `wrangler.toml`. Cloudflare
  allows transactional mail only, so use it for confirmations, not the launch
  announcement.
- With live mail, double opt-in is on: new signups are `pending` until they click
  the confirmation link. `DOUBLE_OPT_IN=off` turns that off. People who signed up
  before mail went live are already `active` (they gave consent on the form).

### Launch announcement

`/waitlist/admin` → choose book + language → **Preview** (recipient count and
the rendered email) → **Send…** and type `freedom:ar` to confirm. It sends in
batches of 25 until done.
Only `active` subscribers get it, each one once (the `waitlist_deliveries` primary key).
A completed campaign can never run again (`UNIQUE(book, lang, kind)`). Failed
deliveries stay in the log and are retried on the next Send. Every email carries
an unsubscribe link and `List-Unsubscribe` headers. The wording is in `COPY` in
`src/waitlist.js`: review it before launch.

## Selling the ebook (Stripe)

`src/store.js`: Stripe Checkout takes the payment, then the Worker emails a download link
(10 downloads) and serves the file from the private `BOOK_FILES` KV namespace. Card data
never reaches the Worker. Orders appear in the waitlist admin page.

One-time setup:

1. In Stripe, create a Product for the edition with a one-off Price. Copy the Price ID (`price_...`).
2. Developers → Webhooks → add endpoint `https://views.khaledalam.net/store/webhook` with events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`.
   Copy its signing secret (`whsec_...`).
3. Set the secrets (use test-mode keys first, then live ones):
   ```
   npx wrangler secret put STRIPE_SECRET_KEY          # sk_... or a restricted rk_... key
   npx wrangler secret put STRIPE_WEBHOOK_SECRET      # whsec_...
   npx wrangler secret put STRIPE_PRICE_FREEDOM_AR    # price_...
   npx wrangler secret put STRIPE_TAX                 # optional: "on" to use Stripe Tax
   ```
4. Upload the final file: `npm run upload-book -- freedom ar /path/to/book.pdf`
5. On the site, set the book's `status` to `published` and add `"buy": { "priceLabel": "…", "format": "PDF" }`
   to the edition in `_books/books.json`, then `node _books/build.mjs`.

Test with card `4242 4242 4242 4242` while the test key is set. Database table: `store-schema.sql`.
