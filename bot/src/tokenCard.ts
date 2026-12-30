/**
 * Paste-CA manual trading (v0.6): a user pastes a contract address and
 * gets a token card with Buy/Sell buttons — full manual trading, not
 * just copy trading. Proceeds are USDC only (Vibed sells pay USDC).
 *
 * This module is pure (detection, amount parsing, rendering) so it is
 * unit-tested without Telegram; bot.ts wires it to chat flows and the
 * shared TradeExecutor.
 */
import { InlineKeyboard } from "grammy";
import { isValidSolanaAddress } from "./leaders.js";
import { USDC_MINT } from "./config.js";
import { icon } from "./icons.js";
import {
  clampLabel,
  escapeHtml,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  pnlEmoji,
  tokenLabel,
} from "./format.js";
import type { PositionRecord } from "./store.js";
import { renderSafetyScore, scoreTokenSafety } from "./safety.js";

/** Below this liquidity a token is hard to sell — warn on the card. */
export { THIN_LIQUIDITY_USD } from "./safety.js";

/**
 * Detect a pasted contract address: the whole message is exactly one
 * Solana address (base58, canonical round-trip). Anything else — a
 * sentence, a command, two addresses — is not a CA paste.
 */
export function detectContractAddress(text: string): string | null {
  const trimmed = text.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) return null;
  return isValidSolanaAddress(trimmed) ? trimmed : null;
}

/**
 * Detect a pasted EVM-style address (Ethereum/Base/BSC/…): the whole
 * message is exactly `0x` + 40 hex chars. Pacer is Solana-only, so
 * this exists to answer clearly instead of staying silent.
 */
export function detectEvmAddress(text: string): string | null {
  const trimmed = text.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed : null;
}

/** Plain-words reply for a non-Solana (EVM) address paste. */
export const NON_SOLANA_ADDRESS_TEXT =
  "🚫 <b>That's not a Solana token</b>\n\n" +
  "That looks like an Ethereum/EVM address (<code>0x…</code>). " +
  "Pacer trades <b>Solana tokens only</b>.\n\n" +
  "Paste a Solana contract address and I'll show its card with " +
  "Buy and Sell buttons.";

export type CustomAmountResult =
  | { ok: true; usd: number }
  | { ok: false; reason: string };

/**
 * Parse a typed custom buy amount: "25", "$25", "25.50", "1,000".
 * Dollars only, $1 minimum, capped at the manual-buy cap.
 */
export function parseCustomAmount(
  text: string,
  capUsd: number,
): CustomAmountResult {
  const cleaned = text.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return {
      ok: false,
      reason:
        "I couldn't read that amount. Type a dollar amount like " +
        "<code>25</code> or <code>25.50</code>, or type <code>cancel</code>.",
    };
  }
  const usd = Number(cleaned);
  if (!Number.isFinite(usd) || usd < 1) {
    return {
      ok: false,
      reason: "Minimum buy is $1. Type a bigger amount, or <code>cancel</code>.",
    };
  }
  if (usd > capUsd) {
    return {
      ok: false,
      reason:
        `Manual buys are capped at $${capUsd} per trade right now. ` +
        "Type a smaller amount, or <code>cancel</code>.",
    };
  }
  return { ok: true, usd };
}

export interface TokenCardData {
  mint: string;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  priceChange24hPct: number | null;
  /** DexScreener pool creation time; null = unknown (safety check). */
  pairCreatedAtMs: number | null;
  /** DexScreener 24h volume; null = unknown (safety check). */
  volume24hUsd: number | null;
  /** User's USDC balance, null when the RPC check failed. */
  usdcBalance: number | null;
  /** Open position in this mint, when the user holds it. */
  position: PositionRecord | null;
  /** Current position value in USD, null when price is unknown. */
  positionValueUsd: number | null;
  /** User's default copy size — its Buy button leads with a ⭐. */
  defaultSizeUsd: number;
  /** Server-side card intent id; buy buttons are bound to it. */
  intentId: string;
}

/** Tiny prices need more decimals: $0.000042, not $0.00. */
export function formatPriceUsd(price: number): string {
  if (price >= 1) return formatUsd(price);
  if (price >= 0.01) return `$${price.toFixed(4)}`;
  const text = price.toPrecision(3);
  return `$${text.includes("e") ? price.toFixed(10).replace(/0+$/, "") : text}`;
}

export function renderTokenCard(data: TokenCardData): string {
  const label = tokenLabel(data.symbol, data.mint);
  const namePart =
    data.name && clampLabel(data.name)
      ? ` · ${escapeHtml(clampLabel(data.name, 40))}`
      : "";
  const lines: string[] = [`🪙 <b>${label}</b>${namePart}`, ""];

  const market: string[] = [];
  if (data.priceUsd !== null) {
    market.push(`Price: <b>${formatPriceUsd(data.priceUsd)}</b>`);
  }
  if (data.priceChange24hPct !== null) {
    market.push(
      `24h: ${pnlEmoji(data.priceChange24hPct)} <b>${formatSignedPct(data.priceChange24hPct)}</b>`,
    );
  }
  if (market.length > 0) lines.push(market.join(" · "));

  const size: string[] = [];
  if (data.marketCapUsd !== null) {
    size.push(`Mcap: <b>${formatUsd(data.marketCapUsd)}</b>`);
  }
  if (data.liquidityUsd !== null) {
    size.push(`Liquidity: <b>${formatUsd(data.liquidityUsd)}</b>`);
  }
  if (size.length > 0) lines.push(size.join(" · "));
  if (market.length === 0 && size.length === 0) {
    lines.push("<i>Market data unavailable right now.</i>");
  }

  lines.push(`Contract: <code>${escapeHtml(data.mint)}</code>`);
  lines.push(
    data.usdcBalance === null
      ? "Your balance: <i>couldn't check right now</i>"
      : `Your balance: <b>${formatUsd(data.usdcBalance)}</b> ${icon("usdc")} USDC`,
  );

  if (data.position) {
    const pos = data.position;
    lines.push("", `📊 <b>You hold this token</b>`);
    lines.push(`Cost: <b>${formatUsd(pos.costUsd)}</b>`);
    if (data.positionValueUsd !== null) {
      const pnl = data.positionValueUsd - pos.costUsd;
      const pct = pos.costUsd > 0 ? (pnl / pos.costUsd) * 100 : 0;
      lines.push(`Now worth: <b>${formatUsd(data.positionValueUsd)}</b>`);
      lines.push(
        `Profit/loss: ${pnlEmoji(pnl)} <b>${formatSignedUsd(pnl)} (${formatSignedPct(pct)})</b>`,
      );
    } else {
      lines.push("Now worth: <i>price unavailable right now</i>");
    }
  }

  lines.push(
    "",
    renderSafetyScore(
      scoreTokenSafety({
        liquidityUsd: data.liquidityUsd,
        marketCapUsd: data.marketCapUsd,
        priceChange24hPct: data.priceChange24hPct,
        pairCreatedAtMs: data.pairCreatedAtMs,
        volume24hUsd: data.volume24hUsd,
      }),
    ),
  );

  lines.push("", "<i>USDC in, USDC out. Trading can lose money.</i>");
  return lines.join("\n");
}

export function tokenCardKeyboard(data: TokenCardData): InlineKeyboard {
  const sizes = [10, 25, 50];
  const ordered = [
    data.defaultSizeUsd,
    ...sizes.filter((n) => n !== data.defaultSizeUsd),
  ];
  const keyboard = new InlineKeyboard();
  for (const size of ordered) {
    keyboard.text(
      size === data.defaultSizeUsd ? `🟢 Buy $${size} ⭐` : `🟢 Buy $${size}`,
      `mkt:buy:${data.intentId}:${size}`,
    );
  }
  keyboard
    .row()
    .text("✏️ Custom amount", `mkt:custom:${data.intentId}`)
    .text("🔄 Refresh", `mkt:refresh:${data.intentId}`)
    .row()
    .text("🎯 Limit buy", `limit:new:${data.intentId}`)
    .text("🔁 DCA", `dca:new:${data.intentId}`);
  if (data.position) {
    keyboard
      .row()
      .text(
        "🔴 Sell 50%",
        `msell:${data.position.id}:50:${data.position.tokensBaseUnits}`,
      )
      .text(
        "🔴 Sell all",
        `msell:${data.position.id}:100:${data.position.tokensBaseUnits}`,
      );
  }
  keyboard
    .row()
    .text("📈 Chart", `chart:${data.intentId}:1h`)
    .url("🌐 Full chart", `https://dexscreener.com/solana/${data.mint}`)
    .row()
    .text("🏠 Main menu", "menu:home")
    .text("✖️ Close", "nav:close");
  return keyboard;
}

/** Plain-words reply when a pasted address isn't a tradable token. */
export function unknownTokenText(mint: string): string {
  if (mint === USDC_MINT) {
    return (
      `${icon("usdc")} That's <b>USDC</b> itself — the dollars you trade with. ` +
      "Paste a token's contract address to trade it, or check /wallet " +
      "for your balance."
    );
  }
  return (
    "🤔 No tradable token there. Wallet? Use <code>/follow &lt;address&gt;</code>. Otherwise check the CA and paste again."
  );
}
