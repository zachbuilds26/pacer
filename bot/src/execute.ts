/**
 * Trade executor (PROJECT_PLAN.md §6): quote → build → sign → submit
 * through the Vibed terminal, with the user's bot-wallet key decrypted
 * only in memory at signing time. Keys and signed transactions are never
 * logged.
 *
 * Safety invariants:
 * - Idempotency key per copy alert / sell button: double-taps collapse to
 *   one execution, in-process and in the database.
 * - A claimed alert is only released for retry when the trade definitely
 *   did not execute (precheck/quote/build failure). Once submit is
 *   attempted, an unknown outcome never auto-retries.
 * - Positions only change after a confirmed submit.
 */
import {
  Connection,
  Keypair,
  VersionedTransaction,
} from "@solana/web3.js";
import { decryptSecret } from "./crypto.js";
import type {
  AutoKind,
  PositionRecord,
  Store,
  TradeRecord,
  TradeSource,
} from "./store.js";
import { isValidSolanaAddress } from "./leaders.js";
import {
  balancesBaseUnits,
  getBalances,
  getMintDecimals,
  getTokenBalanceBaseUnits,
  type Balances,
} from "./wallet.js";
import { withUserMoneyLock } from "./lock.js";
import {
  usdcBaseUnitsToUsd,
  VibedError,
  type VibedClient,
  type VibedQuote,
} from "./vibed.js";

export const MIN_SOL_FOR_TRADE = 0.01;

/** Quote may exceed the authorized buy size by at most this (1%). */
export const QUOTE_TOLERANCE_BPS = 100n;
/** minAmountOut must be at least this share of amountOut (90%). */
export const MIN_OUT_FLOOR_BPS = 9_000n;

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAMS = new Set([
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
]);

function baseUnits(v: string | null): bigint | null {
  return v !== null && /^\d+$/.test(v) ? BigInt(v) : null;
}

/**
 * Bind a quote (and the build's quote, when present) to what the user
 * actually authorized. Returns a plain-words rejection or null.
 * - Buy: amountIn <= authorized USD + 1% (min $0.01) tolerance.
 * - Sell: amountIn within 1% under / never over the authorized tokens;
 *   proceeds and fee sanity.
 * - Both: minAmountOut present, > 0, >= 90% of amountOut (slippage
 *   floor), and the build quote may not drift >10% worse than the
 *   quote the user was shown.
 */
export function validateQuoteBinding(input: {
  side: "buy" | "sell";
  authorizedUsd?: number;
  authorizedTokens?: bigint;
  quote: VibedQuote;
  builtQuote: VibedQuote | null;
}): string | null {
  const reject =
    "The trading service quoted terms outside what you authorized, so Pacer refused to sign. No money moved — try again.";
  const check = (q: VibedQuote): boolean => {
    const amountIn = baseUnits(q.amountIn);
    const amountOut = baseUnits(q.amountOut);
    const minOut = baseUnits(q.minAmountOut);
    const fee = baseUnits(q.feeOut);
    if (amountIn === null || amountOut === null || amountIn <= 0n || amountOut <= 0n) return false;
    if (minOut === null || minOut <= 0n) return false;
    if (minOut * 10_000n < amountOut * MIN_OUT_FLOOR_BPS) return false;
    if (input.side === "buy") {
      const authorized = BigInt(Math.round((input.authorizedUsd ?? 0) * 1_000_000));
      const tolerance = authorized * QUOTE_TOLERANCE_BPS / 10_000n;
      const cap = authorized + (tolerance > 10_000n ? tolerance : 10_000n);
      if (amountIn > cap) return false;
      if (fee !== null && fee > amountIn) return false;
    } else {
      const authorized = input.authorizedTokens ?? 0n;
      if (amountIn > authorized) return false;
      if (amountIn * 100n < authorized * 99n) return false;
      // Proceeds sanity: fee can never eat more than the proceeds.
      if (fee !== null && fee > amountOut) return false;
    }
    return true;
  };
  if (!check(input.quote)) return reject;
  if (input.builtQuote) {
    if (!check(input.builtQuote)) return reject;
    const qIn = baseUnits(input.quote.amountIn)!;
    const bIn = baseUnits(input.builtQuote.amountIn)!;
    const qOut = baseUnits(input.quote.amountOut)!;
    const bOut = baseUnits(input.builtQuote.amountOut)!;
    const qMin = baseUnits(input.quote.minAmountOut)!;
    const bMin = baseUnits(input.builtQuote.minAmountOut)!;
    if (bIn * 10_000n > qIn * 10_100n + 100_000_000n) return reject;
    if (bOut * 10n < qOut * 9n) return reject;
    if (bMin * 10n < qMin * 9n) return reject;
  }
  return null;
}

/**
 * Inspect a built transaction before signing (never blind-sign):
 * fee payer must be the user's wallet, exactly one required signature,
 * and no instruction may be a System transfer or a token
 * approve/approveChecked/closeAccount/setAuthority. Program ids that
 * live in an address lookup table cannot be verified from static keys,
 * so those transactions are refused rather than guessed at. (Account
 * keys behind lookup tables are likewise not fully decodable here —
 * see docs/AUDIT.md for the residual limit.)
 */
export function inspectBuiltTransaction(
  tx: VersionedTransaction,
  expectedPubkey: string,
): string | null {
  const keys = tx.message.staticAccountKeys;
  const required = tx.message.header.numRequiredSignatures;
  if (required !== 1 || !keys[0] || keys[0].toBase58() !== expectedPubkey) {
    return "Built transaction has an unexpected signer.";
  }
  for (const ix of tx.message.compiledInstructions) {
    if (ix.programIdIndex >= keys.length) {
      return "Built transaction uses an unverifiable lookup-table program.";
    }
    const program = keys[ix.programIdIndex]!.toBase58();
    const data = ix.data;
    if (program === SYSTEM_PROGRAM) {
      // System instruction enum is u32 LE: 2 = Transfer, 11 = TransferWithSeed.
      const kind = data.length >= 4
        ? data[0]! | (data[1]! << 8) | (data[2]! << 16) | (data[3]! << 24)
        : -1;
      if (kind === 2 || kind === 11) {
        return "Built transaction contains a SOL transfer Pacer did not authorize.";
      }
    }
    if (TOKEN_PROGRAMS.has(program) && data.length >= 1) {
      // SPL Token: 4 Approve, 6 SetAuthority, 9 CloseAccount, 13 ApproveChecked.
      if ([4, 6, 9, 13].includes(data[0]!)) {
        return "Built transaction contains a token approval/close Pacer did not authorize.";
      }
    }
  }
  return null;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58EncodeBytes(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) { digits.push(carry % 58); carry = Math.floor(carry / 58); }
  }
  let out = "1".repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    if (!(zeros === bytes.length && i === 0 && digits[i] === 0)) out += BASE58[digits[i]!]!;
  }
  return out;
}

/** The transaction's own signature (first signer), base58. */
export function signedTxSignature(signedTransactionBase64: string): string {
  const tx = VersionedTransaction.deserialize(
    Buffer.from(signedTransactionBase64, "base64"),
  );
  const sig = tx.signatures[0];
  if (!sig || sig.every((b) => b === 0)) throw new Error("Unsigned transaction.");
  return base58EncodeBytes(sig);
}


export type ExecuteResult =
  | {
      ok: true;
      trade: TradeRecord;
      position: PositionRecord;
      symbol: string | null;
      feeUsd: number | null;
      signature: string;
      /** Buy: USD spent. Sell: USD proceeds. */
      usd: number;
      realizedPnlUsd: number | null;
      alreadyDone: boolean;
    }
  | {
      ok: false;
      /** Plain-words reason, safe to show the user. */
      reason: string;
      code:
        | "disabled"
        | "expired"
        | "already_handled"
        | "not_found"
        | "precheck"
        | "failed"
        | "unknown_outcome"
        /** Auto-copy daily cap reached; alert NOT claimed. */
        | "cap_exceeded"
        /** Automation was switched off / paused before execution. */
        | "automation_off";
    };

export interface ExecutorDeps {
  store: Store;
  /** Null = VIBED_TERMINAL_KEY unset, trading disabled. */
  vibed: VibedClient | null;
  masterKey: Buffer;
  maxCopyUsd: number;
  /** Cap on a single manual (paste-CA) buy. Default 1000. */
  manualMaxBuyUsd?: number;
  connection?: Connection;
  /** Injectable for tests. */
  getBalancesFn?: (pubkey: string) => Promise<Balances>;
  /** Injectable for tests; defaults to on-chain token balance. */
  getTokenBalanceFn?: (
    pubkey: string,
    mint: string,
  ) => Promise<bigint | null>;
}

export class TradeExecutor {
  private readonly deps: ExecutorDeps;
  /** In-flight executions by idempotency key — concurrent taps share one. */
  private readonly inFlight = new Map<string, Promise<ExecuteResult>>();

  constructor(deps: ExecutorDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return this.deps.vibed !== null;
  }

  private balances(pubkey: string): Promise<Balances> {
    if (this.deps.getBalancesFn) return this.deps.getBalancesFn(pubkey);
    if (!this.deps.connection) {
      return Promise.reject(new Error("No RPC connection configured."));
    }
    return getBalances(this.deps.connection, pubkey);
  }

  private async tokenBalance(
    pubkey: string,
    mint: string,
  ): Promise<bigint | null> {
    try {
      if (this.deps.getTokenBalanceFn) {
        return await this.deps.getTokenBalanceFn(pubkey, mint);
      }
      if (!this.deps.connection) return null;
      return await getTokenBalanceBaseUnits(this.deps.connection, pubkey, mint);
    } catch {
      return null; // guard is best-effort; never block a sell on RPC flake
    }
  }

  private runOnce(
    key: string,
    fn: () => Promise<ExecuteResult>,
  ): Promise<ExecuteResult> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  /**
   * Execute a Copy tap from an alert. With `auto` set this is the
   * Phase 2 auto-copy path: same alert claim + idempotency key as a
   * manual tap (so the two can never double-buy), plus pause/alerts/
   * follow re-checks and the daily cap — all inside the per-user
   * money lock, so concurrent leader buys can't race the cap.
   */
  async executeCopy(input: {
    userTelegramId: string;
    alertId: string;
    sizeUsd: number;
    auto?: { dailyCapUsd: number; now?: Date };
  }): Promise<ExecuteResult> {
    if (!this.deps.vibed) {
      return {
        ok: false,
        code: "disabled",
        reason:
          "Trading isn't switched on yet, so no trade was placed and no money moved.",
      };
    }
    const key = `copy:${input.alertId}:${input.userTelegramId}`;
    return this.runOnce(key, () =>
      withUserMoneyLock(input.userTelegramId, () =>
        this.executeCopyInner(input, key),
      ),
    );
  }

  /**
   * Execute a manual buy from a pasted contract address (token card).
   * `intentId` identifies the card/button the user tapped: double-taps
   * on the same button collapse to one buy, exactly like copy alerts.
   * A fresh card (or Refresh) mints a fresh intent for a new buy.
   */
  async executeManualBuy(input: {
    userTelegramId: string;
    mint: string;
    sizeUsd: number;
    intentId: string;
  }): Promise<ExecuteResult> {
    if (!this.deps.vibed) {
      return {
        ok: false,
        code: "disabled",
        reason:
          "Trading isn't switched on yet, so no trade was placed and no money moved.",
      };
    }
    if (!isValidSolanaAddress(input.mint)) {
      return {
        ok: false,
        code: "precheck",
        reason: "That doesn't look like a valid Solana contract address.",
      };
    }
    const key = `manual:${input.userTelegramId}:${input.intentId}`;
    return this.runOnce(key, () =>
      withUserMoneyLock(input.userTelegramId, () =>
        this.executeBuyInner({
          userTelegramId: input.userTelegramId,
          mint: input.mint,
          sizeUsd: input.sizeUsd,
          idempotencyKey: key,
          source: "manual",
          sourceAlertId: null,
          capUsd: this.deps.manualMaxBuyUsd ?? 1000,
        }),
      ),
    );
  }

  /**
   * Phase 3 scheduled buy (limit order / DCA slot). Same engine,
   * money lock, balance/SOL prechecks and manual-buy cap as a
   * paste-CA buy; the caller supplies the idempotency key (one per
   * limit order / DCA slot). Pause is re-checked INSIDE the lock:
   * a pause that lands after the monitor claimed the order still
   * stops the money moving ("automation_off", nothing claimed here).
   */
  async executeScheduledBuy(input: {
    userTelegramId: string;
    mint: string;
    sizeUsd: number;
    idempotencyKey: string;
    autoKind: "limit_buy" | "dca";
    /** Re-checked INSIDE the money lock (plan/order still live?). */
    recheck?: () => Promise<string | null>;
  }): Promise<ExecuteResult> {
    if (!this.deps.vibed) {
      return {
        ok: false,
        code: "disabled",
        reason:
          "Trading isn't switched on yet, so no trade was placed and no money moved.",
      };
    }
    if (!isValidSolanaAddress(input.mint)) {
      return {
        ok: false,
        code: "precheck",
        reason: "That doesn't look like a valid Solana contract address.",
      };
    }
    return this.runOnce(input.idempotencyKey, () =>
      withUserMoneyLock(input.userTelegramId, async () => {
        const settings = await this.deps.store.getUserSettings(
          input.userTelegramId,
        );
        if (settings.paused) {
          return {
            ok: false as const,
            code: "automation_off" as const,
            reason:
              "Paused — automation didn't trade. Resume to let it run again.",
          };
        }
        const recheckReason = input.recheck
          ? await input.recheck().catch(() => "Automation was switched off.")
          : null;
        if (recheckReason) {
          return {
            ok: false as const,
            code: "automation_off" as const,
            reason: recheckReason,
          };
        }
        return this.executeBuyInner({
          userTelegramId: input.userTelegramId,
          mint: input.mint,
          sizeUsd: input.sizeUsd,
          idempotencyKey: input.idempotencyKey,
          source: "manual",
          sourceAlertId: null,
          autoKind: input.autoKind,
          capUsd: this.deps.manualMaxBuyUsd ?? 1000,
        });
      }),
    );
  }

  private async executeCopyInner(
    input: {
      userTelegramId: string;
      alertId: string;
      sizeUsd: number;
      auto?: { dailyCapUsd: number; now?: Date };
    },
    idempotencyKey: string,
  ): Promise<ExecuteResult> {
    const { store, maxCopyUsd } = this.deps;

    const sizeError = this.buySizeError(input.sizeUsd, maxCopyUsd, "copy");
    if (sizeError) return sizeError;

    // If this exact copy already confirmed (e.g. tap after restart),
    // report it instead of trading again.
    const prior = await store.getTradeByIdempotencyKey(idempotencyKey);
    if (prior?.status === "confirmed" && prior.txSignature) {
      const position = (await store.listOpenPositions(input.userTelegramId))
        .find((p) => p.mint === prior.mint);
      if (position) {
        return {
          ok: true,
          trade: prior,
          position,
          symbol: position.tokenSymbol,
          feeUsd: prior.feeUsd,
          signature: prior.txSignature,
          usd: prior.usdIn ?? input.sizeUsd,
          realizedPnlUsd: null,
          alreadyDone: true,
        };
      }
    }

    if (input.auto) {
      const gate = await this.autoCopyGate(input, input.auto);
      if (gate) return gate;
    }

    const claim = await store.recordCopyIntent(
      input.alertId,
      input.userTelegramId,
      input.sizeUsd,
    );
    if (claim === "expired") {
      return {
        ok: false,
        code: "expired",
        reason:
          "Too late — this alert expired. Prices move fast; copying a stale entry usually means a worse price than the pace-setter got.",
      };
    }
    if (claim === "not_found") {
      return { ok: false, code: "not_found", reason: "That alert is gone." };
    }
    if (claim === "already_handled") {
      return {
        ok: false,
        code: "already_handled",
        reason: "Already handled — check /positions.",
      };
    }

    const alert = await store.getAlert(input.alertId);
    const leaderTrade = alert
      ? await store.getLeaderTrade(alert.leaderTradeId)
      : null;
    if (!leaderTrade) {
      await store.releaseAlert(input.alertId, input.userTelegramId);
      return { ok: false, code: "not_found", reason: "That alert is gone." };
    }

    return this.executeBuyInner({
      userTelegramId: input.userTelegramId,
      mint: leaderTrade.mint,
      sizeUsd: input.sizeUsd,
      idempotencyKey,
      source: "copy",
      sourceAlertId: input.alertId,
      autoKind: input.auto ? "auto_copy" : null,
      capUsd: maxCopyUsd,
      // Only release the alert for retry when nothing was submitted.
      onDefiniteFail: () =>
        store.releaseAlert(input.alertId, input.userTelegramId),
    });
  }

  /**
   * Phase 2 auto-copy gates, re-checked inside the money lock right
   * before the alert claim: pause/alerts-off/follow-toggled-off all
   * stop the trade, and today's auto-copy spend + this size must fit
   * the daily cap. Returns a failure result, or null to proceed.
   * The alert is NOT claimed on gate failure, so manual Copy buttons
   * in the notice message still work.
   */
  private async autoCopyGate(
    input: { userTelegramId: string; alertId: string; sizeUsd: number },
    auto: { dailyCapUsd: number; now?: Date },
  ): Promise<ExecuteResult | null> {
    const { store } = this.deps;
    const settings = await store.getUserSettings(input.userTelegramId);
    if (settings.paused || !settings.alertsEnabled) {
      return {
        ok: false,
        code: "automation_off",
        reason: settings.paused
          ? "Pacer is paused, so auto-copy didn't trade. Resume to re-enable automation."
          : "Alerts are off, so auto-copy didn't trade.",
      };
    }
    const alert = await store.getAlert(input.alertId);
    const leaderTrade = alert
      ? await store.getLeaderTrade(alert.leaderTradeId)
      : null;
    if (!leaderTrade) {
      return { ok: false, code: "not_found", reason: "That alert is gone." };
    }
    const follow = await store.getFollow(
      input.userTelegramId,
      leaderTrade.leaderWallet,
    );
    if (!follow?.autoCopy) {
      return {
        ok: false,
        code: "automation_off",
        reason: "Auto-copy is off for this pace-setter, so no trade was placed.",
      };
    }
    const now = auto.now ?? new Date();
    const startOfDayUtc = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const spentToday = await store.sumAutoCopyUsdSince(
      input.userTelegramId,
      startOfDayUtc,
    );
    if (spentToday + input.sizeUsd > auto.dailyCapUsd) {
      return {
        ok: false,
        code: "cap_exceeded",
        reason:
          `Daily auto-copy cap reached: $${spentToday.toFixed(2)} of ` +
          `$${auto.dailyCapUsd} already auto-copied today (UTC), so this ` +
          `$${input.sizeUsd} copy was not placed automatically. ` +
          "You can still copy it yourself below, or raise the cap in Settings.",
      };
    }
    return null;
  }

  private buySizeError(
    sizeUsd: number,
    capUsd: number,
    source: TradeSource,
  ): ExecuteResult | null {
    const noun = source === "copy" ? "Copy size" : "Buy amount";
    if (!Number.isFinite(sizeUsd) || sizeUsd < 1 || sizeUsd > 10_000) {
      return {
        ok: false,
        code: "precheck",
        reason: `${noun} must be between $1 and $10,000.`,
      };
    }
    if (sizeUsd > capUsd) {
      return {
        ok: false,
        code: "precheck",
        reason:
          source === "copy"
            ? `Copy size is capped at $${capUsd} per trade right now. Pick a smaller amount.`
            : `Manual buys are capped at $${capUsd} per trade right now. Enter a smaller amount.`,
      };
    }
    return null;
  }

  /** Shared buy engine for copy taps and manual paste-CA buys. */
  private async executeBuyInner(input: {
    userTelegramId: string;
    mint: string;
    sizeUsd: number;
    idempotencyKey: string;
    source: TradeSource;
    sourceAlertId: string | null;
    autoKind?: AutoKind | null;
    capUsd: number;
    onDefiniteFail?: () => Promise<unknown>;
  }): Promise<ExecuteResult> {
    const { store, vibed } = this.deps;
    if (!vibed) throw new Error("unreachable");
    const { idempotencyKey } = input;

    const sizeError = this.buySizeError(input.sizeUsd, input.capUsd, input.source);
    if (sizeError) {
      await input.onDefiniteFail?.().catch(() => {});
      return sizeError;
    }

    // Same intent already confirmed (double-tap after restart, or the
    // same card button tapped again): report it, never buy twice.
    const prior = await store.getTradeByIdempotencyKey(idempotencyKey);
    if (prior?.status === "confirmed" && prior.txSignature) {
      const position = (await store.listOpenPositions(input.userTelegramId))
        .find((p) => p.mint === prior.mint);
      if (position) {
        return {
          ok: true,
          trade: prior,
          position,
          symbol: position.tokenSymbol,
          feeUsd: prior.feeUsd,
          signature: prior.txSignature,
          usd: prior.usdIn ?? input.sizeUsd,
          realizedPnlUsd: null,
          alreadyDone: true,
        };
      }
      return {
        ok: false,
        code: "already_handled",
        reason:
          input.source === "manual"
            ? "Already bought from that card — paste the contract address again for a fresh card if you want to buy more."
            : "Already copied — check /positions.",
      };
    }

    const fail = async (
      reason: string,
      code: "precheck" | "failed" | "unknown_outcome",
      tradeId?: string,
    ): Promise<ExecuteResult> => {
      if (tradeId) {
        await store.updateTrade(tradeId, { status: "failed", error: reason });
      }
      // Only release for retry when nothing was submitted.
      if (code !== "unknown_outcome") {
        await input.onDefiniteFail?.().catch(() => {});
      }
      return { ok: false, code, reason };
    };

    const wallet = await store.getWalletByUser(input.userTelegramId);
    if (!wallet) {
      return fail(
        "You don't have a Pacer wallet yet — send /start first.",
        "precheck",
      );
    }

    let balances: Balances;
    try {
      balances = await this.balances(wallet.pubkey);
    } catch {
      return fail(
        "Couldn't check your balance right now (network hiccup). No money moved — try again in a moment.",
        "precheck",
      );
    }
    const exact = balancesBaseUnits(balances);
    if (exact.usdcBaseUnits < BigInt(Math.round(input.sizeUsd * 1_000_000))) {
      return fail(
        `Not enough USDC: you have $${balances.usdc.toFixed(2)}, this ${input.source === "copy" ? "copy" : "buy"} needs $${input.sizeUsd}. ` +
          `Deposit to your wallet address (see /wallet) or pick a smaller amount.`,
        "precheck",
      );
    }
    if (exact.lamports < BigInt(MIN_SOL_FOR_TRADE * 1e9)) {
      return fail(
        `Your wallet needs a little SOL for network fees (you have ${balances.sol.toFixed(4)} SOL). ` +
          `Send at least 0.02 SOL to your deposit address (see /wallet), then tap ${input.source === "copy" ? "Copy" : "Buy"} again.`,
        "precheck",
      );
    }

    const { trade, created: tradeCreated } = await store.createTrade({
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      side: "buy",
      usdIn: input.sizeUsd,
      idempotencyKey,
      sourceAlertId: input.sourceAlertId,
      source: input.source,
      autoKind: input.autoKind ?? null,
    });
    if (trade.userTelegramId !== input.userTelegramId) {
      return fail("Already handled — check /positions.", "failed");
    }
    if (trade.status === "confirmed" && trade.txSignature) {
      return {
        ok: false,
        code: "already_handled",
        reason:
          input.source === "manual"
            ? "Already bought from that card — paste the contract address again for a fresh card."
            : "Already copied — check /positions.",
      };
    }
    if (trade.status === "submitted" || (trade.status === "pending" && !tradeCreated)) {
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          `This ${input.source === "copy" ? "copy" : "buy"} is already being processed. Check /positions in a moment before trying anything else.`,
      };
    }

    const request = {
      wallet: wallet.pubkey,
      mint: input.mint,
      side: "buy" as const,
      usd: input.sizeUsd,
    };

    let quote;
    let built;
    try {
      quote = await vibed.quote(request);
      built = await vibed.build(request);
    } catch (err) {
      return fail(
        err instanceof VibedError
          ? err.message
          : "Trade couldn't go through. No money moved — try again.",
        "failed",
        trade.id,
      );
    }
    const bindingError = validateQuoteBinding({
      side: "buy",
      authorizedUsd: input.sizeUsd,
      quote,
      builtQuote: built.quote,
    });
    if (bindingError) return fail(bindingError, "failed", trade.id);
    const effectiveQuote = built.quote ?? quote;
    const feeUsd = usdcBaseUnitsToUsd(effectiveQuote.feeOut);
    const spentUsd =
      usdcBaseUnitsToUsd(effectiveQuote.amountIn) ?? input.sizeUsd;
    // Record the guaranteed minimum received, not the optimistic quote.
    const tokensReceived = effectiveQuote.minAmountOut!;
    const tokenInfo = await vibed.token(input.mint).catch(() => null);
    const decimals =
      tokenInfo?.decimals ??
      (this.deps.connection
        ? await getMintDecimals(this.deps.connection, input.mint)
        : null) ??
      6;
    const symbol = tokenInfo?.symbol ?? null;

    let signed: { signedTransaction: string; signature: string };
    try {
      signed = await this.sign(
        built.transaction,
        wallet.encryptedSecret,
        wallet.pubkey,
      );
    } catch {
      return fail(
        "Couldn't sign this trade on our side. No money moved — try again, and tell us if it keeps happening.",
        "failed",
        trade.id,
      );
    }
    const signedTransaction = signed.signedTransaction;

    // Persist the signed signature BEFORE submit: a crash after this
    // point can always be reconciled against the chain.
    await store.updateTrade(trade.id, {
      status: "submitted",
      tokensBaseUnits: tokensReceived,
      tokenDecimals: decimals,
      feeUsd,
      usdIn: spentUsd,
      txSignature: signed.signature,
      signedTxSignature: signed.signature,
    });

    let signature: string;
    try {
      ({ signature } = await vibed.submit({
        wallet: wallet.pubkey,
        mint: input.mint,
        signedTransaction,
        fingerprint: built.fingerprint,
      }));
    } catch (err) {
      await store.updateTrade(trade.id, { error: "submit outcome unknown" });
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          err instanceof VibedError
            ? err.message
            : "The trade was sent but confirmation didn't come back. Check /positions before trying again, so you don't buy twice.",
      };
    }
    if (signature !== signed.signature) {
      // The service claims a different transaction landed than the one
      // we signed: outcome unknown, never confirm against it.
      await store.updateTrade(trade.id, {
        error: "submit signature mismatch",
      });
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          "The trade was sent but confirmation didn't match. Check /positions before trying again, so you don't buy twice.",
      };
    }

    // Position + trade confirmation in ONE store transaction.
    const position = await store.applyConfirmedBuy({
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      tokenSymbol: symbol,
      tokenDecimals: decimals,
      tokensBaseUnits: tokensReceived,
      costUsd: spentUsd,
      confirmTradeId: trade.id,
      txSignature: signature,
    });
    const confirmed = await store.getTradeById(trade.id);
    return {
      ok: true,
      trade: confirmed ?? trade,
      position,
      symbol,
      feeUsd,
      signature,
      usd: spentUsd,
      realizedPnlUsd: null,
      alreadyDone: false,
    };
  }

  /**
   * Sell a percentage of a position. The button carries the position's
   * token amount at render time (`snapshotBaseUnits`): if the position
   * changed since, we refuse rather than sell the wrong amount, and the
   * idempotency key makes double-taps collapse to one sell.
   */
  async executeSell(input: {
    userTelegramId: string;
    positionId: string;
    /** Whole percent 1-100. Manual buttons use 25/50/100; automation
     * (proportional copy-sell) may use any value in range. */
    percent: number;
    snapshotBaseUnits: string;
    /** 'manual' when sold from a paste-CA token card. Default 'copy'. */
    source?: TradeSource;
    /** Phase 2 automation origin, recorded on the trade. */
    autoKind?: AutoKind | null;
    /**
     * Caller-supplied idempotency key (automation: one per leader
     * trade / position-opening, so replays collapse). Default derives
     * from the button snapshot as before.
     */
    idempotencyKey?: string;
    /** Automation guard re-checked INSIDE the money lock. */
    recheck?: () => Promise<string | null>;
  }): Promise<ExecuteResult> {
    if (!this.deps.vibed) {
      return {
        ok: false,
        code: "disabled",
        reason:
          "Trading isn't switched on yet, so nothing was sold.",
      };
    }
    // Default key includes the position version (updatedAt): the same
    // button after the position changed is a different intent, while a
    // true double-tap still collapses to one sell.
    let version = "";
    if (!input.idempotencyKey) {
      const pos = await this.deps.store
        .getPositionById(input.positionId)
        .catch(() => null);
      version = pos ? `:${pos.updatedAt.getTime()}` : "";
    }
    const key =
      input.idempotencyKey ??
      `sell:${input.userTelegramId}:${input.positionId}:${input.percent}:${input.snapshotBaseUnits}${version}`;
    return this.runOnce(key, () =>
      withUserMoneyLock(input.userTelegramId, () =>
        this.executeSellInner(input, key),
      ),
    );
  }

  private async executeSellInner(
    input: {
      userTelegramId: string;
      positionId: string;
      percent: number;
      snapshotBaseUnits: string;
      source?: TradeSource;
      autoKind?: AutoKind | null;
      idempotencyKey?: string;
      recheck?: () => Promise<string | null>;
    },
    idempotencyKey: string,
  ): Promise<ExecuteResult> {
    const { store, vibed } = this.deps;
    if (!vibed) throw new Error("unreachable");
    if (input.recheck) {
      const reason = await input.recheck().catch(
        () => "Automation was switched off, so nothing was sold.",
      );
      if (reason) return { ok: false, code: "automation_off", reason };
    }

    if (
      !Number.isInteger(input.percent) ||
      input.percent < 1 ||
      input.percent > 100
    ) {
      return { ok: false, code: "precheck", reason: "Invalid sell amount." };
    }
    const position = await store.getPositionById(input.positionId);
    if (!position || position.userTelegramId !== input.userTelegramId) {
      return { ok: false, code: "not_found", reason: "Position not found." };
    }

    const prior = await store.getTradeByIdempotencyKey(idempotencyKey);
    if (prior?.status === "confirmed" && prior.txSignature) {
      return {
        ok: true,
        trade: prior,
        position,
        symbol: position.tokenSymbol,
        feeUsd: prior.feeUsd,
        signature: prior.txSignature,
        usd: prior.usdIn ?? 0,
        realizedPnlUsd: prior.realizedPnlUsd,
        alreadyDone: true,
      };
    }
    if (
      position.status !== "open" ||
      position.tokensBaseUnits !== input.snapshotBaseUnits
    ) {
      return {
        ok: false,
        code: "already_handled",
        reason:
          "This position changed since that button was made. Open /positions for fresh Sell buttons.",
      };
    }

    const held = BigInt(position.tokensBaseUnits);
    const sellAmount =
      input.percent === 100
        ? held
        : (held * BigInt(input.percent)) / 100n;
    if (sellAmount <= 0n) {
      return {
        ok: false,
        code: "precheck",
        reason: "Position is too small to sell that slice.",
      };
    }

    const wallet = await store.getWalletByUser(input.userTelegramId);
    if (!wallet) {
      return {
        ok: false,
        code: "precheck",
        reason: "You don't have a Pacer wallet yet — send /start first.",
      };
    }
    let balances: Balances;
    try {
      balances = await this.balances(wallet.pubkey);
    } catch {
      return {
        ok: false,
        code: "precheck",
        reason:
          "Couldn't check your balance right now (network hiccup). Nothing was sold — try again.",
      };
    }
    if (balancesBaseUnits(balances).lamports < BigInt(MIN_SOL_FOR_TRADE * 1e9)) {
      return {
        ok: false,
        code: "precheck",
        reason:
          `Your wallet needs a little SOL for network fees (you have ${balances.sol.toFixed(4)} SOL). ` +
          "Send at least 0.02 SOL to your deposit address (see /wallet), then sell again.",
      };
    }

    // On-chain balance guard: if a previous sell actually landed but
    // its confirmation was lost, the wallet no longer holds this
    // amount — refuse instead of selling a second slice.
    const onChain = await this.tokenBalance(wallet.pubkey, position.mint);
    if (onChain !== null && onChain < sellAmount) {
      return {
        ok: false,
        code: "already_handled",
        reason:
          "Your wallet holds less of this token than that button expects — " +
          "a previous sell may already have gone through. Open /positions " +
          "for the current picture before selling again.",
      };
    }

    const { trade, created: tradeCreated } = await store.createTrade({
      userTelegramId: input.userTelegramId,
      mint: position.mint,
      side: "sell",
      usdIn: null,
      idempotencyKey,
      source: input.source ?? "copy",
      autoKind: input.autoKind ?? null,
    });
    if (trade.userTelegramId !== input.userTelegramId) {
      return {
        ok: false,
        code: "already_handled",
        reason: "Already handled — check /positions.",
      };
    }
    if (trade.status === "submitted" || (trade.status === "pending" && !tradeCreated)) {
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          "This sell is already being processed. Check /positions in a moment.",
      };
    }

    const request = {
      wallet: wallet.pubkey,
      mint: position.mint,
      side: "sell" as const,
      amount: sellAmount.toString(),
    };

    let quote;
    let built;
    try {
      quote = await vibed.quote(request);
      built = await vibed.build(request);
    } catch (err) {
      const reason =
        err instanceof VibedError
          ? err.message
          : "Sell couldn't go through. Nothing was sold — try again.";
      await store.updateTrade(trade.id, { status: "failed", error: reason });
      return { ok: false, code: "failed", reason };
    }
    const bindingError = validateQuoteBinding({
      side: "sell",
      authorizedTokens: sellAmount,
      quote,
      builtQuote: built.quote,
    });
    if (bindingError) {
      await store.updateTrade(trade.id, { status: "failed", error: bindingError });
      return { ok: false, code: "failed", reason: bindingError };
    }
    const effectiveQuote = built.quote ?? quote;
    const feeUsd = usdcBaseUnitsToUsd(effectiveQuote.feeOut);
    const proceedsUsd = usdcBaseUnitsToUsd(effectiveQuote.amountOut) ?? 0;

    let signed: { signedTransaction: string; signature: string };
    try {
      signed = await this.sign(
        built.transaction,
        wallet.encryptedSecret,
        wallet.pubkey,
      );
    } catch {
      const reason =
        "Couldn't sign this sell on our side. Nothing was sold — try again.";
      await store.updateTrade(trade.id, { status: "failed", error: reason });
      return { ok: false, code: "failed", reason };
    }
    const signedTransaction = signed.signedTransaction;

    await store.updateTrade(trade.id, {
      status: "submitted",
      tokensBaseUnits: sellAmount.toString(),
      tokenDecimals: position.tokenDecimals,
      feeUsd,
      usdIn: proceedsUsd,
      txSignature: signed.signature,
      signedTxSignature: signed.signature,
    });

    let signature: string;
    try {
      ({ signature } = await vibed.submit({
        wallet: wallet.pubkey,
        mint: position.mint,
        signedTransaction,
        fingerprint: built.fingerprint,
      }));
    } catch (err) {
      await store.updateTrade(trade.id, { error: "submit outcome unknown" });
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          err instanceof VibedError
            ? err.message
            : "The sell was sent but confirmation didn't come back. Check /positions before trying again, so you don't sell twice.",
      };
    }
    if (signature !== signed.signature) {
      await store.updateTrade(trade.id, { error: "submit signature mismatch" });
      return {
        ok: false,
        code: "unknown_outcome",
        reason:
          "The sell was sent but confirmation didn't match. Check /positions before trying again, so you don't sell twice.",
      };
    }

    const applied = await store.applyConfirmedSell({
      userTelegramId: input.userTelegramId,
      mint: position.mint,
      tokensBaseUnits: sellAmount.toString(),
      proceedsUsd,
      confirmTradeId: trade.id,
      txSignature: signature,
    });
    const confirmed = await store.getTradeById(trade.id);
    return {
      ok: true,
      trade: confirmed ?? trade,
      position: applied?.position ?? position,
      symbol: position.tokenSymbol,
      feeUsd,
      signature,
      usd: proceedsUsd,
      realizedPnlUsd: applied?.realizedPnlUsd ?? null,
      alreadyDone: false,
    };
  }

  /** Decrypt in memory, inspect, sign unmodified, wipe the secret. */
  private async sign(
    transactionBase64: string,
    encryptedSecret: string,
    expectedPubkey: string,
  ): Promise<{ signedTransaction: string; signature: string }> {
    const secret = decryptSecret(encryptedSecret, this.deps.masterKey, expectedPubkey);
    try {
      const keypair = await Keypair.fromSecretKey(secret);
      if (keypair.publicKey.toBase58() !== expectedPubkey) {
        throw new Error("Wallet key does not match its public key.");
      }
      const tx = VersionedTransaction.deserialize(
        Buffer.from(transactionBase64, "base64"),
      );
      const problem = inspectBuiltTransaction(tx, expectedPubkey);
      if (problem) throw new Error(problem);
      await tx.sign([keypair]); // web3.js v3: sign() is async
      const signedTransaction = Buffer.from(tx.serialize()).toString("base64");
      return { signedTransaction, signature: signedTxSignature(signedTransaction) };
    } finally {
      secret.fill(0);
    }
  }
}

export function solscanTxUrl(signature: string): string {
  return `https://solscan.io/tx/${signature}`;
}
