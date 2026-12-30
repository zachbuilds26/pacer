/**
 * Phase 2 automation: auto-copy, auto copy-sell, take-profit /
 * stop-loss / trailing sell.
 *
 * SAFETY FIRST — the invariants this module exists to keep:
 * - Everything is OFF by default and per-user opt-in (per-follow
 *   toggles for copy/copy-sell, per-position rules for TP/SL/trailing).
 * - Pause kills ALL automation. Auto-copy also requires alerts on.
 * - Auto-copy has a per-trade cap (MAX_COPY_USD, enforced by the
 *   executor) and a per-user daily cap (settings.autoDailyCapUsd).
 * - Every auto trade sends a receipt DM with the Solscan link.
 *   Failures send a plain-words DM, rate-limited so a broken setup
 *   can't spam (one failure notice per user+kind per hour).
 * - Execution ALWAYS goes through TradeExecutor (balance/SOL
 *   prechecks, per-user money lock, idempotency) — never around it.
 * - Auto-copy claims the same alert + idempotency key as a manual
 *   Copy tap, so auto and manual can never double-buy one alert.
 * - TP/SL/trailing claim the position atomically before executing,
 *   so multiple triggers in one tick still sell exactly once.
 *
 * Copy-sell percentage (documented choice): leader trades store USD
 * sizes, not token amounts, so the leader's true "% of position sold"
 * is not directly known. We estimate it as
 *   sellUsd / max(netUsdInvested, 0)
 * where netUsdInvested = stored leader buys of the mint minus stored
 * leader sells before this one, capped to 10–100%. This is exact when
 * price is unchanged, under-sells after a price drop (a full exit at
 * half price looks like 50%) and caps at 100% after a price rise.
 * When the estimate isn't computable (unknown USD, no stored buys),
 * we sell 50% and say so plainly in the receipt.
 */
import { solscanTxUrl, type ExecuteResult } from "./execute.js";
import {
  clampLabel,
  escapeHtml,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  shortenAddress,
  tokenLabel,
} from "./format.js";
import type {
  AlertRecord,
  AutoKind,
  FollowRecord,
  LeaderRecord,
  LeaderTradeRecord,
  PositionRecord,
  Store,
  UserSettings,
} from "./store.js";
import type { CopyAlertMessage, SendAlert } from "./watcher.js";

/** The slice of TradeExecutor automation is allowed to use. */
export interface AutomationExecutor {
  executeCopy(input: {
    userTelegramId: string;
    alertId: string;
    sizeUsd: number;
    auto?: { dailyCapUsd: number; now?: Date };
  }): Promise<ExecuteResult>;
  executeSell(input: {
    userTelegramId: string;
    positionId: string;
    percent: number;
    snapshotBaseUnits: string;
    autoKind?: AutoKind | null;
    idempotencyKey?: string;
    recheck?: () => Promise<string | null>;
  }): Promise<ExecuteResult>;
}

export interface AutomationDeps {
  store: Store;
  executor: AutomationExecutor;
  sendAlert: SendAlert;
  /** MAX_COPY_USD — auto-copy amount is validated against it. */
  maxCopyUsd: number;
  now?: () => Date;
  /** Shared across watcher+monitor so failure spam stays capped. */
  failureLimiter?: FailureLimiter;
}

/**
 * One failure DM per user+kind per hour. In-memory: a restart may
 * allow one extra notice, which is acceptable; the alternative
 * (silence) is worse.
 */
export class FailureLimiter {
  private readonly lastSent = new Map<string, number>();
  constructor(private readonly windowMs = 60 * 60 * 1000) {}
  /** True (and records) when a failure notice may be sent now. */
  allow(userTelegramId: string, kind: string, nowMs: number): boolean {
    const key = `${userTelegramId}:${kind}`;
    const last = this.lastSent.get(key) ?? 0;
    if (nowMs - last < this.windowMs) return false;
    this.lastSent.set(key, nowMs);
    if (this.lastSent.size > 5000) {
      // Sweep only expired entries; clearing all would re-arm spam.
      for (const [k, at] of this.lastSent) {
        if (nowMs - at >= this.windowMs) this.lastSent.delete(k);
      }
    }
    return true;
  }
}

const sharedLimiter = new FailureLimiter();

function limiter(deps: AutomationDeps): FailureLimiter {
  return deps.failureLimiter ?? sharedLimiter;
}

function leaderName(
  leader: LeaderRecord | null,
  wallet: string,
): string {
  return leader?.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b>`
    : `<code>${shortenAddress(wallet)}</code>`;
}

/* ------------------------- Pure trigger logic ------------------------ */

export type PositionTrigger = "take_profit" | "stop_loss" | "trailing_sell";

export interface PositionAutomationEval {
  trigger: PositionTrigger | null;
  /** Peak to persist (only ever moves up; null when trailing is off). */
  newPeakValueUsd: number | null;
}

/**
 * Evaluate TP/SL/trailing for one position tick. Pure.
 * - TP: pnlPct >= takeProfitPct. SL: pnlPct <= -stopLossPct.
 * - Trailing: value dropped >= trailingPct from the peak (peak is
 *   updated with the current value first, so arming never fires
 *   instantly and a fresh high never counts as a drop).
 * - If several fire in one tick, exactly one trigger is returned
 *   (stop-loss first, then trailing, then take-profit) and the caller
 *   claims+sells once.
 */
export function evaluatePositionAutomation(input: {
  pnlPct: number;
  valueUsd: number;
  takeProfitPct: number | null;
  stopLossPct: number | null;
  trailingPct: number | null;
  peakValueUsd: number | null;
}): PositionAutomationEval {
  const { pnlPct, valueUsd } = input;
  let newPeak: number | null = null;
  let trailingFired = false;
  if (input.trailingPct !== null && input.trailingPct > 0) {
    newPeak = Math.max(input.peakValueUsd ?? valueUsd, valueUsd);
    if (newPeak > 0) {
      const dropPct = ((newPeak - valueUsd) / newPeak) * 100;
      trailingFired = dropPct >= input.trailingPct;
    }
  }
  if (input.stopLossPct !== null && pnlPct <= -input.stopLossPct) {
    return { trigger: "stop_loss", newPeakValueUsd: newPeak };
  }
  if (trailingFired) {
    return { trigger: "trailing_sell", newPeakValueUsd: newPeak };
  }
  if (input.takeProfitPct !== null && pnlPct >= input.takeProfitPct) {
    return { trigger: "take_profit", newPeakValueUsd: newPeak };
  }
  return { trigger: null, newPeakValueUsd: newPeak };
}

export interface CopySellPlan {
  /** Whole percent of the user's position to sell, 10–100. */
  percent: number;
  /** True when estimated from stored leader USD; false = 50% fallback. */
  estimated: boolean;
}

/**
 * Proportional copy-sell estimate (see module note). Pure.
 * priorBuysUsd/priorSellsUsd are the leader's stored USD trades of
 * this mint before the current sell.
 */
export function proportionalCopySellPct(input: {
  sellUsd: number | null;
  priorBuysUsd: number;
  priorSellsUsd: number;
}): CopySellPlan {
  const net = input.priorBuysUsd - input.priorSellsUsd;
  if (
    input.sellUsd === null ||
    !Number.isFinite(input.sellUsd) ||
    input.sellUsd <= 0 ||
    !Number.isFinite(net) ||
    net <= 0
  ) {
    return { percent: 50, estimated: false };
  }
  const pct = Math.round((input.sellUsd / net) * 100);
  return { percent: Math.min(100, Math.max(10, pct)), estimated: true };
}

export interface AutoCopySellPlan extends CopySellPlan {
  /** "chosen" = user's fixed %; "match" = proportional to leader. */
  mode: "chosen" | "match";
}

/**
 * User's chosen sell % wins when set (1-100); otherwise match the
 * leader proportionally (50% fallback when unestimable).
 */
export function autoCopySellPlan(input: {
  chosenPct: number | null;
  sellUsd: number | null;
  priorBuysUsd: number;
  priorSellsUsd: number;
}): AutoCopySellPlan {
  if (
    input.chosenPct !== null &&
    Number.isFinite(input.chosenPct) &&
    input.chosenPct >= 1 &&
    input.chosenPct <= 100
  ) {
    return {
      percent: Math.round(input.chosenPct),
      estimated: false,
      mode: "chosen",
    };
  }
  return { ...proportionalCopySellPct(input), mode: "match" };
}

/** Human line describing armed rules, for position cards. */
export function describePositionAutomation(
  position: Pick<
    PositionRecord,
    "takeProfitPct" | "stopLossPct" | "trailingPct" | "peakValueUsd"
  >,
): string | null {
  const parts: string[] = [];
  if (position.takeProfitPct !== null) {
    parts.push(`🎯 Take profit +${position.takeProfitPct}%`);
  }
  if (position.stopLossPct !== null) {
    parts.push(`🛑 Stop loss -${position.stopLossPct}%`);
  }
  if (position.trailingPct !== null) {
    parts.push(
      `📉 Trailing sell -${position.trailingPct}% from peak` +
        (position.peakValueUsd !== null
          ? ` (peak ${formatUsd(position.peakValueUsd)})`
          : ""),
    );
  }
  return parts.length > 0 ? `🤖 Automation: ${parts.join(" · ")}` : null;
}

/* ------------------------------ Auto-copy ---------------------------- */

/**
 * Attempt an auto-copy for one follower. Returns "handled" when
 * automation owned the outcome (traded, or sent a notice with manual
 * buttons); "manual" when the caller should send the normal copy
 * alert instead (auto-copy off — the common case).
 */
export async function handleAutoCopy(
  input: {
    userTelegramId: string;
    alert: AlertRecord;
    trade: LeaderTradeRecord;
    leader: LeaderRecord | null;
    tokenSymbol: string | null;
    follow: FollowRecord;
    settings: UserSettings;
  },
  deps: AutomationDeps,
): Promise<"handled" | "manual"> {
  const { userTelegramId, alert, trade, follow, settings } = input;
  if (!follow.autoCopy) return "manual";
  // Pause/alerts-off are filtered by the watcher before alerts exist;
  // the executor re-checks inside the lock regardless.
  const sizeUsd = follow.copySizeUsd ?? settings.defaultCopyUsd;
  const name = tokenLabel(input.tokenSymbol, trade.mint);
  const who = leaderName(input.leader, trade.leaderWallet);
  const manualSizes = [
    settings.defaultCopyUsd,
    ...[10, 25, 50].filter((n) => n !== settings.defaultCopyUsd),
  ].filter((n) => n >= 1 && n <= deps.maxCopyUsd);
  const manualButtons = manualSizes.map((n) => ({
    label:
      n === settings.defaultCopyUsd
        ? `🟢 Copy ${formatUsd(n)} ⭐`
        : `🟢 Copy ${formatUsd(n)}`,
    data: `alert:copy:${alert.id}:${n}`,
  }));

  if (!Number.isFinite(sizeUsd) || sizeUsd < 1 || sizeUsd > deps.maxCopyUsd) {
    if (limiter(deps).allow(userTelegramId, "auto_copy", Date.now())) {
      await deps
        .sendAlert(userTelegramId, {
          text:
            `🤖 <b>Auto-copy skipped</b>\n\n${who} bought ${name}, but your ` +
            `auto-copy amount ($${sizeUsd}) is outside the allowed ` +
            `$1–$${deps.maxCopyUsd} range, so nothing was bought. ` +
            "Fix it in 👥 Following → 🤖 Automation, or copy manually:",
          buttons: manualButtons,
        })
        .catch(() => {});
    }
    return "handled";
  }

  let result: ExecuteResult;
  try {
    result = await deps.executor.executeCopy({
      userTelegramId,
      alertId: alert.id,
      sizeUsd,
      auto: {
        dailyCapUsd: settings.autoDailyCapUsd,
        now: deps.now?.() ?? new Date(),
      },
    });
  } catch {
    result = {
      ok: false,
      code: "unknown_outcome",
      reason:
        "Something went wrong mid-trade. Check /positions before buying, so you don't buy twice.",
    };
  }

  if (result.ok) {
    if (result.alreadyDone) return "handled"; // manual tap already receipted
    await deps.store
      .recordEvent(userTelegramId, "auto_copy", {
        leaderWallet: trade.leaderWallet,
        mint: trade.mint,
        usd: result.usd,
        tradeId: result.trade.id,
      })
      .catch(() => {});
    await deps
      .sendAlert(userTelegramId, {
        text:
          `🤖 <b>Auto-copied ${name}</b>\n\n` +
          `${who} bought ${trade.usd !== null ? formatUsd(trade.usd) : "in"} — ` +
          `Pacer copied with <b>${formatUsd(result.usd)}</b> for you.\n` +
          (result.feeUsd !== null
            ? `Fee: <b>${formatUsd(result.feeUsd)}</b>\n`
            : "") +
          `Tx: <a href="${solscanTxUrl(result.signature)}">view on Solscan</a>\n\n` +
          `<i>Daily cap $${settings.autoDailyCapUsd}. ⏸ Pause stops all.</i>`,
        buttons: [
          { label: "📸 Share card", data: `share:buy:${result.trade.id}` },
          { label: "📊 Positions", data: "menu:positions" },
          { label: "⚙️ Settings", data: "menu:settings" },
        ],
      })
      .catch(() => {});
    return "handled";
  }

  // already_handled = the user (or a replay) got there first; their
  // own receipt/notice already handled it. automation_off = they just
  // switched it off/paused; a DM would contradict their action.
  if (result.code === "already_handled" || result.code === "automation_off") {
    return "handled";
  }
  const kind = result.code === "cap_exceeded" ? "auto_cap" : "auto_copy";
  if (!limiter(deps).allow(userTelegramId, kind, Date.now())) {
    return "handled"; // rate-limited: stay quiet rather than spam
  }
  await deps.store
    .recordEvent(userTelegramId, "auto_copy_failed", {
      leaderWallet: trade.leaderWallet,
      mint: trade.mint,
      code: result.code,
    })
    .catch(() => {});
  const canRetryManually =
    result.code !== "unknown_outcome" && result.code !== "expired";
  await deps
    .sendAlert(userTelegramId, {
      text:
        `🤖 <b>Auto-copy didn't go through</b>\n\n` +
        `${who} bought ${name}. ${escapeHtml(result.reason)}` +
        (canRetryManually
          ? "\n\nCopy it yourself instead (alert still live):"
          : ""),
      buttons: canRetryManually ? manualButtons : [
        { label: "📊 Positions", data: "menu:positions" },
      ],
    })
    .catch(() => {});
  return "handled";
}

/* ---------------------------- Auto copy-sell ------------------------- */

/**
 * Attempt an auto copy-sell for one follower holding the mint.
 * "manual" = auto copy-sell off, caller sends the normal alert.
 */
export async function handleAutoCopySell(
  input: {
    userTelegramId: string;
    trade: LeaderTradeRecord;
    leader: LeaderRecord | null;
    tokenSymbol: string | null;
    follow: FollowRecord;
    position: PositionRecord;
  },
  deps: AutomationDeps,
): Promise<"handled" | "manual"> {
  const { userTelegramId, trade, follow, position } = input;
  if (!follow.autoCopySell) return "manual";
  // Unknown-size or dust leader sells never auto-sell: manual alert only.
  if (trade.usd === null || trade.usd < 50) return "manual";
  // Signal freshness: a stale sell signal must not move money.
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  if (nowMs - trade.occurredAt.getTime() > 10 * 60 * 1000) return "handled";
  const settings = await deps.store.getUserSettings(userTelegramId);
  if (settings.paused) return "handled"; // pause kills automation, silently
  // Re-check the follow is still opted in (it may have just changed).
  const fresh = await deps.store.getFollow(userTelegramId, trade.leaderWallet);
  if (!fresh?.autoCopySell) return "manual";

  const prior = (await deps.store.listLeaderTrades(trade.leaderWallet, 200))
    .filter(
      (t) =>
        t.mint === trade.mint &&
        t.id !== trade.id &&
        t.occurredAt.getTime() <= trade.occurredAt.getTime() &&
        t.usd !== null,
    );
  const plan = autoCopySellPlan({
    chosenPct: fresh.autoCopySellPct,
    sellUsd: trade.usd,
    priorBuysUsd: prior
      .filter((t) => t.side === "buy")
      .reduce((sum, t) => sum + (t.usd ?? 0), 0),
    priorSellsUsd: prior
      .filter((t) => t.side === "sell")
      .reduce((sum, t) => sum + (t.usd ?? 0), 0),
  });

  const name = tokenLabel(input.tokenSymbol ?? position.tokenSymbol, trade.mint);
  const who = leaderName(input.leader, trade.leaderWallet);
  let result: ExecuteResult;
  try {
    result = await deps.executor.executeSell({
      userTelegramId,
      positionId: position.id,
      percent: plan.percent,
      snapshotBaseUnits: position.tokensBaseUnits,
      autoKind: "auto_copy_sell",
      idempotencyKey: `auto-copy-sell:${trade.id}:${userTelegramId}`,
      // Re-checked inside the money lock: pause/off/pct-change/freshness
      // landing after the watcher fan-out still stops the sell.
      recheck: async () => {
        const s2 = await deps.store.getUserSettings(userTelegramId);
        if (s2.paused) return "Paused — auto copy-sell didn't trade.";
        const f2 = await deps.store.getFollow(userTelegramId, trade.leaderWallet);
        if (!f2?.autoCopySell) return "Auto copy-sell is off, so nothing was sold.";
        if (f2.autoCopySellPct !== fresh.autoCopySellPct) {
          return "Auto copy-sell amount changed, so nothing was sold.";
        }
        const t2 = (deps.now?.() ?? new Date()).getTime();
        if (t2 - trade.occurredAt.getTime() > 10 * 60 * 1000) {
          return "That sell signal went stale, so nothing was sold.";
        }
        return null;
      },
    });
  } catch {
    result = {
      ok: false,
      code: "unknown_outcome",
      reason:
        "Something went wrong mid-sell. Check /positions before selling again.",
    };
  }

  if (result.ok) {
    if (result.alreadyDone) return "handled";
    await deps.store
      .recordEvent(userTelegramId, "auto_copy_sell", {
        leaderWallet: trade.leaderWallet,
        mint: trade.mint,
        percent: plan.percent,
        estimated: plan.estimated,
        mode: plan.mode,
        tradeId: result.trade.id,
      })
      .catch(() => {});
    await deps
      .sendAlert(userTelegramId, {
        text:
          `🤖 <b>Auto copy-sold ${name}</b>\n\n` +
          `${who} sold${trade.usd !== null ? ` ${formatUsd(trade.usd)}` : ""} — ` +
          `Pacer sold <b>${plan.percent}%</b> of your position for ` +
          `<b>${formatUsd(result.usd)} USDC</b>` +
          (result.realizedPnlUsd !== null
            ? ` (${formatSignedUsd(result.realizedPnlUsd)} realized)`
            : "") +
          `.\nTx: <a href="${solscanTxUrl(result.signature)}">view on Solscan</a>\n\n` +
          (plan.mode === "chosen"
            ? `<i>Your chosen ${plan.percent}%. Change in 👥 Following → 🤖 Automation.</i>`
            : plan.estimated
              ? `<i>${plan.percent}% = estimated match of their share (10–100%).</i>`
              : `<i>Share unknown — sold half (50%) fallback.</i>`),
        buttons: [
          { label: "📸 Share PnL", data: `share:sell:${result.trade.id}` },
          { label: "📊 Positions", data: "menu:positions" },
        ],
      })
      .catch(() => {});
    return "handled";
  }

  if (result.code === "already_handled" || result.code === "automation_off") {
    return "handled";
  }
  if (!limiter(deps).allow(userTelegramId, "auto_copy_sell", Date.now())) {
    return "handled";
  }
  await deps.store
    .recordEvent(userTelegramId, "auto_copy_sell_failed", {
      leaderWallet: trade.leaderWallet,
      mint: trade.mint,
      code: result.code,
    })
    .catch(() => {});
  await deps
    .sendAlert(userTelegramId, {
      text:
        `🤖 <b>Auto copy-sell didn't go through</b>\n\n` +
        `${who} sold ${name}. ${escapeHtml(result.reason)}\n\n` +
        "You still hold it — sell yourself if you want out:",
      buttons: [
        {
          label: "🔴 Sell all",
          data: `sell:${position.id}:100:${position.tokensBaseUnits}`,
        },
        {
          label: "🔴 Sell half",
          data: `sell:${position.id}:50:${position.tokensBaseUnits}`,
        },
        { label: "✋ Hold", data: "alert:hold" },
      ],
    })
    .catch(() => {});
  return "handled";
}

/* --------------------- TP / SL / trailing (monitor) ------------------ */

/**
 * One monitor tick for one position's automation rules. Caller has
 * already checked the user isn't paused and computed value/PnL.
 * Returns true when an automation sell was attempted (claimed).
 */
export async function checkPositionAutomation(
  input: {
    position: PositionRecord;
    valueUsd: number;
    pnlPct: number;
  },
  deps: AutomationDeps,
): Promise<boolean> {
  const { position, valueUsd, pnlPct } = input;
  if (
    position.takeProfitPct === null &&
    position.stopLossPct === null &&
    position.trailingPct === null
  ) {
    return false;
  }
  const evaluation = evaluatePositionAutomation({
    pnlPct,
    valueUsd,
    takeProfitPct: position.takeProfitPct,
    stopLossPct: position.stopLossPct,
    trailingPct: position.trailingPct,
    peakValueUsd: position.peakValueUsd,
  });
  if (
    evaluation.newPeakValueUsd !== null &&
    (position.peakValueUsd === null ||
      evaluation.newPeakValueUsd > position.peakValueUsd)
  ) {
    await deps.store
      .updatePositionPeak(position.id, evaluation.newPeakValueUsd)
      .catch(() => {});
  }
  if (!evaluation.trigger) return false;

  // Once-only claim BEFORE executing: concurrent ticks/triggers and
  // replays collapse to a single sell.
  const claimed = await deps.store.claimPositionAutoSell(position.id);
  if (!claimed) return false;

  const trigger = evaluation.trigger;
  const name = tokenLabel(position.tokenSymbol, position.mint);
  const reasonLine =
    trigger === "take_profit"
      ? `🎯 Take profit hit (+${position.takeProfitPct}% target, now ${formatSignedPct(pnlPct)})`
      : trigger === "stop_loss"
        ? `🛑 Stop loss hit (-${position.stopLossPct}% limit, now ${formatSignedPct(pnlPct)})`
        : `📉 Trailing sell hit (down ${position.trailingPct}%+ from its ` +
          `${formatUsd(evaluation.newPeakValueUsd ?? valueUsd)} peak, ` +
          `now worth ${formatUsd(valueUsd)})`;

  let result: ExecuteResult;
  try {
    result = await deps.executor.executeSell({
      userTelegramId: position.userTelegramId,
      positionId: position.id,
      percent: 100,
      snapshotBaseUnits: position.tokensBaseUnits,
      autoKind: trigger,
      recheck: async () => {
        const s2 = await deps.store.getUserSettings(position.userTelegramId);
        if (s2.paused) return "Paused — automation didn't sell.";
        const freshPos = await deps.store.getPositionById(position.id);
        if (!freshPos || freshPos.status !== "open") {
          return "Position changed, so automation didn't sell.";
        }
        const stillArmed =
          trigger === "take_profit"
            ? freshPos.takeProfitPct === position.takeProfitPct && freshPos.takeProfitPct !== null
            : trigger === "stop_loss"
              ? freshPos.stopLossPct === position.stopLossPct && freshPos.stopLossPct !== null
              : freshPos.trailingPct === position.trailingPct && freshPos.trailingPct !== null;
        if (!stillArmed) return "That automation rule was cleared, so nothing was sold.";
        return null;
      },
      // One key per position-opening: retries after a definite
      // failure reuse/reset it; a reopened position gets a fresh key.
      idempotencyKey: `auto-pos:${position.id}:${position.openedAt.getTime()}`,
    });
  } catch {
    result = {
      ok: false,
      code: "unknown_outcome",
      reason:
        "Something went wrong mid-sell. Check /positions before selling again.",
    };
  }

  if (result.ok) {
    await deps.store.clearPositionAutomation(position.id).catch(() => {});
    await deps.store
      .recordEvent(position.userTelegramId, trigger, {
        mint: position.mint,
        pnlPct,
        tradeId: result.trade.id,
      })
      .catch(() => {});
    if (!result.alreadyDone) {
      await deps
        .sendAlert(position.userTelegramId, {
          text:
            `🤖 <b>Automation sold ${name}</b>\n\n${reasonLine}.\n` +
            `Sold all for <b>${formatUsd(result.usd)} USDC</b>` +
            (result.realizedPnlUsd !== null
              ? ` (${formatSignedUsd(result.realizedPnlUsd)} realized)`
              : "") +
            `.\nTx: <a href="${solscanTxUrl(result.signature)}">view on Solscan</a>`,
          buttons: [
            { label: "📸 Share PnL", data: `share:sell:${result.trade.id}` },
            { label: "📊 Positions", data: "menu:positions" },
          ],
        })
        .catch(() => {});
    }
    return true;
  }

  if (result.code === "automation_off") {
    await deps.store.releasePositionAutoSell(position.id).catch(() => {});
    return true;
  }
  if (result.code === "unknown_outcome") {
    // Keep the claim: the sell may have landed. Never auto-retry.
    if (
      limiter(deps).allow(position.userTelegramId, "auto_position", Date.now())
    ) {
      await deps
        .sendAlert(position.userTelegramId, {
          text:
            `🤖 <b>Automation sell outcome unknown</b>\n\n${reasonLine} on ` +
            `${name}, but confirmation didn't come back. ` +
            `${escapeHtml(result.reason)} Pacer won't retry it automatically.`,
          buttons: [{ label: "📊 Positions", data: "menu:positions" }],
        })
        .catch(() => {});
    }
    return true;
  }

  // Definite non-execution (precheck/quote/sign failure, position
  // changed, trading disabled): release the claim so a later tick can
  // retry once the blocker clears, and tell the user (rate-limited).
  await deps.store.releasePositionAutoSell(position.id).catch(() => {});
  if (limiter(deps).allow(position.userTelegramId, "auto_position", Date.now())) {
    await deps.store
      .recordEvent(position.userTelegramId, "auto_position_failed", {
        mint: position.mint,
        trigger,
        code: result.code,
      })
      .catch(() => {});
    await deps
      .sendAlert(position.userTelegramId, {
        text:
          `🤖 <b>Automation couldn't sell ${name}</b>\n\n${reasonLine}, ` +
          `but the sell didn't go through. ${escapeHtml(result.reason)}\n\n` +
          "Pacer will keep trying while the rule is armed — or sell " +
          "yourself / clear the rule in 📊 Positions.",
        buttons: [
          {
            label: "🔴 Sell all",
            data: `sell:${position.id}:100:${position.tokensBaseUnits}`,
          },
          { label: "📊 Positions", data: "menu:positions" },
        ],
      })
      .catch(() => {});
  }
  return true;
}
