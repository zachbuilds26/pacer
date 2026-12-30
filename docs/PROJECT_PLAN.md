# Pacer — Full Project Plan

**Follow the pace-setters.**
Copy trades from proven Solana traders, from Telegram, in dollars, in chat only.

- Locked decisions: name **Pacer** ($PACE), idea = Copy the Proven,
  form = Telegram chat only (no mini app), wallet model = **bot trading
  wallet** (Way 1). All locked by Emmanuel on 2026-12-27.
- Hackathon: Vibed Hackathon, vibed.cards/hackathon. $25,000 total USDC
  across four tracks (per-track split not stated). Track: **Social trading**.
- Deadlines (year not printed on site; read as 2026/2027):
  applications close **Thursday 31 Dec 2026**; building, submissions and
  voting end **Thursday 7 Jan 2027, end of day UTC** (= 5:59 PM CST
  America/Merida). Offbook (BNB) is due Fri 15 Jan 2027, so Pacer must be
  submitted by Jan 7 without eating Offbook's final week.

---

## 1. Product in one page

### Problem
Telegram trading groups are full of unverified calls. Copy-trading bots
(the leading bots) make you deposit SOL into a bot wallet, charge ~1% per
trade, and give you no honest way to know which wallets are actually good.
Beginners think in dollars, not SOL.

### Solution
Pacer watches proven Solana traders. When one buys, you get a Telegram
message with the token, the size, safety context, and Copy buttons in
dollars. Tap once, trade executes through the Vibed white-label trading
terminal, position is tracked in chat with sell buttons and alerts.

### Why it can win
1. Judges test it in under a minute: follow a wallet, get alert, tap
   Copy $10, see position, tap Sell. No new screen to learn.
2. Exactly the Social trading track: copy trading + signals + community.
3. Real-user loop: leaderboard makes traders want to be ranked; copiers
   come back daily because alerts arrive daily.
4. Business after hackathon: ~0.5% fee on every trade, paid in USDC to
   Emmanuel's payout wallet in the same transaction (Vibed terminal fee
   is settable 0–1.8%, Vibed adds 0.2%).
5. Honest ranking angle: rank by realized profit, consistency and
   copyability, not by one lucky 100x. Publish the scoring formula.

### Non-goals for v1 (do not build)
- No mini app, no web terminal of our own (hosted Vibed link only as backup).
- No perps, no limit/DCA orders, no sniping, no multi-chain.
- No AI signals, no "agent" anything. Real wallets, real receipts.
- No custody of savings: bot wallet is a small trading balance only.

## 2. User experience (chat only)

### Commands
- `/start` — welcome, create trading wallet, show deposit address, main menu
- `/wallet` — balance (USDC + SOL for fees), deposit address, withdraw, export key
- `/leaders` — leaderboard of proven traders (7d / 30d), tap to follow
- `/follow <wallet>` — follow any wallet by address
- `/following` — who you follow, pause/unfollow, copy settings per wallet
- `/positions` — open positions with live PnL and Sell buttons
- `/history` — past copied trades with receipts (entry, exit, PnL, tx links)
- `/settings` — default copy size, max per trade, alerts on/off, auto-copy
- `/help` — plain-words explanation, fees, risks, support link

### Core flows
1. **Onboard:** /start → wallet created → "Deposit USDC to this address.
   Also send a little SOL (0.02+) for network fees. Only deposit what you
   trade with." → balance detected → "You're live. Pick a pace-setter."
2. **Follow:** /leaders → tap wallet → see stats card (realized PnL 30d,
   win rate, trades, worst drawdown, avg hold time, followers) → Follow.
3. **Copy alert:** "🏃 Pace-setter 7xKz…9f bought $2,400 of $TOKEN at
   $180k mcap. Liquidity $62k. Top holder 8%. Their 30d: +$18.4k, 41% win
   rate." Buttons: Copy $10 / $25 / $50 / Custom / Skip / Chart.
   Alert expires after 20 minutes or if price moved >15% from their entry
   (button then shows "Too late — price moved", teaching honesty).
4. **Trade executed:** "✅ Copied $25 of $TOKEN at $186k mcap. Fee $0.13.
   Tx: solscan link." Buttons: Sell 50% / Sell all / Set alert.
5. **Position alerts:** +50% / +100% / −30% messages with sell buttons.
   If the pace-setter sells, alert: "Your pace-setter sold 80% of $TOKEN.
   Sell yours?" Buttons: Sell all / Sell half / Hold.
6. **Withdraw:** /wallet → Withdraw → enter address + amount → confirm
   button → sent. Export private key behind a warning + confirm step.

### Auto-copy (stretch, only if manual copy is rock solid)
Per followed wallet: auto-copy on/off, fixed $ size, daily cap, min
liquidity filter, max mcap filter, copy-sell on/off. Default OFF.
Kill switch: `/pause` stops all auto-copy instantly.

## 3. Architecture

One TypeScript service (Node 22, grammY) + Postgres + Redis (queue/cache).
Deploy on a small VPS/container host (Railway/Fly/Hetzner class, ~$5–20/mo)
with HTTPS webhook for Telegram. Long polling only for local dev.

```
Telegram user
   │  messages/buttons (webhook)
   ▼
Pacer bot service (grammY)
   ├── Wallet service      create/encrypt keys, balances, withdraw, export
   ├── Watcher             Helius webhooks for followed wallets' swaps
   ├── Leaderboard job     periodic PnL scoring of candidate wallets
   ├── Trade executor      Vibed Terminal API quote → build → sign → submit
   ├── Position tracker    price polling, TP/SL alerts, copy-sell alerts
   └── DB (Postgres) + Redis queue for alerts/trades (idempotent jobs)
External:
   ├── Vibed Terminal API   market data + trade building + fee split
   ├── Helius              RPC + enhanced webhooks (swap detection)
   ├── Solana Tracker / Birdeye  wallet PnL + token data for leaderboard
   └── DexScreener         fallback token price/liquidity (free)
```

### Why these choices
- grammY: current, TypeScript-first Telegram framework; webhook in prod.
- Helius webhooks: parsed swap events pushed to us, 1 credit/event,
  up to 100k addresses/webhook; free tier 1M credits/mo is enough to start.
  Polling wallets would burn credits and add latency.
- Solana Tracker: wallet PnL + top-trader leaderboard endpoints; free tier
  2,500 req/mo for dev, Advanced €50/mo for 200k req when needed.
  Birdeye free tier (30k CU) as backup PnL source. Verify pricing before
  paying; cache aggressively, leaderboard refreshes are periodic, not live.
- Postgres: users, wallets, follows, alerts, trades, positions must survive
  restarts. Redis/BullMQ-style queue: alert fan-out and trade execution
  must be idempotent (a double-tap must never double-buy).

### Data model (minimum tables)
- `users` (telegram_id, username, created_at, settings json)
- `wallets` (user_id, pubkey, encrypted_secret, created_at)
- `leaders` (wallet, label, stats json, score, updated_at, source)
- `follows` (user_id, leader_wallet, copy_size_usd, auto_copy, caps, filters)
- `leader_trades` (leader_wallet, mint, side, usd, mcap_at_trade, tx, at)
- `alerts` (user_id, leader_trade_id, status, expires_at)
- `trades` (user_id, mint, side, usd_in, tokens, fee_usd, tx, status,
  idempotency_key, source_alert_id)
- `positions` (user_id, mint, tokens, cost_usd, opened_at, status)
- `events` (audit log: deposits, withdrawals, exports, admin actions)


## 4. Wallet & key security (highest-risk part — build first, carefully)

Way 1 means Pacer holds signing keys for user trading wallets. This is
the leading-bots model and the whole product's trust rests on it.

Rules:
1. Generate a fresh Solana keypair per user server-side. Never import a
   user's main wallet key. Never ask for seed phrases, ever.
2. Encrypt each secret key at rest with envelope encryption: per-wallet
   data key wrapped by a master key that lives only in a secret manager /
   host env, never in the repo or DB. Use a vetted library (libsodium /
   age-style), no home-rolled crypto.
3. Decrypt only in memory at signing time, in the trade executor process.
   Keys never appear in logs, errors, analytics, or Telegram messages
   (except explicit user export flow with warnings).
4. Withdrawals: only to an address the user enters + confirms in chat;
   rate-limit; alert user on every withdrawal/export. Consider a PIN or
   Telegram-account-age check before first withdrawal/export.
5. Hot-wallet messaging everywhere: "Deposit only what you trade with.
   This is not a savings wallet." Cap suggested deposit in onboarding.
6. Backups: encrypted DB backups, tested restore. Losing the DB = losing
   user keys = losing user funds. Backup before first real deposit.
7. Admin access: least privilege, 2FA on host/GitHub/DB, no shared logins.
   Audit log for every admin action.
8. Incident plan: if compromise is suspected — pause trading (`/pause`
   global), rotate master key, notify users in-bot + X, publish what
   happened. Write this before launch, not during an incident.
9. Security review pass before public launch: dependency audit, webhook
   secret verification (Telegram + Helius), input validation on every
   address/amount, idempotency on every money-moving action.

Honest limit: a hackathon build cannot match the leading bots' security maturity.
Mitigate by small-balance positioning, withdraw-anytime, export-key, and
transparent messaging. Do not market Pacer as "safe" or "non-custodial".

## 5. Leaderboard: who is a "pace-setter"?

This is the product's brain and its honesty claim. Garbage leaderboard =
garbage product.

### Candidate sources
- Solana Tracker top-traders / wallet PnL endpoints; Birdeye wallet PnL.
- Wallets users follow manually that perform well (promote if they qualify).
- Hand-curated seed list at launch (verify each wallet manually).

### Scoring (publish this formula in-bot and in submission)
Rank on 30-day window, minimum activity gates first:
- Gates: ≥20 closed trades, active in last 7 days, realized PnL > 0,
  median hold time ≥ 2 minutes (filters sniper bots users can't copy),
  no single trade > 60% of total profit (filters one-lucky-coin wallets).
- Score inputs: realized PnL (log-scaled), win rate, profit factor,
  worst drawdown, consistency (profitable weeks), copyability (how much
  price typically moves in the 5–30s after their buy — if followers
  always get a much worse price, rank down).
- Show the receipts on every leader card: realized PnL, win rate, trade
  count, worst loss, last trade. Never show unrealized-only profit as
  the headline. Past performance disclaimer on every card.

### Anti-gaming
- Exclude wallets that mostly trade tokens they deployed / wash patterns
  (same counterparties, instant round-trips).
- Recompute daily; leaders who stop performing fall off publicly.
- Label leaders by shortened address unless they claim a name (claim flow
  = sign a message with the wallet; post-hackathon).

## 6. Trade detection & execution

### Detection
- Helius enhanced webhook subscribed to all followed leader wallets,
  transaction type SWAP. On event: parse leader, mint, side, USD size,
  price/mcap at trade; dedupe by tx signature; store `leader_trades`.
- Filters before alerting: min leader buy size (e.g. ≥$200, else noise),
  token liquidity floor (e.g. ≥$15k), ignore stablecoin-to-stablecoin
  swaps, ignore buys of tokens the leader just deployed (insider risk)
  unless labelled as such.
- Fan-out via queue: one alert per follower, respecting their settings
  (min/max, paused, already holding). Target alert latency < 10s from
  leader tx landing; measure and log it — speed is a feature.

### Execution through Vibed Terminal API
Base `https://vibed.cards/api/v1/terminal`, header `x-vibed-key: pk_term_…`
(publishable key from partner panel; still keep server-side in our bot).
1. `POST /quote` {wallet, mint, side:"buy", usd} → show expected tokens,
   fee, min received. Buys pay USDC ($1–$10,000), sells pay out USDC.
2. `POST /build` same body → unsigned transaction (base64) + fingerprint.
3. Sign with user's bot-wallet key in executor process. Do not modify tx.
4. `POST /submit` {wallet, mint, signed_transaction, fingerprint} →
   signature; confirm on-chain; record trade + position; message user
   with Solscan link.
- Set Pacer fee in partner panel: start **0.5%** (Vibed adds 0.2%, total
  0.7% vs leading bots ~1%). Fee lands in payout wallet per trade.
- Open questions for Vibed support (ask before building execution):
  slippage control on quote/build, priority fees, which DEXes/routes,
  token support (new pump.fun tokens? stocks?), rate limits, test mode
  for terminal, hosted terminal deep-link format for a specific mint.
- Failure handling: quote expired / price moved / insufficient USDC or
  SOL / tx failed → plain-words message, no partial state, safe retry
  with new quote. Idempotency key per tap so double-taps can't double-buy.
- Pre-trade checks: USDC balance ≥ copy size + fee buffer; SOL balance
  ≥ ~0.01 for network fees; warn + top-up instructions if not.

### Positions & exits
- Track cost basis per position; poll prices (Vibed tokens endpoint /
  DexScreener) every 30–60s for open positions only.
- Alerts at +50%, +100%, −30% (configurable later). Sell buttons:
  25% / 50% / 100%. Copy-sell alert when leader sells.
- Receipt after exit: entry, exit, PnL $, PnL %, hold time, tx links.
  Shareable PnL card image (stretch; great for X/community votes).

## 7. Token: $PACE

Hackathon requires each project built on a Solana token (launch on Vibed
launchpad or bring existing). Plan:
- Launch $PACE on Vibed launchpad once product demo works (check launch
  fee first; needs USDC, no SOL per site).
- Utility, simple and real: hold $PACE → lower Pacer fee (e.g. 0.5% →
  0.25%); top leaders/copiers earn $PACE rewards weekly. No promises of
  returns, no "investment" language anywhere.
- Token is seasoning, not the meal: product must make sense with $PACE
  at zero. Judges reward real users/usage first.


## 8. Build schedule (Dec 27 → Jan 7)

Solo build with Muse; Emmanuel decides, tests, and owns accounts/keys.
Daily rule: end each day with something testable in Telegram.

- **Sun Dec 27 (today):** Lock plan. Check @PacerTradeBot + X handle +
  domain availability. Create BotFather bot. Sign up Vibed partner panel,
  set terminal name Pacer, fee 0.5%, payout wallet. Ask Vibed support the
  open questions in §6. Draft hackathon application text.
- **Mon Dec 28:** Repo + skeleton: grammY bot, /start, Postgres schema,
  wallet creation + encryption, deposit address + balance check.
- **Tue Dec 29:** Vibed execution spike: quote/build/sign/submit a real
  $5 trade from a test bot wallet. This is the riskiest integration —
  prove it before building anything pretty. Deposit detection + withdraw.
- **Wed Dec 30:** Leaderboard v1: seed leader wallets, PnL fetch + scoring,
  /leaders + follow/unfollow. Helius webhook receiving leader swaps.
- **Thu Dec 31:** **Submit hackathon application (deadline).** Copy alert
  flow end-to-end in a private test: leader buy → alert → Copy $10 →
  position. Fix what breaks.
- **Fri Jan 1:** Positions, sell buttons, PnL alerts, copy-sell alerts,
  /history receipts. Settings + pause. Error messages in plain words.
- **Sat Jan 2:** Hardening: idempotency, rate limits, webhook secrets,
  backups, audit log, security pass (§4). Invite 5–10 real testers.
- **Sun Jan 3:** Tester feedback fixes. Auto-copy only if manual flow is
  flawless. PnL share card if time.
- **Mon Jan 4:** Public soft launch: X post + Telegram groups. Leaderboard
  refresh job automated. Watch latency/errors live.
- **Tue Jan 5:** Growth push: group demos, leader spotlights, vote asks.
  Launch $PACE if product is stable and launch fee is acceptable.
- **Wed Jan 6:** Submission assets: live bot link, repo, short demo video,
  write-up with real metrics (users, follows, trades, volume, fees).
- **Thu Jan 7:** Submit early in the day (deadline end of day UTC).
  Keep bot monitored through voting close. Do not ship risky changes.

Buffer rule: if execution spike (Dec 29) fails, fallback is alert +
hosted-terminal link buttons (Way 2) so there is always a submittable
product. Decide by Dec 30, not Jan 6.

## 9. Getting real users (judging criterion #1)

- Seed leaders people already watch; post their receipts daily on X
  ("Pace-setter of the day: +$X realized, copy them in Pacer").
- Telegram trading groups: offer free leader alerts for the group;
  every group install is distribution. No spam — ask admins first.
- First-50-users care: Emmanuel personally onboards, watches every
  failed trade, fixes same day. Small and real beats big and fake.
- Metrics to track + publish in submission: users, funded wallets,
  follows, alerts sent, copies executed, volume, fees earned, alert
  latency, repeat users. Honest numbers, even if small.
- Community Choice: shareable PnL cards + leaderboard screenshots give
  users something to post; ask for votes only after they have used it.

## 10. Costs (keep near zero until revenue)

- Hosting: ~$5–20/mo on Railway/Vercel-class platforms. No domain
  purchase (Emmanuel, 2026-12-27): use platform subdomains
  (e.g. pacer.vercel.app / Railway domain) for any website/webhook.
- Helius: free tier to start (1M credits/mo); Developer $49/mo only if
  webhook/RPC volume demands it.
- Solana Tracker: free 2,500 req/mo to start; Advanced €50/mo only when
  leaderboard refresh volume demands it. Birdeye free tier as backup.
- Test funds: ~$50–100 USDC + 0.1 SOL for real-trade testing. Emmanuel
  is capital-constrained: no borrowing, no user funds used for testing,
  test only with own small amounts.
- $PACE launch fee on Vibed: unknown — check before committing.
- Revenue: 0.5% of copy volume. Break-even at ~$4k/mo volume on $20 costs.

## 11. Risks & compliance

- **Custody/security:** see §4. Biggest risk by far. Small balances,
  encryption, backups, incident plan, no "safe/non-custodial" claims.
- **Users lose money copying:** memecoins go to zero; leaders can dump
  on copiers. Mitigate: honest stats, liquidity floors, expiry on stale
  alerts, position alerts, plain risk warnings, never promise profit.
- **Leader manipulation:** wallets trading to be copied / insider tokens.
  Mitigate: anti-gaming filters (§5), deployer-buy labels, delisting.
- **Regulation/geo:** copy trading + custody may be restricted in some
  places (some leading bots exclude US/EU). Add terms + risk disclosure in-bot,
  geo-block if advised, get proper advice before scaling revenue.
- **Platform dependency:** Vibed terminal uptime/support/fees, Helius,
  Telegram. Mitigate: fallback price sources, hosted-terminal link,
  status messages in-bot when execution is degraded.
- **Hackathon unknowns:** prize split, acceptance timing, demo-day
  format, token-launch cost. Ask Vibed support early; don't assume.
- **Time:** Offbook due Jan 15. Pacer scope is frozen at §2; anything
  extra goes to post-hackathon list (§13).

## 12. Testing checklist (before real users)

- [ ] Deposit USDC + SOL detected; balances correct; low-SOL warning works
- [ ] Copy buy $5/$10/$50 executes; fee correct; Solscan link valid
- [ ] Double-tap Copy = one trade only; expired alert cannot execute
- [ ] Sell 25/50/100% works; position + receipt PnL math correct
- [ ] Leader sell → copy-sell alert; price alerts fire once, not spammed
- [ ] Withdraw to external wallet; export key warning flow; wrong-address
      confirmation step
- [ ] Bot restart mid-trade: no lost/duplicated trades; queue resumes
- [ ] Helius webhook replay/duplicate events deduped by signature
- [ ] Rate limits: user spam, alert storms, API 429s handled gracefully
- [ ] Backup restore test on a fresh DB before first public deposit

## 13. After the hackathon

1. Auto-copy with caps/filters (if not shipped), copy-sell automation.
2. Leader claim profiles + revenue share for leaders who bring copiers.
3. Group mode (Receipts idea): bot in alpha groups, call tracking.
4. Own-wallet mode (Way 2) for users who refuse bot wallets.
5. Better scoring: copyability simulation, drawdown-aware ranking.
6. $PACE fee tiers + weekly rewards, only with real volume behind it.

## 14. Decisions log

- 2026-12-27: Trading terminal over cards. Idea 2 (Copy the Proven)
  over Receipts/Dollar Baskets/League. Name Pacer locked.
  Chat only, no mini app. Wallet model Way 1 (bot trading wallet).
- Open: bot username/X/domain, fee final % (0.5% proposed), $PACE
  launch timing/cost, auto-copy in v1 or stretch, application text.
