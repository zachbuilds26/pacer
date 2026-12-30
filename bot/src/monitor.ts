/**
 * Background monitor (PROJECT_PLAN.md §2/§6): position PnL alerts at
 * +50% / +100% / −30% (once per position per threshold) and deposit
 * detection (balance increase vs last known → one notification).
 *
 * - Respects per-user settings: paused users get nothing and ALL
 *   automation stops. Alerts-off stops PnL alerts, but an armed
 *   TP/SL/trailing rule still executes (it's a money instruction,
 *   not an alert) and still sends its receipt.
 * - Price-source failure = skip quietly, never spam, log error type only.
 * - Deposit monitor seeds silently on first observation, never notifies
 *   on decreases (trades/withdrawals), and updates last-known every run.
 */
import {
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  note,
  pnlEmoji,
  tokenLabel,
} from "./format.js";
import type { PositionRecord, Store } from "./store.js";
import type { Balances } from "./wallet.js";
import { icon } from "./icons.js";
import type { CopyAlertMessage, SendAlert } from "./watcher.js";

export const PNL_THRESHOLDS = [50, 100, -30] as const;

/** Thresholds crossed by pnlPct that haven't fired yet. Pure. */
export function crossedThresholds(
  pnlPct: number,
  alreadyAlerted: number[],
): number[] {
  return PNL_THRESHOLDS.filter((t) => {
    if (alreadyAlerted.includes(t)) return false;
    return t > 0 ? pnlPct >= t : pnlPct <= t;
  });
}

export function formatPnlAlert(input: {
  position: PositionRecord;
  threshold: number;
  valueUsd: number;
  pnlPct: number;
}): CopyAlertMessage {
  const { position, threshold, valueUsd, pnlPct } = input;
  const name = tokenLabel(position.tokenSymbol, position.mint);
  const pnlUsd = valueUsd - position.costUsd;
  const headline =
    threshold > 0
      ? `🚀 <b>${name} is up ${formatSignedPct(pnlPct)}</b> (crossed +${threshold}%)`
      : `📉 <b>${name} is down ${formatSignedPct(pnlPct)}</b> (crossed ${threshold}%)`;
  const text =
    `${headline}\n\n` +
    `Cost: <b>${formatUsd(position.costUsd)}</b>\n` +
    `Now worth: <b>${formatUsd(valueUsd)}</b>\n` +
    `Profit/loss: ${pnlEmoji(pnlUsd)} <b>${formatSignedUsd(pnlUsd)} (${formatSignedPct(pnlPct)})</b>\n\n` +
    (threshold > 0
      ? "Take profit or hold — your call:"
      : "Cut it or hold — your call:");
  return {
    text,
    buttons: [
      {
        label: "🔴 Sell 50%",
        data: `sell:${position.id}:50:${position.tokensBaseUnits}`,
      },
      {
        label: "🔴 Sell all",
        data: `sell:${position.id}:100:${position.tokensBaseUnits}`,
      },
      { label: "✋ Hold", data: "alert:hold" },
    ],
  };
}

export interface MonitorDeps {
  store: Store;
  sendAlert: SendAlert;
  /**
   * Phase 2 TP/SL/trailing check (automation.ts). Returns true when
   * an automation sell was attempted for this position tick.
   */
  automation?: {
    checkPosition(input: {
      position: PositionRecord;
      valueUsd: number;
      pnlPct: number;
    }): Promise<boolean>;
  };
  /**
   * Phase 3 limit-buy + DCA check (scheduled.ts), run once per tick.
   * Returns counts for the summary; never throws.
   */
  scheduled?: {
    check(): Promise<{
      limitFilled: number;
      limitExpired: number;
      dcaBought: number;
    }>;
  };
  /** Token price USD or null. Injectable for tests. */
  priceUsd: (mint: string) => Promise<number | null>;
  /** Wallet balances. Injectable for tests. */
  getBalancesFn: (pubkey: string) => Promise<Balances>;
  depositWatch: boolean;
  now?: () => Date;
}

export interface MonitorSummary {
  positionsChecked: number;
  pnlAlertsSent: number;
  /** Positions where TP/SL/trailing attempted a sell this run. */
  autoSellsAttempted: number;
  walletsChecked: number;
  depositAlertsSent: number;
  /** Phase 3 executions this run. */
  limitFilled: number;
  limitExpired: number;
  dcaBought: number;
  reapedTrades: number;
  reapedLimitOrders: number;
  releasedClaims: number;
  failures: number;
}

export async function runMonitorOnce(
  deps: MonitorDeps,
): Promise<MonitorSummary> {
  const summary: MonitorSummary = {
    positionsChecked: 0,
    pnlAlertsSent: 0,
    autoSellsAttempted: 0,
    walletsChecked: 0,
    depositAlertsSent: 0,
    limitFilled: 0,
    limitExpired: 0,
    dcaBought: 0,
    reapedTrades: 0,
    reapedLimitOrders: 0,
    releasedClaims: 0,
    failures: 0,
  };

  /* ---- Reaper: stale in-flight state (>15m) ---- */
  try {
    const reaped = await deps.store.reapStale(deps.now?.() ?? new Date());
    summary.reapedTrades = reaped.staleTrades.length;
    summary.reapedLimitOrders = reaped.staleLimitOrders.length;
    summary.releasedClaims = reaped.releasedPositionClaims.length;
    for (const order of reaped.staleLimitOrders) {
      const settings = await deps.store
        .getUserSettings(order.userTelegramId)
        .catch(() => null);
      if (settings?.paused) continue;
      await deps
        .sendAlert(order.userTelegramId, {
          text:
            `🎯 <b>Limit buy didn't go through</b>\n\n` +
            `${tokenLabel(order.tokenSymbol, order.mint)} — execution ` +
            `stalled, so Pacer marked it failed and will not retry it. ` +
            `No buy was confirmed; check /positions, then set a new ` +
            `limit buy from the token card if you still want it.`,
          buttons: [
            { label: "🎯 Limit orders", data: "menu:limits" },
            { label: "📊 Positions", data: "menu:positions" },
          ],
        })
        .catch(() => {});
    }
  } catch (err) {
    summary.failures++;
    console.error(
      `Monitor reaper failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
    );
  }

  /* ---- PnL threshold alerts ---- */
  const positions = await deps.store.listAllOpenPositions().catch((err) => {
    console.error(
      `Monitor could not list positions (${err instanceof Error ? err.constructor.name : "unknown"})`,
    );
    return [];
  });
  // Cache price per mint within a run; many users may hold the same token.
  const priceCache = new Map<string, number | null>();
  for (const position of positions) {
    summary.positionsChecked++;
    try {
      if (position.costUsd <= 0) continue;
      const settings = await deps.store.getUserSettings(
        position.userTelegramId,
      );
      // Pause kills alerts AND automation.
      if (settings.paused) continue;
      const armed =
        position.takeProfitPct !== null ||
        position.stopLossPct !== null ||
        position.trailingPct !== null;
      if (!settings.alertsEnabled && !(armed && deps.automation)) continue;

      if (!priceCache.has(position.mint)) {
        priceCache.set(
          position.mint,
          await deps.priceUsd(position.mint).catch(() => null),
        );
      }
      const price = priceCache.get(position.mint) ?? null;
      if (price === null || !Number.isFinite(price) || price <= 0) continue;

      const tokens =
        Number(BigInt(position.tokensBaseUnits)) /
        10 ** position.tokenDecimals;
      const valueUsd = tokens * price;
      const pnlPct = ((valueUsd - position.costUsd) / position.costUsd) * 100;

      // Phase 2: TP/SL/trailing before PnL alerts — if automation
      // sells, a "take profit?" alert for a closed position is noise.
      if (armed && deps.automation) {
        const attempted = await deps.automation.checkPosition({
          position,
          valueUsd,
          pnlPct,
        });
        if (attempted) {
          summary.autoSellsAttempted++;
          continue;
        }
      }
      if (!settings.alertsEnabled) continue;

      const crossed = crossedThresholds(pnlPct, position.alertedThresholds);
      if (crossed.length === 0) continue;

      // Mark first, then send: a crash between the two loses one alert
      // rather than spamming it every minute. Once-only wins.
      const fresh = await deps.store.markThresholdsAlerted(
        position.id,
        crossed,
      );
      if (fresh.length === 0) continue;
      // One message for the most extreme newly-crossed threshold.
      const threshold = fresh.reduce((a, b) =>
        Math.abs(b) > Math.abs(a) ? b : a,
      );
      await deps.sendAlert(
        position.userTelegramId,
        formatPnlAlert({ position, threshold, valueUsd, pnlPct }),
      );
      summary.pnlAlertsSent++;
    } catch (err) {
      summary.failures++;
      console.error(
        `Monitor position check failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
    }
  }

  /* ---- Phase 3: limit buys + DCA ---- */
  if (deps.scheduled) {
    try {
      const scheduled = await deps.scheduled.check();
      summary.limitFilled = scheduled.limitFilled;
      summary.limitExpired = scheduled.limitExpired;
      summary.dcaBought = scheduled.dcaBought;
    } catch (err) {
      summary.failures++;
      console.error(
        `Monitor scheduled check failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
    }
  }

  /* ---- Deposit detection ---- */
  if (deps.depositWatch) {
    const wallets = await deps.store.listAllWallets().catch((err) => {
      console.error(
        `Monitor could not list wallets (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
      return [];
    });
    for (const wallet of wallets) {
      summary.walletsChecked++;
      try {
        const balances = await deps.getBalancesFn(wallet.pubkey);
        const prevSol = wallet.lastKnownSol;
        const prevUsdc = wallet.lastKnownUsdc;
        const saveBaseline = () =>
          deps.store.updateWalletKnownBalances(
            wallet.userTelegramId,
            balances.sol,
            balances.usdc,
          );
        if (prevSol === null || prevUsdc === null) {
          await saveBaseline(); // seed silently
          continue;
        }

        const usdcGain = balances.usdc - prevUsdc;
        const solGain = balances.sol - prevSol;
        // Small epsilon so float dust / fee refunds don't notify.
        const parts: string[] = [];
        if (usdcGain >= 0.01) parts.push(`<b>$${usdcGain.toFixed(2)} USDC</b>`);
        if (solGain >= 0.0001) parts.push(`<b>${solGain.toFixed(4)} SOL</b>`);
        if (parts.length === 0) {
          await saveBaseline();
          continue;
        }

        const settings = await deps.store.getUserSettings(
          wallet.userTelegramId,
        );
        // Paused/alerts-off: do NOT move the baseline, so the deposit
        // still notifies when they resume instead of vanishing.
        if (settings.paused || !settings.alertsEnabled) continue;

        // A balance jump right after a sell is trade proceeds landing,
        // not a deposit — don't mislabel it.
        const recentTrades = await deps.store
          .listTrades(wallet.userTelegramId, 5)
          .catch(() => []);
        const justSold = recentTrades.some(
          (t) =>
            t.side === "sell" &&
            t.status === "confirmed" &&
            Date.now() - t.updatedAt.getTime() < 15 * 60 * 1000,
        );
        if (justSold && usdcGain > 0 && solGain < 0.0001) {
          await saveBaseline();
          continue;
        }

        const ready =
          balances.usdc >= 1 && balances.sol >= 0.01
            ? "\nYou're ready to copy — tap 🏃 Leaders to pick a pace-setter."
            : balances.sol < 0.01
              ? "\n⚠️ You still need a little SOL (0.02+) for network fees before trading."
              : "";
        await deps.sendAlert(wallet.userTelegramId, {
          text:
            `💰 <b>Deposit received</b>\n\n` +
            `Received: ${parts.join(" + ")}\n` +
            `Balance: <b>$${balances.usdc.toFixed(2)}</b> ${icon("usdc")} USDC · ` +
            `<b>${balances.sol.toFixed(4)}</b> ${icon("sol")} SOL` +
            ready,
          buttons: [
            { label: "🏃 Leaders", data: "menu:leaders" },
            { label: "👛 Wallet", data: "menu:wallet" },
          ],
        });
        // Baseline moves only after the notification actually sent.
        await saveBaseline();
        summary.depositAlertsSent++;
      } catch (err) {
        summary.failures++;
        console.error(
          `Monitor deposit check failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
        );
      }
    }
  }

  return summary;
}

/**
 * Start the interval monitor. Runs never overlap; returns a stop fn.
 * First run happens after one interval (boot stays quiet).
 */
export function startMonitor(
  deps: MonitorDeps,
  intervalSeconds: number,
): () => void {
  let running = false;
  let stopped = false;
  const tick = () => {
    if (running || stopped) return;
    running = true;
    runMonitorOnce(deps)
      .catch((err) => {
        console.error(
          `Monitor run failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
        );
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, intervalSeconds * 1000);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
