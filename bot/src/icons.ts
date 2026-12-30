/**
 * Premium custom-emoji icon system (leading-bots-class message design).
 *
 * How leading trading bots get real USDC/SOL logos and buy/sell icons
 * into Telegram messages: Telegram *custom emoji*. In message text they
 * are `<tg-emoji emoji-id="…">fallback</tg-emoji>` entities (HTML parse
 * mode); on inline buttons they are the `icon_custom_emoji_id` field
 * shown before the label, optionally with a coloured `style`
 * ("success" green / "danger" red). Bot API: core.telegram.org/bots/api
 * (InlineKeyboardButton + HTML formatting notes).
 *
 * THE GATE (official Bot API docs): custom emoji entities and button
 * icons "can only be used by bots that purchased additional usernames
 * on Fragment or in the messages directly sent by the bot to private,
 * group and supergroup chats if the owner of the bot has a Telegram
 * Premium subscription." Pacer is DM-only, so bot-owner Premium is the
 * cheap route (~$4–5/mo, country-dependent); Fragment usernames are
 * the expensive route and are NOT needed for private chats.
 *
 * Until Emmanuel has Premium and flips CUSTOM_EMOJI=on, everything
 * renders with plain fallback emoji — identical behaviour to before,
 * except buy/sell buttons also carry the green/red `style`, which
 * needs no Premium. When the flag is on but Premium is missing,
 * Telegram silently substitutes the fallback emoji in text and drops
 * button icons; nothing breaks. Viewers never need Premium to SEE
 * custom emoji sent by the bot.
 *
 * IDs below are real custom-emoji IDs from public packs, sourced
 * 2026-12-27 from the telegram-bot-ui emoji library (which indexes the
 * actual Telegram packs). Never invent an ID. If a pack is ever
 * deleted, swap the ID here — this file is the only place they live.
 * Long-term, replace with Pacer's own pack (brand/emoji-pack/) so the
 * artwork is ours; then only the IDs change.
 */

export type IconName = "usdc" | "sol" | "buy" | "sell" | "up" | "down";

interface IconDef {
  /** Telegram custom_emoji_id (string — numbers lose precision). */
  id: string;
  /** Emoji inside the <tg-emoji> tag: shown where custom emoji can't
   * render (notifications, forwards by non-Premium users). Per Bot API
   * docs this should be the sticker's own `emoji` field. */
  entityFallback: string;
  /** Plain emoji used while CUSTOM_EMOJI is off (today's design). */
  plainFallback: string;
  /** Provenance of the ID. */
  source: string;
}

export const ICONS: Record<IconName, IconDef> = {
  // "Crypto - @istkr": animated brand-colour coin discs.
  // https://telegram-bot-ui.hlixli.com/emoji/Crypto_istkr
  usdc: {
    id: "6291901160475331075",
    entityFallback: "💲",
    plainFallback: "💵",
    source: "Crypto @istkr pack (USDC disc)",
  },
  sol: {
    id: "6291762669254871540",
    entityFallback: "💲",
    plainFallback: "◎",
    source: "Crypto @istkr pack (Solana disc)",
  },
  // "Crypto, NFT, Social @CenterOfPacks": green/red triangle arrows.
  // https://telegram-bot-ui.hlixli.com/emoji/CenterOfEmoji715083
  buy: {
    id: "5978839289167874916",
    entityFallback: "🔼",
    plainFallback: "🟢",
    source: "CenterOfPacks (green triangle up)",
  },
  sell: {
    id: "5981301091407498309",
    entityFallback: "🔽",
    plainFallback: "🔴",
    source: "CenterOfPacks (red triangle down)",
  },
  up: {
    id: "5978839289167874916",
    entityFallback: "🔼",
    plainFallback: "🟢",
    source: "CenterOfPacks (green triangle up)",
  },
  down: {
    id: "5981301091407498309",
    entityFallback: "🔽",
    plainFallback: "🔴",
    source: "CenterOfPacks (red triangle down)",
  },
};

let customEmojiEnabled = false;

/** Called once at startup from config (CUSTOM_EMOJI env). Default off. */
export function configureIcons(enabled: boolean): void {
  customEmojiEnabled = enabled;
}

export function iconsEnabled(): boolean {
  return customEmojiEnabled;
}

/**
 * Icon for message TEXT (HTML parse mode). On: a real custom-emoji
 * entity with a valid fallback emoji inside. Off: plain emoji.
 */
export function icon(name: IconName): string {
  const def = ICONS[name];
  if (!customEmojiEnabled) return def.plainFallback;
  return `<tg-emoji emoji-id="${def.id}">${def.entityFallback}</tg-emoji>`;
}

interface ButtonLike {
  text: string;
  icon_custom_emoji_id?: string;
  style?: "danger" | "success" | "primary";
  [key: string]: unknown;
}

/**
 * Upgrade buy/sell buttons in place: green/red `style` always (free,
 * no Premium needed, older clients just show the plain button), plus
 * the custom-emoji icon and a clean label (no 🟢/🔴 in the text) when
 * CUSTOM_EMOJI is on. Detection is by the house label prefixes, so
 * every existing keyboard builder gets this for free via the API
 * transformer in bot.ts — labels stay the single source of truth.
 */
export function decorateButton(button: ButtonLike): ButtonLike {
  if (typeof button.text !== "string") return button;
  const isBuy = button.text.startsWith("🟢 ");
  const isSell = button.text.startsWith("🔴 ");
  if (!isBuy && !isSell) return button;
  button.style = isBuy ? "success" : "danger";
  if (customEmojiEnabled) {
    button.icon_custom_emoji_id = ICONS[isBuy ? "buy" : "sell"].id;
    button.text = button.text.slice("🟢 ".length);
  }
  return button;
}

/** Decorate every button in an inline_keyboard markup object. */
export function decorateMarkup(markup: unknown): unknown {
  if (!markup || typeof markup !== "object") return markup;
  const rows = (markup as { inline_keyboard?: unknown }).inline_keyboard;
  if (!Array.isArray(rows)) return markup;
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const button of row) {
      if (button && typeof button === "object") {
        decorateButton(button as ButtonLike);
      }
    }
  }
  return markup;
}

/**
 * grammY API transformer: decorate reply_markup on every outgoing
 * call (sendMessage, editMessageText, …) so no send site can forget.
 */
export function iconTransformer(
  prev: (method: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
  method: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (payload && typeof payload === "object" && "reply_markup" in payload) {
    decorateMarkup(payload.reply_markup);
  }
  return prev(method, payload, signal);
}
