/**
 * /leaders rendering — ranked pace-setters (cap 25, paginated) plus a
 * clearly labelled Tier-2 watchlist section on the last page.
 *
 * Pure functions (no I/O) so pagination, caps and the 4096-char
 * Telegram limit are unit-testable. Watchlist wallets are profitable
 * and active but one verification check is missing, so they are
 * shown as higher risk and never given a rank or score.
 */
import { InlineKeyboard } from "grammy";
import type { LeaderWithFollowers } from "./store.js";
import {
  clampLabel,
  clampMessage,
  escapeHtml,
  formatHold,
  formatSignedUsd,
  formatUsd,
  shortenAddress,
} from "./format.js";

export const RANKED_CAP = 25;
export const WATCHLIST_CAP = 10;
export const LEADERS_PAGE_SIZE = 10;

export interface LeadersPage {
  text: string;
  keyboard: InlineKeyboard;
  /** Clamped page actually rendered (0-based). */
  page: number;
  pages: number;
  rankedShown: number;
  rankedTotal: number;
  watchlistShown: number;
  watchlistTotal: number;
}

function followButton(
  keyboard: InlineKeyboard,
  wallet: string,
  following: ReadonlySet<string>,
  page: number,
): void {
  keyboard
    .text(
      `🧾 Receipts ${shortenAddress(wallet)}`,
      `leader:${wallet}:${page}`,
    )
    .text(
      following.has(wallet)
        ? `✅ Following — unfollow`
        : `➕ Follow ${shortenAddress(wallet)}`,
      following.has(wallet) ? `unfollow:${wallet}` : `follow:${wallet}`,
    )
    .row();
}

export function leaderCard(entry: LeaderWithFollowers, rank: number): string {
  const { leader, followerCount } = entry;
  const name = leader.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b> `
    : "";
  const medal = ["🥇", "🥈", "🥉"][rank - 1] ?? `${rank}.`;
  const lines = [
    `${medal} ${name}<code>${shortenAddress(leader.wallet)}</code>` +
      (leader.score !== null ? ` · score <b>${leader.score.toFixed(1)}</b>` : ""),
  ];
  if (leader.stats) {
    const st = leader.stats;
    lines.push(
      `   30d realized: <b>${formatSignedUsd(st.realizedPnlUsd30d)}</b> · ` +
        `${Math.round(st.winRate * 100)}% win rate · ${st.closedTrades} trades`,
      `   Typical hold: ${formatHold(st.medianHoldMinutes)}` +
        (st.maxDrawdownUsd !== undefined
          ? ` · Worst drawdown: ${formatUsd(st.maxDrawdownUsd)}`
          : "") +
        ` · ${followerCount} follower${followerCount === 1 ? "" : "s"}`,
    );
  } else {
    lines.push(`   ${followerCount} follower${followerCount === 1 ? "" : "s"}`);
  }
  return lines.join("\n");
}

/** Compact two-line card — watchlist entries get no rank, no score. */
export function watchlistCard(entry: LeaderWithFollowers): string {
  const { leader, followerCount } = entry;
  const name = leader.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b> `
    : "";
  const head = `👀 ${name}<code>${shortenAddress(leader.wallet)}</code>`;
  if (!leader.stats) {
    return `${head}\n   ${followerCount} follower${followerCount === 1 ? "" : "s"}`;
  }
  const st = leader.stats;
  return (
    `${head} · 30d <b>${formatSignedUsd(st.realizedPnlUsd30d)}</b> · ` +
    `${Math.round(st.winRate * 100)}% win · ${st.closedTrades} trades\n` +
    `   Typical hold: ${formatHold(st.medianHoldMinutes)} · ` +
    `${followerCount} follower${followerCount === 1 ? "" : "s"}`
  );
}

export const WATCHLIST_HEADER =
  "👀 <b>Watchlist — higher risk, not fully verified</b>\n" +
  "<i>Profitable + active, but one check is unverified. Extra risk.</i>";

/**
 * Build one /leaders page. Ranked = scored entries (top RANKED_CAP,
 * LEADERS_PAGE_SIZE per page); watchlist = Tier-2 entries, shown
 * under the ranked list on the last page (or alone when nothing is
 * ranked). Returns null when there is nothing to show at all.
 */
export function buildLeadersPage(
  entries: LeaderWithFollowers[],
  following: ReadonlySet<string>,
  requestedPage = 0,
): LeadersPage | null {
  const rankedAll = entries.filter((e) => e.leader.score !== null);
  const ranked = rankedAll.slice(0, RANKED_CAP);
  const watchlistAll = entries.filter(
    (e) => e.leader.score === null && e.leader.tier === 2,
  );
  const watchlist = watchlistAll.slice(0, WATCHLIST_CAP);
  if (ranked.length === 0 && watchlist.length === 0) return null;

  const pages = Math.max(1, Math.ceil(ranked.length / LEADERS_PAGE_SIZE));
  const page = Math.min(
    pages - 1,
    Math.max(0, Math.floor(requestedPage) || 0),
  );
  const pageRanked = ranked.slice(
    page * LEADERS_PAGE_SIZE,
    (page + 1) * LEADERS_PAGE_SIZE,
  );
  const showWatchlist = page === pages - 1 && watchlist.length > 0;

  const sections: string[] = [];
  if (ranked.length > 0) {
    const from = page * LEADERS_PAGE_SIZE + 1;
    const to = page * LEADERS_PAGE_SIZE + pageRanked.length;
    sections.push(
      "🏃 <b>Pace-setters — ranked by verified track record</b>\n" +
        `<i>Showing ${from}–${to} of ${ranked.length} ranked` +
        (rankedAll.length > ranked.length
          ? ` (top ${RANKED_CAP} of ${rankedAll.length})`
          : "") +
        (pages > 1 ? ` · page ${page + 1}/${pages}` : "") +
        "</i>\n\n" +
        pageRanked
          .map((e, i) => leaderCard(e, page * LEADERS_PAGE_SIZE + i + 1))
          .join("\n\n"),
    );
  }
  if (showWatchlist) {
    sections.push(
      WATCHLIST_HEADER +
        "\n\n" +
        watchlist.map(watchlistCard).join("\n\n") +
        (watchlistAll.length > watchlist.length
          ? `\n\n<i>Showing ${watchlist.length} of ${watchlistAll.length} watchlist wallets.</i>`
          : ""),
    );
  }
  sections.push(
    "<i>🧾 Receipts = verified record. Copying can lose money.</i>",
  );

  const keyboard = new InlineKeyboard();
  for (const entry of pageRanked) {
    followButton(keyboard, entry.leader.wallet, following, page);
  }
  if (showWatchlist) {
    for (const entry of watchlist) {
      followButton(keyboard, entry.leader.wallet, following, page);
    }
  }
  if (pages > 1) {
    if (page > 0) keyboard.text("⬅️ Prev", `leaders:page:${page - 1}`);
    if (page < pages - 1)
      keyboard.text("Next ➡️", `leaders:page:${page + 1}`);
    keyboard.row();
  }
  keyboard.text("🏠 Main menu", "menu:home").text("✖️ Close", "nav:close");

  return {
    text: clampMessage(sections.join("\n\n")),
    keyboard,
    page,
    pages,
    rankedShown: pageRanked.length,
    rankedTotal: ranked.length,
    watchlistShown: showWatchlist ? watchlist.length : 0,
    watchlistTotal: watchlistAll.length,
  };
}
