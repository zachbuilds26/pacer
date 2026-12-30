/**
 * Leader watcher (PROJECT_PLAN.md §6): Helius enhanced SWAP webhooks in,
 * copy alerts out.
 *
 * - Webhook auth: shared secret, constant-time compare. When no secret is
 *   configured the route rejects everything (see index.ts) — an open
 *   webhook would let anyone forge "leader bought" alerts.
 * - Parsing is defensive: unknown/malformed payloads are ignored, never
 *   crash the bot.
 * - Dedupe by tx signature and idempotent alerts per (user, trade) live
 *   in the store, so Helius replays are harmless.
 * - v0.4: buy fan-out respects user settings (paused / alerts-off get
 *   nothing), Copy buttons lead with the user's default size, and leader
 *   SELLs fan out as copy-sell alerts to followers holding that mint
 *   (deduped per user + leader trade).
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { USDC_MINT } from "./config.js";
import { icon } from "./icons.js";
import type { TokenEnricher, TokenInfo } from "./dexscreener.js";
import {
  clampLabel,
  escapeHtml,
  formatSignedUsd,
  formatUsd,
  note,
  shortenAddress,
  tokenLabel,
} from "./format.js";
import type {
  AlertRecord,
  FollowRecord,
  LeaderRecord,
  LeaderTradeRecord,
  Store,
  TradeSide,
  UserSettings,
} from "./store.js";

export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Quote currencies: the "money" side of a swap. */
const STABLE_MINTS = new Set([USDC_MINT, USDT_MINT]);
const QUOTE_MINTS = new Set([USDC_MINT, USDT_MINT, WSOL_MINT]);

export const ALERT_EXPIRY_MINUTES = 20;
/**
 * Enrichment budget for alerts: DexScreener may take up to its own
 * ~4s timeout, which used to block the alert. We race it at 1.2s
 * and fall back to a mint-only card (symbol/mcap unknown, Copy
 * buttons still work) rather than make the user wait.
 */
export const ENRICHMENT_BUDGET_MS = 1200;

/**
 * Race token enrichment against a budget. Timeout/failure = null
 * (mint-only alert). The late result is dropped; the enricher's
 * own cache still warms for the next alert. Never throws.
 */
export async function enrichWithBudget(
  enrichToken: TokenEnricher | undefined,
  mint: string,
  budgetMs: number = ENRICHMENT_BUDGET_MS,
): Promise<TokenInfo | null> {
  if (!enrichToken) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      enrichToken(mint).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** Plan §6 liquidity floor for alerting (when liquidity is known). */
export const MIN_TOKEN_LIQUIDITY_USD = 15_000;

/* --------------------------- Webhook auth ---------------------------- */

export function verifyWebhookSecret(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected || !provided) return false;
  // Hash both sides so timingSafeEqual always compares equal lengths.
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/* ------------------------- Helius SWAP parsing ----------------------- */

export interface ParsedLeaderTrade {
  leaderWallet: string;
  mint: string;
  side: TradeSide;
  /** USD size when the quote side is a stablecoin, else null. */
  usd: number | null;
  /** Quote-side amount/mint, for later USD estimation (e.g. SOL buys). */
  quoteAmount: number | null;
  quoteMint: string | null;
  txSignature: string;
  occurredAt: Date;
}

interface TokenFlow {
  mint: string;
  amount: number;
}

function uiAmount(raw: unknown): number | null {
  const r = raw as { tokenAmount?: string; decimals?: number } | undefined;
  if (!r || typeof r.tokenAmount !== "string") return null;
  const decimals =
    typeof r.decimals === "number" &&
    Number.isInteger(r.decimals) &&
    r.decimals >= 0 &&
    r.decimals <= 18
      ? r.decimals
      : null;
  if (decimals === null) return null;
  const value = Number(r.tokenAmount) / 10 ** decimals;
  return Number.isFinite(value) ? value : null;
}

/**
 * Parse a Helius enhanced-webhook payload (array of transactions) into
 * leader trades. Only SWAP transactions with an identifiable trader and
 * a non-quote token on one side produce a trade. Stablecoin-to-stablecoin
 * and SOL-to-stablecoin swaps are ignored. Never throws.
 */
export function parseHeliusSwaps(payload: unknown): ParsedLeaderTrade[] {
  const txs: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? [payload]
      : [];
  const trades: ParsedLeaderTrade[] = [];

  for (const rawTx of txs) {
    try {
      const trade = parseOneSwap(rawTx);
      if (trade) trades.push(trade);
    } catch {
      // Malformed entry: skip it, keep processing the rest.
    }
  }
  return trades;
}

function parseOneSwap(rawTx: unknown): ParsedLeaderTrade | null {
  const tx = rawTx as Record<string, unknown>;
  if (!tx || typeof tx !== "object") return null;
  const signature = tx.signature;
  if (typeof signature !== "string" || signature.length === 0) return null;

  const events = tx.events as Record<string, unknown> | undefined;
  const swap = events?.swap as Record<string, unknown> | undefined;
  if (tx.type !== "SWAP" && !swap) return null;
  if (!swap) return null;

  const tokenInputs = Array.isArray(swap.tokenInputs) ? swap.tokenInputs : [];
  const tokenOutputs = Array.isArray(swap.tokenOutputs)
    ? swap.tokenOutputs
    : [];

  // Trader = fee payer when they appear in the swap flows, else the
  // first user account on either side.
  const userAccounts = new Set<string>();
  for (const flow of [...tokenInputs, ...tokenOutputs]) {
    const acct = (flow as Record<string, unknown>)?.userAccount;
    if (typeof acct === "string") userAccounts.add(acct);
  }
  const feePayer = typeof tx.feePayer === "string" ? tx.feePayer : null;
  const trader =
    feePayer && userAccounts.has(feePayer)
      ? feePayer
      : (userAccounts.values().next().value as string | undefined) ??
        feePayer;
  if (!trader) return null;

  const sent: TokenFlow[] = [];
  const received: TokenFlow[] = [];
  for (const flow of tokenInputs) {
    const f = flow as Record<string, unknown>;
    if (f.userAccount !== trader || typeof f.mint !== "string") continue;
    const amount = uiAmount(f.rawTokenAmount);
    if (amount !== null && amount > 0) sent.push({ mint: f.mint, amount });
  }
  for (const flow of tokenOutputs) {
    const f = flow as Record<string, unknown>;
    if (f.userAccount !== trader || typeof f.mint !== "string") continue;
    const amount = uiAmount(f.rawTokenAmount);
    if (amount !== null && amount > 0) received.push({ mint: f.mint, amount });
  }

  // Native SOL side of the swap, if any.
  const nativeInput = swap.nativeInput as
    | { account?: string; amount?: string }
    | undefined;
  const nativeOutput = swap.nativeOutput as
    | { account?: string; amount?: string }
    | undefined;
  if (nativeInput?.account === trader && nativeInput.amount) {
    const sol = Number(nativeInput.amount) / 1e9;
    if (Number.isFinite(sol) && sol > 0) sent.push({ mint: WSOL_MINT, amount: sol });
  }
  if (nativeOutput?.account === trader && nativeOutput.amount) {
    const sol = Number(nativeOutput.amount) / 1e9;
    if (Number.isFinite(sol) && sol > 0) {
      received.push({ mint: WSOL_MINT, amount: sol });
    }
  }

  // Multi-hop swaps can split one side across several flows of the
  // same mint — aggregate before classifying, or sizes under-report.
  const aggregate = (flows: TokenFlow[]): TokenFlow[] => {
    const byMint = new Map<string, number>();
    for (const f of flows) byMint.set(f.mint, (byMint.get(f.mint) ?? 0) + f.amount);
    return [...byMint.entries()].map(([mint, amount]) => ({ mint, amount }));
  };
  const sentAgg = aggregate(sent);
  const receivedAgg = aggregate(received);
  const sentNonQuote = sentAgg.filter((f) => !QUOTE_MINTS.has(f.mint));
  const receivedNonQuote = receivedAgg.filter((f) => !QUOTE_MINTS.has(f.mint));
  const sentQuote = sentAgg.filter((f) => QUOTE_MINTS.has(f.mint));
  const receivedQuote = receivedAgg.filter((f) => QUOTE_MINTS.has(f.mint));

  let side: TradeSide;
  let tokenFlow: TokenFlow;
  let quoteFlows: TokenFlow[];
  if (receivedNonQuote.length > 0 && sentNonQuote.length === 0) {
    side = "buy";
    tokenFlow = receivedNonQuote.reduce((a, b) => (b.amount > a.amount ? b : a));
    quoteFlows = sentQuote;
  } else if (sentNonQuote.length > 0 && receivedNonQuote.length === 0) {
    side = "sell";
    tokenFlow = sentNonQuote.reduce((a, b) => (b.amount > a.amount ? b : a));
    quoteFlows = receivedQuote;
  } else {
    // Quote-to-quote (stable/stable, SOL/stable) or token-to-token:
    // not a copyable buy/sell signal.
    return null;
  }

  let timestampSec =
    typeof tx.timestamp === "number" && Number.isFinite(tx.timestamp)
      ? tx.timestamp
      : null;
  // Helius sends seconds; tolerate millisecond epochs and junk.
  if (timestampSec !== null && timestampSec > 1e12) timestampSec /= 1000;
  if (
    timestampSec !== null &&
    (timestampSec < 1_577_836_800 || timestampSec > Date.now() / 1000 + 3600)
  ) {
    timestampSec = null;
  }
  // Split-quote swaps (part USDC + part SOL): stable legs sum into
  // usd, the SOL leg rides along for price estimation in the fan-out.
  const stableUsd = quoteFlows
    .filter((f) => STABLE_MINTS.has(f.mint))
    .reduce((sum, f) => sum + f.amount, 0);
  const solFlow = quoteFlows.find((f) => f.mint === WSOL_MINT) ?? null;
  return {
    leaderWallet: trader,
    mint: tokenFlow.mint,
    side,
    usd: stableUsd > 0 ? stableUsd : null,
    quoteAmount: solFlow?.amount ?? null,
    quoteMint: solFlow ? WSOL_MINT : null,
    txSignature: signature,
    occurredAt: timestampSec ? new Date(timestampSec * 1000) : new Date(),
  };
}

/* --------------------------- Alert fan-out --------------------------- */

export interface CopyAlertMessage {
  text: string;
  buttons: Array<{ label: string; data: string }>;
}

export type SendAlert = (
  userTelegramId: string,
  message: CopyAlertMessage,
) => Promise<void>;

export function formatCopyAlert(input: {
  alert: AlertRecord;
  trade: LeaderTradeRecord;
  leader: LeaderRecord | null;
  token: TokenInfo | null;
  /** User's default copy size — its button leads, marked with ⭐. */
  defaultCopyUsd?: number;
}): CopyAlertMessage {
  const { alert, trade, leader, token } = input;
  const label = tokenLabel(token?.symbol, trade.mint);
  const leaderName = leader?.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b>`
    : `<code>${shortenAddress(trade.leaderWallet)}</code>`;
  const sizeLabel =
    trade.usd !== null ? formatUsd(trade.usd) : "an unknown amount";
  const lines = [
    `${icon("buy")} <b>Pace-setter bought ${label}</b>`,
    "",
    `Trader: ${leaderName}`,
    `Bought: <b>${sizeLabel}</b>`,
    `Contract: <code>${trade.mint}</code>`,
  ];
  const context: string[] = [];
  if (token?.marketCapUsd) context.push(`Mcap <b>${formatUsd(token.marketCapUsd)}</b>`);
  if (token?.liquidityUsd !== null && token?.liquidityUsd !== undefined) {
    context.push(`Liquidity <b>${formatUsd(token.liquidityUsd)}</b>`);
  }
  if (context.length > 0) lines.push(context.join(" · "));
  if (leader?.stats) {
    lines.push(
      `Their 30d: <b>${formatSignedUsd(leader.stats.realizedPnlUsd30d)}</b> ` +
        `realized · ${Math.round(leader.stats.winRate * 100)}% win rate`,
    );
  }
  lines.push(
    "",
    note(
      `<i>Expires in ${ALERT_EXPIRY_MINUTES}m. Copying can lose money.</i>`,
    ),
  );

  // Default size leads, starred — including a custom default (e.g.
  // $37), which sits alongside the standard sizes without duplicates.
  const sizes = [10, 25, 50];
  const fallback = input.defaultCopyUsd;
  const ordered =
    fallback && Number.isFinite(fallback) && fallback >= 1
      ? [fallback, ...sizes.filter((n) => n !== fallback)]
      : sizes;
  return {
    text: lines.join("\n"),
    buttons: [
      ...ordered.map((n) => ({
        label:
          n === fallback
            ? `🟢 Copy ${formatUsd(n)} ⭐`
            : `🟢 Copy ${formatUsd(n)}`,
        data: `alert:copy:${alert.id}:${n}`,
      })),
      { label: "⏭ Skip", data: `alert:skip:${alert.id}` },
    ],
  };
}

export function formatCopySellAlert(input: {
  trade: LeaderTradeRecord;
  leader: LeaderRecord | null;
  token: TokenInfo | null;
  positionId: string;
  tokensBaseUnits: string;
}): CopyAlertMessage {
  const { trade, token, leader } = input;
  const label = tokenLabel(token?.symbol, trade.mint);
  const leaderName = leader?.label
    ? `<b>${escapeHtml(clampLabel(leader.label))}</b>`
    : `<code>${shortenAddress(trade.leaderWallet)}</code>`;
  const sizeLabel =
    trade.usd !== null ? `Sold: <b>${formatUsd(trade.usd)}</b>\n` : "";
  return {
    text:
      `${icon("sell")} <b>Your pace-setter sold ${label}</b>\n\n` +
      `Trader: ${leaderName}\n` +
      sizeLabel +
      "\nYou still hold it. Sell yours too, or hold — your call:",
    buttons: [
      {
        label: "🔴 Sell all",
        data: `sell:${input.positionId}:100:${input.tokensBaseUnits}`,
      },
      {
        label: "🔴 Sell half",
        data: `sell:${input.positionId}:50:${input.tokensBaseUnits}`,
      },
      { label: "✋ Hold", data: "alert:hold" },
    ],
  };
}

export interface ProcessSummary {
  received: number;
  recorded: number;
  duplicates: number;
  alertsSent: number;
  copySellAlertsSent: number;
  /** Followers whose buy/sell was owned by Phase 2 automation. */
  autoHandled: number;
  filtered: number;
  sendFailures: number;
}

/**
 * Phase 2 automation hooks (automation.ts). Each returns "handled"
 * when automation owned the outcome, "manual" to fall through to the
 * normal alert. Absent = automation not wired, manual alerts only.
 */
export interface WatcherAutomation {
  autoCopy(input: {
    userTelegramId: string;
    alert: AlertRecord;
    trade: LeaderTradeRecord;
    leader: LeaderRecord | null;
    tokenSymbol: string | null;
    follow: FollowRecord;
    settings: UserSettings;
  }): Promise<"handled" | "manual">;
  autoCopySell(input: {
    userTelegramId: string;
    trade: LeaderTradeRecord;
    leader: LeaderRecord | null;
    tokenSymbol: string | null;
    follow: FollowRecord;
    position: import("./store.js").PositionRecord;
  }): Promise<"handled" | "manual">;
}

export interface WatcherDeps {
  store: Store;
  minLeaderBuyUsd: number;
  sendAlert: SendAlert;
  enrichToken?: TokenEnricher;
  now?: () => Date;
  automation?: WatcherAutomation;
  /** Enrichment race budget (tests shrink it). Default 1200ms. */
  enrichmentBudgetMs?: number;
  /** Webhook-received timestamp (ms) for the timing log. */
  receivedAtMs?: number;
  /** Timing-log sink (tests capture it). Default: structured console. */
  logTiming?: (entry: Record<string, unknown>) => void;
}

/**
 * Process one Helius webhook payload end to end:
 * parse → keep followed leaders only → record (deduped) → filter →
 * enrich → create idempotent alerts → send, respecting user settings.
 * Buys fan out as copy alerts; sells fan out as copy-sell alerts to
 * followers who hold that mint.
 */
export async function processHeliusPayload(
  payload: unknown,
  deps: WatcherDeps,
): Promise<ProcessSummary> {
  const now = deps.now ?? (() => new Date());
  const receivedAtMs = deps.receivedAtMs ?? Date.now();
  const budgetMs = deps.enrichmentBudgetMs ?? ENRICHMENT_BUDGET_MS;
  const logTiming =
    deps.logTiming ??
    ((entry: Record<string, unknown>) =>
      console.log(JSON.stringify(entry)));
  const summary: ProcessSummary = {
    received: 0,
    recorded: 0,
    duplicates: 0,
    alertsSent: 0,
    copySellAlertsSent: 0,
    autoHandled: 0,
    filtered: 0,
    sendFailures: 0,
  };

  const parsed = parseHeliusSwaps(payload);
  summary.received = parsed.length;
  if (parsed.length === 0) return summary;

  const followed = new Set(await deps.store.listFollowedLeaderWallets());

  for (const trade of parsed) {
   try {
    if (!followed.has(trade.leaderWallet)) {
      summary.filtered++;
      continue;
    }

    // Enrichment races a 1.2s budget (was: up to ~4s blocking, and
    // SOL-price + token lookups ran one after another). Both lookups
    // run in parallel now; on timeout the alert goes out mint-only.
    // The USD minimum still applies exactly as before, including
    // the SOL-denominated estimate when the SOL price lands in time.
    const enrichStartedAt = Date.now();
    const needsSolPrice =
      trade.usd === null && trade.quoteMint === WSOL_MINT && !!trade.quoteAmount;
    const [solInfo, buyToken] = await Promise.all([
      needsSolPrice
        ? enrichWithBudget(deps.enrichToken, WSOL_MINT, budgetMs)
        : Promise.resolve(null),
      trade.side === "buy"
        ? enrichWithBudget(deps.enrichToken, trade.mint, budgetMs)
        : Promise.resolve(null),
    ]);
    const enrichmentMs = Date.now() - enrichStartedAt;
    let usd = trade.usd;
    if (trade.quoteAmount && solInfo?.priceUsd) {
      usd = (usd ?? 0) + trade.quoteAmount * solInfo.priceUsd;
    } else if (trade.quoteAmount && usd !== null) {
      // SOL leg unpriced: stable leg alone under-reports the size;
      // treat total as unknown rather than alert on a partial size.
      usd = null;
    }
    const { trade: recorded, created } = await deps.store.recordLeaderTrade({
      leaderWallet: trade.leaderWallet,
      mint: trade.mint,
      side: trade.side,
      usd,
      mcapUsd: buyToken?.marketCapUsd ?? null,
      txSignature: trade.txSignature,
      occurredAt: trade.occurredAt,
    });
    if (!created) {
      // Replay: re-run the fan-out. Per-user idempotency (alert rows,
      // copy-sell alert rows, executor keys) makes this safe, and it
      // recovers followers whose first delivery failed mid-fan-out.
      summary.duplicates++;
    } else {
      summary.recorded++;
    }

    // Stale webhook delivery: record it, but never alert on an old
    // entry — copying minutes later means a worse price than theirs.
    if (now().getTime() - trade.occurredAt.getTime() > 10 * 60 * 1000) {
      summary.filtered++;
      continue;
    }

    if (trade.side === "sell") {
      // Dust sells aren't an exit signal.
      if (usd !== null && usd < 50) {
        summary.filtered++;
        continue;
      }
      // Copy-sell: alert followers who hold this mint.
      const token = await enrichWithBudget(
        deps.enrichToken,
        trade.mint,
        budgetMs,
      );
      const leader = await deps.store.getLeader(trade.leaderWallet);
      const followers = await deps.store.listFollowers(trade.leaderWallet);
      for (const userId of followers) {
       try {
        const settings = await deps.store.getUserSettings(userId);
        // Pause kills everything, automation included.
        if (settings.paused) continue;
        const position = await deps.store.getOpenPosition(userId, trade.mint);
        if (!position) continue;
        const first = await deps.store.recordCopySellAlert(
          userId,
          recorded.id,
        );
        // Phase 2: auto copy-sell (opt-in per follow) owns the sell.
        // Runs even on replay (executor key dedupes); unknown/dust
        // sizes are manual-only (automation also enforces this).
        const follow = await deps.store.getFollow(userId, trade.leaderWallet);
        if (
          follow?.autoCopySell &&
          deps.automation &&
          usd !== null &&
          usd >= 50
        ) {
          try {
            const outcome = await deps.automation.autoCopySell({
              userTelegramId: userId,
              trade: recorded,
              leader,
              tokenSymbol: token?.symbol ?? null,
              follow,
              position,
            });
            if (outcome === "handled") {
              summary.autoHandled++;
              continue;
            }
          } catch (err) {
            summary.sendFailures++;
            console.error(
              `Copy-sell automation failed user=${userId} (${err instanceof Error ? err.constructor.name : "unknown"})`,
            );
            continue;
          }
        }
        if (!first) continue; // manual alert already sent once
        if (!settings.alertsEnabled) continue;
        try {
          await deps.sendAlert(
            userId,
            formatCopySellAlert({
              trade: recorded,
              leader,
              token,
              positionId: position.id,
              tokensBaseUnits: position.tokensBaseUnits,
            }),
          );
          summary.copySellAlertsSent++;
        } catch {
          summary.sendFailures++;
        }
       } catch (err) {
         // One follower's failure never stops the rest of the fan-out.
         summary.sendFailures++;
         console.error(
           `Copy-sell fan-out failed user=${userId} (${err instanceof Error ? err.constructor.name : "unknown"})`,
         );
       }
      }
      continue;
    }
    // Unknown USD size can't be checked against the minimum — a tiny
    // SOL buy with no price feed must not alert as a big signal.
    if (usd === null || usd < deps.minLeaderBuyUsd) {
      summary.filtered++;
      continue;
    }

    const token = buyToken;
    if (
      token?.liquidityUsd !== null &&
      token?.liquidityUsd !== undefined &&
      token.liquidityUsd < MIN_TOKEN_LIQUIDITY_USD
    ) {
      summary.filtered++;
      continue;
    }
    const leader = await deps.store.getLeader(trade.leaderWallet);
    const followers = await deps.store.listFollowers(trade.leaderWallet);
    const expiresAt = new Date(
      now().getTime() + ALERT_EXPIRY_MINUTES * 60 * 1000,
    );

    for (const userId of followers) {
     try {
      const settings = await deps.store.getUserSettings(userId);
      if (settings.paused || !settings.alertsEnabled) continue;
      const { alert, created: alertCreated } = await deps.store.createAlert(
        userId,
        recorded.id,
        expiresAt,
      );
      // Phase 2: alert record exists first (idempotency/claim), then
      // auto-copy (opt-in per follow) may execute it immediately.
      // Unknown liquidity = manual alert only, never auto-copy.
      const follow = await deps.store.getFollow(userId, trade.leaderWallet);
      if (
        follow?.autoCopy &&
        deps.automation &&
        alert.status === "pending" &&
        token?.liquidityUsd !== null &&
        token?.liquidityUsd !== undefined
      ) {
        try {
          const outcome = await deps.automation.autoCopy({
            userTelegramId: userId,
            alert,
            trade: recorded,
            leader,
            tokenSymbol: token?.symbol ?? null,
            follow,
            settings,
          });
          if (outcome === "handled") {
            summary.autoHandled++;
            logTiming({
              event: "leader_buy_alert_timing",
              outcome: "auto_copy",
              leader: shortenAddress(trade.leaderWallet),
              mint: shortenAddress(trade.mint),
              enrichmentMs,
              enriched: buyToken !== null,
              totalMs: Date.now() - receivedAtMs,
            });
            continue;
          }
        } catch (err) {
          summary.sendFailures++;
          console.error(
            `Auto-copy failed user=${userId} (${err instanceof Error ? err.constructor.name : "unknown"})`,
          );
          continue;
        }
      }
      if (!alertCreated) continue; // manual alert already sent once
      try {
        await deps.sendAlert(
          userId,
          formatCopyAlert({
            alert,
            trade: recorded,
            leader,
            token,
            defaultCopyUsd: settings.defaultCopyUsd,
          }),
        );
        summary.alertsSent++;
        logTiming({
          event: "leader_buy_alert_timing",
          outcome: "alert_sent",
          leader: shortenAddress(trade.leaderWallet),
          mint: shortenAddress(trade.mint),
          enrichmentMs,
          enriched: buyToken !== null,
          totalMs: Date.now() - receivedAtMs,
        });
      } catch {
        // User blocked the bot, Telegram hiccup, etc. Alert stays
        // recorded; never let one failure stop the fan-out.
        summary.sendFailures++;
      }
     } catch (err) {
       summary.sendFailures++;
       console.error(
         `Copy-alert fan-out failed user=${userId} (${err instanceof Error ? err.constructor.name : "unknown"})`,
       );
     }
    }
   } catch (err) {
     // One trade's failure never stops the rest of the payload.
     summary.sendFailures++;
     console.error(
       `Watcher trade failed (${err instanceof Error ? err.constructor.name : "unknown"})`,
     );
   }
  }

  return summary;
}
