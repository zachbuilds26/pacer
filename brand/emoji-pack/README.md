# Pacer custom emoji pack (own artwork)

100×100 transparent PNGs, ready to upload as a Telegram custom emoji
pack so Pacer owns its icons instead of borrowing public-pack IDs
(current IDs + sources: `bot/src/icons.ts`).

- `usdc.png` — blue dollar coin (generic, nominative)
- `sol.png` — slanted gradient bars (abstract Solana colours)
- `buy.png` — pace-green disc, white triangle up
- `sell.png` — red disc, white triangle down

## Upload (Emmanuel, ~5 min, needs Telegram Premium to create/use)

1. Open **@Stickers** in Telegram → `/newemojipack`
2. Name it e.g. `Pacer Icons`, short name e.g. `pacer_icons`
3. Send each PNG as a **file** (not photo), assign fallback emoji:
   usdc → 💲, sol → 💲, buy → 🔼, sell → 🔽
4. `/publish`, then send yourself each emoji in a chat and forward the
   message to any "get emoji id" flow — or simpler: tell Muse the
   pack short name and the IDs get read via Bot API `getStickerSet`
   once the bot token is deployed.
5. Paste the 4 IDs into `bot/src/icons.ts` (only place they live),
   set `CUSTOM_EMOJI=on` in Railway. Done — one config change.

Note: creating/using custom emoji requires Telegram Premium on the
bot owner's account for bot messages in private/group chats (Bot API
rule). Viewers do not need Premium to see them.
