/**
 * Phase 3 scheduled buys: limit buys + DCA plans.
 *
 * SAFETY FIRST — the invariants this module exists to keep:
 * - OFF by default: nothing exists until the user creates an order
 *   or plan themselves (token card / menu). No plan, no trades.
 * - Pause kills execution. Limit orders stay pending until expiry
 *   while paused; DCA slots that fall due while paused are SKIPPED
 *   (advanced past, never caught up in a burst on resume).
 * - Caps: every buy is <= MANUAL_MAX_BUY_USD (validated at creation
 *   and again by the executor); DCA also stops at its total-spend
 *   or max-buys cap and never does a partial final buy.
 * - Idempotency: a limit order is claimed atomically once
 *   (pending -> executing) and executed under key `limit:<id>`;
 *   a DCA slot is claimed by advancing next_run_at atomically and
 *   executed under key `dca:<planId>:<slot time>`. Replays, double
 *   ticks and restarts can never double-buy.
 * - Execution ALWAYS goes through TradeExecutor.executeScheduledBuy
 *   (per-user money lock, balance/SOL prechecks, pause re-check
 *   inside the lock) — never around it.
 * - Every execution sends a receipt DM with the Solscan link and a
 *   Share card button. Definite failures send a plain-words DM.
 *   Limit orders: a definite failure (incl. not enough USDC) marks
 *   the order FAILED — Pacer does not silently retry it later at a
 *   different price; the user can recreate it in two taps. An
 *   unknown-outcome submit also marks it failed with a "check
 *   /positions, won't retry" DM (the trade row stays submitted, so
 *   the idempotency key can never trade twice).
 *   DCA: a failed slot is skipped (next slot runs on schedule,
 *   never doubled); an unknown outcome counts against the caps,
 *   because the money may have moved.
 */
import { solscanTxUrl, type ExecuteResult } from "./execute.js";
import {
  escapeHtml,
  formatUsd,
  tokenLabel,
} from "./format.js";
import type {
  DcaInterval,
  DcaPlanRecord,
  LimitOrderRecord,
  Store,
} from "./store.js";
import type { TokenInfo } from "./dexscreener.js";
import type { CopyAlertMessage, SendAlert } from "./watcher.js";
import { formatPriceUsd } from "./tokenCard.js";

/** The slice of TradeExecutor scheduled buys are allowed to use. */
export interface ScheduledExecutor {
  executeScheduledBuy(input: {
    userTelegramId: string;
    mint: string;
    sizeUsd: number;
    idempotencyKey: string;
    autoKind: "limit_buy" | "dca";
    recheck?: () => Promise<string | null>;
  }): Promise<ExecuteResult>;
}

export interface ScheduledDeps {
  store: Store;
  executor: ScheduledExecutor;
  sendAlert: SendAlert;
  /** Token market data (Vibed first, DexScreener fallback in index). */
  tokenInfo: (mint: string) => Promise<TokenInfo | null>;
  now?: () => Date;
}

export interface ScheduledSummary {
  limitChecked: number;
  limitFilled: number;
  limitFailed: number;
  limitExpired: number;
  dcaChecked: number;
  dcaBought: number;
  dcaFailed: number;
  dcaSkippedPaused: number;
  dcaCompleted: number;
  failures: number;
}

/* --------------------------- Pure helpers --------------------------- */

export const DCA_INTERVAL_MS: Record<DcaInterval, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Next slot strictly after `now`, stepping from the scheduled time.
 * Missed slots (pause, downtime) are skipped in one jump — the plan
 * never fires a catch-up burst.
 */
export function nextSlotAfter(
  scheduled: Date,
  interval: DcaInterval,
  now: Date,
): Date {
  const step = DCA_INTERVAL_MS[interval];
  let next = scheduled.getTime() + step;
  while (next <= now.getTime()) next += step;
  return new Date(next);
}

/** True when the order's target is hit by current market data. */
export function limitTargetHit(
  order: Pick<LimitOrderRecord, "targetKind" | "targetUsd">,
  info: Pick<TokenInfo, "priceUsd" | "marketCapUsd"> | null,
): boolean {
  if (!info) return false;
  const current =
    order.targetKind === "mcap" ? info.marketCapUsd : info.priceUsd;
  return (
    current !== null &&
    Number.isFinite(current) &&
    current > 0 &&
    current <= order.targetUsd
  );
}

/**
 * Why a DCA plan must stop before its next buy, or null to proceed.
 * A buy that would cross the total cap stops the plan — no partials.
 */
export function dcaCapReached(
  plan: Pick<
    DcaPlanRecord,
    "amountUsd" | "maxTotalUsd" | "maxBuys" | "spentUsd" | "buysDone"
  >,
): "total" | "buys" | null {
  if (plan.maxBuys !== null && plan.buysDone >= plan.maxBuys) return "buys";
  if (
    plan.maxTotalUsd !== null &&
    plan.spentUsd + plan.amountUsd > plan.maxTotalUsd + 1e-9
  ) {
    return "total";
  }
  return null;
}

/** Parse a typed limit target: "$1.2m", "850k", "0.00042", "1,000,000". */
export function parseTargetUsd(
  text: string,
): { ok: true; usd: number } | { ok: false; reason: string } {
  const cleaned = text.trim().toLowerCase().replace(/^\$/, "").replace(/,/g, "");
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!match) {
    return {
      ok: false,
      reason:
        "I couldn't read that target. Type a number like " +
        "<code>850k</code>, <code>1.2m</code> or <code>0.00042</code>, " +
        "or type <code>cancel</code>.",
    };
  }
  const multiplier =
    match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  const usd = Number(match[1]) * multiplier;
  if (!Number.isFinite(usd) || usd <= 0) {
    return {
      ok: false,
      reason: "Target must be above $0. Type a bigger number, or <code>cancel</code>.",
    };
  }
  return { ok: true, usd };
}

/** "12 Jan 2027, 09:30 UTC" — plain, unambiguous. */
export function formatWhenUtc(date: Date): string {
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  return (
    `${date.getUTCDate()} ${months[date.getUTCMonth()]} ` +
    `${date.getUTCFullYear()}, ${hh}:${mm} UTC`
  );
}

export function describeLimitTarget(
  order: Pick<LimitOrderRecord, "targetKind" | "targetUsd">,
): string {
  return order.targetKind === "mcap"
    ? `mcap ≤ ${formatUsd(order.targetUsd)}`
    : `price ≤ ${formatPriceUsd(order.targetUsd)}`;
}

export function describeDcaCap(
  plan: Pick<DcaPlanRecord, "maxTotalUsd" | "maxBuys" | "spentUsd" | "buysDone">,
): string {
  const parts: string[] = [];
  if (plan.maxTotalUsd !== null) {
    parts.push(
      `${formatUsd(plan.spentUsd)} of ${formatUsd(plan.maxTotalUsd)} spent`,
    );
  }
  if (plan.maxBuys !== null) {
    parts.push(`${plan.buysDone} of ${plan.maxBuys} buys done`);
  }
  return parts.length > 0 ? parts.join(" · ") : "no total cap";
}

/* ------------------------------ Engine ------------------------------ */

function receiptButtons(tradeId: string): CopyAlertMessage["buttons"] {
  return [
    { label: "📸 Share card", data: `share:buy:${tradeId}` },
    { label: "📊 Positions", data: "menu:positions" },
    { label: "🏠 Main menu", data: "menu:home" },
  ];
}

async function checkLimitOrders(
  deps: ScheduledDeps,
  now: Date,
  summary: ScheduledSummary,
): Promise<void> {
  const orders = await deps.store.listPendingLimitOrders().catch(() => []);
  const infoCache = new Map<string, TokenInfo | null>();
  for (const order of orders) {
    summary.limitChecked++;
    try {
      const settings = await deps.store.getUserSettings(order.userTelegramId);
      // Expiry is time-based even while paused; the DM is not sent
      // while paused (pause = quiet), the list shows it as expired.
      if (order.expiresAt.getTime() <= now.getTime()) {
        if (await deps.store.expireLimitOrder(order.id, now)) {
          summary.limitExpired++;
          await deps.store
            .recordEvent(order.userTelegramId, "limit_expired", {
              orderId: order.id,
              mint: order.mint,
            })
            .catch(() => {});
          if (!settings.paused) {
            await deps
              .sendAlert(order.userTelegramId, {
                text:
                  `🎯 <b>Limit buy expired</b>\n\n` +
                  `${tokenLabel(order.tokenSymbol, order.mint)} never hit ` +
                  `<b>${describeLimitTarget(order)}</b> before expiry, so ` +
                  `nothing was bought and no money moved. Paste the ` +
                  `contract address to set a new one.`,
                buttons: [
                  { label: "🎯 Limit orders", data: "menu:limits" },
                  { label: "🏠 Main menu", data: "menu:home" },
                ],
              })
              .catch(() => {});
          }
        }
        continue;
      }
      // Pause kills execution: stays pending until expiry/resume.
      if (settings.paused) continue;

      if (!infoCache.has(order.mint)) {
        infoCache.set(
          order.mint,
          await deps.tokenInfo(order.mint).catch(() => null),
        );
      }
      const info = infoCache.get(order.mint) ?? null;
      if (!limitTargetHit(order, info)) continue;

      // Atomic once-only claim BEFORE executing.
      const claimed = await deps.store.claimLimitOrder(order.id, now);
      if (!claimed) continue;

      let result: ExecuteResult;
      try {
        result = await deps.executor.executeScheduledBuy({
          userTelegramId: order.userTelegramId,
          mint: order.mint,
          sizeUsd: order.amountUsd,
          idempotencyKey: `limit:${order.id}`,
          autoKind: "limit_buy",
          recheck: async () => {
            const fresh = await deps.store.getLimitOrder(order.id);
            if (!fresh || fresh.status !== "executing") {
              return "That limit order was cancelled, so nothing was bought.";
            }
            if (fresh.expiresAt.getTime() <= Date.now()) {
              return "That limit order expired, so nothing was bought.";
            }
            return null;
          },
        });
      } catch {
        result = {
          ok: false,
          code: "unknown_outcome",
          reason:
            "Something went wrong mid-buy. Check /positions before " +
            "buying again, so you don't buy twice.",
        };
      }
      const name = tokenLabel(order.tokenSymbol, order.mint);

      if (result.ok) {
        await deps.store
          .finishLimitOrder(order.id, {
            status: "filled",
            tradeId: result.trade.id,
          })
          .catch(() => {});
        summary.limitFilled++;
        await deps.store
          .recordEvent(order.userTelegramId, "limit_filled", {
            orderId: order.id,
            mint: order.mint,
            tradeId: result.trade.id,
          })
          .catch(() => {});
        if (!result.alreadyDone) {
          const current =
            order.targetKind === "mcap"
              ? `Mcap now: <b>${formatUsd(info?.marketCapUsd ?? order.targetUsd)}</b>`
              : `Price now: <b>${formatPriceUsd(info?.priceUsd ?? order.targetUsd)}</b>`;
          await deps
            .sendAlert(order.userTelegramId, {
              text:
                `🎯 <b>Limit buy filled — ${name}</b>\n\n` +
                `Target hit: <b>${describeLimitTarget(order)}</b> · ${current}\n` +
                `Spent: <b>${formatUsd(result.usd)} USDC</b>` +
                (result.feeUsd !== null
                  ? `\nFee: <b>${formatUsd(result.feeUsd)}</b>`
                  : "") +
                `\nTx: <a href="${solscanTxUrl(result.signature)}">view on Solscan</a>`,
              buttons: receiptButtons(result.trade.id),
            })
            .catch(() => {});
        }
        continue;
      }

      if (result.code === "automation_off") {
        // Paused between claim and execution: back to pending,
        // no DM (the user just paused), retry after resume.
        await deps.store.releaseLimitOrder(order.id).catch(() => {});
        continue;
      }

      // Definite failure OR unknown outcome: mark failed, never
      // auto-retry. The user can recreate the order in two taps.
      await deps.store
        .finishLimitOrder(order.id, {
          status: "failed",
          error: result.reason,
        })
        .catch(() => {});
      summary.limitFailed++;
      await deps.store
        .recordEvent(order.userTelegramId, "limit_failed", {
          orderId: order.id,
          mint: order.mint,
          code: result.code,
        })
        .catch(() => {});
      await deps
        .sendAlert(order.userTelegramId, {
          text:
            `🎯 <b>Limit buy didn't go through — ${name}</b>\n\n` +
            `Target hit (<b>${describeLimitTarget(order)}</b>), but the ` +
            `buy failed: ${escapeHtml(result.reason)}\n\n` +
            (result.code === "unknown_outcome"
              ? "Pacer won't retry it automatically. Check /positions first."
              : "The order is marked failed — Pacer won't retry it at a " +
                "different price. Paste the contract address to set a new one."),
          buttons: [
            { label: "🎯 Limit orders", data: "menu:limits" },
            { label: "📊 Positions", data: "menu:positions" },
          ],
        })
        .catch(() => {});
    } catch (err) {
      summary.failures++;
      console.error(
        `Limit order check failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
    }
  }
}

async function checkDcaPlans(
  deps: ScheduledDeps,
  now: Date,
  summary: ScheduledSummary,
): Promise<void> {
  const plans = await deps.store.listActiveDcaPlans().catch(() => []);
  for (const plan of plans) {
    if (plan.nextRunAt.getTime() > now.getTime()) continue;
    summary.dcaChecked++;
    try {
      const settings = await deps.store.getUserSettings(plan.userTelegramId);
      const next = nextSlotAfter(plan.nextRunAt, plan.interval, now);
      const name = tokenLabel(plan.tokenSymbol, plan.mint);

      // Cap first: a plan at its cap stops even while paused
      // (stopping spends nothing), DM only when not paused.
      const cap = dcaCapReached(plan);
      if (cap !== null) {
        if (await deps.store.completeDcaPlan(plan.id)) {
          summary.dcaCompleted++;
          await deps.store
            .recordEvent(plan.userTelegramId, "dca_completed", {
              planId: plan.id,
              mint: plan.mint,
              cap,
            })
            .catch(() => {});
          if (!settings.paused) {
            await deps
              .sendAlert(plan.userTelegramId, {
                text:
                  `🔁 <b>DCA finished — ${name}</b>\n\n` +
                  `Your cap was reached (${describeDcaCap(plan)}), so ` +
                  `the plan stopped itself. No more buys will happen.`,
                buttons: [
                  { label: "🔁 DCA plans", data: "menu:dca" },
                  { label: "📊 Positions", data: "menu:positions" },
                ],
              })
              .catch(() => {});
          }
        }
        continue;
      }

      // Atomic slot claim: advancing next_run_at IS the claim.
      const claimed = await deps.store.claimDcaSlot(
        plan.id,
        plan.nextRunAt,
        next,
      );
      if (!claimed) continue;

      if (settings.paused) {
        // Slot skipped, not caught up (documented in help/list UI).
        summary.dcaSkippedPaused++;
        continue;
      }

      let result: ExecuteResult;
      try {
        result = await deps.executor.executeScheduledBuy({
          userTelegramId: plan.userTelegramId,
          mint: plan.mint,
          sizeUsd: plan.amountUsd,
          idempotencyKey: `dca:${plan.id}:${plan.nextRunAt.getTime()}`,
          autoKind: "dca",
          recheck: async () => {
            const fresh = await deps.store.getDcaPlan(plan.id);
            if (!fresh || fresh.status !== "active") {
              return "That DCA plan was paused or cancelled, so nothing was bought.";
            }
            return null;
          },
        });
      } catch {
        result = {
          ok: false,
          code: "unknown_outcome",
          reason:
            "Something went wrong mid-buy. Check /positions before " +
            "buying again, so you don't buy twice.",
        };
      }

      if (result.ok) {
        const after = {
          ...plan,
          spentUsd: plan.spentUsd + result.usd,
          buysDone: plan.buysDone + 1,
        };
        const complete = dcaCapReached(after) !== null;
        await deps.store
          .recordDcaBuy(plan.id, { spentUsd: result.usd, complete })
          .catch(() => {});
        summary.dcaBought++;
        if (complete) summary.dcaCompleted++;
        await deps.store
          .recordEvent(plan.userTelegramId, "dca_bought", {
            planId: plan.id,
            mint: plan.mint,
            tradeId: result.trade.id,
          })
          .catch(() => {});
        if (!result.alreadyDone) {
          await deps
            .sendAlert(plan.userTelegramId, {
              text:
                `🔁 <b>DCA bought ${name}</b>\n\n` +
                `Spent: <b>${formatUsd(result.usd)} USDC</b>` +
                (result.feeUsd !== null
                  ? `\nFee: <b>${formatUsd(result.feeUsd)}</b>`
                  : "") +
                `\nProgress: <b>${describeDcaCap(after)}</b>` +
                (complete
                  ? `\n🏁 Cap reached — this plan is finished, no more buys.`
                  : `\nNext buy: <b>${formatWhenUtc(next)}</b>`) +
                `\nTx: <a href="${solscanTxUrl(result.signature)}">view on Solscan</a>`,
              buttons: receiptButtons(result.trade.id),
            })
            .catch(() => {});
        }
        continue;
      }

      if (result.code === "automation_off") {
        // Paused between claim and execution: slot skipped.
        summary.dcaSkippedPaused++;
        continue;
      }

      summary.dcaFailed++;
      if (result.code === "unknown_outcome") {
        // Money may have moved: count it against the caps.
        const after = {
          ...plan,
          spentUsd: plan.spentUsd + plan.amountUsd,
          buysDone: plan.buysDone + 1,
        };
        await deps.store
          .recordDcaBuy(plan.id, {
            spentUsd: plan.amountUsd,
            complete: dcaCapReached(after) !== null,
          })
          .catch(() => {});
      }
      await deps.store
        .recordEvent(plan.userTelegramId, "dca_failed", {
          planId: plan.id,
          mint: plan.mint,
          code: result.code,
        })
        .catch(() => {});
      await deps
        .sendAlert(plan.userTelegramId, {
          text:
            `🔁 <b>DCA buy didn't go through — ${name}</b>\n\n` +
            `${escapeHtml(result.reason)}\n\n` +
            `This slot is skipped (Pacer won't double the next buy). ` +
            `Next buy: <b>${formatWhenUtc(next)}</b>, unless you pause ` +
            `or cancel the plan.`,
          buttons: [
            { label: "🔁 DCA plans", data: "menu:dca" },
            { label: "📊 Positions", data: "menu:positions" },
          ],
        })
        .catch(() => {});
    } catch (err) {
      summary.failures++;
      console.error(
        `DCA plan check failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
    }
  }
}

/** One monitor tick of limit orders + DCA plans. Never throws. */
export async function checkScheduledBuys(
  deps: ScheduledDeps,
): Promise<ScheduledSummary> {
  const now = deps.now ? deps.now() : new Date();
  const summary: ScheduledSummary = {
    limitChecked: 0,
    limitFilled: 0,
    limitFailed: 0,
    limitExpired: 0,
    dcaChecked: 0,
    dcaBought: 0,
    dcaFailed: 0,
    dcaSkippedPaused: 0,
    dcaCompleted: 0,
    failures: 0,
  };
  await checkLimitOrders(deps, now, summary);
  await checkDcaPlans(deps, now, summary);
  return summary;
}
