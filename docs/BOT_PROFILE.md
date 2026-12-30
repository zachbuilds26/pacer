# Pacer — Telegram Bot Profile (BotFather)

Everything a new user sees **before** tapping Start: description picture,
description text, short description, and the ☰ command list.
Brand: near-black `#0B0F0C`, pace green `#22D39A`, volt `#A6FF3E`;
Montserrat ExtraBold for display text, Josefin Sans for small text.

## 1. Description picture

File: `brand/final/pacer-description.png` (1280×720 PNG; Telegram
recommends 640×360, this is a clean 2× render of the same ratio).
Shows the comet logo, PACER wordmark, tagline, and six feature lines.

Set it: @BotFather → `/mybots` → @PacerTradeBot → **Edit Bot** →
**Edit Description Picture** → send the PNG as a photo.

## 2. Short description (About text, ≤120 chars — this one is 101)

Set it: @BotFather → `/setabouttext` → @PacerTradeBot → paste:

```
Follow the pace-setters 🏃 Copy trades in dollars, right in Telegram. Auto-copy, charts, TP/SL + more.
```

## 3. Description (≤512 chars — this one is 487)

Shown on the empty-chat screen above the Start button, under the
description picture. Set it: @BotFather → `/setdescription` →
@PacerTradeBot → paste:

```
🏃 Pacer — Follow the pace-setters

Copy trades from proven Solana traders, in dollars, right in Telegram.

• 🏃 Ranked pace-setters with 🧾 receipts — tap Copy $10/$25/$50
• 🤖 Auto-copy + auto copy-sell, with caps you control
• 🪙 Paste any contract address: chart card + Buy/Sell in chat
• 🎯 Take-profit, stop-loss, trailing sell, limit buys, DCA
• 📸 PnL share cards · 🏆 Top Pacers board

Fees: 0.7% per trade total. Hot trading wallet — small balances only, withdraw anytime.

Tap Start 👇
```

Fee honesty: 0.7% total per trade = 0.5% Pacer + 0.2% terminal
provider, as set in the partner panel. If the partner fee ever
changes, update this text in the same change.

## 4. Commands (☰ list) — checked, no BotFather action needed

The bot sets its own command list on every boot
(`setMyCommands(BOT_COMMANDS)` in `bot/src/index.ts`), so the ☰ menu
always matches the code. Current list (17 commands, verified against
`bot/src/bot.ts` `BOT_COMMANDS` on 2026-12-27):

| Command | Description shown |
|---|---|
| `/menu` | 🏠 Main menu — every Pacer button |
| `/start` | 🏃 Start Pacer and get your trading wallet |
| `/wallet` | 👛 Your wallet, balance and deposit address |
| `/leaders` | 🏃 Proven traders + 🧾 receipts |
| `/top` | 🏆 Top Pacers — realized profit board |
| `/follow` | 👀 Follow a wallet: /follow \<address\> |
| `/buy` | 🪙 Trade a token: /buy \<contract address\> |
| `/following` | 👥 Wallets you follow |
| `/positions` | 📊 Your open positions with Sell buttons |
| `/limits` | 🎯 Limit buy orders |
| `/dca` | 🔁 DCA plans (daily/weekly auto-buys) |
| `/history` | 🧾 Past trades and receipts |
| `/settings` | ⚙️ Copy size, auto cap, alerts, pause |
| `/pause` | ⏸ Pause alerts + all automation |
| `/resume` | ▶️ Resume alerts |
| `/cancel` | ✖️ Cancel what you're doing |
| `/help` | ❓ How Pacer works, fees and risks |

Admin commands (`/stats`, `/whoami`) are deliberately not listed.

## 5. Profile photo (avatar)

File: `brand/final/pacer-avatar.png` (1024×1024, circle-crop safe).
Set it: @BotFather → `/setuserpic` → @PacerTradeBot → send as photo.
