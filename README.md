# 🏃 Pacer

**Follow the pace-setters.**

Pacer is a Telegram copy-trading bot for Solana. It ranks proven traders by
their real, realized track record — then alerts you the moment one of them
buys, so you can copy the trade in dollars with a single tap, right inside
the chat.

No charts to read. No seed phrases to paste into websites. No mini app.
Just chat, buttons, and receipts.

- 🤖 Bot: [@PacerTradeBot](https://t.me/PacerTradeBot)
- 📈 Trading terminal: [vibed.cards/t/pacer](https://vibed.cards/t/pacer)
- 🏆 Built for the [Vibed hackathon](https://vibed.cards/hackathon) — Social trading track

---

## How it works

1. **Start** — `/start` creates your Pacer trading wallet (new users get a
   short branded welcome animation; it never blocks the welcome if sending
   it fails). Deposit a small amount of USDC plus a little SOL for network
   fees.
2. **Follow** — `/leaders` shows pace-setters ranked by an honest,
   published score. Tap **Follow** on the ones you trust, or `/follow` any
   Solana wallet yourself.
3. **Copy** — when a pace-setter buys, Pacer messages you with
   **[Copy $10] [Copy $25] [Copy $50] [Skip]** buttons.
4. **Exit** — Pacer watches your position and alerts you at +50%, +100%,
   and −30%, and again when your pace-setter sells. Sell half or all in
   one tap.
5. **Withdraw** — send USDC or SOL back to your own wallet anytime, or
   export your key and take full control.

**Or trade anything yourself:** paste any token's contract address in the
chat and Pacer shows a token card with Buy/Sell buttons in dollars,
without leaving Telegram.

Every trade executes through the [Vibed](https://vibed.cards) trading
terminal. Buys are priced in dollars and pay out in dollars.

## Features

### Copy alerts

- When a followed wallet buys, followers get a Telegram alert with the
  leader's size, token, and market cap, plus **Copy $10 / $25 / $50**
  (your saved default leads) and **Skip**. Alerts expire after 20 minutes —
  a stale signal is never presented as fresh.
- Noise filters: leader buys below a minimum size don't alert, tokens with
  under $15k known liquidity never alert, buys whose dollar size can't be
  verified don't alert, and webhook deliveries older than 10 minutes are
  recorded but never alerted.
- When a followed wallet sells a token you hold, you get a copy-sell alert
  with Sell all / Sell half / Hold. Tiny "dust" sells don't trigger it.

### Auto-copy and auto copy-sell (off by default)

- Per followed wallet, you can opt in to **auto-copy**: Pacer copies their
  buys automatically at your chosen amount (or your default size), under a
  daily cap you set (UTC day). Every auto trade sends a receipt.
- **Auto copy-sell %**: when that leader sells, Pacer sells your chosen
  percentage of your position — or matches the leader's estimated exit
  percentage. If the leader's sell size can't be verified, or it's dust,
  you get a manual alert instead; automation never guesses.
- If a token's liquidity is unknown, auto-copy stands down and you get a
  manual alert. Stale signals (older than 10 minutes) never auto-sell.
- Guards are re-checked inside the trade lock at execution time: pausing,
  switching automation off, or hitting the daily cap stops a queued auto
  trade. ⏸ **Pause stops ALL automation and alerts**; manual Sell and
  Withdraw always work.

### Paste-CA manual trading

- Paste any token's contract address (or `/buy <CA>`) for a token card:
  price, 24h change, market cap, liquidity, your USDC balance, and your
  position/PnL if you hold it.
- **Buy $10 / $25 / $50 / custom** and **Sell 50% / all**, in USDC only,
  with per-trade caps. Card buttons are bound to a server-side intent, so
  a double-tap is one trade and nobody else can tap your card.

### Chart cards

- Token cards carry a real candle chart card with **1h / 4h / 1D**
  timeframes and refresh. If there isn't enough market data, Pacer says
  the chart is unavailable instead of drawing something fake.

### Safety score

- Every token card shows a 🛡 safety check: liquidity, liquidity vs market
  cap (exit depth), pool age, 24h price move, and 24h volume.
- Unknown data is shown as unknown — never as green. Green means "fewer
  red flags in these checks", never "safe". Holder concentration is not
  checked and is never implied.

### Leader receipts and ranking

- 21 ranked pace-setters plus 3 watchlist wallets (profitable and active,
  but one check unverified — clearly labelled unranked, higher risk).
- Ranking gates first: 20+ closed trades, positive realized profit, active
  in the last 7 days, median hold at least 2 minutes (no uncopyable
  snipes), and no single trade over 60% of total profit. Realized profit
  only — paper gains don't count.
- The 0–100 score (profit, win rate, profit factor, drawdown, consistency,
  copyability) is published in [`bot/src/leaders.ts`](bot/src/leaders.ts).
  🧾 Receipts show each leader's verified record and recent stored trades.

### Top Pacers

- 🏆 Pacer users ranked by **realized** profit from confirmed sells only.
  Your name shows only if you opt in; otherwise a shortened wallet.

### Share / PnL cards

- 📸 Share cards for open-position PnL and trade receipts. You choose what
  they show: wallet, profit in $, profit %, entry vs current price.
  Closed positions use the sell-receipt card.

### Take-profit / stop-loss / trailing

- Per position: auto-sell everything at your take-profit %, stop-loss %,
  or trailing drop-from-peak %. Rules are re-checked at execution; pausing
  stops them. Receipt on every execution.

### Limit buys

- 🎯 Buy automatically if a token dips to your market-cap or price target
  (presets are priced off a fresh market fetch, never a stale card).
  Orders expire when you say so, claim atomically before executing, and a
  failed limit is never retried at a different price.

### DCA plans

- 🔁 Daily or weekly automatic buys up to a total cap and/or buy count you
  set. Slots missed while paused or failed are skipped, never caught up.
  Pause or cancel anytime; the plan state is re-checked inside the trade
  lock, so cancelling stops a queued buy.

### Withdraw and export

- Withdraw USDC or SOL to any address: full destination shown on a
  confirmation screen, rate-limited, double-tap-proof, audit-logged.
  "All SOL" keeps a small buffer for future fees; sending USDC to a wallet
  that never held it creates its token account (~0.002 SOL rent, explained
  before sending).
- Export your private key behind a strong warning and explicit
  confirmation; the key is shown once, auto-deletes, and the export is
  audit-logged. Pacer never asks for your key or seed phrase anywhere else.

### Settings

- ⚙️ Alerts on/off, pause/resume, default copy size, daily auto-copy cap,
  leaderboard name opt-in, and share-card options. Toggle buttons encode
  their target state, so tapping a stale button can never flip a setting
  back by accident.

## Fees

Traders pay **0.7% per trade** (0.5% Pacer + 0.2% Vibed). The exact fee is
shown on every confirmation, taken from the live quote, never assumed.
Solana network fees and token-account rent are separate and small.

## Commands

| Command | What it does |
| --- | --- |
| `/start` | Create your trading wallet |
| `/wallet` | Balances, deposit address, withdraw, export key |
| `/leaders` | Ranked pace-setters |
| `/follow <wallet>` | Follow any Solana wallet |
| `/following` | Who you follow + automation |
| `/buy <CA>` | Token card for any contract address (or just paste it) |
| `/positions` | Open positions with live PnL + sell buttons |
| `/limits` | 🎯 Limit buy orders |
| `/dca` | 🔁 DCA plans |
| `/history` | Your trade receipts |
| `/settings` | Alerts, pause, defaults, share options |
| `/pause` / `/resume` | Stop / restart automation + alerts instantly |
| `/help` | Plain-words explanation of features, fees, and risks |

## Safety, honestly

Pacer wallets are **hot wallets** — the bot holds an encrypted key so copy
trades can execute instantly in chat. That is a real trust tradeoff, so
Pacer is built around it:

- Keys encrypted at rest (AES-256-GCM), decrypted only in memory at the
  moment of signing, never logged, never sent anywhere
- Withdraw and export available at all times — your exit is never locked
- Quotes are bound to what you authorized: a buy that would spend more
  than your size (beyond a 1% tolerance), or return less than 90% of the
  quoted minimum, is rejected before signing; built transactions are
  inspected and plain SOL transfers / token approvals are refused
- The transaction signature is recorded before submission, and the
  submitted signature must match the signed one — mismatches and unknown
  outcomes are never auto-retried
- Double-tap-proof trades and withdrawals; stale orders and claims are
  reaped by the monitor instead of hanging forever
- Rate limits, audit events, confirmation screens showing the full
  destination before money moves
- Plain-words warnings everywhere: **deposit only small trading amounts,
  never savings**

Copy trading can lose money. Coins can go to zero. A pace-setter's past
performance does not guarantee future results. Automation spends real
money without asking once you switch it on. This is not financial advice.
See [`SECURITY.md`](SECURITY.md) and [`docs/AUDIT.md`](docs/AUDIT.md) for
the security model and known limits.

## Architecture

```
Telegram chat ──► Pacer bot (grammY, TypeScript) ──► Vibed Terminal API
                       │                              (quote/build/submit)
                       ├── Postgres (users, wallets, follows,
                       │             positions, trades, audit events)
                       ├── Helius webhooks (pace-setter swap detection;
                       │   watched addresses synced = seed + followed)
                       └── Monitor (PnL/deposit alerts, TP/SL, limit/DCA,
                                    stale-order reaper)
```

- **Runtime:** Node 24, TypeScript, [grammY](https://grammy.dev)
- **Chain:** Solana via `@solana/web3.js`; SPL transfers hand-built and
  unit-tested
- **Execution:** Vibed Terminal API — quote → build → sign → submit, with
  quote binding and instruction inspection before signing
- **Data:** Helius enhanced webhooks; DexScreener enrichment
- **Hosting:** Railway (bot + Postgres), webhook mode

## Repository layout

```
bot/            Telegram bot (the product)
  src/          bot, watcher, execution, monitor, store, crypto
  test/         231 tests, mocked RPC/fetch — no live calls
docs/           project plan, build status, audit notes
brand/          logo and identity assets
research/       wallet research notes
```

## Development

```bash
cd bot
npm install
cp .env.example .env   # fill in your own values — never commit .env
npm run typecheck
npm test
npm run dev
```

Required environment variables are documented in
[`bot/.env.example`](bot/.env.example). Secrets belong in your host's
variable store (e.g. Railway), never in this repository.

## Roadmap

- [x] Trading wallets, balances, deposit detection
- [x] Leaderboard scoring with anti-gaming gates
- [x] Pace-setter watcher + copy alerts
- [x] One-tap copy execution via Vibed terminal
- [x] Positions, PnL alerts, copy-sell alerts
- [x] Withdrawals, key export, settings, pause
- [x] Real pace-setter seed (hand-verified 2026-12-27, docs/LEADERS.md)
- [x] Paste-CA manual trading, chart cards, safety score, share cards
- [x] Auto-copy / auto copy-sell %, TP/SL/trailing (off by default)
- [x] Limit buys + DCA plans (off by default, pause kills execution)
- [ ] Scheduled pace-setter data refresh (free API keys)
- [ ] $PACE token utility (fee discounts, rewards)

## License

All rights reserved. Built by [zachbuilds26](https://github.com/zachbuilds26).
