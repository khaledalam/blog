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

## Newsletter

The signup form is on the homepage of khaledalam.net (`#newsletter`), in every language of the site.
`src/waitlist.js`, schema in `waitlist-schema.sql`, tests in `test/` (`npm test`; they run against a throwaway
local D1 database with a fake mailer, so nothing is sent). The paths keep the name `/waitlist/`, because emails
that were already sent link to them.

There are two lists: `newsletter` (general), and `freedom`, the people who asked to hear about that book only.
The book form is gone from the website. Do not add its people to the newsletter: they did not ask for it.

| Method | Path | Purpose |
|---|---|---|
| POST | `/waitlist/subscribe` | `{ email, book: "newsletter", lang, source, consent, website }`, JSON or a plain form post |
| GET/POST | `/waitlist/confirm?t=` | double opt-in confirmation (GET shows a button; POST confirms) |
| GET/POST | `/waitlist/unsubscribe?t=` | unsubscribe; POST is also the RFC 8058 one-click target |
| GET | `/waitlist/admin` | admin page: counts, search, CSV export, a book's launch email (token-gated) |
| GET | `/waitlist/admin/stats` | needs `X-Admin-Token` |
| GET | `/waitlist/admin/export.csv?book=` | needs `X-Admin-Token` |
| POST | `/waitlist/admin/launch` | `{ book, lang, confirm: "<book>:<lang>" }`, for a book list only, needs `X-Admin-Token` |

- `lang` is the language of the emails, `ar` or `en`. Pages in other languages use `en`; `source` records the page.
- Emails are trimmed, NFKC-normalized, lowercased, with RTL/zero-width marks stripped. One row per (list, email).
- Spam: honeypot field `website` (accepted silently, never stored) and 5 attempts per IP per 10 minutes. IPs are stored only as salted hashes.
- Each new signup alerts the owner by Slack and email (`src/notify.js`).

### Writing and sending

`src/newsletter.js`, used by the private dashboard. Every route needs `X-Newsletter-Token` (secret `NEWSLETTER_TOKEN`)
or `X-Admin-Token`. No route takes an address or returns one.

| Method | Path | Purpose |
|---|---|---|
| GET | `/newsletter` | drafts and sent newsletters, people per language, whether mail works |
| POST | `/newsletter/preview` | `{ lang, subject, body }`, the finished email; stores nothing |
| POST | `/newsletter/save` | `{ id?, version?, lang, subject, body }`, a draft |
| POST | `/newsletter/delete` | `{ id, version }`, a draft |
| POST | `/newsletter/test` | `{ id, version }`, to `NOTIFY_EMAIL` only |
| POST | `/newsletter/send` | `{ id, version, confirm: "send:<id>", retry? }`, a batch of 10; repeat until `done` |

- It goes to `active` people on the `newsletter` list in one language, never to a book's list.
- Only the exact version that was sent as a test can go out. After sending starts, the text cannot change.
- Each person gets it once. At the mail service's limit (`429`) it pauses and can be continued. If there was no clear
  answer for someone, they are marked `unknown` and not emailed again.

```bash
npx wrangler d1 execute blog-views --remote --file=waitlist-schema.sql   # once; safe to re-run
npx wrangler secret put NEWSLETTER_TOKEN                                 # same value in the dashboard's .env.local
```

### Mail

Without configuration the Worker sends nothing and signups become `active` at once. Secrets: `MAIL_MODE=live`,
`MAIL_PROVIDER` (`resend` or `cloudflare`), `MAIL_FROM`, `RESEND_API_KEY`. The Resend free tier is 3,000 emails a month
and 100 a day. With live mail, new signups are `pending` until they press the button in the confirmation email.
`DOUBLE_OPT_IN=off` turns that off.

### A book's launch email

`/waitlist/admin` → choose the book → **Preview** → **Send…** and type `freedom:ar`. Only `active` people on that
book's list get it, once each. A completed campaign can never run again. Failed deliveries are retried on the next Send.

## Interest in the books

`src/events.js`, schema in `events-schema.sql`. The book pages count three things: `view` (page opened), `details`
("See buying details" pressed) and `shop` (a shop's link pressed). Only daily totals are stored, by page language,
country and where the visitor came from. Nothing identifies a person, and visitors who send Do Not Track are not counted.

| Method | Path | Purpose |
|---|---|---|
| POST | `/events` | `{ book, lang, event, target, source }`, from khaledalam.net only |
| GET | `/events/stats` | totals for the private dashboard, needs `X-Stats-Token` (secret `STATS_TOKEN`, read-only) or `X-Admin-Token` |

```bash
npx wrangler d1 execute blog-views --remote --file=events-schema.sql   # once
npx wrangler secret put STATS_TOKEN                                    # same value as BOOK_STATS_TOKEN in the dashboard
```
