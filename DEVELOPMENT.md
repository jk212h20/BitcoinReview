# Development guide

The human-facing overview lives in [README.md](README.md). This file is for people who run, change or deploy the app.

## Stack

- **Server:** Node.js (22 or later) and Express
- **Pages:** EJS templates and Tailwind CSS, server-rendered
- **Database:** SQLite through `sql.js` (an in-memory database saved to a file)
- **Bitcoin data:** [mempool.space](https://mempool.space) (block heights and hashes)
- **Merchant data:** [BTCMap](https://btcmap.org) API
- **Prize delivery:** Lightning claim links (LNURL-withdraw), paid by an LND node or a Nostr Wallet Connect (NWC) wallet such as Alby Hub
- **Email:** Resend, when configured
- **Notifications:** admin alert emails through Resend (`ADMIN_ALERT_EMAILS`), when configured
- **Hosting:** Railway, deployed from `main`

## Project layout

| Path | What is in it |
| --- | --- |
| `src/index.js` | App entry: middleware, routes, and the 5-minute watcher (`checkRaffleEvents()`) |
| `src/routes/` | `pages.js` (HTML pages), `api.js` (JSON API), `admin.js` (admin panel and actions), `location.js` (per-location mini-sites) |
| `src/services/` | `raffle.js` (draw logic), `bitcoin.js`, `btcmap.js`, `lightning.js` (LND backend and shared payment logic), `lightning-nwc.js` (NWC backend), `database.js`, `email.js`, `admin-alerts.js` (admin alert emails), `price.js`, `anthropic.js`, `auth.js` |
| `src/views/` | EJS templates. `layout.ejs` holds the shared head, header, footer and the Open Graph tags |
| `src/tests/` | Plain Node test files, run by `npm test` |
| `public/` | Static files: built CSS, fonts, images (`public/images/rr-*.webp` is the parrot artwork) |
| `sponsors.config.js` | The Pool Partners shown on the home page |
| `locations.config.js` | Location registry (each entry is a mini-site served at `/:slug`) |
| `railway.json` | Railway build and deploy settings |
| `.github/readme/` | Screenshots used in the README |

## Run it locally

```bash
git clone https://github.com/jk212h20/BitcoinReview.git
cd BitcoinReview
npm ci
cp .env.example .env
npm run dev
```

Set at least `ADMIN_PASSWORD` in `.env`. Never commit `.env`, production credentials, database files or payment-provider tokens.

Locally the Lightning node and email alerts are not configured, so the pages work but deposits, payouts and alerts do not. A scratch database is easiest for testing:

```bash
DATABASE_PATH=./data/test.db PORT=3000 BASE_URL=http://localhost:3000 node src/index.js
```

Run the full test suite with:

```bash
npm test
```

Build the production CSS with:

```bash
npm run build
```

## Useful URLs

| URL | Purpose |
| --- | --- |
| `/api/health` | Health check used by Railway |
| `/api/stats`, `/api/raffle-info`, `/api/raffle-fund` | Public JSON for the home page badges |
| `/submit?merchant=<name>` | Opens the submit form with a merchant already selected. Unknown names are ignored |
| `/admin` | Admin panel (needs `ADMIN_PASSWORD`) |

## Environment variables

| Variable | Purpose | Required |
| --- | --- | --- |
| `PORT` | HTTP port, normally supplied by Railway | No |
| `DATABASE_PATH` | SQLite file location, for example `/data/reviews.db` | Yes in production |
| `ADMIN_PASSWORD` | Admin dashboard password | Yes |
| `ADMIN_PASSWORD_RESET` | Set to `1` for one deploy to recover a lost admin password: the stored password is cleared at startup and `ADMIN_PASSWORD` (12+ characters) works again. Remove it right after, or each restart discards a password changed in the panel | No |
| `BASE_URL` | Public base URL, used in claim links | Yes in production |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` | Enables the AI review-assistance tool | No |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | SMTP transport for all email (registration, winner, admin alerts). Used when `SMTP_HOST` is set; port `465` (default) is implicit TLS, `587` STARTTLS. Railway allows outbound SMTP on the Pro plan only. Incomplete settings stop sending instead of faking success | No, but recommended |
| `RESEND_API_KEY` | Resend HTTP API, used only when `SMTP_HOST` is not set. Needs a sender domain verified in Resend | No |
| `EMAIL_FROM`, `EMAIL_REPLY_TO` | Sender (must be allowed by the transport; with SMTP, the mailbox itself) and optional reply address | With any transport |
| `LIGHTNING_BACKEND` | `lnd` or `nwc`. Without it: `nwc` when only `NWC_URL` is set, otherwise `lnd` | No |
| `LND_REST_URL`, `LND_MACAROON` | LND node used to create invoices and pay claims | With the `lnd` backend |
| `NWC_URL` | Nostr Wallet Connect link from the wallet (treat as a password) | With the `nwc` backend |
| `DONATION_ADDRESS` | On-chain donation address. Required with `nwc`, which cannot make addresses | With `nwc`, recommended otherwise |
| `PAYOUT_MODE` | `auto` (default): winners claim with a QR code and the site pays. `manual`: the site never sends money, the winner leaves a Lightning address and the admin pays by hand and presses Mark Paid. A receive-only NWC connection is enough. Any other value counts as `manual` | No |
| `DEPOSIT_MIN_CONFIRMATIONS` | Confirmations before an on-chain donation counts (default `1`) | No |
| `NWC_ONCHAIN_BASELINE_HEIGHT` | NWC mode: first block height whose donations to `DONATION_ADDRESS` count. Default: the chain tip when the address is first watched, so older history is never imported | No |
| `AUTO_PAY_ENABLED`, `DEFAULT_PRIZE_SATS` | Automatic payout switch and default prize | No |
| `ADMIN_ALERT_EMAILS` | Comma-separated admin alert addresses (max 5); needs a working email transport (SMTP or Resend). No alerts without it | No |

See `.env.example` for the full set. Production values belong in Railway variables, not in GitHub or local files.

## How a raffle runs

1. A visitor submits a review. It waits for approval. The default is manual review in the admin panel, with an email alert that links to the login-only review page. An optional AI check helps but does not replace the moderator.
2. Approved tickets join the raffle for the next difficulty-adjustment block (every 2,016 blocks).
3. The watcher (`checkRaffleEvents()` in `src/index.js`) runs every 5 minutes. It warns the admin 144 blocks before a draw.
4. When the adjustment block is mined, the draw runs. The default mode is `auto`. In `manual` mode (setting `raffle_commit_mode`) it only alerts the admin, who runs the draw from the panel.
5. `winner_index = int(block_hash, 16) mod number_of_valid_tickets`, with tickets ordered by ID. The prize is half of the fund (`raffle_fund_sats`). The rest carries over.
6. The winner gets an email with a claim link (`/claim/<token>`). Claiming pays through Lightning.
7. Periods that were mined with approved tickets but never drawn are **not** drawn automatically. The admin gets one alert per period and can run a catch-up draw by hand. A catch-up draw spends half of the pool, so it needs an explicit decision.

The site stores the trigger block, hash, ticket count, winning index and prize amount with each raffle, so any result can be checked by hand.

## Lightning backends

Payments go through `src/services/lightning.js`. It picks a backend with `LIGHTNING_BACKEND`, so switching is one Railway variable and no code change.

| | `lnd` | `nwc` |
| --- | --- | --- |
| Wallet | LND node, REST API | Any NWC wallet, for example Alby Hub |
| Needs | `LND_REST_URL`, `LND_MACAROON`, a reachable node | `NWC_URL`, `DONATION_ADDRESS` |
| Pay a claim | `/v1/channels/transactions` | `pay_invoice` |
| Lightning donations | A standing zero-amount invoice plus amount invoices, instant settlement stream | Amount invoices only (NWC wallets cannot make zero-amount invoices), checked with `lookup_invoice` every minute |
| On-chain donations | A new address from the node after each payment | One fixed `DONATION_ADDRESS`, watched through mempool.space. A confirmed payment is credited once by txid. A transaction that spends from the address is ignored |

NWC details:

- Create the connection in the wallet (Alby Hub: Connections, new app) with the permissions `get_info`, `make_invoice`, `pay_invoice`, `lookup_invoice`, and a spending limit that covers at least one prize. The limit is a second wall behind the ledger budget in `getSiteAvailableSats()`. `/admin` Lightning status names any missing permission.
- Payment outcomes use the same labels as LND (`paymentOutcome` is `not_sent` or `unknown`), because the claim logic relies on them. A wallet refusal (quota, balance, restricted) or a request no relay accepted is `not_sent`. A timeout or a generic failure is first checked with `lookup_invoice` on the payment hash: only a settled payment (with a preimage that matches the hash) counts as paid and only a failed payment counts as `not_sent`. Everything else stays `unknown`, and the claim stays in `processing` for manual reconciliation.
- Invoices from an old LND node in the database are ignored in `nwc` mode, and the old LND address and standing invoice are retired from the home page.
- Tests: `src/tests/nwc-lightning.test.js` (outcomes, deposits, backend choice, with a fake wallet) and `src/tests/nwc-wire.test.js` (the real NWC client against a local relay and a mock wallet).

## Pool Partners

Edit `sponsors.config.js`. Each entry is `{ name, note, url, logo, logoBg }`. Only `name` is needed. `logo` is a path under `public/`, and `logoBg` is a CSS colour for a chip behind a white logo. No other code changes are needed.

## Share card

Link previews use `public/images/og-card.jpg` (1200 x 630), set in `src/views/layout.ejs`. The image URL carries a `?v=` number. Social platforms cache previews by exact URL, so raise the number when the image changes.

## Deploy on Railway

Railway runs the command in `railway.json` and checks `/api/health` after each deploy.

1. Connect the GitHub repository to the Railway service.
2. Configure production variables in Railway.
3. Attach a persistent Railway Volume and set `DATABASE_PATH` to a file on it, for example `/data/reviews.db`.
4. Keep the service at **exactly one replica**. The app uses an in-memory `sql.js` snapshot. The LNURL claim lock only protects processes that share the same volume, and two live processes can overwrite each other's whole-file snapshot. `overlapSeconds` in `railway.json` is `0` so an old and a new deployment never run against the same database at once. Do not raise it.
5. Push a commit to the branch Railway deploys, currently `main`.
6. Confirm that the build succeeds and `/api/health` returns successfully before treating the release as live.

Rules for `railway.json`:

- Values must have the type Railway's schema expects ([railway.com/railway.schema.json](https://railway.com/railway.schema.json)). `overlapSeconds` is a **number**. A string such as `"0"` makes every deploy fail with "Failed to parse your service config" while the old version keeps running.
- A failed deploy does not change the public site. After a merge, check the deployment status, not only GitHub.

A local change, a feature branch or an open pull request does not change the public website. A successful deploy of the deployed branch does.

## Safe release practice

- Small, content-only UX fixes may be committed after tests pass.
- Changes to raffle integrity, payments, security or database migrations go through a separate pull request, independent review and an explicit merge decision.
- Do not delete or alter historical raffle or payout records without a documented audit.
- Run `npm test` and `npm run build` before opening a pull request.
