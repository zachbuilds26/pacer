# Pacer bot (v0.9, 2026-12-27)

Follow the pace-setters. Copy trades from proven Solana traders, from Telegram, in
dollars, in chat only. Full plan: `../docs/PROJECT_PLAN.md`. Feature
overview: `../README.md`. Audit notes: `../docs/AUDIT.md`.

## What works right now

- `/start` — creates your Pacer trading wallet, shows deposit address
  (new users get a short welcome animation first)
- `/wallet` — address + USDC/SOL balances, refresh, withdraw, export
- `/help` — every feature, fees, and risks, in plain words
- `/leaders` — ranked pace-setters from the hand-verified seed in
  `leaders.seed.json` (checked 2026-12-27: **21 ranked + 3 watchlist**
  wallets labelled unranked because one gate could not be verified —
  see `../docs/LEADERS.md`; no fake rankings). 🧾 Receipts show each
  leader's verified record; 🏆 Top Pacers ranks users by realized PnL.
- `/follow <wallet>` / `/following` — follow any wallet (up to 100),
  unfollow buttons, per-wallet automation settings. Manually followed
  wallets are added to the Helius webhook watch list automatically
  (sync on follow/unfollow and at startup, when `HELIUS_API_KEY`,
  `WEBHOOK_URL`, and `HELIUS_WEBHOOK_SECRET` are configured; best-effort
  and logged). Without that configuration the bot warns in the follow
  flow that alerts for manual follows may not arrive.
- **Copy alerts:** when a followed wallet buys, followers get a Telegram
  message with Copy $10/$25/$50/Skip buttons (20-minute expiry).
  Leader buys below `MIN_LEADER_BUY_USD` (default $200), tokens under
  $15k known liquidity, unverifiable-size buys, and stale (>10 min)
  webhook deliveries never alert.
- **Copy/Sell execution:** tapping Copy places a real trade through the
  Vibed terminal (quote → build → sign → submit) once
  `VIBED_TERMINAL_KEY` is set; until then the bot honestly says trading
  isn't switched on yet. Quotes are bound to the authorized size
  (buy spend capped at size + 1%, minimum-out at least 90% of quoted),
  built transactions are inspected before signing (plain SOL transfers
  and token approvals/close-account are refused), the signed signature
  is persisted before submit and must match the submitted one.
  Double-taps can never double-buy; unknown outcomes never auto-retry.
- **Automation (off by default, opt-in per wallet/position):**
  auto-copy at your amount under a daily cap, auto copy-sell % (or match
  the leader's estimated exit; unknown-size/dust sells are manual-alert
  only), TP/SL/trailing per position, 🎯 limit buys (mcap/price target,
  presets refetched fresh), 🔁 DCA daily/weekly up to your cap. Guards
  (pause, toggles, caps, plan/order state, signal freshness ≤10 min)
  are re-checked inside the trade lock. ⏸ Pause stops all automation
  and alerts; Sell/Withdraw always work. Receipt on every execution.
- **Paste-CA manual trading:** paste any token's contract address
  (or `/buy <CA>`) → token card with price, 24h change, mcap,
  liquidity, 🛡 safety score (liquidity, exit depth, pool age, 24h
  move/volume; unknown never shows green), 📈 chart card (1h/4h/1D),
  your USDC balance and position/PnL → Buy $10/$25/$50/custom
  (`MANUAL_MAX_BUY_USD` cap, default $1,000); Sell 50%/all. Proceeds in
  USDC only. 📸 Share/PnL cards with privacy options in Settings.
- `/positions` — open positions with cost, current value/PnL, TP/SL/
  trailing setup, and Sell 25%/50%/all buttons.
- `/history` — recent trades with fees, PnL and Solscan links.
- **Withdraw:** /wallet → Withdraw → pick USDC or SOL → paste
  destination → amount or All → confirmation screen with the full
  address → sent, with Solscan link. One confirm = one transfer
  (double-tap safe, signature persisted before sending, unknown
  outcomes never auto-retry), rate limited (`WITHDRAW_MAX_PER_HOUR`,
  default 5/hour), every outcome audit-logged. "All SOL" keeps
  0.001 SOL back for future network fees. USDC to a wallet that never
  held USDC creates its token account automatically (~0.002 SOL rent,
  explained before sending).
- **Export key:** /wallet → Export key → strong warning → explicit
  confirm → key shown once, auto-deletes after ~60s, export
  audit-logged, decrypted key verified against the wallet address
  before showing. Pacer never asks for keys anywhere else.
- `/settings` — alerts on/off, pause/resume, default copy size, daily
  auto-copy cap, leaderboard-name opt-in, share-card options. Toggle
  buttons encode target state; stale taps are toast-only.
- **Position alerts:** background monitor (every
  `POSITION_CHECK_SECONDS`, default 60) fires once per position at
  +50%, +100% and −30% with Sell 50%/Sell all/Hold buttons, runs
  TP/SL/trailing, limit/DCA execution, and reaps stale pending trades,
  stuck executing limit orders (owner DM'd), and held auto-sell claims.
- **Copy-sell alerts:** when a followed pace-setter sells a mint you
  hold, you get a "your pace-setter sold" message with Sell all /
  Sell half / Hold. Deduped per leader trade; replayed webhooks re-run
  fan-out safely under per-user idempotency.
- **Deposit detection:** balance increases notify once; first
  observation seeds silently, decreases never notify. Toggle with
  `DEPOSIT_WATCH`.
- One armed text flow per user: starting any flow (follow, withdraw,
  custom amount, limit/DCA wizard…) disarms every other, so a pasted
  address can never land in the wrong flow. Wizards expire and check
  expiry on every tap. Global per-user rate limit: 30 updates/minute.
- Wallet keys are encrypted (AES-256-GCM) before storage. Plaintext
  keys are never stored or logged.
- Postgres storage in production (required when `WEBHOOK_URL` is set);
  in-memory dev mode without a database (wallets do NOT persist in dev
  mode — never take real deposits there).

## Not built yet

Scheduled leader-stat refresh from a PnL API (needs free API keys;
seed file is hand-refreshed until then — stats go stale within days),
token-to-token leader swap legs (ignored rather than misclassified;
see `../docs/AUDIT.md`), PIN/step-up auth (deferred, see AUDIT), and
live verification of the full round-trip with real funds (deposit →
copy → sell → withdraw, below). Hackathon application still due
before 31 December.

## Switch on trading (Vibed partner panel)

Copy/Sell buttons only place real trades after this one-time setup:

1. Go to **vibed.cards/developers** and open the **Terminal** tab.
2. Set terminal name **Pacer**, fee **0.5%**, and your **payout wallet**
   (where your share of every trade fee lands, in USDC). Vibed adds
   their own 0.2% on top — users see the total fee in the quote.
3. Copy the publishable key (starts with `pk_term_`). In Railway >
   Variables set `VIBED_TERMINAL_KEY` to it. Never paste it in chat.
   Optional: `MAX_COPY_USD` caps a single copy (default 100).
4. Redeploy, then do the **first live test with your own money only**:
   deposit ~$10 USDC + 0.02 SOL into your Pacer wallet, follow an
   active wallet, tap **Copy $10** on an alert (keep it small), and
   check: confirmation message arrives, Solscan link opens, position
   shows in `/positions`, and your fee share lands in the payout
   wallet. Then tap **Sell all** and check the receipt + USDC back in
   `/wallet`.
5. Only after that full round-trip works should anyone else deposit.

## Leader watcher setup (Helius)

This is how Pacer hears about leader buys in real time. You do this
once the bot is deployed on Railway:

1. Generate a webhook secret: `openssl rand -hex 32`
2. In Railway > Variables, set `HELIUS_WEBHOOK_SECRET` to that value.
   (Without it the webhook endpoint rejects everything — by design, so
   nobody can forge "leader bought" alerts.)
3. Create a free account at dashboard.helius.dev, copy your API key,
   and set `HELIUS_API_KEY` in Railway too.
4. Register ONE webhook watching the seed leaders with the script
   (dry-run first — it prints the payload, secret redacted, and sends
   nothing; `--apply` creates it):
   ```
   cd bot
   WEBHOOK_URL=https://<your-railway-domain> \
   HELIUS_WEBHOOK_SECRET=<your-secret> \
     npx tsx scripts/register-helius.ts            # dry run
   WEBHOOK_URL=https://<your-railway-domain> \
   HELIUS_WEBHOOK_SECRET=<your-secret> \
   HELIUS_API_KEY=<your-key> \
     npx tsx scripts/register-helius.ts --apply    # create
   ```
   After that first registration, the bot keeps the webhook's watched
   addresses synced itself (seed + every manually followed wallet) on
   follow/unfollow and at startup — no dashboard edits needed. Sync is
   best-effort and logged; it updates the existing webhook matched by
   URL and never creates a second one.
   Manual alternative: dashboard → **Webhooks → Create webhook**:
   URL `https://<your-railway-domain>/webhooks/helius`, type
   **Enhanced**, transaction types **SWAP** only, account addresses =
   the seed leaders in `leaders.seed.json`, auth header = step 1
   secret. Full detail: `../docs/LEADERS.md`.
5. Redeploy / restart the bot. Logs should say the watcher endpoint
   is live and, when configured, that webhook addresses synced.
6. Test: follow a wallet that trades often (`/follow <address>`),
   wait for their next buy over $200, and you should get a copy alert.

Notes:
- `MIN_LEADER_BUY_USD` (default 200, max 100000) controls how small a
  leader buy can be before it alerts. Tokens with under $15k liquidity
  never alert; unknown liquidity means manual alert only, never
  auto-copy.
- Replayed/duplicate webhook deliveries re-run fan-out under per-user
  idempotency — no duplicate alerts or trades.
- Split-quote swaps (part USDC, part SOL) sum both legs for the
  leader's dollar size; if a leg can't be priced the size is treated
  as unknown rather than under-reported.
- `WEBHOOK_URL` must end in exactly `/webhook`, and `DATABASE_URL`
  (a `postgres://` URL) is required whenever `WEBHOOK_URL` is set.

## Leaderboard data

`/leaders` only ranks wallets with verified stats passing the plan §5
gates (20+ closed trades, positive realized profit, active in 7 days,
median/typical hold 2+ minutes, no single trade over 60% of profit —
verified, not assumed). The shipped `leaders.seed.json` was
hand-verified on 2026-12-27 from public wallet analytics with RPC
activity cross-checks: 21 ranked, 3 watchlist (one gate unverifiable
from public pages). It loads automatically on boot; `LEADERS_FILE`
overrides the path. Stats go stale within days — refresh weekly and
before any demo (procedure in `../docs/LEADERS.md`). Scheduled refresh
needs `SOLANA_TRACKER_API_KEY` and/or `BIRDEYE_API_KEY` in Railway;
provider stubs fail plainly until then, no invented numbers.

## Secrets — read this first

Two secrets run this bot. **You** set them yourself; never paste them
in chat, never commit them to GitHub:

1. `BOT_TOKEN` — from @BotFather when you created @PacerTradeBot.
2. `WALLET_MASTER_KEY` — the key that encrypts every user's wallet key.
   Generate it once:
   ```
   openssl rand -base64 32
   ```
   ⚠️ **If you lose this key or change it after wallets exist, those
   wallets can never be opened again and any money in them is stuck
   forever.** Save a backup somewhere private (password manager /
   secure notes). Same warning for the database: back it up before
   real deposits.

## Run locally (for testing)

You need Node 24.

```
cd pacer/bot
npm install
BOT_TOKEN=<your-token> WALLET_MASTER_KEY=$(openssl rand -base64 32) npm run dev
```

Then open Telegram, go to @PacerTradeBot, send `/start`.
Without `DATABASE_URL` this is dev mode: in-memory storage, wallets do
not survive restarts. Fine for testing the screens, not for real
money.

Useful commands:
- `npm test` — run the test suite (231 tests, mocked RPC/fetch)
- `npm run typecheck` — check the TypeScript
- `npm run build` then `npm start` — production-style run

## Deploy on Railway (the real launch path)

1. Push this repo to GitHub (private repo is fine).
2. On railway.app: **New Project → Deploy from GitHub repo**, pick the
   repo. If the repo root is the whole `pacer/` folder, set the
   service **Root Directory** to `bot`.
3. In the project, **New → Database → PostgreSQL**. Railway creates a
   `DATABASE_URL` for it.
4. Open the bot service → **Variables** and add:
   - `BOT_TOKEN` = your BotFather token
   - `WALLET_MASTER_KEY` = your generated key (see above — back it up!)
   - `DATABASE_URL` = reference the database service's variable
5. Deploy. Railway builds with `npm run build` and starts with
   `npm start` (see `railway.json`). Check the deploy logs say
   `Storage: Postgres (wallets persist).`
6. Open @PacerTradeBot in Telegram, send `/start`. You should get
   your wallet address. Send `/wallet` to see balances.
7. Optional later: generate a Railway domain for the service and set
   `WEBHOOK_URL=https://<your-domain>/webhook` (exact `/webhook` path;
   `DATABASE_URL` is required in webhook mode) plus a random
   `WEBHOOK_SECRET` (`openssl rand -hex 32`) to switch from polling
   to webhook mode. Polling works fine to start.

No domain purchase needed — Railway's subdomain is enough.

## Safety rules baked in

- Bot wallet = small trading balance only. The bot says so everywhere.
- Pacer never asks for seed phrases or main-wallet keys.
- Secrets come only from environment variables; error messages never
  print them.
- Before inviting real users with real deposits: database backups on,
  master key backed up, and the live round-trip above verified.
- Bot works in private chats only — wallet screens and key export can
  never land in a group.
