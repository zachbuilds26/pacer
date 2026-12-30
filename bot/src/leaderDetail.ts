/**
 * Leader receipts — tapping a pace-setter in /leaders opens this
 * detail view: verified seed stats, the leader trades Pacer has
 * actually stored (watcher-recorded), and an honest copy simulation
 * computed only from those stored trades.
 *
 * Simulation honesty rules: a mint counts only when Pacer stored a
 * buy before any sell AND every stored trade for that mint has a USD
 * size AND at least one sell followed. It assumes each counted mint
 * was fully exited (stored data has no token amounts, so a partial
 * sell can't be told apart from a full exit) and ignores fees and
 * slippage. When no mint qualifies, it says unavailable — no
 * invented numbers, ever.
 */
import { InlineKeyboard } from "grammy";
import type { LeaderRecord, LeaderTradeRecord } from "./store.js";
import {
  clampLabel,
  clampMessage,
  escapeHtml,
  formatHold,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  pnlEmoji,
  shortenAddress,
} from "./format.js";

export interface CopySimulation {
  /** Mints with a complete stored buy→sell USD pair. */
  mints: number;
  /** Leader's stored buy USD across counted mints. */
  buyUsd: number;
  /** Leader's stored sell USD across counted mints. */
  sellUsd: number;
  /** sellUsd - buyUsd (assumes full exit; see module note). */
  netUsd: number;
  /** Net if you had put $100 into each counted mint. */
  netPer100Usd: number;
  /** Stored trades not counted (open, incomplete, or USD unknown). */
  uncountedTrades: number;
  /** Total stored trades considered. */
  totalTrades: number;
}

/**
 * Pure simulation over stored leader trades (any order). Returns
 * null when nothing qualifies — caller labels it unavailable.
 */
export function computeCopySimulation(
  trades: LeaderTradeRecord[],
): CopySimulation | null {
  const byMint = new Map<string, LeaderTradeRecord[]>();
  for (const t of trades) {
    const list = byMint.get(t.mint) ?? [];
    list.push(t);
    byMint.set(t.mint, list);
  }
  let mints = 0;
  let buyUsd = 0;
  let sellUsd = 0;
  let netPer100Usd = 0;
  let countedTrades = 0;
  for (const list of byMint.values()) {
    const sorted = [...list].sort(
      (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
    );
    const first = sorted[0]!;
    const buys = sorted.filter((t) => t.side === "buy");
    const sells = sorted.filter((t) => t.side === "sell");
    const complete =
      first.side === "buy" &&
      buys.length > 0 &&
      sells.length > 0 &&
      sorted.every((t) => t.usd !== null && t.usd > 0);
    if (!complete) continue;
    const mintBuy = buys.reduce((sum, t) => sum + (t.usd ?? 0), 0);
    const mintSell = sells.reduce((sum, t) => sum + (t.usd ?? 0), 0);
    if (mintBuy <= 0) continue;
    mints += 1;
    buyUsd += mintBuy;
    sellUsd += mintSell;
    netPer100Usd += 100 * (mintSell / mintBuy - 1);
    countedTrades += sorted.length;
  }
  if (mints === 0) return null;
  return {
    mints,
    buyUsd,
    sellUsd,
    netUsd: sellUsd - buyUsd,
    netPer100Usd,
    uncountedTrades: trades.length - countedTrades,
    totalTrades: trades.length,
  };
}

function tradeLine(t: LeaderTradeRecord): string {
  const when = t.occurredAt.toISOString().slice(0, 16).replace("T", " ");
  const side = t.side === "buy" ? "🟢 Bought" : "🔴 Sold";
  const amount = t.usd !== null ? formatUsd(t.usd) : "USD unknown";
  const mcap =
    t.mcapUsd !== null ? ` · mcap ${formatUsd(t.mcapUsd)}` : "";
  return (
    `${when} · ${side} <code>${shortenAddress(t.mint)}</code> · ` +
    `${amount}${mcap} · <a href="https://solscan.io/tx/${escapeHtml(t.txSignature)}">tx</a>`
  );
}

export interface LeaderDetailData {
  leader: LeaderRecord;
  followerCount: number;
  following: boolean;
  /** Newest first, as stored. */
  trades: LeaderTradeRecord[];
  /** Leaders page to return to. */
  page: number;
}

export function renderLeaderDetail(data: LeaderDetailData): string {
  const { leader } = data;
  const name = leader.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b> `
    : "";
  const lines: string[] = [
    `🧾 <b>Leader receipts</b>`,
    "",
    `${name}<code>${escapeHtml(leader.wallet)}</code>`,
  ];
  if (leader.tier === 2) {
    lines.push(
      "👀 <i>Watchlist — higher risk, not fully verified, not ranked.</i>",
    );
  } else if (leader.score !== null) {
    lines.push(`Score: <b>${leader.score.toFixed(1)}</b> / 100`);
  }
  lines.push(
    `Followers on Pacer: <b>${data.followerCount}</b>` +
      (data.following ? " · ✅ you follow this wallet" : ""),
  );

  if (leader.stats) {
    const st = leader.stats;
    lines.push(
      "",
      "📈 <b>Verified 30-day record</b>",
      `Realized profit: ${pnlEmoji(st.realizedPnlUsd30d)} <b>${formatSignedUsd(st.realizedPnlUsd30d)}</b>`,
      `Win rate: <b>${Math.round(st.winRate * 100)}%</b> · Closed trades: <b>${st.closedTrades}</b>`,
      `Typical hold: <b>${formatHold(st.medianHoldMinutes)}</b>`,
    );
    if (st.profitFactor !== undefined) {
      lines.push(`Profit factor: <b>${st.profitFactor.toFixed(2)}</b>`);
    }
    if (st.maxDrawdownUsd !== undefined) {
      lines.push(`Worst drawdown: <b>${formatUsd(st.maxDrawdownUsd)}</b>`);
    }
    if (st.largestWinUsd !== undefined) {
      lines.push(`Biggest single win: <b>${formatUsd(st.largestWinUsd)}</b>`);
    }
    if (st.profitableWeeks !== undefined) {
      lines.push(
        `Profitable weeks (of last 4): <b>${st.profitableWeeks}</b>`,
      );
    }
    lines.push(
      `Last trade in record: <b>${escapeHtml(st.lastTradeAt.slice(0, 10))}</b>`,
    );
  } else {
    lines.push(
      "",
      "<i>No verified track record for this wallet — Pacer has not " +
        "ranked it. Follow only if you trust it yourself.</i>",
    );
  }

  lines.push("", "🧾 <b>Trades Pacer has seen</b>");
  if (data.trades.length === 0) {
    lines.push(
      "<i>None stored yet — recording starts when someone follows.</i>",
    );
  } else {
    lines.push(...data.trades.slice(0, 8).map(tradeLine));
    if (data.trades.length > 8) {
      lines.push(
        `<i>Showing latest 8 of ${data.trades.length} stored trades.</i>`,
      );
    }
  }

  lines.push("", "🔁 <b>Copy simulation (stored trades only)</b>");
  const sim = computeCopySimulation(data.trades);
  if (sim === null) {
    lines.push(
      "<i>Unavailable — no complete stored buy→sell pair yet.</i>",
    );
  } else {
    const pct = sim.buyUsd > 0 ? (sim.netUsd / sim.buyUsd) * 100 : 0;
    lines.push(
      `Across <b>${sim.mints}</b> token${sim.mints === 1 ? "" : "s"} with a stored buy and sell: ` +
        `bought <b>${formatUsd(sim.buyUsd)}</b>, sold <b>${formatUsd(sim.sellUsd)}</b> → ` +
        `${pnlEmoji(sim.netUsd)} <b>${formatSignedUsd(sim.netUsd)} (${formatSignedPct(pct)})</b>`,
      `Putting $100 into each would have made ` +
        `${pnlEmoji(sim.netPer100Usd)} <b>${formatSignedUsd(sim.netPer100Usd)}</b> ` +
        `before fees.`,
      "<i>Rough estimate — ignores fees/slippage" +
    (sim.uncountedTrades > 0
      ? `, leaves out ${sim.uncountedTrades} unpaired trade${sim.uncountedTrades === 1 ? "" : "s"}`
      : "") +
    ". Past trades guarantee nothing.</i>",
    );
  }

  lines.push(
    "",
    "<i>Copying can lose money. Only trade what you can afford to lose.</i>",
  );
  return clampMessage(lines.join("\n"));
}

export function leaderDetailKeyboard(
  data: LeaderDetailData,
): InlineKeyboard {
  const wallet = data.leader.wallet;
  const keyboard = new InlineKeyboard().text(
    data.following
      ? `✅ Following ${shortenAddress(wallet)} — tap to unfollow`
      : `➕ Follow ${shortenAddress(wallet)}`,
    data.following ? `unfollow:${wallet}` : `follow:${wallet}`,
  );
  if (data.following) {
    keyboard
      .row()
      .text(
        "🤖 Automation (auto-copy / copy-sell)",
        `auto:${wallet}`,
      );
  }
  return keyboard
    .row()
    .text("⬅️ Back to leaders", `leaders:page:${data.page}`)
    .text("🏠 Main menu", "menu:home")
    .text("✖️ Close", "nav:close");
}
