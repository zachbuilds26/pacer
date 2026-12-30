/**
 * Private admin stats (/stats): gated by ADMIN_TELEGRAM_IDS.
 * Pure helpers so gating + formatting are unit-tested without Telegram.
 * /stats is deliberately NOT in the public command menu.
 */
import { formatUsd } from "./format.js";
import type { AdminStats } from "./store.js";

/** True only when the ID is explicitly listed. Unset/empty = nobody. */
export function isAdmin(
  adminTelegramIds: readonly string[] | undefined,
  telegramId: string,
): boolean {
  return (adminTelegramIds ?? []).includes(telegramId);
}

export const STATS_NOT_AVAILABLE_TEXT =
  "🔒 That command isn't available.";

export function formatAdminStats(stats: AdminStats): string {
  const t = stats.tradesByStatus;
  return (
    "📈 <b>Pacer stats</b> <i>(admin only)</i>\n\n" +
    `👥 Users: <b>${stats.totalUsers}</b> ` +
    `(+${stats.usersJoined24h} in 24h, +${stats.usersJoined7d} in 7d)\n` +
    `👛 Wallets created: <b>${stats.walletsCreated}</b>\n` +
    `👀 Follows: <b>${stats.follows}</b>\n\n` +
    `🧾 Trades: <b>${t.confirmed} confirmed</b> · ${t.pending} pending · ` +
    `${t.submitted} submitted · ${t.failed} failed\n` +
    `💵 Confirmed volume: <b>${formatUsd(stats.confirmedVolumeUsd)}</b>\n` +
    `🪙 Fees on confirmed trades: <b>${formatUsd(stats.confirmedFeesUsd)}</b>\n\n` +
    `📊 Open positions: <b>${stats.openPositions}</b>\n` +
    `💸 Withdrawals: <b>${stats.withdrawals}</b>`
  );
}
