/**
 * Top Pacers — Pacer users ranked by realized PnL (confirmed sells
 * only; open positions' paper profit never counts).
 *
 * Privacy: entries are anonymized to a shortened Pacer wallet by
 * default. A Telegram name appears ONLY when that user turned on
 * Settings → "Show my name on leaderboard" (store enforces this —
 * displayName is null otherwise).
 */
import { InlineKeyboard } from "grammy";
import type { PacerLeaderboardEntry } from "./store.js";
import {
  clampLabel,
  clampMessage,
  escapeHtml,
  formatSignedUsd,
  pnlEmoji,
  shortenAddress,
} from "./format.js";

export function pacerDisplayLabel(entry: PacerLeaderboardEntry): string {
  if (entry.displayName && clampLabel(entry.displayName, 24)) {
    return `<b>${escapeHtml(clampLabel(entry.displayName, 24))}</b>`;
  }
  if (entry.walletPubkey) {
    return `<code>${shortenAddress(entry.walletPubkey)}</code>`;
  }
  return "<i>anonymous Pacer</i>";
}

export function renderPacerLeaderboard(
  entries: PacerLeaderboardEntry[],
  viewerTelegramId: string,
): string {
  if (entries.length === 0) {
    return (
      "🏆 <b>Top Pacers</b>\n\n" +
      "No realized trades yet — sell a position to get on the board.\n\n" +
      "Copy from 🏃 Leaders or paste a contract address. You show as a shortened wallet unless you opt in ⚙️ Settings."
    );
  }
  const lines = entries.map((entry, i) => {
    const medal = ["🥇", "🥈", "🥉"][i] ?? `${i + 1}.`;
    const you =
      entry.telegramId === viewerTelegramId ? " · <b>you</b>" : "";
    return (
      `${medal} ${pacerDisplayLabel(entry)}${you} — ` +
      `${pnlEmoji(entry.realizedPnlUsd)} <b>${formatSignedUsd(entry.realizedPnlUsd)}</b> ` +
      `realized · ${entry.realizedTrades} sell${entry.realizedTrades === 1 ? "" : "s"}`
    );
  });
  return clampMessage(
    "🏆 <b>Top Pacers — realized profit</b>\n" +
      "<i>Realized profit only — open positions don't count.</i>\n\n" +
      lines.join("\n") +
      "\n\n<i>Names hidden unless opted in ⚙️ Settings. Past profit guarantees nothing.</i>",
  );
}

export function pacerLeaderboardKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text("🏃 Leaders", "menu:leaders")
    .text("⚙️ Settings", "menu:settings")
    .row()
    .text("🏠 Main menu", "menu:home")
    .text("✖️ Close", "nav:close");
}
