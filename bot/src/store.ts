/**
 * Storage layer (PROJECT_PLAN.md §3).
 *
 * Postgres in production (DATABASE_URL set). When DATABASE_URL is absent we
 * fall back to an in-memory store for local development only, with a loud
 * warning: wallets created in that mode vanish on restart, so NEVER take
 * real deposits without a database.
 *
 * Only encrypted wallet secrets are stored. Nothing here logs secrets.
 *
 * v0.2 adds leaders, follows, leader_trades and alerts. Leader trades are
 * deduped by tx signature; alerts are idempotent per (user, leader_trade)
 * so a replayed Helius webhook can never double-alert (or, later,
 * double-buy).
 */
import pg from "pg";

export interface UserRecord {
  telegramId: string;
  username: string | null;
  /** Telegram first name, when seen. Only shown publicly if the user
   * opts in via settings.showNameOnLeaderboard. */
  firstName: string | null;
  settings: Record<string, unknown>;
  createdAt: Date;
}

export interface WalletRecord {
  userTelegramId: string;
  pubkey: string;
  /** AES-256-GCM encrypted secret key (see crypto.ts). Never plaintext. */
  encryptedSecret: string;
  /** Last balances seen by deposit monitor; null = never observed (seed silently). */
  lastKnownSol: number | null;
  lastKnownUsdc: number | null;
  createdAt: Date;
}

/**
 * Verified track-record stats for a leader wallet over a 30-day window
 * (PROJECT_PLAN.md §5). These come from a PnL data provider or a
 * hand-verified seed file — never invented. Null stats = unranked wallet
 * (e.g. someone a user follows manually).
 */
export interface LeaderStats {
  realizedPnlUsd30d: number;
  /** 0..1 */
  winRate: number;
  closedTrades: number;
  /**
   * Gross profit / gross loss. >1 means profitable overall.
   * Optional: absent = not verified (score treats it as neutral,
   * never as a made-up number).
   */
  profitFactor?: number;
  /** Largest peak-to-trough drop, USD magnitude. Absent = unknown. */
  maxDrawdownUsd?: number;
  medianHoldMinutes: number;
  /**
   * Profit of the single best trade (one-lucky-coin filter).
   * Absent = unknown, and the wallet is NOT ranked: Pacer does not
   * fake a pass on a gate it could not verify.
   */
  largestWinUsd?: number;
  /** ISO timestamp of the most recent trade. */
  lastTradeAt: string;
  /** How many of the last 4 weeks were profitable (0..4). Absent = unknown. */
  profitableWeeks?: number;
  /**
   * 0..1, 1 = followers typically get a price close to the leader's.
   * Optional until we can measure it from our own alert data.
   */
  copyability?: number;
  avgHoldMinutes?: number;
}

export type LeaderTier = 1 | 2;

export interface LeaderRecord {
  wallet: string;
  label: string | null;
  stats: LeaderStats | null;
  /** 0..100, null when unranked (no stats or failed the gates). */
  score: number | null;
  /**
   * 1 = ranked (every gate verified), 2 = watchlist (profitable and
   * active but one check unverified — higher risk, never ranked),
   * null = manually followed / unclassified.
   */
  tier: LeaderTier | null;
  source: string;
  updatedAt: Date;
}

export interface LeaderWithFollowers {
  leader: LeaderRecord;
  followerCount: number;
}

export interface FollowRecord {
  userTelegramId: string;
  leaderWallet: string;
  /** Per-leader auto-copy amount USD. Null = use the user's default. */
  copySizeUsd: number | null;
  /** Phase 2 automation, OFF by default, per-follow opt-in. */
  autoCopy: boolean;
  /** Auto copy-sell when this leader sells a mint the user holds. */
  autoCopySell: boolean;
  /** Chosen auto copy-sell % of position (1-100). Null = match leader. */
  autoCopySellPct: number | null;
  createdAt: Date;
  leader: LeaderRecord | null;
}

export type TradeSide = "buy" | "sell";

export interface LeaderTradeRecord {
  id: string;
  leaderWallet: string;
  mint: string;
  side: TradeSide;
  /** USD size when derivable, else null (e.g. SOL-denominated, no price). */
  usd: number | null;
  mcapUsd: number | null;
  txSignature: string;
  occurredAt: Date;
}

export type AlertStatus = "pending" | "skipped" | "copy_intent" | "expired";

export interface AlertRecord {
  id: string;
  userTelegramId: string;
  leaderTradeId: string;
  status: AlertStatus;
  copySizeUsd: number | null;
  expiresAt: Date;
  createdAt: Date;
}

export type TradeStatus = "pending" | "submitted" | "confirmed" | "failed";

/** Where a trade came from: a copy-alert tap, or manual paste-CA trading. */
export type TradeSource = "copy" | "manual";

/**
 * Phase 2 automation origin, stored in trades.auto_kind. Null = the
 * user tapped it themselves. Kept separate from `source` so the
 * existing copy/manual CHECK constraint never needs migrating.
 */
export type AutoKind =
  | "auto_copy"
  | "auto_copy_sell"
  | "take_profit"
  | "stop_loss"
  | "trailing_sell"
  | "limit_buy"
  | "dca";

export interface TradeRecord {
  id: string;
  userTelegramId: string;
  mint: string;
  side: TradeSide;
  /** Buy: USD spent. Sell: USD proceeds received. Null until known. */
  usdIn: number | null;
  /** Token base units bought/sold, as a string (can exceed JS safe int). */
  tokensBaseUnits: string | null;
  tokenDecimals: number | null;
  feeUsd: number | null;
  txSignature: string | null;
  /** Signature of the signed tx, persisted BEFORE submit/send. */
  signedTxSignature: string | null;
  status: TradeStatus;
  idempotencyKey: string;
  sourceAlertId: string | null;
  source: TradeSource;
  autoKind: AutoKind | null;
  realizedPnlUsd: number | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PositionRecord {
  id: string;
  userTelegramId: string;
  mint: string;
  tokenSymbol: string | null;
  tokenDecimals: number;
  tokensBaseUnits: string;
  /** Remaining cost basis in USD, including fees paid on buys. */
  costUsd: number;
  realizedPnlUsd: number;
  status: "open" | "closed";
  /** PnL thresholds already alerted, e.g. [50, 100, -30]. Once-only. */
  alertedThresholds: number[];
  /** Phase 2: sell all at +X% PnL. Null = off. */
  takeProfitPct: number | null;
  /** Phase 2: sell all at -X% PnL (stored as a positive magnitude). */
  stopLossPct: number | null;
  /** Phase 2: sell all on a -X% drop from the peak position value. */
  trailingPct: number | null;
  /** Highest position value (USD) seen since trailing was armed. */
  peakValueUsd: number | null;
  /**
   * Atomic once-only claim for an automation sell. Set before the
   * executor runs; released only on a definite non-execution.
   */
  autoSellClaimedAt: Date | null;
  openedAt: Date;
  updatedAt: Date;
}

/* ---------------- Phase 3: limit buys + DCA ----------------
 * Both are OFF by default: nothing exists until the user creates an
 * order/plan. Pause stops execution (see scheduled.ts). */

export type LimitTargetKind = "mcap" | "price";
export type LimitOrderStatus =
  | "pending"
  | "executing"
  | "filled"
  | "failed"
  | "cancelled"
  | "expired";

export interface LimitOrderRecord {
  id: string;
  userTelegramId: string;
  mint: string;
  tokenSymbol: string | null;
  targetKind: LimitTargetKind;
  /** Buy when market cap (USD) or price (USD) is at/below this. */
  targetUsd: number;
  amountUsd: number;
  status: LimitOrderStatus;
  expiresAt: Date;
  claimedAt: Date | null;
  tradeId: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type DcaInterval = "daily" | "weekly";
export type DcaPlanStatus = "active" | "paused" | "completed" | "cancelled";

export interface DcaPlanRecord {
  id: string;
  userTelegramId: string;
  mint: string;
  tokenSymbol: string | null;
  amountUsd: number;
  interval: DcaInterval;
  /** Stop after this total USD spent (null = no total cap). */
  maxTotalUsd: number | null;
  /** Stop after this many buys (null = no count cap). */
  maxBuys: number | null;
  spentUsd: number;
  buysDone: number;
  status: DcaPlanStatus;
  nextRunAt: Date;
  lastRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Per-user settings, stored in users.settings JSON. */
export interface UserSettings {
  alertsEnabled: boolean;
  /** Opt-in: show my Telegram name on the Top Pacers leaderboard.
   * Default false — leaderboard shows a shortened wallet instead. */
  showNameOnLeaderboard: boolean;
  /**
   * Paused = no alerts AND all Phase 2 automation stops (auto-copy,
   * copy-sell, TP/SL/trailing). Manual sell/withdraw still work.
   */
  paused: boolean;
  defaultCopyUsd: number;
  /**
   * Hard daily cap (UTC day) on auto-copy spend across all leaders.
   * Only bites when auto-copy is switched on for some leader.
   */
  autoDailyCapUsd: number;
  /** Share-card options (Settings → 📸 Share card). */
  shareShowWallet: boolean;
  shareShowProfitUsd: boolean;
  shareShowPct: boolean;
  shareShowEntryCurrent: boolean;
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  alertsEnabled: true,
  showNameOnLeaderboard: false,
  paused: false,
  defaultCopyUsd: 25,
  autoDailyCapUsd: 100,
  shareShowWallet: false,
  shareShowProfitUsd: true,
  shareShowPct: true,
  shareShowEntryCurrent: true,
};

export function parseUserSettings(
  raw: Record<string, unknown> | null | undefined,
): UserSettings {
  const r = raw ?? {};
  const size = r.defaultCopyUsd;
  const cap = r.autoDailyCapUsd;
  return {
    alertsEnabled: r.alertsEnabled !== false,
    showNameOnLeaderboard: r.showNameOnLeaderboard === true,
    paused: r.paused === true,
    // Any valid amount ($10/$25/$50 buttons or a custom default);
    // the bot validates against MAX_COPY_USD when saving.
    defaultCopyUsd:
      typeof size === "number" &&
      Number.isFinite(size) &&
      size >= 1 &&
      size <= 10_000
        ? Math.round(size * 100) / 100
        : DEFAULT_USER_SETTINGS.defaultCopyUsd,
    autoDailyCapUsd:
      typeof cap === "number" &&
      Number.isFinite(cap) &&
      cap >= 10 &&
      cap <= 1000
        ? Math.round(cap)
        : DEFAULT_USER_SETTINGS.autoDailyCapUsd,
    shareShowWallet: r.shareShowWallet === true,
    shareShowProfitUsd: r.shareShowProfitUsd !== false,
    // Never both $ and % off: a card needs a headline number.
    shareShowPct:
      r.shareShowPct !== false || r.shareShowProfitUsd === false,
    shareShowEntryCurrent: r.shareShowEntryCurrent !== false,
  };
}

export type WithdrawAsset = "USDC" | "SOL";
export type WithdrawStatus = "pending" | "submitted" | "confirmed" | "failed";

export interface WithdrawalRecord {
  id: string;
  userTelegramId: string;
  asset: WithdrawAsset;
  /** Base units (lamports / USDC 6dp) as string. */
  amountBaseUnits: string;
  destination: string;
  status: WithdrawStatus;
  idempotencyKey: string;
  txSignature: string | null;
  /** Signature of the signed tx, persisted BEFORE send. */
  signedTxSignature: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuditEventRecord {
  id: string;
  userTelegramId: string | null;
  kind: string;
  detail: Record<string, unknown>;
  createdAt: Date;
}

/** Aggregate counts for the private admin /stats command. */
export interface AdminStats {
  totalUsers: number;
  usersJoined24h: number;
  usersJoined7d: number;
  walletsCreated: number;
  follows: number;
  tradesByStatus: Record<TradeStatus, number>;
  /** Sum of usd_in over confirmed trades (buy spend + sell proceeds). */
  confirmedVolumeUsd: number;
  /** Sum of fee_usd over confirmed trades (total fee incl. Vibed share). */
  confirmedFeesUsd: number;
  openPositions: number;
  withdrawals: number;
}

/** One row of the Top Pacers leaderboard (realized PnL only). */
export interface PacerLeaderboardEntry {
  telegramId: string;
  /** Pacer trading wallet, null if none created yet. */
  walletPubkey: string | null;
  /** Telegram name — non-null ONLY when the user opted in. */
  displayName: string | null;
  /** Sum of realized_pnl_usd over confirmed trades. */
  realizedPnlUsd: number;
  /** Confirmed trades that realized PnL (sells). */
  realizedTrades: number;
}

export interface ReapResult {
  staleTrades: TradeRecord[];
  staleLimitOrders: LimitOrderRecord[];
  releasedPositionClaims: PositionRecord[];
}

export interface Store {
  init(): Promise<void>;
  /** Liveness of the backing store (health endpoint). */
  ping(): Promise<boolean>;
  close(): Promise<void>;
  upsertUser(
    telegramId: string,
    username: string | null,
    firstName?: string | null,
  ): Promise<UserRecord>;
  getUser(telegramId: string): Promise<UserRecord | null>;
  createWallet(
    userTelegramId: string,
    pubkey: string,
    encryptedSecret: string,
  ): Promise<WalletRecord>;
  getWalletByUser(telegramId: string): Promise<WalletRecord | null>;

  /* Leaders / follows / watcher (v0.2) */
  upsertLeader(input: {
    wallet: string;
    label?: string | null;
    stats?: LeaderStats | null;
    score?: number | null;
    tier?: LeaderTier | null;
    source: string;
  }): Promise<LeaderRecord>;
  getLeader(wallet: string): Promise<LeaderRecord | null>;
  /** Ranked leaders first (score desc), unranked last. */
  listLeaders(limit?: number): Promise<LeaderWithFollowers[]>;
  /** Idempotent. Creates an unranked leader row if the wallet is new. */
  follow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<{ created: boolean }>;
  unfollow(userTelegramId: string, leaderWallet: string): Promise<boolean>;
  isFollowing(userTelegramId: string, leaderWallet: string): Promise<boolean>;
  getFollow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<FollowRecord | null>;
  /** Phase 2 per-follow automation toggles/amount. Null if not following. */
  updateFollowAutomation(
    userTelegramId: string,
    leaderWallet: string,
    patch: Partial<{
      autoCopy: boolean;
      autoCopySell: boolean;
      autoCopySellPct: number | null;
      copySizeUsd: number | null;
    }>,
  ): Promise<FollowRecord | null>;
  listFollows(userTelegramId: string): Promise<FollowRecord[]>;
  listFollowers(leaderWallet: string): Promise<string[]>;
  /** Distinct leader wallets with at least one follower. */
  listFollowedLeaderWallets(): Promise<string[]>;
  /** Every known leader wallet (seed + manually followed). */
  listAllLeaderWallets(): Promise<string[]>;
  /**
   * Reap stale in-flight state (>15m): pending trades with no signed
   * signature -> failed (+ alert released/expired), executing limit
   * orders -> failed, held TP/SL claims -> released.
   */
  reapStale(now?: Date): Promise<ReapResult>;
  /** Deduped by tx signature: replaying a webhook is a no-op. */
  recordLeaderTrade(input: {
    leaderWallet: string;
    mint: string;
    side: TradeSide;
    usd: number | null;
    mcapUsd?: number | null;
    txSignature: string;
    occurredAt: Date;
  }): Promise<{ trade: LeaderTradeRecord; created: boolean }>;
  getLeaderTrade(id: string): Promise<LeaderTradeRecord | null>;
  /** Stored trades for one leader, newest first (leader receipts). */
  listLeaderTrades(
    leaderWallet: string,
    limit?: number,
  ): Promise<LeaderTradeRecord[]>;
  /** Idempotent per (user, leader trade). */
  createAlert(
    userTelegramId: string,
    leaderTradeId: string,
    expiresAt: Date,
  ): Promise<{ alert: AlertRecord; created: boolean }>;
  getAlert(id: string): Promise<AlertRecord | null>;
  /**
   * Record a Copy tap. Only succeeds from `pending` before expiry;
   * returns a plain outcome so the bot can answer honestly.
   */
  recordCopyIntent(
    alertId: string,
    userTelegramId: string,
    copySizeUsd: number,
    now?: Date,
  ): Promise<"recorded" | "expired" | "already_handled" | "not_found">;
  skipAlert(
    alertId: string,
    userTelegramId: string,
  ): Promise<"skipped" | "already_handled" | "not_found">;
  /**
   * Release a claimed alert back to pending after a trade that definitely
   * did not execute, so the user can retry. Never call this when a submit
   * outcome is unknown — that could double-buy.
   */
  releaseAlert(alertId: string, userTelegramId: string): Promise<boolean>;

  /* Trades / positions (v0.3) */
  /**
   * Idempotent by idempotencyKey: concurrent/double taps collapse to one
   * trade row. A previously *failed* trade is reset to pending so an
   * explicit retry can reuse the same key safely.
   */
  createTrade(input: {
    userTelegramId: string;
    mint: string;
    side: TradeSide;
    usdIn: number | null;
    idempotencyKey: string;
    sourceAlertId?: string | null;
    source?: TradeSource;
    autoKind?: AutoKind | null;
  }): Promise<{ trade: TradeRecord; created: boolean }>;
  /**
   * Auto-copy spend since `since` (pending/submitted/confirmed buys —
   * in-flight counts, failed doesn't). Daily-cap accounting.
   */
  sumAutoCopyUsdSince(userTelegramId: string, since: Date): Promise<number>;
  updateTrade(
    id: string,
    patch: Partial<{
      status: TradeStatus;
      usdIn: number | null;
      tokensBaseUnits: string | null;
      tokenDecimals: number | null;
      feeUsd: number | null;
      txSignature: string | null;
      signedTxSignature?: string | null;
      realizedPnlUsd: number | null;
      error: string | null;
    }>,
  ): Promise<TradeRecord | null>;
  getTradeByIdempotencyKey(key: string): Promise<TradeRecord | null>;
  getTradeById(id: string): Promise<TradeRecord | null>;
  listTrades(userTelegramId: string, limit?: number): Promise<TradeRecord[]>;
  /** Upsert position after a confirmed buy. Cost includes fees. */
  applyConfirmedBuy(input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    tokenDecimals: number;
    tokensBaseUnits: string;
    costUsd: number;
    /** Confirm this trade in the SAME transaction as the position. */
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<PositionRecord>;
  /**
   * Reduce/close position after a confirmed sell, proportional cost basis.
   * Returns the updated position and realized PnL for this sell.
   */
  applyConfirmedSell(input: {
    userTelegramId: string;
    mint: string;
    tokensBaseUnits: string;
    proceedsUsd: number;
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<{ position: PositionRecord; realizedPnlUsd: number } | null>;
  getPositionById(id: string): Promise<PositionRecord | null>;
  listOpenPositions(userTelegramId: string): Promise<PositionRecord[]>;
  /**
   * Set/clear TP/SL/trailing on the user's own OPEN position.
   * Null clears that rule; clearing trailing also clears the peak.
   */
  updatePositionAutomation(
    userTelegramId: string,
    positionId: string,
    patch: Partial<{
      takeProfitPct: number | null;
      stopLossPct: number | null;
      trailingPct: number | null;
      peakValueUsd: number | null;
    }>,
  ): Promise<PositionRecord | null>;
  /** Persist a higher peak (never lowers it). */
  updatePositionPeak(positionId: string, peakValueUsd: number): Promise<void>;
  /**
   * Atomically claim the once-only automation sell for a position.
   * True = this caller owns the sell; false = already claimed/closed.
   */
  claimPositionAutoSell(positionId: string): Promise<boolean>;
  /** Release the claim after a definite non-execution (retry allowed). */
  releasePositionAutoSell(positionId: string): Promise<void>;
  /** Clear TP/SL/trailing/peak/claim (after an automation sell lands). */
  clearPositionAutomation(positionId: string): Promise<void>;

  /* Settings / audit / withdraw / alerts (v0.4) */
  getUserSettings(userTelegramId: string): Promise<UserSettings>;
  updateUserSettings(
    userTelegramId: string,
    patch: Partial<UserSettings>,
  ): Promise<UserSettings>;
  recordEvent(
    userTelegramId: string | null,
    kind: string,
    detail?: Record<string, unknown>,
  ): Promise<AuditEventRecord>;
  listEvents(userTelegramId: string, limit?: number): Promise<AuditEventRecord[]>;
  /**
   * Idempotent by idempotencyKey (one confirm tap = one transfer).
   * A definitely-failed withdrawal resets to pending for explicit retry;
   * submitted/confirmed rows are returned as-is and never re-sent.
   */
  createWithdrawal(input: {
    userTelegramId: string;
    asset: WithdrawAsset;
    amountBaseUnits: string;
    destination: string;
    idempotencyKey: string;
  }): Promise<{ withdrawal: WithdrawalRecord; created: boolean }>;
  updateWithdrawal(
    id: string,
    patch: Partial<{
      status: WithdrawStatus;
      txSignature: string | null;
      signedTxSignature?: string | null;
      error: string | null;
    }>,
  ): Promise<WithdrawalRecord | null>;
  getWithdrawalByIdempotencyKey(
    key: string,
  ): Promise<WithdrawalRecord | null>;
  /** Withdrawals created since `since` (rate limiting). */
  countWithdrawalsSince(userTelegramId: string, since: Date): Promise<number>;
  listAllOpenPositions(): Promise<PositionRecord[]>;
  getOpenPosition(
    userTelegramId: string,
    mint: string,
  ): Promise<PositionRecord | null>;
  /**
   * Mark PnL thresholds alerted; returns only the newly-added ones so
   * callers fire each threshold exactly once.
   */
  markThresholdsAlerted(
    positionId: string,
    thresholds: number[],
  ): Promise<number[]>;
  /** Dedupe copy-sell alerts per (user, leader trade). True = first time. */
  recordCopySellAlert(
    userTelegramId: string,
    leaderTradeId: string,
  ): Promise<boolean>;
  listAllWallets(): Promise<WalletRecord[]>;
  updateWalletKnownBalances(
    userTelegramId: string,
    sol: number,
    usdc: number,
  ): Promise<void>;
  /** Aggregate counts for admin /stats. */
  getAdminStats(now?: Date): Promise<AdminStats>;
  /**
   * Top Pacers by realized PnL (confirmed trades only; open-position
   * paper PnL never counts). Only users with at least one realized
   * trade appear. Names only for users who opted in.
   */
  listPacerLeaderboard(limit?: number): Promise<PacerLeaderboardEntry[]>;

  /* Phase 3: limit buys + DCA (user-created only, off by default) */
  createLimitOrder(input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    targetKind: LimitTargetKind;
    targetUsd: number;
    amountUsd: number;
    expiresAt: Date;
  }): Promise<LimitOrderRecord>;
  getLimitOrder(id: string): Promise<LimitOrderRecord | null>;
  /** User's orders, pending first then newest. */
  listLimitOrders(
    userTelegramId: string,
    limit?: number,
  ): Promise<LimitOrderRecord[]>;
  /** All pending orders (monitor tick), oldest first. */
  listPendingLimitOrders(): Promise<LimitOrderRecord[]>;
  /**
   * Atomically claim a pending, unexpired order for execution.
   * True = this caller owns the one execution attempt.
   */
  claimLimitOrder(id: string, now?: Date): Promise<boolean>;
  /** Release a claim back to pending (pause raced the trigger). */
  releaseLimitOrder(id: string): Promise<void>;
  /** Mark an executing order filled/failed (once-only). */
  finishLimitOrder(
    id: string,
    patch: {
      status: "filled" | "failed";
      tradeId?: string | null;
      error?: string | null;
    },
  ): Promise<LimitOrderRecord | null>;
  /** Owner cancels a pending order. False = not pending/not theirs. */
  cancelLimitOrder(userTelegramId: string, id: string): Promise<boolean>;
  /** Mark a pending order expired. False = already handled. */
  expireLimitOrder(id: string, now?: Date): Promise<boolean>;

  createDcaPlan(input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    amountUsd: number;
    interval: DcaInterval;
    maxTotalUsd: number | null;
    maxBuys: number | null;
    nextRunAt: Date;
  }): Promise<DcaPlanRecord>;
  getDcaPlan(id: string): Promise<DcaPlanRecord | null>;
  /** User's plans, active/paused first then newest. */
  listDcaPlans(
    userTelegramId: string,
    limit?: number,
  ): Promise<DcaPlanRecord[]>;
  /** All active plans (monitor tick), soonest due first. */
  listActiveDcaPlans(): Promise<DcaPlanRecord[]>;
  /**
   * Atomically claim the due slot: only succeeds when the plan is
   * active and next_run_at still equals expectedNextRunAt; advances
   * next_run_at to nextRunAt in the same write, so a slot can never
   * execute twice and missed/paused slots are skipped, not caught up.
   */
  claimDcaSlot(
    id: string,
    expectedNextRunAt: Date,
    nextRunAt: Date,
  ): Promise<DcaPlanRecord | null>;
  /** Record a landed (or unknown-outcome) buy against the caps. */
  recordDcaBuy(
    id: string,
    input: { spentUsd: number; complete: boolean },
  ): Promise<DcaPlanRecord | null>;
  /** Owner pause/resume/cancel. Resume also moves nextRunAt. */
  setDcaPlanStatus(
    userTelegramId: string,
    id: string,
    status: "active" | "paused" | "cancelled",
    nextRunAt?: Date,
  ): Promise<DcaPlanRecord | null>;
  /** Auto-stop at cap (active/paused -> completed, once-only). */
  completeDcaPlan(id: string): Promise<boolean>;
}

/* ------------------------------ Postgres ------------------------------ */

interface UserRow {
  telegram_id: string;
  username: string | null;
  first_name: string | null;
  settings: Record<string, unknown>;
  created_at: Date;
}

interface WalletRow {
  user_telegram_id: string;
  pubkey: string;
  encrypted_secret: string;
  last_known_sol: number | null;
  last_known_usdc: number | null;
  created_at: Date;
}

interface WithdrawalRow {
  id: string;
  user_telegram_id: string;
  asset: WithdrawAsset;
  amount_base_units: string;
  destination: string;
  status: WithdrawStatus;
  idempotency_key: string;
  tx_signature: string | null;
  signed_tx_signature: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

interface AuditEventRow {
  id: string;
  user_telegram_id: string | null;
  kind: string;
  detail: Record<string, unknown>;
  created_at: Date;
}

interface LeaderRow {
  wallet: string;
  label: string | null;
  stats: LeaderStats | null;
  score: number | null;
  tier: LeaderTier | null;
  source: string;
  updated_at: Date;
  follower_count?: string;
}

interface FollowRow {
  user_telegram_id: string;
  leader_wallet: string;
  copy_size_usd: number | null;
  auto_copy: boolean;
  auto_copy_sell: boolean | null;
  auto_copy_sell_pct: number | null;
  created_at: Date;
  label: string | null;
  stats: LeaderStats | null;
  score: number | null;
  tier: LeaderTier | null;
  source: string | null;
  leader_updated_at: Date | null;
}

interface LeaderTradeRow {
  id: string;
  leader_wallet: string;
  mint: string;
  side: TradeSide;
  usd: number | null;
  mcap_usd: number | null;
  tx_signature: string;
  occurred_at: Date;
}

interface AlertRow {
  id: string;
  user_telegram_id: string;
  leader_trade_id: string;
  status: AlertStatus;
  copy_size_usd: number | null;
  expires_at: Date;
  created_at: Date;
}

interface TradeRow {
  id: string;
  user_telegram_id: string;
  mint: string;
  side: TradeSide;
  usd_in: number | null;
  tokens_base_units: string | null;
  token_decimals: number | null;
  fee_usd: number | null;
  tx_signature: string | null;
  signed_tx_signature: string | null;
  status: TradeStatus;
  idempotency_key: string;
  source_alert_id: string | null;
  source: TradeSource;
  auto_kind: string | null;
  realized_pnl_usd: number | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

interface PositionRow {
  id: string;
  user_telegram_id: string;
  mint: string;
  token_symbol: string | null;
  token_decimals: number;
  tokens_base_units: string;
  cost_usd: number;
  realized_pnl_usd: number;
  status: "open" | "closed";
  alerted_thresholds: number[] | null;
  take_profit_pct: number | null;
  stop_loss_pct: number | null;
  trailing_pct: number | null;
  peak_value_usd: number | null;
  auto_sell_claimed_at: Date | null;
  opened_at: Date;
  updated_at: Date;
}

interface LimitOrderRow {
  id: string;
  user_telegram_id: string;
  mint: string;
  token_symbol: string | null;
  target_kind: LimitTargetKind;
  target_usd: number;
  amount_usd: number;
  status: LimitOrderStatus;
  expires_at: Date;
  claimed_at: Date | null;
  trade_id: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

interface DcaPlanRow {
  id: string;
  user_telegram_id: string;
  mint: string;
  token_symbol: string | null;
  amount_usd: number;
  interval: DcaInterval;
  max_total_usd: number | null;
  max_buys: number | null;
  spent_usd: number;
  buys_done: number;
  status: DcaPlanStatus;
  next_run_at: Date;
  last_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const LIMIT_ORDER_COLUMNS =
  "id::text, user_telegram_id::text, mint, token_symbol, target_kind, " +
  "target_usd, amount_usd, status, expires_at, claimed_at, " +
  "trade_id::text, error, created_at, updated_at";

const DCA_PLAN_COLUMNS =
  "id::text, user_telegram_id::text, mint, token_symbol, amount_usd, " +
  "interval, max_total_usd, max_buys, spent_usd, buys_done, status, " +
  "next_run_at, last_run_at, created_at, updated_at";

const TRADE_COLUMNS =
  "id::text, user_telegram_id::text, mint, side, usd_in, tokens_base_units, " +
  "token_decimals, fee_usd, tx_signature, signed_tx_signature, status, idempotency_key, " +
  "source_alert_id::text, source, auto_kind, realized_pnl_usd, error, " +
  "created_at, updated_at";

const POSITION_COLUMNS =
  "id::text, user_telegram_id::text, mint, token_symbol, token_decimals, " +
  "tokens_base_units, cost_usd, realized_pnl_usd, status, " +
  "alerted_thresholds, take_profit_pct, stop_loss_pct, trailing_pct, " +
  "peak_value_usd, auto_sell_claimed_at, opened_at, updated_at";

const WALLET_COLUMNS =
  "user_telegram_id::text, pubkey, encrypted_secret, " +
  "last_known_sol, last_known_usdc, created_at";

const WITHDRAWAL_COLUMNS =
  "id::text, user_telegram_id::text, asset, amount_base_units, destination, " +
  "status, idempotency_key, tx_signature, signed_tx_signature, error, created_at, updated_at";

/** Clamp a caller-supplied LIMIT to a sane range. */
export function clampLimit(limit: number, fallback: number): number {
  if (!Number.isFinite(limit)) return fallback;
  return Math.min(200, Math.max(1, Math.floor(limit)));
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
    });
    // An idle-client error must never crash the process.
    this.pool.on("error", (err) => {
      console.error(
        `Postgres pool error (${err instanceof Error ? err.constructor.name : "unknown"})`,
      );
    });
  }

  async init(): Promise<void> {
    // Serialize schema init across replicas/restarts.
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(727272001)");
      try {
        await this.initSchema(client);
      } finally {
        await client.query("SELECT pg_advisory_unlock(727272001)").catch(() => {});
      }
    } finally {
      client.release();
    }
  }

  private async initSchema(client: pg.PoolClient): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        telegram_id BIGINT PRIMARY KEY,
        username TEXT,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS wallets (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL UNIQUE
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        pubkey TEXT NOT NULL UNIQUE,
        encrypted_secret TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS leaders (
        wallet TEXT PRIMARY KEY,
        label TEXT,
        stats JSONB,
        score DOUBLE PRECISION,
        tier SMALLINT CHECK (tier IN (1, 2)),
        source TEXT NOT NULL DEFAULT 'manual',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS follows (
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        leader_wallet TEXT NOT NULL
          REFERENCES leaders (wallet) ON DELETE CASCADE,
        copy_size_usd DOUBLE PRECISION,
        auto_copy BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_telegram_id, leader_wallet)
      );
      CREATE TABLE IF NOT EXISTS leader_trades (
        id BIGSERIAL PRIMARY KEY,
        leader_wallet TEXT NOT NULL,
        mint TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
        usd DOUBLE PRECISION,
        mcap_usd DOUBLE PRECISION,
        tx_signature TEXT NOT NULL UNIQUE,
        occurred_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        leader_trade_id BIGINT NOT NULL
          REFERENCES leader_trades (id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'skipped', 'copy_intent', 'expired')),
        copy_size_usd DOUBLE PRECISION,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_telegram_id, leader_trade_id)
      );
      CREATE TABLE IF NOT EXISTS trades (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        mint TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
        usd_in DOUBLE PRECISION,
        tokens_base_units TEXT,
        token_decimals INT,
        fee_usd DOUBLE PRECISION,
        tx_signature TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
        idempotency_key TEXT NOT NULL UNIQUE,
        source_alert_id BIGINT REFERENCES alerts (id) ON DELETE SET NULL,
        source TEXT NOT NULL DEFAULT 'copy'
          CHECK (source IN ('copy', 'manual')),
        realized_pnl_usd DOUBLE PRECISION,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS positions (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        mint TEXT NOT NULL,
        token_symbol TEXT,
        token_decimals INT NOT NULL DEFAULT 6,
        tokens_base_units TEXT NOT NULL DEFAULT '0',
        cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
        realized_pnl_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'closed')),
        opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_telegram_id, mint)
      );
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS last_known_sol DOUBLE PRECISION;
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS last_known_usdc DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        alerted_thresholds JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS
        source TEXT NOT NULL DEFAULT 'copy'
          CHECK (source IN ('copy', 'manual'));
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS
        tier SMALLINT CHECK (tier IN (1, 2));
      ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;
      -- Phase 2 automation (all OFF by default; migration-safe).
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS
        auto_copy_sell BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS
        auto_copy_sell_pct DOUBLE PRECISION
          CHECK (auto_copy_sell_pct IS NULL
            OR (auto_copy_sell_pct >= 1 AND auto_copy_sell_pct <= 100));
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS auto_kind TEXT;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        take_profit_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        stop_loss_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        trailing_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        peak_value_usd DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS
        auto_sell_claimed_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_leader_trades_leader_occurred
        ON leader_trades (leader_wallet, occurred_at DESC);
      CREATE TABLE IF NOT EXISTS events (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT REFERENCES users (telegram_id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        detail JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS withdrawals (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        asset TEXT NOT NULL CHECK (asset IN ('USDC', 'SOL')),
        amount_base_units TEXT NOT NULL,
        destination TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
        idempotency_key TEXT NOT NULL UNIQUE,
        tx_signature TEXT,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS copy_sell_alerts (
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        leader_trade_id BIGINT NOT NULL
          REFERENCES leader_trades (id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (user_telegram_id, leader_trade_id)
      );
      CREATE INDEX IF NOT EXISTS idx_follows_leader
        ON follows (leader_wallet);
      CREATE INDEX IF NOT EXISTS idx_trades_user_created
        ON trades (user_telegram_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_positions_status
        ON positions (status) WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS idx_events_user_created
        ON events (user_telegram_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_withdrawals_user_created
        ON withdrawals (user_telegram_id, created_at DESC);
      -- Phase 3 limit buys + DCA (migration-safe, user-created only).
      CREATE TABLE IF NOT EXISTS limit_orders (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        mint TEXT NOT NULL,
        token_symbol TEXT,
        target_kind TEXT NOT NULL CHECK (target_kind IN ('mcap', 'price')),
        target_usd DOUBLE PRECISION NOT NULL CHECK (target_usd > 0),
        amount_usd DOUBLE PRECISION NOT NULL CHECK (amount_usd > 0),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN
            ('pending', 'executing', 'filled', 'failed', 'cancelled', 'expired')),
        expires_at TIMESTAMPTZ NOT NULL,
        claimed_at TIMESTAMPTZ,
        trade_id BIGINT REFERENCES trades (id) ON DELETE SET NULL,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_limit_orders_status
        ON limit_orders (status, expires_at) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS idx_limit_orders_user
        ON limit_orders (user_telegram_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS dca_plans (
        id BIGSERIAL PRIMARY KEY,
        user_telegram_id BIGINT NOT NULL
          REFERENCES users (telegram_id) ON DELETE CASCADE,
        mint TEXT NOT NULL,
        token_symbol TEXT,
        amount_usd DOUBLE PRECISION NOT NULL CHECK (amount_usd > 0),
        interval TEXT NOT NULL CHECK (interval IN ('daily', 'weekly')),
        max_total_usd DOUBLE PRECISION,
        max_buys INT,
        spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
        buys_done INT NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
        next_run_at TIMESTAMPTZ NOT NULL,
        last_run_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_dca_plans_due
        ON dca_plans (next_run_at) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS idx_dca_plans_user
        ON dca_plans (user_telegram_id, created_at DESC);
      -- Comprehensive post-v1 columns: an old database missing any of
      -- these must migrate cleanly on boot (all IF NOT EXISTS).
      ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS last_known_sol DOUBLE PRECISION;
      ALTER TABLE wallets ADD COLUMN IF NOT EXISTS last_known_usdc DOUBLE PRECISION;
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS label TEXT;
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS stats JSONB;
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS score DOUBLE PRECISION;
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS tier SMALLINT;
      ALTER TABLE leaders ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS copy_size_usd DOUBLE PRECISION;
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS auto_copy BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS auto_copy_sell BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE follows ADD COLUMN IF NOT EXISTS auto_copy_sell_pct DOUBLE PRECISION;
      ALTER TABLE leader_trades ADD COLUMN IF NOT EXISTS mcap_usd DOUBLE PRECISION;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS copy_size_usd DOUBLE PRECISION;
      ALTER TABLE alerts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS usd_in DOUBLE PRECISION;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS tokens_base_units TEXT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS token_decimals INT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee_usd DOUBLE PRECISION;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS tx_signature TEXT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS signed_tx_signature TEXT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS source_alert_id BIGINT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'copy';
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS auto_kind TEXT;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS realized_pnl_usd DOUBLE PRECISION;
      ALTER TABLE trades ADD COLUMN IF NOT EXISTS error TEXT;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS token_symbol TEXT;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS token_decimals INT NOT NULL DEFAULT 6;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS tokens_base_units TEXT NOT NULL DEFAULT '0';
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS realized_pnl_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS alerted_thresholds JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS take_profit_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS stop_loss_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS trailing_pct DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS peak_value_usd DOUBLE PRECISION;
      ALTER TABLE positions ADD COLUMN IF NOT EXISTS auto_sell_claimed_at TIMESTAMPTZ;
      ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS tx_signature TEXT;
      ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS signed_tx_signature TEXT;
      ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS error TEXT;
      ALTER TABLE limit_orders ADD COLUMN IF NOT EXISTS token_symbol TEXT;
      ALTER TABLE limit_orders ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
      ALTER TABLE limit_orders ADD COLUMN IF NOT EXISTS trade_id BIGINT;
      ALTER TABLE limit_orders ADD COLUMN IF NOT EXISTS error TEXT;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS token_symbol TEXT;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS max_total_usd DOUBLE PRECISION;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS max_buys INT;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS spent_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS buys_done INT NOT NULL DEFAULT 0;
      ALTER TABLE dca_plans ADD COLUMN IF NOT EXISTS last_run_at TIMESTAMPTZ;
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async upsertUser(
    telegramId: string,
    username: string | null,
    firstName: string | null = null,
  ): Promise<UserRecord> {
    const { rows } = await this.pool.query<UserRow>(
      `INSERT INTO users (telegram_id, username, first_name) VALUES ($1, $2, $3)
       ON CONFLICT (telegram_id) DO UPDATE SET
         username = COALESCE(EXCLUDED.username, users.username),
         first_name = COALESCE(EXCLUDED.first_name, users.first_name)
       RETURNING telegram_id::text, username, first_name, settings, created_at`,
      [telegramId, username, firstName],
    );
    return toUser(rows[0]!);
  }

  async getUser(telegramId: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query<UserRow>(
      `SELECT telegram_id::text, username, first_name, settings, created_at
       FROM users WHERE telegram_id = $1`,
      [telegramId],
    );
    return rows[0] ? toUser(rows[0]) : null;
  }

  async createWallet(
    userTelegramId: string,
    pubkey: string,
    encryptedSecret: string,
  ): Promise<WalletRecord> {
    const { rows } = await this.pool.query<WalletRow>(
      `INSERT INTO wallets (user_telegram_id, pubkey, encrypted_secret)
       VALUES ($1, $2, $3)
       RETURNING ${WALLET_COLUMNS}`,
      [userTelegramId, pubkey, encryptedSecret],
    );
    return toWallet(rows[0]!);
  }

  async getWalletByUser(telegramId: string): Promise<WalletRecord | null> {
    const { rows } = await this.pool.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS}
       FROM wallets WHERE user_telegram_id = $1`,
      [telegramId],
    );
    return rows[0] ? toWallet(rows[0]) : null;
  }

  async upsertLeader(input: {
    wallet: string;
    label?: string | null;
    stats?: LeaderStats | null;
    score?: number | null;
    tier?: LeaderTier | null;
    source: string;
  }): Promise<LeaderRecord> {
    const { rows } = await this.pool.query<LeaderRow>(
      `INSERT INTO leaders (wallet, label, stats, score, tier, source)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (wallet) DO UPDATE SET
         label = COALESCE(EXCLUDED.label, leaders.label),
         stats = COALESCE(EXCLUDED.stats, leaders.stats),
         score = CASE WHEN EXCLUDED.stats IS NULL THEN leaders.score
                      ELSE EXCLUDED.score END,
         tier = COALESCE(EXCLUDED.tier, leaders.tier),
         source = EXCLUDED.source,
         updated_at = now()
       RETURNING wallet, label, stats, score, tier, source, updated_at`,
      [
        input.wallet,
        input.label ?? null,
        input.stats ? JSON.stringify(input.stats) : null,
        input.score ?? null,
        input.tier ?? null,
        input.source,
      ],
    );
    return toLeader(rows[0]!);
  }

  async getLeader(wallet: string): Promise<LeaderRecord | null> {
    const { rows } = await this.pool.query<LeaderRow>(
      `SELECT wallet, label, stats, score, tier, source, updated_at
       FROM leaders WHERE wallet = $1`,
      [wallet],
    );
    return rows[0] ? toLeader(rows[0]) : null;
  }

  async listLeaders(limit = 50): Promise<LeaderWithFollowers[]> {
    const { rows } = await this.pool.query<LeaderRow>(
      `SELECT l.wallet, l.label, l.stats, l.score, l.tier, l.source, l.updated_at,
              COUNT(f.user_telegram_id)::text AS follower_count
       FROM leaders l
       LEFT JOIN follows f ON f.leader_wallet = l.wallet
       GROUP BY l.wallet
       ORDER BY l.score DESC NULLS LAST, l.tier ASC NULLS LAST, l.updated_at DESC
       LIMIT $1`,
      [clampLimit(limit, 50)],
    );
    return rows.map((row) => ({
      leader: toLeader(row),
      followerCount: Number(row.follower_count ?? 0),
    }));
  }

  async follow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<{ created: boolean }> {
    await this.pool.query(
      `INSERT INTO leaders (wallet, source) VALUES ($1, 'manual')
       ON CONFLICT (wallet) DO NOTHING`,
      [leaderWallet],
    );
    const result = await this.pool.query(
      `INSERT INTO follows (user_telegram_id, leader_wallet)
       VALUES ($1, $2)
       ON CONFLICT (user_telegram_id, leader_wallet) DO NOTHING`,
      [userTelegramId, leaderWallet],
    );
    return { created: (result.rowCount ?? 0) > 0 };
  }

  async unfollow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM follows
       WHERE user_telegram_id = $1 AND leader_wallet = $2`,
      [userTelegramId, leaderWallet],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async isFollowing(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM follows
       WHERE user_telegram_id = $1 AND leader_wallet = $2`,
      [userTelegramId, leaderWallet],
    );
    return rows.length > 0;
  }

  async getFollow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<FollowRecord | null> {
    const { rows } = await this.pool.query<FollowRow>(
      `SELECT f.user_telegram_id::text, f.leader_wallet, f.copy_size_usd,
              f.auto_copy, f.auto_copy_sell, f.auto_copy_sell_pct, f.created_at,
              l.label, l.stats, l.score, l.tier, l.source,
              l.updated_at AS leader_updated_at
       FROM follows f
       LEFT JOIN leaders l ON l.wallet = f.leader_wallet
       WHERE f.user_telegram_id = $1 AND f.leader_wallet = $2`,
      [userTelegramId, leaderWallet],
    );
    return rows[0] ? toFollow(rows[0]) : null;
  }

  async updateFollowAutomation(
    userTelegramId: string,
    leaderWallet: string,
    patch: Partial<{
      autoCopy: boolean;
      autoCopySell: boolean;
      autoCopySellPct: number | null;
      copySizeUsd: number | null;
    }>,
  ): Promise<FollowRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [userTelegramId, leaderWallet];
    const columns: Record<string, string> = {
      autoCopy: "auto_copy",
      autoCopySell: "auto_copy_sell",
      autoCopySellPct: "auto_copy_sell_pct",
      copySizeUsd: "copy_size_usd",
    };
    for (const [key, column] of Object.entries(columns)) {
      if (key in patch) {
        values.push((patch as Record<string, unknown>)[key]);
        fields.push(`${column} = $${values.length}`);
      }
    }
    if (fields.length > 0) {
      await this.pool.query(
        `UPDATE follows SET ${fields.join(", ")}
         WHERE user_telegram_id = $1 AND leader_wallet = $2`,
        values,
      );
    }
    return this.getFollow(userTelegramId, leaderWallet);
  }

  async listFollows(userTelegramId: string): Promise<FollowRecord[]> {
    const { rows } = await this.pool.query<FollowRow>(
      `SELECT f.user_telegram_id::text, f.leader_wallet, f.copy_size_usd,
              f.auto_copy, f.auto_copy_sell, f.auto_copy_sell_pct, f.created_at,
              l.label, l.stats, l.score, l.tier, l.source,
              l.updated_at AS leader_updated_at
       FROM follows f
       LEFT JOIN leaders l ON l.wallet = f.leader_wallet
       WHERE f.user_telegram_id = $1
       ORDER BY f.created_at ASC`,
      [userTelegramId],
    );
    return rows.map(toFollow);
  }

  async listFollowers(leaderWallet: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ user_telegram_id: string }>(
      `SELECT user_telegram_id::text FROM follows WHERE leader_wallet = $1`,
      [leaderWallet],
    );
    return rows.map((r) => r.user_telegram_id);
  }

  async listFollowedLeaderWallets(): Promise<string[]> {
    const { rows } = await this.pool.query<{ leader_wallet: string }>(
      `SELECT DISTINCT leader_wallet FROM follows`,
    );
    return rows.map((r) => r.leader_wallet);
  }

  async listAllLeaderWallets(): Promise<string[]> {
    const { rows } = await this.pool.query<{ wallet: string }>(
      `SELECT wallet FROM leaders
       UNION SELECT leader_wallet AS wallet FROM follows`,
    );
    return rows.map((r) => r.wallet);
  }

  async reapStale(now = new Date()): Promise<ReapResult> {
    const cutoff = new Date(now.getTime() - 15 * 60 * 1000);
    const stale = await this.pool.query<TradeRow>(
      `UPDATE trades SET status = 'failed',
              error = 'Stale pending trade reaped (never submitted).',
              updated_at = now()
       WHERE status = 'pending' AND tx_signature IS NULL
         AND signed_tx_signature IS NULL AND created_at < $1
       RETURNING ${TRADE_COLUMNS}`,
      [cutoff],
    );
    const staleTrades = stale.rows.map(toTrade);
    const alertIds = staleTrades
      .map((t) => t.sourceAlertId)
      .filter((id): id is string => id !== null);
    if (alertIds.length > 0) {
      await this.pool.query(
        `UPDATE alerts SET
           status = CASE WHEN expires_at > $2 THEN 'pending' ELSE 'expired' END,
           copy_size_usd = NULL, updated_at = now()
         WHERE id = ANY($1::bigint[]) AND status = 'copy_intent'`,
        [alertIds, now],
      );
    }
    const limits = await this.pool.query<LimitOrderRow>(
      `UPDATE limit_orders SET status = 'failed',
              error = 'Execution stalled and was reaped; Pacer will not retry it.',
              updated_at = now()
       WHERE status = 'executing'
         AND COALESCE(claimed_at, updated_at) < $1
       RETURNING ${LIMIT_ORDER_COLUMNS}`,
      [cutoff],
    );
    const claims = await this.pool.query<PositionRow>(
      `UPDATE positions SET auto_sell_claimed_at = NULL, updated_at = now()
       WHERE status = 'open' AND auto_sell_claimed_at IS NOT NULL
         AND auto_sell_claimed_at < $1
       RETURNING ${POSITION_COLUMNS}`,
      [cutoff],
    );
    return {
      staleTrades,
      staleLimitOrders: limits.rows.map(toLimitOrder),
      releasedPositionClaims: claims.rows.map(toPosition),
    };
  }

  async recordLeaderTrade(input: {
    leaderWallet: string;
    mint: string;
    side: TradeSide;
    usd: number | null;
    mcapUsd?: number | null;
    txSignature: string;
    occurredAt: Date;
  }): Promise<{ trade: LeaderTradeRecord; created: boolean }> {
    const inserted = await this.pool.query<LeaderTradeRow>(
      `INSERT INTO leader_trades
         (leader_wallet, mint, side, usd, mcap_usd, tx_signature, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tx_signature) DO NOTHING
       RETURNING id::text, leader_wallet, mint, side, usd, mcap_usd,
                 tx_signature, occurred_at`,
      [
        input.leaderWallet,
        input.mint,
        input.side,
        input.usd,
        input.mcapUsd ?? null,
        input.txSignature,
        input.occurredAt,
      ],
    );
    if (inserted.rows[0]) {
      return { trade: toLeaderTrade(inserted.rows[0]), created: true };
    }
    const { rows } = await this.pool.query<LeaderTradeRow>(
      `SELECT id::text, leader_wallet, mint, side, usd, mcap_usd,
              tx_signature, occurred_at
       FROM leader_trades WHERE tx_signature = $1`,
      [input.txSignature],
    );
    return { trade: toLeaderTrade(rows[0]!), created: false };
  }

  async getLeaderTrade(id: string): Promise<LeaderTradeRecord | null> {
    const { rows } = await this.pool.query<LeaderTradeRow>(
      `SELECT id::text, leader_wallet, mint, side, usd, mcap_usd,
              tx_signature, occurred_at
       FROM leader_trades WHERE id = $1`,
      [id],
    );
    return rows[0] ? toLeaderTrade(rows[0]) : null;
  }

  async listLeaderTrades(
    leaderWallet: string,
    limit = 50,
  ): Promise<LeaderTradeRecord[]> {
    const { rows } = await this.pool.query<LeaderTradeRow>(
      `SELECT id::text, leader_wallet, mint, side, usd, mcap_usd,
              tx_signature, occurred_at
       FROM leader_trades WHERE leader_wallet = $1
       ORDER BY occurred_at DESC, id DESC LIMIT $2`,
      [leaderWallet, clampLimit(limit, 50)],
    );
    return rows.map(toLeaderTrade);
  }

  async createAlert(
    userTelegramId: string,
    leaderTradeId: string,
    expiresAt: Date,
  ): Promise<{ alert: AlertRecord; created: boolean }> {
    const inserted = await this.pool.query<AlertRow>(
      `INSERT INTO alerts (user_telegram_id, leader_trade_id, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_telegram_id, leader_trade_id) DO NOTHING
       RETURNING id::text, user_telegram_id::text, leader_trade_id::text,
                 status, copy_size_usd, expires_at, created_at`,
      [userTelegramId, leaderTradeId, expiresAt],
    );
    if (inserted.rows[0]) {
      return { alert: toAlert(inserted.rows[0]), created: true };
    }
    const { rows } = await this.pool.query<AlertRow>(
      `SELECT id::text, user_telegram_id::text, leader_trade_id::text,
              status, copy_size_usd, expires_at, created_at
       FROM alerts
       WHERE user_telegram_id = $1 AND leader_trade_id = $2`,
      [userTelegramId, leaderTradeId],
    );
    return { alert: toAlert(rows[0]!), created: false };
  }

  async getAlert(id: string): Promise<AlertRecord | null> {
    const { rows } = await this.pool.query<AlertRow>(
      `SELECT id::text, user_telegram_id::text, leader_trade_id::text,
              status, copy_size_usd, expires_at, created_at
       FROM alerts WHERE id = $1`,
      [id],
    );
    return rows[0] ? toAlert(rows[0]) : null;
  }

  async recordCopyIntent(
    alertId: string,
    userTelegramId: string,
    copySizeUsd: number,
    now = new Date(),
  ): Promise<"recorded" | "expired" | "already_handled" | "not_found"> {
    // Claim atomically WITH the expiry check in the same UPDATE, so an
    // alert expiring between a read and the claim can never be claimed.
    const result = await this.pool.query(
      `UPDATE alerts
       SET status = 'copy_intent', copy_size_usd = $2, updated_at = now()
       WHERE id = $1 AND user_telegram_id = $3 AND status = 'pending'
         AND expires_at > $4`,
      [alertId, copySizeUsd, userTelegramId, now],
    );
    if ((result.rowCount ?? 0) > 0) return "recorded";
    const alert = await this.getAlert(alertId);
    if (!alert || alert.userTelegramId !== userTelegramId) return "not_found";
    if (alert.status === "pending" && alert.expiresAt.getTime() <= now.getTime()) {
      await this.pool.query(
        `UPDATE alerts SET status = 'expired', updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [alertId],
      );
      return "expired";
    }
    return "already_handled";
  }

  async skipAlert(
    alertId: string,
    userTelegramId: string,
  ): Promise<"skipped" | "already_handled" | "not_found"> {
    const alert = await this.getAlert(alertId);
    if (!alert || alert.userTelegramId !== userTelegramId) return "not_found";
    if (alert.status !== "pending") return "already_handled";
    const result = await this.pool.query(
      `UPDATE alerts SET status = 'skipped', updated_at = now()
       WHERE id = $1 AND user_telegram_id = $2 AND status = 'pending'`,
      [alertId, userTelegramId],
    );
    return (result.rowCount ?? 0) > 0 ? "skipped" : "already_handled";
  }

  async releaseAlert(
    alertId: string,
    userTelegramId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE alerts SET status = 'pending', copy_size_usd = NULL,
              updated_at = now()
       WHERE id = $1 AND user_telegram_id = $2 AND status = 'copy_intent'
         AND expires_at > now()`,
      [alertId, userTelegramId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async createTrade(input: {
    userTelegramId: string;
    mint: string;
    side: TradeSide;
    usdIn: number | null;
    idempotencyKey: string;
    sourceAlertId?: string | null;
    source?: TradeSource;
    autoKind?: AutoKind | null;
  }): Promise<{ trade: TradeRecord; created: boolean }> {
    const inserted = await this.pool.query<TradeRow>(
      `INSERT INTO trades
         (user_telegram_id, mint, side, usd_in, idempotency_key, source_alert_id, source, auto_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${TRADE_COLUMNS}`,
      [
        input.userTelegramId,
        input.mint,
        input.side,
        input.usdIn,
        input.idempotencyKey,
        input.sourceAlertId ?? null,
        input.source ?? "copy",
        input.autoKind ?? null,
      ],
    );
    if (inserted.rows[0]) {
      return { trade: toTrade(inserted.rows[0]), created: true };
    }
    const existing = await this.getTradeByIdempotencyKey(input.idempotencyKey);
    if (
      existing &&
      existing.status === "failed" &&
      existing.userTelegramId === input.userTelegramId &&
      existing.mint === input.mint &&
      existing.side === input.side
    ) {
      // Explicit retry after a definite failure: reuse the row/key.
      const reset = await this.pool.query<TradeRow>(
        `UPDATE trades SET status = 'pending', error = NULL,
                tx_signature = NULL, signed_tx_signature = NULL, usd_in = $2,
                mint = $3, side = $4, source_alert_id = $5, source = $6,
                auto_kind = $7,
                tokens_base_units = NULL, token_decimals = NULL,
                fee_usd = NULL, realized_pnl_usd = NULL,
                created_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'failed'
         RETURNING ${TRADE_COLUMNS}`,
        [existing.id, input.usdIn, input.mint, input.side, input.sourceAlertId ?? null, input.source ?? "copy", input.autoKind ?? null],
      );
      if (reset.rows[0]) return { trade: toTrade(reset.rows[0]), created: true };
      const raced = await this.getTradeByIdempotencyKey(input.idempotencyKey);
      return { trade: raced!, created: false };
    }
    return { trade: existing!, created: false };
  }

  async sumAutoCopyUsdSince(
    userTelegramId: string,
    since: Date,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ total: number }>(
      `SELECT COALESCE(sum(usd_in), 0)::float8 AS total FROM trades
       WHERE user_telegram_id = $1 AND auto_kind = 'auto_copy'
         AND side = 'buy'
         AND status IN ('pending', 'submitted', 'confirmed')
         AND created_at >= $2`,
      [userTelegramId, since],
    );
    return rows[0]?.total ?? 0;
  }

  async updateTrade(
    id: string,
    patch: Partial<{
      status: TradeStatus;
      usdIn: number | null;
      tokensBaseUnits: string | null;
      tokenDecimals: number | null;
      feeUsd: number | null;
      txSignature: string | null;
      signedTxSignature?: string | null;
      realizedPnlUsd: number | null;
      error: string | null;
    }>,
  ): Promise<TradeRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    const columns: Record<string, string> = {
      status: "status",
      usdIn: "usd_in",
      tokensBaseUnits: "tokens_base_units",
      tokenDecimals: "token_decimals",
      feeUsd: "fee_usd",
      txSignature: "tx_signature",
      signedTxSignature: "signed_tx_signature",
      realizedPnlUsd: "realized_pnl_usd",
      error: "error",
    };
    for (const [key, column] of Object.entries(columns)) {
      if (key in patch) {
        values.push((patch as Record<string, unknown>)[key]);
        fields.push(`${column} = $${values.length}`);
      }
    }
    if (fields.length === 0) {
      const { rows } = await this.pool.query<TradeRow>(
        `SELECT ${TRADE_COLUMNS} FROM trades WHERE id = $1`,
        [id],
      );
      return rows[0] ? toTrade(rows[0]) : null;
    }
    const { rows } = await this.pool.query<TradeRow>(
      `UPDATE trades SET ${fields.join(", ")}, updated_at = now()
       WHERE id = $1 RETURNING ${TRADE_COLUMNS}`,
      values,
    );
    return rows[0] ? toTrade(rows[0]) : null;
  }

  async getTradeByIdempotencyKey(
    key: string,
  ): Promise<TradeRecord | null> {
    const { rows } = await this.pool.query<TradeRow>(
      `SELECT ${TRADE_COLUMNS} FROM trades WHERE idempotency_key = $1`,
      [key],
    );
    return rows[0] ? toTrade(rows[0]) : null;
  }

  async getTradeById(id: string): Promise<TradeRecord | null> {
    const { rows } = await this.pool.query<TradeRow>(
      `SELECT ${TRADE_COLUMNS} FROM trades WHERE id = $1`,
      [id],
    );
    return rows[0] ? toTrade(rows[0]) : null;
  }

  async listTrades(
    userTelegramId: string,
    limit = 10,
  ): Promise<TradeRecord[]> {
    const { rows } = await this.pool.query<TradeRow>(
      `SELECT ${TRADE_COLUMNS} FROM trades
       WHERE user_telegram_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      [userTelegramId, clampLimit(limit, 10)],
    );
    return rows.map(toTrade);
  }

  async applyConfirmedBuy(input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    tokenDecimals: number;
    tokensBaseUnits: string;
    costUsd: number;
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<PositionRecord> {
    // Read-modify-write inside a transaction so concurrent buys of the
    // same mint can't lose each other's tokens/cost. The advisory lock
    // also covers the FIRST buy (no row exists yet to SELECT FOR UPDATE,
    // so two concurrent first-buys would otherwise overwrite each other).
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `position:${input.userTelegramId}:${input.mint}`,
      ]);
      const { rows } = await client.query<PositionRow>(
        `SELECT ${POSITION_COLUMNS} FROM positions
         WHERE user_telegram_id = $1 AND mint = $2 FOR UPDATE`,
        [input.userTelegramId, input.mint],
      );
      const existing = rows[0] ? toPosition(rows[0]) : null;
      const merged = mergeBuy(existing, input);
      const upserted = await client.query<PositionRow>(
        `INSERT INTO positions
           (user_telegram_id, mint, token_symbol, token_decimals,
            tokens_base_units, cost_usd, realized_pnl_usd, status,
            alerted_thresholds)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'open', $8)
         ON CONFLICT (user_telegram_id, mint) DO UPDATE SET
           token_symbol = COALESCE(EXCLUDED.token_symbol, positions.token_symbol),
           token_decimals = EXCLUDED.token_decimals,
           tokens_base_units = EXCLUDED.tokens_base_units,
           cost_usd = EXCLUDED.cost_usd,
           realized_pnl_usd = EXCLUDED.realized_pnl_usd,
           alerted_thresholds = EXCLUDED.alerted_thresholds,
           opened_at = CASE WHEN positions.status = 'closed'
                            THEN now() ELSE positions.opened_at END,
           -- A reopened position must not inherit stale TP/SL/trailing.
           take_profit_pct = CASE WHEN positions.status = 'closed'
                                  THEN NULL ELSE positions.take_profit_pct END,
           stop_loss_pct = CASE WHEN positions.status = 'closed'
                                THEN NULL ELSE positions.stop_loss_pct END,
           trailing_pct = CASE WHEN positions.status = 'closed'
                               THEN NULL ELSE positions.trailing_pct END,
           peak_value_usd = CASE WHEN positions.status = 'closed'
                                 THEN NULL ELSE positions.peak_value_usd END,
           auto_sell_claimed_at = CASE WHEN positions.status = 'closed'
                                       THEN NULL
                                       ELSE positions.auto_sell_claimed_at END,
           status = 'open',
           updated_at = now()
         RETURNING ${POSITION_COLUMNS}`,
        [
          input.userTelegramId,
          input.mint,
          merged.tokenSymbol,
          merged.tokenDecimals,
          merged.tokensBaseUnits,
          merged.costUsd,
          merged.realizedPnlUsd,
          JSON.stringify(merged.alertedThresholds),
        ],
      );
      if (input.confirmTradeId) {
        await client.query(
          `UPDATE trades SET status = 'confirmed', tx_signature = $2,
                  signed_tx_signature = COALESCE(signed_tx_signature, $2),
                  error = NULL, updated_at = now()
           WHERE id = $1 AND user_telegram_id = $3`,
          [input.confirmTradeId, input.txSignature ?? null, input.userTelegramId],
        );
      }
      await client.query("COMMIT");
      return toPosition(upserted.rows[0]!);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async applyConfirmedSell(input: {
    userTelegramId: string;
    mint: string;
    tokensBaseUnits: string;
    proceedsUsd: number;
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<{ position: PositionRecord; realizedPnlUsd: number } | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `position:${input.userTelegramId}:${input.mint}`,
      ]);
      const { rows } = await client.query<PositionRow>(
        `SELECT ${POSITION_COLUMNS} FROM positions
         WHERE user_telegram_id = $1 AND mint = $2 FOR UPDATE`,
        [input.userTelegramId, input.mint],
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      const { position, realizedPnlUsd } = mergeSell(
        toPosition(rows[0]),
        input.tokensBaseUnits,
        input.proceedsUsd,
      );
      const updated = await client.query<PositionRow>(
        `UPDATE positions SET tokens_base_units = $2, cost_usd = $3,
                realized_pnl_usd = $4, status = $5,
                take_profit_pct = $6, stop_loss_pct = $7,
                trailing_pct = $8, peak_value_usd = $9,
                auto_sell_claimed_at = $10, updated_at = now()
         WHERE id = $1 RETURNING ${POSITION_COLUMNS}`,
        [
          position.id,
          position.tokensBaseUnits,
          position.costUsd,
          position.realizedPnlUsd,
          position.status,
          position.takeProfitPct,
          position.stopLossPct,
          position.trailingPct,
          position.peakValueUsd,
          position.autoSellClaimedAt,
        ],
      );
      if (input.confirmTradeId) {
        await client.query(
          `UPDATE trades SET status = 'confirmed', tx_signature = $2,
                  signed_tx_signature = COALESCE(signed_tx_signature, $2),
                  realized_pnl_usd = $3, error = NULL, updated_at = now()
           WHERE id = $1 AND user_telegram_id = $4`,
          [input.confirmTradeId, input.txSignature ?? null, realizedPnlUsd, input.userTelegramId],
        );
      }
      await client.query("COMMIT");
      return { position: toPosition(updated.rows[0]!), realizedPnlUsd };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getPositionById(id: string): Promise<PositionRecord | null> {
    const { rows } = await this.pool.query<PositionRow>(
      `SELECT ${POSITION_COLUMNS} FROM positions WHERE id = $1`,
      [id],
    );
    return rows[0] ? toPosition(rows[0]) : null;
  }

  async listOpenPositions(
    userTelegramId: string,
  ): Promise<PositionRecord[]> {
    const { rows } = await this.pool.query<PositionRow>(
      `SELECT ${POSITION_COLUMNS} FROM positions
       WHERE user_telegram_id = $1 AND status = 'open'
         AND tokens_base_units <> '0'
       ORDER BY opened_at ASC`,
      [userTelegramId],
    );
    return rows.map(toPosition);
  }

  async updatePositionAutomation(
    userTelegramId: string,
    positionId: string,
    patch: Partial<{
      takeProfitPct: number | null;
      stopLossPct: number | null;
      trailingPct: number | null;
      peakValueUsd: number | null;
    }>,
  ): Promise<PositionRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [positionId, userTelegramId];
    const columns: Record<string, string> = {
      takeProfitPct: "take_profit_pct",
      stopLossPct: "stop_loss_pct",
      trailingPct: "trailing_pct",
      peakValueUsd: "peak_value_usd",
    };
    for (const [key, column] of Object.entries(columns)) {
      if (key in patch) {
        values.push((patch as Record<string, unknown>)[key]);
        fields.push(`${column} = $${values.length}`);
      }
    }
    if (fields.length === 0) {
      const pos = await this.getPositionById(positionId);
      return pos && pos.userTelegramId === userTelegramId && pos.status === "open"
        ? pos
        : null;
    }
    const { rows } = await this.pool.query<PositionRow>(
      `UPDATE positions SET ${fields.join(", ")}, updated_at = now()
       WHERE id = $1 AND user_telegram_id = $2 AND status = 'open'
       RETURNING ${POSITION_COLUMNS}`,
      values,
    );
    return rows[0] ? toPosition(rows[0]) : null;
  }

  async updatePositionPeak(
    positionId: string,
    peakValueUsd: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE positions SET peak_value_usd = $2, updated_at = now()
       WHERE id = $1 AND status = 'open'
         AND (peak_value_usd IS NULL OR peak_value_usd < $2)`,
      [positionId, peakValueUsd],
    );
  }

  async claimPositionAutoSell(positionId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE positions SET auto_sell_claimed_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'open' AND auto_sell_claimed_at IS NULL`,
      [positionId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async releasePositionAutoSell(positionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE positions SET auto_sell_claimed_at = NULL, updated_at = now()
       WHERE id = $1`,
      [positionId],
    );
  }

  async clearPositionAutomation(positionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE positions SET take_profit_pct = NULL, stop_loss_pct = NULL,
              trailing_pct = NULL, peak_value_usd = NULL,
              auto_sell_claimed_at = NULL, updated_at = now()
       WHERE id = $1`,
      [positionId],
    );
  }

  async getUserSettings(userTelegramId: string): Promise<UserSettings> {
    const user = await this.getUser(userTelegramId);
    return parseUserSettings(user?.settings);
  }

  async updateUserSettings(
    userTelegramId: string,
    patch: Partial<UserSettings>,
  ): Promise<UserSettings> {
    // Atomic JSONB merge so concurrent toggles can't lose each other.
    const { rows } = await this.pool.query<UserRow>(
      `INSERT INTO users (telegram_id, settings) VALUES ($1, $2)
       ON CONFLICT (telegram_id) DO UPDATE
         SET settings = users.settings || EXCLUDED.settings
       RETURNING telegram_id::text, username, first_name, settings, created_at`,
      [userTelegramId, JSON.stringify(patch)],
    );
    return parseUserSettings(rows[0]?.settings);
  }

  async recordEvent(
    userTelegramId: string | null,
    kind: string,
    detail: Record<string, unknown> = {},
  ): Promise<AuditEventRecord> {
    const { rows } = await this.pool.query<AuditEventRow>(
      `INSERT INTO events (user_telegram_id, kind, detail)
       VALUES ($1, $2, $3)
       RETURNING id::text, user_telegram_id::text, kind, detail, created_at`,
      [userTelegramId, kind, JSON.stringify(detail)],
    );
    return toAuditEvent(rows[0]!);
  }

  async listEvents(
    userTelegramId: string,
    limit = 20,
  ): Promise<AuditEventRecord[]> {
    const { rows } = await this.pool.query<AuditEventRow>(
      `SELECT id::text, user_telegram_id::text, kind, detail, created_at
       FROM events WHERE user_telegram_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      [userTelegramId, clampLimit(limit, 10)],
    );
    return rows.map(toAuditEvent);
  }

  async createWithdrawal(input: {
    userTelegramId: string;
    asset: WithdrawAsset;
    amountBaseUnits: string;
    destination: string;
    idempotencyKey: string;
  }): Promise<{ withdrawal: WithdrawalRecord; created: boolean }> {
    const inserted = await this.pool.query<WithdrawalRow>(
      `INSERT INTO withdrawals
         (user_telegram_id, asset, amount_base_units, destination, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${WITHDRAWAL_COLUMNS}`,
      [
        input.userTelegramId,
        input.asset,
        input.amountBaseUnits,
        input.destination,
        input.idempotencyKey,
      ],
    );
    if (inserted.rows[0]) {
      return { withdrawal: toWithdrawal(inserted.rows[0]), created: true };
    }
    const existing = await this.getWithdrawalByIdempotencyKey(
      input.idempotencyKey,
    );
    if (
      existing &&
      existing.status === "failed" &&
      existing.userTelegramId === input.userTelegramId
    ) {
      const reset = await this.pool.query<WithdrawalRow>(
        `UPDATE withdrawals SET status = 'pending', error = NULL,
                tx_signature = NULL, signed_tx_signature = NULL, asset = $2, amount_base_units = $3,
                destination = $4, created_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'failed'
         RETURNING ${WITHDRAWAL_COLUMNS}`,
        [existing.id, input.asset, input.amountBaseUnits, input.destination],
      );
      if (reset.rows[0]) {
        return { withdrawal: toWithdrawal(reset.rows[0]), created: true };
      }
      const raced = await this.getWithdrawalByIdempotencyKey(
        input.idempotencyKey,
      );
      return { withdrawal: raced!, created: false };
    }
    return { withdrawal: existing!, created: false };
  }

  async updateWithdrawal(
    id: string,
    patch: Partial<{
      status: WithdrawStatus;
      txSignature: string | null;
      signedTxSignature?: string | null;
      error: string | null;
    }>,
  ): Promise<WithdrawalRecord | null> {
    const fields: string[] = [];
    const values: unknown[] = [id];
    const columns: Record<string, string> = {
      status: "status",
      txSignature: "tx_signature",
      signedTxSignature: "signed_tx_signature",
      error: "error",
    };
    for (const [key, column] of Object.entries(columns)) {
      if (key in patch) {
        values.push((patch as Record<string, unknown>)[key]);
        fields.push(`${column} = $${values.length}`);
      }
    }
    if (fields.length === 0) {
      const { rows } = await this.pool.query<WithdrawalRow>(
        `SELECT ${WITHDRAWAL_COLUMNS} FROM withdrawals WHERE id = $1`,
        [id],
      );
      return rows[0] ? toWithdrawal(rows[0]) : null;
    }
    const { rows } = await this.pool.query<WithdrawalRow>(
      `UPDATE withdrawals SET ${fields.join(", ")}, updated_at = now()
       WHERE id = $1 RETURNING ${WITHDRAWAL_COLUMNS}`,
      values,
    );
    return rows[0] ? toWithdrawal(rows[0]) : null;
  }

  async getWithdrawalByIdempotencyKey(
    key: string,
  ): Promise<WithdrawalRecord | null> {
    const { rows } = await this.pool.query<WithdrawalRow>(
      `SELECT ${WITHDRAWAL_COLUMNS} FROM withdrawals
       WHERE idempotency_key = $1`,
      [key],
    );
    return rows[0] ? toWithdrawal(rows[0]) : null;
  }

  async countWithdrawalsSince(
    userTelegramId: string,
    since: Date,
  ): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM withdrawals
       WHERE user_telegram_id = $1 AND created_at >= $2`,
      [userTelegramId, since],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async listAllOpenPositions(): Promise<PositionRecord[]> {
    const { rows } = await this.pool.query<PositionRow>(
      `SELECT ${POSITION_COLUMNS} FROM positions
       WHERE status = 'open' AND tokens_base_units <> '0'
       ORDER BY opened_at ASC`,
    );
    return rows.map(toPosition);
  }

  async getOpenPosition(
    userTelegramId: string,
    mint: string,
  ): Promise<PositionRecord | null> {
    const { rows } = await this.pool.query<PositionRow>(
      `SELECT ${POSITION_COLUMNS} FROM positions
       WHERE user_telegram_id = $1 AND mint = $2 AND status = 'open'
         AND tokens_base_units <> '0'`,
      [userTelegramId, mint],
    );
    return rows[0] ? toPosition(rows[0]) : null;
  }

  async markThresholdsAlerted(
    positionId: string,
    thresholds: number[],
  ): Promise<number[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<PositionRow>(
        `SELECT ${POSITION_COLUMNS} FROM positions WHERE id = $1 FOR UPDATE`,
        [positionId],
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return [];
      }
      const already = new Set(toPosition(rows[0]).alertedThresholds);
      const fresh = thresholds.filter((t) => !already.has(t));
      if (fresh.length > 0) {
        const merged = [...already, ...fresh];
        await client.query(
          `UPDATE positions SET alerted_thresholds = $2, updated_at = now()
           WHERE id = $1`,
          [positionId, JSON.stringify(merged)],
        );
      }
      await client.query("COMMIT");
      return fresh;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async recordCopySellAlert(
    userTelegramId: string,
    leaderTradeId: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO copy_sell_alerts (user_telegram_id, leader_trade_id)
       VALUES ($1, $2)
       ON CONFLICT (user_telegram_id, leader_trade_id) DO NOTHING`,
      [userTelegramId, leaderTradeId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listAllWallets(): Promise<WalletRecord[]> {
    const { rows } = await this.pool.query<WalletRow>(
      `SELECT ${WALLET_COLUMNS} FROM wallets ORDER BY created_at ASC`,
    );
    return rows.map(toWallet);
  }

  async updateWalletKnownBalances(
    userTelegramId: string,
    sol: number,
    usdc: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE wallets SET last_known_sol = $2, last_known_usdc = $3
       WHERE user_telegram_id = $1`,
      [userTelegramId, sol, usdc],
    );
  }

  /* Phase 3: limit buys + DCA */
  async createLimitOrder(input: {
    userTelegramId: string; mint: string; tokenSymbol: string | null;
    targetKind: LimitTargetKind; targetUsd: number; amountUsd: number;
    expiresAt: Date;
  }): Promise<LimitOrderRecord> {
    const { rows } = await this.pool.query<LimitOrderRow>(
      `INSERT INTO limit_orders
         (user_telegram_id, mint, token_symbol, target_kind, target_usd,
          amount_usd, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${LIMIT_ORDER_COLUMNS}`,
      [input.userTelegramId, input.mint, input.tokenSymbol,
       input.targetKind, input.targetUsd, input.amountUsd, input.expiresAt],
    );
    return toLimitOrder(rows[0]!);
  }

  async getLimitOrder(id: string): Promise<LimitOrderRecord | null> {
    const { rows } = await this.pool.query<LimitOrderRow>(
      `SELECT ${LIMIT_ORDER_COLUMNS} FROM limit_orders WHERE id = $1`, [id]);
    return rows[0] ? toLimitOrder(rows[0]) : null;
  }

  async listLimitOrders(userTelegramId: string, limit = 20): Promise<LimitOrderRecord[]> {
    const { rows } = await this.pool.query<LimitOrderRow>(
      `SELECT ${LIMIT_ORDER_COLUMNS} FROM limit_orders
       WHERE user_telegram_id = $1
       ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $2`,
      [userTelegramId, clampLimit(limit, 20)]);
    return rows.map(toLimitOrder);
  }

  async listPendingLimitOrders(): Promise<LimitOrderRecord[]> {
    const { rows } = await this.pool.query<LimitOrderRow>(
      `SELECT ${LIMIT_ORDER_COLUMNS} FROM limit_orders
       WHERE status = 'pending' ORDER BY created_at ASC LIMIT 200`);
    return rows.map(toLimitOrder);
  }

  async claimLimitOrder(id: string, now = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE limit_orders
       SET status = 'executing', claimed_at = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending' AND expires_at > $2`,
      [id, now]);
    return (result.rowCount ?? 0) > 0;
  }

  async releaseLimitOrder(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE limit_orders
       SET status = 'pending', claimed_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'executing'`, [id]);
  }

  async finishLimitOrder(
    id: string,
    patch: { status: "filled" | "failed"; tradeId?: string | null; error?: string | null },
  ): Promise<LimitOrderRecord | null> {
    const { rows } = await this.pool.query<LimitOrderRow>(
      `UPDATE limit_orders
       SET status = $2, trade_id = $3, error = $4, updated_at = now()
       WHERE id = $1 AND status = 'executing'
       RETURNING ${LIMIT_ORDER_COLUMNS}`,
      [id, patch.status, patch.tradeId ?? null, patch.error ?? null]);
    return rows[0] ? toLimitOrder(rows[0]) : null;
  }

  async cancelLimitOrder(userTelegramId: string, id: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE limit_orders SET status = 'cancelled', updated_at = now()
       WHERE id = $1 AND user_telegram_id = $2 AND status = 'pending'`,
      [id, userTelegramId]);
    return (result.rowCount ?? 0) > 0;
  }

  async expireLimitOrder(id: string, now = new Date()): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE limit_orders SET status = 'expired', updated_at = now()
       WHERE id = $1 AND status = 'pending' AND expires_at <= $2`,
      [id, now]);
    return (result.rowCount ?? 0) > 0;
  }

  async createDcaPlan(input: {
    userTelegramId: string; mint: string; tokenSymbol: string | null;
    amountUsd: number; interval: DcaInterval;
    maxTotalUsd: number | null; maxBuys: number | null; nextRunAt: Date;
  }): Promise<DcaPlanRecord> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `INSERT INTO dca_plans
         (user_telegram_id, mint, token_symbol, amount_usd, interval,
          max_total_usd, max_buys, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${DCA_PLAN_COLUMNS}`,
      [input.userTelegramId, input.mint, input.tokenSymbol, input.amountUsd,
       input.interval, input.maxTotalUsd, input.maxBuys, input.nextRunAt]);
    return toDcaPlan(rows[0]!);
  }

  async getDcaPlan(id: string): Promise<DcaPlanRecord | null> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `SELECT ${DCA_PLAN_COLUMNS} FROM dca_plans WHERE id = $1`, [id]);
    return rows[0] ? toDcaPlan(rows[0]) : null;
  }

  async listDcaPlans(userTelegramId: string, limit = 20): Promise<DcaPlanRecord[]> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `SELECT ${DCA_PLAN_COLUMNS} FROM dca_plans
       WHERE user_telegram_id = $1
       ORDER BY (status IN ('active', 'paused')) DESC, created_at DESC
       LIMIT $2`,
      [userTelegramId, clampLimit(limit, 20)]);
    return rows.map(toDcaPlan);
  }

  async listActiveDcaPlans(): Promise<DcaPlanRecord[]> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `SELECT ${DCA_PLAN_COLUMNS} FROM dca_plans
       WHERE status = 'active' ORDER BY next_run_at ASC LIMIT 200`);
    return rows.map(toDcaPlan);
  }

  async claimDcaSlot(
    id: string, expectedNextRunAt: Date, nextRunAt: Date,
  ): Promise<DcaPlanRecord | null> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `UPDATE dca_plans
       SET next_run_at = $3, last_run_at = $2, updated_at = now()
       WHERE id = $1 AND status = 'active' AND next_run_at = $2
       RETURNING ${DCA_PLAN_COLUMNS}`,
      [id, expectedNextRunAt, nextRunAt]);
    return rows[0] ? toDcaPlan(rows[0]) : null;
  }

  async recordDcaBuy(
    id: string, input: { spentUsd: number; complete: boolean },
  ): Promise<DcaPlanRecord | null> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `UPDATE dca_plans
       SET spent_usd = spent_usd + $2, buys_done = buys_done + 1,
           status = CASE WHEN $3 AND status = 'active'
                         THEN 'completed' ELSE status END,
           updated_at = now()
       WHERE id = $1 RETURNING ${DCA_PLAN_COLUMNS}`,
      [id, input.spentUsd, input.complete]);
    return rows[0] ? toDcaPlan(rows[0]) : null;
  }

  async setDcaPlanStatus(
    userTelegramId: string, id: string,
    status: "active" | "paused" | "cancelled", nextRunAt?: Date,
  ): Promise<DcaPlanRecord | null> {
    const { rows } = await this.pool.query<DcaPlanRow>(
      `UPDATE dca_plans
       SET status = $3,
           next_run_at = COALESCE($4, next_run_at),
           updated_at = now()
       WHERE id = $1 AND user_telegram_id = $2
         AND status IN ('active', 'paused')
         AND ($3 <> 'active' OR status = 'paused')
         AND ($3 <> 'paused' OR status = 'active')
       RETURNING ${DCA_PLAN_COLUMNS}`,
      [id, userTelegramId, status, nextRunAt ?? null]);
    return rows[0] ? toDcaPlan(rows[0]) : null;
  }

  async completeDcaPlan(id: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE dca_plans SET status = 'completed', updated_at = now()
       WHERE id = $1 AND status IN ('active', 'paused')`, [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async getAdminStats(now = new Date()): Promise<AdminStats> {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const { rows } = await this.pool.query<{
      total_users: number; users_24h: number; users_7d: number;
      wallets: number; follows: number;
      trades_pending: number; trades_submitted: number;
      trades_confirmed: number; trades_failed: number;
      volume_usd: number; fees_usd: number;
      open_positions: number; withdrawals: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM users) AS total_users,
         (SELECT count(*)::int FROM users WHERE created_at >= $1) AS users_24h,
         (SELECT count(*)::int FROM users WHERE created_at >= $2) AS users_7d,
         (SELECT count(*)::int FROM wallets) AS wallets,
         (SELECT count(*)::int FROM follows) AS follows,
         (SELECT count(*)::int FROM trades WHERE status = 'pending') AS trades_pending,
         (SELECT count(*)::int FROM trades WHERE status = 'submitted') AS trades_submitted,
         (SELECT count(*)::int FROM trades WHERE status = 'confirmed') AS trades_confirmed,
         (SELECT count(*)::int FROM trades WHERE status = 'failed') AS trades_failed,
         (SELECT COALESCE(sum(usd_in), 0)::float8 FROM trades WHERE status = 'confirmed') AS volume_usd,
         (SELECT COALESCE(sum(fee_usd), 0)::float8 FROM trades WHERE status = 'confirmed') AS fees_usd,
         (SELECT count(*)::int FROM positions WHERE status = 'open') AS open_positions,
         (SELECT count(*)::int FROM withdrawals) AS withdrawals`,
      [dayAgo, weekAgo],
    );
    const r = rows[0]!;
    return {
      totalUsers: r.total_users,
      usersJoined24h: r.users_24h,
      usersJoined7d: r.users_7d,
      walletsCreated: r.wallets,
      follows: r.follows,
      tradesByStatus: {
        pending: r.trades_pending,
        submitted: r.trades_submitted,
        confirmed: r.trades_confirmed,
        failed: r.trades_failed,
      },
      confirmedVolumeUsd: r.volume_usd,
      confirmedFeesUsd: r.fees_usd,
      openPositions: r.open_positions,
      withdrawals: r.withdrawals,
    };
  }

  async listPacerLeaderboard(
    limit = 10,
  ): Promise<PacerLeaderboardEntry[]> {
    const { rows } = await this.pool.query<{
      telegram_id: string;
      wallet_pubkey: string | null;
      display_name: string | null;
      realized_pnl_usd: number;
      realized_trades: number;
    }>(
      `SELECT u.telegram_id::text AS telegram_id,
              w.pubkey AS wallet_pubkey,
              CASE WHEN u.settings->>'showNameOnLeaderboard' = 'true'
                   THEN COALESCE(u.first_name, u.username)
                   ELSE NULL END AS display_name,
              sum(t.realized_pnl_usd)::float8 AS realized_pnl_usd,
              count(*)::int AS realized_trades
       FROM trades t
       JOIN users u ON u.telegram_id = t.user_telegram_id
       LEFT JOIN wallets w ON w.user_telegram_id = u.telegram_id
       WHERE t.status = 'confirmed' AND t.realized_pnl_usd IS NOT NULL
       GROUP BY u.telegram_id, w.pubkey
       ORDER BY realized_pnl_usd DESC, realized_trades DESC
       LIMIT $1`,
      [clampLimit(limit, 10)],
    );
    return rows.map((r) => ({
      telegramId: r.telegram_id,
      walletPubkey: r.wallet_pubkey,
      displayName: r.display_name,
      realizedPnlUsd: r.realized_pnl_usd,
      realizedTrades: r.realized_trades,
    }));
  }
}

function toUser(row: UserRow): UserRecord {
  return {
    telegramId: row.telegram_id,
    username: row.username,
    firstName: row.first_name ?? null,
    settings: row.settings ?? {},
    createdAt: row.created_at,
  };
}

function toWallet(row: WalletRow): WalletRecord {
  return {
    userTelegramId: row.user_telegram_id,
    pubkey: row.pubkey,
    encryptedSecret: row.encrypted_secret,
    lastKnownSol: row.last_known_sol ?? null,
    lastKnownUsdc: row.last_known_usdc ?? null,
    createdAt: row.created_at,
  };
}

function toLeader(row: LeaderRow): LeaderRecord {
  return {
    wallet: row.wallet,
    label: row.label,
    stats: row.stats,
    score: row.score,
    tier: row.tier ?? null,
    source: row.source,
    updatedAt: row.updated_at,
  };
}

function toFollow(row: FollowRow): FollowRecord {
  return {
    userTelegramId: row.user_telegram_id,
    leaderWallet: row.leader_wallet,
    copySizeUsd: row.copy_size_usd,
    autoCopy: row.auto_copy,
    autoCopySell: row.auto_copy_sell === true,
    autoCopySellPct: row.auto_copy_sell_pct ?? null,
    createdAt: row.created_at,
    leader: row.source
      ? {
          wallet: row.leader_wallet,
          label: row.label,
          stats: row.stats,
          score: row.score,
          tier: row.tier ?? null,
          source: row.source,
          updatedAt: row.leader_updated_at ?? row.created_at,
        }
      : null,
  };
}

function toLeaderTrade(row: LeaderTradeRow): LeaderTradeRecord {
  return {
    id: row.id,
    leaderWallet: row.leader_wallet,
    mint: row.mint,
    side: row.side,
    usd: row.usd,
    mcapUsd: row.mcap_usd,
    txSignature: row.tx_signature,
    occurredAt: row.occurred_at,
  };
}

function toAlert(row: AlertRow): AlertRecord {
  return {
    id: row.id,
    userTelegramId: row.user_telegram_id,
    leaderTradeId: row.leader_trade_id,
    status: row.status,
    copySizeUsd: row.copy_size_usd,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

function toTrade(row: TradeRow): TradeRecord {
  return {
    id: row.id,
    userTelegramId: row.user_telegram_id,
    mint: row.mint,
    side: row.side,
    usdIn: row.usd_in,
    tokensBaseUnits: row.tokens_base_units,
    tokenDecimals: row.token_decimals,
    feeUsd: row.fee_usd,
    txSignature: row.tx_signature,
    signedTxSignature: row.signed_tx_signature ?? null,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    sourceAlertId: row.source_alert_id,
    source: row.source === "manual" ? "manual" : "copy",
    autoKind:
      row.auto_kind === "auto_copy" ||
      row.auto_kind === "auto_copy_sell" ||
      row.auto_kind === "take_profit" ||
      row.auto_kind === "stop_loss" ||
      row.auto_kind === "trailing_sell" ||
      row.auto_kind === "limit_buy" ||
      row.auto_kind === "dca"
        ? row.auto_kind
        : null,
    realizedPnlUsd: row.realized_pnl_usd,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPosition(row: PositionRow): PositionRecord {
  return {
    id: row.id,
    userTelegramId: row.user_telegram_id,
    mint: row.mint,
    tokenSymbol: row.token_symbol,
    tokenDecimals: row.token_decimals,
    tokensBaseUnits: row.tokens_base_units,
    costUsd: row.cost_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    status: row.status,
    alertedThresholds: Array.isArray(row.alerted_thresholds)
      ? row.alerted_thresholds.filter((n) => typeof n === "number")
      : [],
    takeProfitPct: row.take_profit_pct ?? null,
    stopLossPct: row.stop_loss_pct ?? null,
    trailingPct: row.trailing_pct ?? null,
    peakValueUsd: row.peak_value_usd ?? null,
    autoSellClaimedAt: row.auto_sell_claimed_at ?? null,
    openedAt: row.opened_at,
    updatedAt: row.updated_at,
  };
}

function toWithdrawal(row: WithdrawalRow): WithdrawalRecord {
  return {
    id: row.id,
    userTelegramId: row.user_telegram_id,
    asset: row.asset,
    amountBaseUnits: row.amount_base_units,
    destination: row.destination,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    txSignature: row.tx_signature,
    signedTxSignature: row.signed_tx_signature ?? null,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toLimitOrder(row: LimitOrderRow): LimitOrderRecord {
  return {
    id: row.id, userTelegramId: row.user_telegram_id, mint: row.mint,
    tokenSymbol: row.token_symbol, targetKind: row.target_kind,
    targetUsd: row.target_usd, amountUsd: row.amount_usd,
    status: row.status, expiresAt: row.expires_at,
    claimedAt: row.claimed_at ?? null, tradeId: row.trade_id ?? null,
    error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function toDcaPlan(row: DcaPlanRow): DcaPlanRecord {
  return {
    id: row.id, userTelegramId: row.user_telegram_id, mint: row.mint,
    tokenSymbol: row.token_symbol, amountUsd: row.amount_usd,
    interval: row.interval, maxTotalUsd: row.max_total_usd,
    maxBuys: row.max_buys, spentUsd: row.spent_usd,
    buysDone: row.buys_done, status: row.status,
    nextRunAt: row.next_run_at, lastRunAt: row.last_run_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function toAuditEvent(row: AuditEventRow): AuditEventRecord {
  return {
    id: row.id,
    userTelegramId: row.user_telegram_id,
    kind: row.kind,
    detail: row.detail ?? {},
    createdAt: row.created_at,
  };
}

/** Pure position math, shared by Postgres and in-memory stores. */
export function mergeBuy(
  existing: PositionRecord | null,
  input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    tokenDecimals: number;
    tokensBaseUnits: string;
    costUsd: number;
  },
): PositionRecord {
  const now = new Date();
  if (!existing || existing.status === "closed") {
    return {
      id: existing?.id ?? "0",
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      tokenSymbol: input.tokenSymbol,
      tokenDecimals: input.tokenDecimals,
      tokensBaseUnits: input.tokensBaseUnits,
      costUsd: input.costUsd,
      realizedPnlUsd: existing?.realizedPnlUsd ?? 0,
      status: "open",
      alertedThresholds: [],
      // Reopened/new position: never inherit stale automation rules.
      takeProfitPct: null,
      stopLossPct: null,
      trailingPct: null,
      peakValueUsd: null,
      autoSellClaimedAt: null,
      openedAt: now,
      updatedAt: now,
    };
  }
  return {
    ...existing,
    tokenSymbol: input.tokenSymbol ?? existing.tokenSymbol,
    tokenDecimals: input.tokenDecimals,
    tokensBaseUnits: (
      BigInt(existing.tokensBaseUnits) + BigInt(input.tokensBaseUnits)
    ).toString(),
    costUsd: existing.costUsd + input.costUsd,
    // New money at a new price changes the blended PnL — re-arm the
    // threshold alerts so +50% means +50% on the whole position.
    alertedThresholds: [],
    status: "open",
    updatedAt: now,
  };
}

export function mergeSell(
  existing: PositionRecord,
  soldBaseUnits: string,
  proceedsUsd: number,
): { position: PositionRecord; realizedPnlUsd: number } {
  const held = BigInt(existing.tokensBaseUnits);
  const sold = BigInt(soldBaseUnits);
  const now = new Date();
  if (held <= 0n || sold >= held) {
    const realizedPnlUsd = proceedsUsd - existing.costUsd;
    return {
      position: {
        ...existing,
        tokensBaseUnits: "0",
        costUsd: 0,
        takeProfitPct: null,
        stopLossPct: null,
        trailingPct: null,
        peakValueUsd: null,
        autoSellClaimedAt: null,
        realizedPnlUsd: existing.realizedPnlUsd + realizedPnlUsd,
        status: "closed",
        updatedAt: now,
      },
      realizedPnlUsd,
    };
  }
  // Proportional cost basis, computed in bigint to avoid float drift on
  // large base-unit amounts: fraction sold scaled by 1e6.
  const fraction =
    Number((sold * 1_000_000_000_000n) / held) / 1_000_000_000_000;
  const costRemoved = existing.costUsd * fraction;
  const realizedPnlUsd = proceedsUsd - costRemoved;
  return {
    position: {
      ...existing,
      tokensBaseUnits: (held - sold).toString(),
      // Scale the trailing peak with the remaining slice, or a manual
      // partial sell would look like a price crash to the trailing rule.
      peakValueUsd:
        existing.peakValueUsd === null
          ? null
          : existing.peakValueUsd * (1 - fraction),
      costUsd: existing.costUsd - costRemoved,
      realizedPnlUsd: existing.realizedPnlUsd + realizedPnlUsd,
      status: "open",
      updatedAt: now,
    },
    realizedPnlUsd,
  };
}

/* --------------------------- In-memory (dev) -------------------------- */

export class InMemoryStore implements Store {
  private readonly users = new Map<string, UserRecord>();
  private readonly wallets = new Map<string, WalletRecord>();
  private readonly leaders = new Map<string, LeaderRecord>();
  private readonly follows = new Map<string, FollowRecord>();
  private readonly leaderTrades = new Map<string, LeaderTradeRecord>();
  private readonly leaderTradesBySignature = new Map<string, string>();
  private readonly alerts = new Map<string, AlertRecord>();
  private nextTradeId = 1;
  private nextAlertId = 1;
  private readonly trades = new Map<string, TradeRecord>();
  private readonly tradesByKey = new Map<string, string>();
  private readonly positions = new Map<string, PositionRecord>();
  private nextUserTradeId = 1;
  private nextPositionId = 1;
  private readonly events: AuditEventRecord[] = [];
  private nextEventId = 1;
  private readonly withdrawals = new Map<string, WithdrawalRecord>();
  private readonly withdrawalsByKey = new Map<string, string>();
  private nextWithdrawalId = 1;
  private readonly copySellAlerts = new Set<string>();
  private readonly limitOrders = new Map<string, LimitOrderRecord>();
  private nextLimitOrderId = 1;
  private readonly dcaPlans = new Map<string, DcaPlanRecord>();
  private nextDcaPlanId = 1;

  async init(): Promise<void> {}

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}

  async upsertUser(
    telegramId: string,
    username: string | null,
    firstName: string | null = null,
  ): Promise<UserRecord> {
    const existing = this.users.get(telegramId);
    const user: UserRecord = existing
      ? {
          ...existing,
          username: username ?? existing.username,
          firstName: firstName ?? existing.firstName,
        }
      : {
          telegramId,
          username,
          firstName,
          settings: {},
          createdAt: new Date(),
        };
    this.users.set(telegramId, user);
    return user;
  }

  async getUser(telegramId: string): Promise<UserRecord | null> {
    return this.users.get(telegramId) ?? null;
  }

  async createWallet(
    userTelegramId: string,
    pubkey: string,
    encryptedSecret: string,
  ): Promise<WalletRecord> {
    if (this.wallets.has(userTelegramId)) {
      throw new Error("Wallet already exists for this user.");
    }
    const wallet: WalletRecord = {
      userTelegramId,
      pubkey,
      encryptedSecret,
      lastKnownSol: null,
      lastKnownUsdc: null,
      createdAt: new Date(),
    };
    this.wallets.set(userTelegramId, wallet);
    return wallet;
  }

  async getWalletByUser(telegramId: string): Promise<WalletRecord | null> {
    return this.wallets.get(telegramId) ?? null;
  }

  async upsertLeader(input: {
    wallet: string;
    label?: string | null;
    stats?: LeaderStats | null;
    score?: number | null;
    tier?: LeaderTier | null;
    source: string;
  }): Promise<LeaderRecord> {
    const existing = this.leaders.get(input.wallet);
    const leader: LeaderRecord = {
      wallet: input.wallet,
      label: input.label ?? existing?.label ?? null,
      stats: input.stats ?? existing?.stats ?? null,
      score: input.stats ? (input.score ?? null) : (existing?.score ?? input.score ?? null),
      tier: input.tier ?? existing?.tier ?? null,
      source: input.source,
      updatedAt: new Date(),
    };
    this.leaders.set(input.wallet, leader);
    return leader;
  }

  async getLeader(wallet: string): Promise<LeaderRecord | null> {
    return this.leaders.get(wallet) ?? null;
  }

  async listLeaders(limit = 50): Promise<LeaderWithFollowers[]> {
    const counts = new Map<string, number>();
    for (const follow of this.follows.values()) {
      counts.set(
        follow.leaderWallet,
        (counts.get(follow.leaderWallet) ?? 0) + 1,
      );
    }
    return [...this.leaders.values()]
      .sort((a, b) => {
        if (a.score === null && b.score === null) {
          const tierA = a.tier ?? 99;
          const tierB = b.tier ?? 99;
          if (tierA !== tierB) return tierA - tierB;
          return b.updatedAt.getTime() - a.updatedAt.getTime();
        }
        if (a.score === null) return 1;
        if (b.score === null) return -1;
        return b.score - a.score;
      })
      .slice(0, clampLimit(limit, 50))
      .map((leader) => ({
        leader,
        followerCount: counts.get(leader.wallet) ?? 0,
      }));
  }

  private followKey(userTelegramId: string, leaderWallet: string): string {
    return `${userTelegramId}:${leaderWallet}`;
  }

  async follow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<{ created: boolean }> {
    if (!this.leaders.has(leaderWallet)) {
      await this.upsertLeader({ wallet: leaderWallet, source: "manual" });
    }
    const key = this.followKey(userTelegramId, leaderWallet);
    if (this.follows.has(key)) return { created: false };
    this.follows.set(key, {
      userTelegramId,
      leaderWallet,
      copySizeUsd: null,
      autoCopy: false,
      autoCopySell: false,
      autoCopySellPct: null,
      createdAt: new Date(),
      leader: this.leaders.get(leaderWallet) ?? null,
    });
    return { created: true };
  }

  async unfollow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<boolean> {
    return this.follows.delete(this.followKey(userTelegramId, leaderWallet));
  }

  async isFollowing(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<boolean> {
    return this.follows.has(this.followKey(userTelegramId, leaderWallet));
  }

  async getFollow(
    userTelegramId: string,
    leaderWallet: string,
  ): Promise<FollowRecord | null> {
    const follow = this.follows.get(this.followKey(userTelegramId, leaderWallet));
    return follow
      ? { ...follow, leader: this.leaders.get(leaderWallet) ?? null }
      : null;
  }

  async updateFollowAutomation(
    userTelegramId: string,
    leaderWallet: string,
    patch: Partial<{
      autoCopy: boolean;
      autoCopySell: boolean;
      autoCopySellPct: number | null;
      copySizeUsd: number | null;
    }>,
  ): Promise<FollowRecord | null> {
    const follow = this.follows.get(this.followKey(userTelegramId, leaderWallet));
    if (!follow) return null;
    Object.assign(follow, patch);
    return this.getFollow(userTelegramId, leaderWallet);
  }

  async listFollows(userTelegramId: string): Promise<FollowRecord[]> {
    return [...this.follows.values()]
      .filter((f) => f.userTelegramId === userTelegramId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((f) => ({
        ...f,
        leader: this.leaders.get(f.leaderWallet) ?? null,
      }));
  }

  async listFollowers(leaderWallet: string): Promise<string[]> {
    return [...this.follows.values()]
      .filter((f) => f.leaderWallet === leaderWallet)
      .map((f) => f.userTelegramId);
  }

  async listFollowedLeaderWallets(): Promise<string[]> {
    return [...new Set([...this.follows.values()].map((f) => f.leaderWallet))];
  }

  async listAllLeaderWallets(): Promise<string[]> {
    const wallets = new Set<string>(this.leaders.keys());
    for (const f of this.follows.values()) wallets.add(f.leaderWallet);
    return [...wallets];
  }

  async reapStale(now = new Date()): Promise<ReapResult> {
    const cutoff = now.getTime() - 15 * 60 * 1000;
    const staleTrades: TradeRecord[] = [];
    for (const trade of this.trades.values()) {
      if (
        trade.status === "pending" &&
        trade.txSignature === null &&
        trade.signedTxSignature === null &&
        trade.createdAt.getTime() < cutoff
      ) {
        trade.status = "failed";
        trade.error = "Stale pending trade reaped (never submitted).";
        trade.updatedAt = now;
        staleTrades.push(trade);
        if (trade.sourceAlertId) {
          const alert = this.alerts.get(trade.sourceAlertId);
          if (alert && alert.status === "copy_intent") {
            alert.status = alert.expiresAt.getTime() > now.getTime() ? "pending" : "expired";
            alert.copySizeUsd = null;
          }
        }
      }
    }
    const staleLimitOrders: LimitOrderRecord[] = [];
    for (const order of this.limitOrders.values()) {
      const claimed = (order.claimedAt ?? order.updatedAt).getTime();
      if (order.status === "executing" && claimed < cutoff) {
        order.status = "failed";
        order.error = "Execution stalled and was reaped; Pacer will not retry it.";
        order.updatedAt = now;
        staleLimitOrders.push(order);
      }
    }
    const releasedPositionClaims: PositionRecord[] = [];
    for (const position of this.positions.values()) {
      if (
        position.status === "open" &&
        position.autoSellClaimedAt !== null &&
        position.autoSellClaimedAt.getTime() < cutoff
      ) {
        position.autoSellClaimedAt = null;
        position.updatedAt = now;
        releasedPositionClaims.push(position);
      }
    }
    return { staleTrades, staleLimitOrders, releasedPositionClaims };
  }

  async recordLeaderTrade(input: {
    leaderWallet: string;
    mint: string;
    side: TradeSide;
    usd: number | null;
    mcapUsd?: number | null;
    txSignature: string;
    occurredAt: Date;
  }): Promise<{ trade: LeaderTradeRecord; created: boolean }> {
    const existingId = this.leaderTradesBySignature.get(input.txSignature);
    if (existingId) {
      return { trade: this.leaderTrades.get(existingId)!, created: false };
    }
    const trade: LeaderTradeRecord = {
      id: String(this.nextTradeId++),
      leaderWallet: input.leaderWallet,
      mint: input.mint,
      side: input.side,
      usd: input.usd,
      mcapUsd: input.mcapUsd ?? null,
      txSignature: input.txSignature,
      occurredAt: input.occurredAt,
    };
    this.leaderTrades.set(trade.id, trade);
    this.leaderTradesBySignature.set(trade.txSignature, trade.id);
    return { trade, created: true };
  }

  async getLeaderTrade(id: string): Promise<LeaderTradeRecord | null> {
    return this.leaderTrades.get(id) ?? null;
  }

  async listLeaderTrades(
    leaderWallet: string,
    limit = 50,
  ): Promise<LeaderTradeRecord[]> {
    return [...this.leaderTrades.values()]
      .filter((t) => t.leaderWallet === leaderWallet)
      .sort(
        (a, b) =>
          b.occurredAt.getTime() - a.occurredAt.getTime() ||
          Number(b.id) - Number(a.id),
      )
      .slice(0, clampLimit(limit, 50));
  }

  async createAlert(
    userTelegramId: string,
    leaderTradeId: string,
    expiresAt: Date,
  ): Promise<{ alert: AlertRecord; created: boolean }> {
    for (const alert of this.alerts.values()) {
      if (
        alert.userTelegramId === userTelegramId &&
        alert.leaderTradeId === leaderTradeId
      ) {
        return { alert, created: false };
      }
    }
    const alert: AlertRecord = {
      id: String(this.nextAlertId++),
      userTelegramId,
      leaderTradeId,
      status: "pending",
      copySizeUsd: null,
      expiresAt,
      createdAt: new Date(),
    };
    this.alerts.set(alert.id, alert);
    return { alert, created: true };
  }

  async getAlert(id: string): Promise<AlertRecord | null> {
    return this.alerts.get(id) ?? null;
  }

  async recordCopyIntent(
    alertId: string,
    userTelegramId: string,
    copySizeUsd: number,
    now = new Date(),
  ): Promise<"recorded" | "expired" | "already_handled" | "not_found"> {
    const alert = this.alerts.get(alertId);
    if (!alert || alert.userTelegramId !== userTelegramId) return "not_found";
    if (alert.status !== "pending") return "already_handled";
    if (alert.expiresAt.getTime() <= now.getTime()) {
      alert.status = "expired";
      return "expired";
    }
    alert.status = "copy_intent";
    alert.copySizeUsd = copySizeUsd;
    return "recorded";
  }

  async skipAlert(
    alertId: string,
    userTelegramId: string,
  ): Promise<"skipped" | "already_handled" | "not_found"> {
    const alert = this.alerts.get(alertId);
    if (!alert || alert.userTelegramId !== userTelegramId) return "not_found";
    if (alert.status !== "pending") return "already_handled";
    alert.status = "skipped";
    return "skipped";
  }

  async releaseAlert(
    alertId: string,
    userTelegramId: string,
  ): Promise<boolean> {
    const alert = this.alerts.get(alertId);
    if (
      !alert ||
      alert.userTelegramId !== userTelegramId ||
      alert.status !== "copy_intent" ||
      alert.expiresAt.getTime() <= Date.now()
    ) {
      return false;
    }
    alert.status = "pending";
    alert.copySizeUsd = null;
    return true;
  }

  async createTrade(input: {
    userTelegramId: string;
    mint: string;
    side: TradeSide;
    usdIn: number | null;
    idempotencyKey: string;
    sourceAlertId?: string | null;
    source?: TradeSource;
    autoKind?: AutoKind | null;
  }): Promise<{ trade: TradeRecord; created: boolean }> {
    const existingId = this.tradesByKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.trades.get(existingId)!;
      if (
        existing.status === "failed" &&
        existing.userTelegramId === input.userTelegramId &&
        existing.mint === input.mint &&
        existing.side === input.side
      ) {
        existing.status = "pending";
        existing.error = null;
        existing.txSignature = null;
        existing.signedTxSignature = null;
        existing.usdIn = input.usdIn;
        existing.tokensBaseUnits = null;
        existing.tokenDecimals = null;
        existing.feeUsd = null;
        existing.realizedPnlUsd = null;
        existing.mint = input.mint;
        existing.side = input.side;
        existing.sourceAlertId = input.sourceAlertId ?? null;
        existing.source = input.source ?? "copy";
        existing.autoKind = input.autoKind ?? null;
        existing.createdAt = new Date();
        existing.updatedAt = new Date();
        return { trade: existing, created: true };
      }
      return { trade: existing, created: false };
    }
    const now = new Date();
    const trade: TradeRecord = {
      id: String(this.nextUserTradeId++),
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      side: input.side,
      usdIn: input.usdIn,
      tokensBaseUnits: null,
      tokenDecimals: null,
      feeUsd: null,
      txSignature: null,
      signedTxSignature: null,
      status: "pending",
      idempotencyKey: input.idempotencyKey,
      sourceAlertId: input.sourceAlertId ?? null,
      source: input.source ?? "copy",
      autoKind: input.autoKind ?? null,
      realizedPnlUsd: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.trades.set(trade.id, trade);
    this.tradesByKey.set(trade.idempotencyKey, trade.id);
    return { trade, created: true };
  }

  async sumAutoCopyUsdSince(
    userTelegramId: string,
    since: Date,
  ): Promise<number> {
    return [...this.trades.values()]
      .filter(
        (t) =>
          t.userTelegramId === userTelegramId &&
          t.autoKind === "auto_copy" &&
          t.side === "buy" &&
          t.status !== "failed" &&
          t.createdAt.getTime() >= since.getTime(),
      )
      .reduce((sum, t) => sum + (t.usdIn ?? 0), 0);
  }

  async updateTrade(
    id: string,
    patch: Partial<{
      status: TradeStatus;
      usdIn: number | null;
      tokensBaseUnits: string | null;
      tokenDecimals: number | null;
      feeUsd: number | null;
      txSignature: string | null;
      signedTxSignature?: string | null;
      realizedPnlUsd: number | null;
      error: string | null;
    }>,
  ): Promise<TradeRecord | null> {
    const trade = this.trades.get(id);
    if (!trade) return null;
    Object.assign(trade, patch, { updatedAt: new Date() });
    return trade;
  }

  async getTradeByIdempotencyKey(
    key: string,
  ): Promise<TradeRecord | null> {
    const id = this.tradesByKey.get(key);
    return id ? (this.trades.get(id) ?? null) : null;
  }

  async getTradeById(id: string): Promise<TradeRecord | null> {
    return this.trades.get(id) ?? null;
  }

  async listTrades(
    userTelegramId: string,
    limit = 10,
  ): Promise<TradeRecord[]> {
    return [...this.trades.values()]
      .filter((t) => t.userTelegramId === userTelegramId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, clampLimit(limit, 10));
  }

  private positionKey(userTelegramId: string, mint: string): string {
    return `${userTelegramId}:${mint}`;
  }

  async applyConfirmedBuy(input: {
    userTelegramId: string;
    mint: string;
    tokenSymbol: string | null;
    tokenDecimals: number;
    tokensBaseUnits: string;
    costUsd: number;
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<PositionRecord> {
    // No await in here: concurrent first-buys serialize in-process and
    // merge additively (Postgres uses an advisory lock for the same).
    const key = this.positionKey(input.userTelegramId, input.mint);
    const existing = this.positions.get(key) ?? null;
    const merged = mergeBuy(existing, input);
    if (!existing) merged.id = String(this.nextPositionId++);
    this.positions.set(key, merged);
    if (input.confirmTradeId) {
      const trade = this.trades.get(input.confirmTradeId);
      if (trade && trade.userTelegramId === input.userTelegramId) {
        trade.status = "confirmed";
        trade.txSignature = input.txSignature ?? trade.txSignature;
        trade.signedTxSignature ??= input.txSignature ?? null;
        trade.error = null;
        trade.updatedAt = new Date();
      }
    }
    return merged;
  }

  async applyConfirmedSell(input: {
    userTelegramId: string;
    mint: string;
    tokensBaseUnits: string;
    proceedsUsd: number;
    confirmTradeId?: string;
    txSignature?: string;
  }): Promise<{ position: PositionRecord; realizedPnlUsd: number } | null> {
    const key = this.positionKey(input.userTelegramId, input.mint);
    const existing = this.positions.get(key);
    if (!existing) return null;
    const result = mergeSell(
      existing,
      input.tokensBaseUnits,
      input.proceedsUsd,
    );
    this.positions.set(key, result.position);
    if (input.confirmTradeId) {
      const trade = this.trades.get(input.confirmTradeId);
      if (trade && trade.userTelegramId === input.userTelegramId) {
        trade.status = "confirmed";
        trade.txSignature = input.txSignature ?? trade.txSignature;
        trade.signedTxSignature ??= input.txSignature ?? null;
        trade.realizedPnlUsd = result.realizedPnlUsd;
        trade.error = null;
        trade.updatedAt = new Date();
      }
    }
    return result;
  }

  async getPositionById(id: string): Promise<PositionRecord | null> {
    for (const position of this.positions.values()) {
      if (position.id === id) return position;
    }
    return null;
  }

  async listOpenPositions(
    userTelegramId: string,
  ): Promise<PositionRecord[]> {
    return [...this.positions.values()]
      .filter(
        (pos) =>
          pos.userTelegramId === userTelegramId &&
          pos.status === "open" &&
          pos.tokensBaseUnits !== "0",
      )
      .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  }

  async updatePositionAutomation(
    userTelegramId: string,
    positionId: string,
    patch: Partial<{
      takeProfitPct: number | null;
      stopLossPct: number | null;
      trailingPct: number | null;
      peakValueUsd: number | null;
    }>,
  ): Promise<PositionRecord | null> {
    const position = await this.getPositionById(positionId);
    if (
      !position ||
      position.userTelegramId !== userTelegramId ||
      position.status !== "open"
    ) {
      return null;
    }
    Object.assign(position, patch, { updatedAt: new Date() });
    return position;
  }

  async updatePositionPeak(
    positionId: string,
    peakValueUsd: number,
  ): Promise<void> {
    const position = await this.getPositionById(positionId);
    if (
      position &&
      position.status === "open" &&
      (position.peakValueUsd === null || position.peakValueUsd < peakValueUsd)
    ) {
      position.peakValueUsd = peakValueUsd;
      position.updatedAt = new Date();
    }
  }

  async claimPositionAutoSell(positionId: string): Promise<boolean> {
    // No await between check and set: atomic in-process, mirroring
    // the Postgres conditional UPDATE.
    for (const position of this.positions.values()) {
      if (position.id !== positionId) continue;
      if (position.status !== "open" || position.autoSellClaimedAt !== null) {
        return false;
      }
      position.autoSellClaimedAt = new Date();
      position.updatedAt = new Date();
      return true;
    }
    return false;
  }

  async releasePositionAutoSell(positionId: string): Promise<void> {
    const position = await this.getPositionById(positionId);
    if (position) {
      position.autoSellClaimedAt = null;
      position.updatedAt = new Date();
    }
  }

  async clearPositionAutomation(positionId: string): Promise<void> {
    const position = await this.getPositionById(positionId);
    if (position) {
      position.takeProfitPct = null;
      position.stopLossPct = null;
      position.trailingPct = null;
      position.peakValueUsd = null;
      position.autoSellClaimedAt = null;
      position.updatedAt = new Date();
    }
  }

  async getUserSettings(userTelegramId: string): Promise<UserSettings> {
    return parseUserSettings(this.users.get(userTelegramId)?.settings);
  }

  async updateUserSettings(
    userTelegramId: string,
    patch: Partial<UserSettings>,
  ): Promise<UserSettings> {
    const next = parseUserSettings({
      ...(await this.getUserSettings(userTelegramId)),
      ...patch,
    });
    const existing = this.users.get(userTelegramId);
    if (existing) {
      existing.settings = { ...next };
    } else {
      this.users.set(userTelegramId, {
        telegramId: userTelegramId,
        username: null,
        firstName: null,
        settings: { ...next },
        createdAt: new Date(),
      });
    }
    return next;
  }

  async recordEvent(
    userTelegramId: string | null,
    kind: string,
    detail: Record<string, unknown> = {},
  ): Promise<AuditEventRecord> {
    const event: AuditEventRecord = {
      id: String(this.nextEventId++),
      userTelegramId,
      kind,
      detail,
      createdAt: new Date(),
    };
    this.events.push(event);
    return event;
  }

  async listEvents(
    userTelegramId: string,
    limit = 20,
  ): Promise<AuditEventRecord[]> {
    return this.events
      .filter((e) => e.userTelegramId === userTelegramId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, clampLimit(limit, 20));
  }

  async createWithdrawal(input: {
    userTelegramId: string;
    asset: WithdrawAsset;
    amountBaseUnits: string;
    destination: string;
    idempotencyKey: string;
  }): Promise<{ withdrawal: WithdrawalRecord; created: boolean }> {
    const existingId = this.withdrawalsByKey.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.withdrawals.get(existingId)!;
      if (
        existing.status === "failed" &&
        existing.userTelegramId === input.userTelegramId
      ) {
        existing.status = "pending";
        existing.error = null;
        existing.txSignature = null;
        existing.signedTxSignature = null;
        existing.asset = input.asset;
        existing.amountBaseUnits = input.amountBaseUnits;
        existing.destination = input.destination;
        existing.createdAt = new Date();
        existing.updatedAt = new Date();
        return { withdrawal: existing, created: true };
      }
      return { withdrawal: existing, created: false };
    }
    const now = new Date();
    const withdrawal: WithdrawalRecord = {
      id: String(this.nextWithdrawalId++),
      userTelegramId: input.userTelegramId,
      asset: input.asset,
      amountBaseUnits: input.amountBaseUnits,
      destination: input.destination,
      status: "pending",
      idempotencyKey: input.idempotencyKey,
      txSignature: null,
      signedTxSignature: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.withdrawals.set(withdrawal.id, withdrawal);
    this.withdrawalsByKey.set(withdrawal.idempotencyKey, withdrawal.id);
    return { withdrawal, created: true };
  }

  async updateWithdrawal(
    id: string,
    patch: Partial<{
      status: WithdrawStatus;
      txSignature: string | null;
      signedTxSignature?: string | null;
      error: string | null;
    }>,
  ): Promise<WithdrawalRecord | null> {
    const withdrawal = this.withdrawals.get(id);
    if (!withdrawal) return null;
    Object.assign(withdrawal, patch, { updatedAt: new Date() });
    return withdrawal;
  }

  async getWithdrawalByIdempotencyKey(
    key: string,
  ): Promise<WithdrawalRecord | null> {
    const id = this.withdrawalsByKey.get(key);
    return id ? (this.withdrawals.get(id) ?? null) : null;
  }

  async countWithdrawalsSince(
    userTelegramId: string,
    since: Date,
  ): Promise<number> {
    return [...this.withdrawals.values()].filter(
      (w) =>
        w.userTelegramId === userTelegramId &&
        w.createdAt.getTime() >= since.getTime(),
    ).length;
  }

  async listAllOpenPositions(): Promise<PositionRecord[]> {
    return [...this.positions.values()]
      .filter((pos) => pos.status === "open" && pos.tokensBaseUnits !== "0")
      .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  }

  async getOpenPosition(
    userTelegramId: string,
    mint: string,
  ): Promise<PositionRecord | null> {
    const pos = this.positions.get(this.positionKey(userTelegramId, mint));
    return pos && pos.status === "open" && pos.tokensBaseUnits !== "0"
      ? pos
      : null;
  }

  async markThresholdsAlerted(
    positionId: string,
    thresholds: number[],
  ): Promise<number[]> {
    const position = await this.getPositionById(positionId);
    if (!position) return [];
    const fresh = thresholds.filter(
      (t) => !position.alertedThresholds.includes(t),
    );
    position.alertedThresholds = [...position.alertedThresholds, ...fresh];
    position.updatedAt = new Date();
    return fresh;
  }

  async recordCopySellAlert(
    userTelegramId: string,
    leaderTradeId: string,
  ): Promise<boolean> {
    const key = `${userTelegramId}:${leaderTradeId}`;
    if (this.copySellAlerts.has(key)) return false;
    this.copySellAlerts.add(key);
    return true;
  }

  async listAllWallets(): Promise<WalletRecord[]> {
    return [...this.wallets.values()];
  }

  async updateWalletKnownBalances(
    userTelegramId: string,
    sol: number,
    usdc: number,
  ): Promise<void> {
    const wallet = this.wallets.get(userTelegramId);
    if (wallet) {
      wallet.lastKnownSol = sol;
      wallet.lastKnownUsdc = usdc;
    }
  }

  /* Phase 3: limit buys + DCA (in-memory parity with Postgres) */
  async createLimitOrder(input: {
    userTelegramId: string; mint: string; tokenSymbol: string | null;
    targetKind: LimitTargetKind; targetUsd: number; amountUsd: number;
    expiresAt: Date;
  }): Promise<LimitOrderRecord> {
    const now = new Date();
    const order: LimitOrderRecord = {
      id: String(this.nextLimitOrderId++),
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      tokenSymbol: input.tokenSymbol,
      targetKind: input.targetKind,
      targetUsd: input.targetUsd,
      amountUsd: input.amountUsd,
      status: "pending",
      expiresAt: input.expiresAt,
      claimedAt: null,
      tradeId: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.limitOrders.set(order.id, order);
    return { ...order };
  }

  async getLimitOrder(id: string): Promise<LimitOrderRecord | null> {
    const order = this.limitOrders.get(id);
    return order ? { ...order } : null;
  }

  async listLimitOrders(userTelegramId: string, limit = 20): Promise<LimitOrderRecord[]> {
    return [...this.limitOrders.values()]
      .filter((o) => o.userTelegramId === userTelegramId)
      .sort((a, b) =>
        Number(b.status === "pending") - Number(a.status === "pending") ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        Number(b.id) - Number(a.id))
      .slice(0, clampLimit(limit, 20))
      .map((o) => ({ ...o }));
  }

  async listPendingLimitOrders(): Promise<LimitOrderRecord[]> {
    return [...this.limitOrders.values()]
      .filter((o) => o.status === "pending")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, 200)
      .map((o) => ({ ...o }));
  }

  async claimLimitOrder(id: string, now = new Date()): Promise<boolean> {
    const order = this.limitOrders.get(id);
    if (!order || order.status !== "pending" || order.expiresAt <= now) {
      return false;
    }
    order.status = "executing";
    order.claimedAt = now;
    order.updatedAt = new Date();
    return true;
  }

  async releaseLimitOrder(id: string): Promise<void> {
    const order = this.limitOrders.get(id);
    if (order && order.status === "executing") {
      order.status = "pending";
      order.claimedAt = null;
      order.updatedAt = new Date();
    }
  }

  async finishLimitOrder(
    id: string,
    patch: { status: "filled" | "failed"; tradeId?: string | null; error?: string | null },
  ): Promise<LimitOrderRecord | null> {
    const order = this.limitOrders.get(id);
    if (!order || order.status !== "executing") return null;
    order.status = patch.status;
    order.tradeId = patch.tradeId ?? null;
    order.error = patch.error ?? null;
    order.updatedAt = new Date();
    return { ...order };
  }

  async cancelLimitOrder(userTelegramId: string, id: string): Promise<boolean> {
    const order = this.limitOrders.get(id);
    if (!order || order.userTelegramId !== userTelegramId ||
        order.status !== "pending") return false;
    order.status = "cancelled";
    order.updatedAt = new Date();
    return true;
  }

  async expireLimitOrder(id: string, now = new Date()): Promise<boolean> {
    const order = this.limitOrders.get(id);
    if (!order || order.status !== "pending" || order.expiresAt > now) {
      return false;
    }
    order.status = "expired";
    order.updatedAt = new Date();
    return true;
  }

  async createDcaPlan(input: {
    userTelegramId: string; mint: string; tokenSymbol: string | null;
    amountUsd: number; interval: DcaInterval;
    maxTotalUsd: number | null; maxBuys: number | null; nextRunAt: Date;
  }): Promise<DcaPlanRecord> {
    const now = new Date();
    const plan: DcaPlanRecord = {
      id: String(this.nextDcaPlanId++),
      userTelegramId: input.userTelegramId,
      mint: input.mint,
      tokenSymbol: input.tokenSymbol,
      amountUsd: input.amountUsd,
      interval: input.interval,
      maxTotalUsd: input.maxTotalUsd,
      maxBuys: input.maxBuys,
      spentUsd: 0,
      buysDone: 0,
      status: "active",
      nextRunAt: input.nextRunAt,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.dcaPlans.set(plan.id, plan);
    return { ...plan };
  }

  async getDcaPlan(id: string): Promise<DcaPlanRecord | null> {
    const plan = this.dcaPlans.get(id);
    return plan ? { ...plan } : null;
  }

  async listDcaPlans(userTelegramId: string, limit = 20): Promise<DcaPlanRecord[]> {
    const live = (p: DcaPlanRecord) =>
      p.status === "active" || p.status === "paused";
    return [...this.dcaPlans.values()]
      .filter((p) => p.userTelegramId === userTelegramId)
      .sort((a, b) =>
        Number(live(b)) - Number(live(a)) ||
        b.createdAt.getTime() - a.createdAt.getTime() ||
        Number(b.id) - Number(a.id))
      .slice(0, clampLimit(limit, 20))
      .map((p) => ({ ...p }));
  }

  async listActiveDcaPlans(): Promise<DcaPlanRecord[]> {
    return [...this.dcaPlans.values()]
      .filter((p) => p.status === "active")
      .sort((a, b) => a.nextRunAt.getTime() - b.nextRunAt.getTime())
      .slice(0, 200)
      .map((p) => ({ ...p }));
  }

  async claimDcaSlot(
    id: string, expectedNextRunAt: Date, nextRunAt: Date,
  ): Promise<DcaPlanRecord | null> {
    const plan = this.dcaPlans.get(id);
    if (!plan || plan.status !== "active" ||
        plan.nextRunAt.getTime() !== expectedNextRunAt.getTime()) {
      return null;
    }
    plan.lastRunAt = expectedNextRunAt;
    plan.nextRunAt = nextRunAt;
    plan.updatedAt = new Date();
    return { ...plan };
  }

  async recordDcaBuy(
    id: string, input: { spentUsd: number; complete: boolean },
  ): Promise<DcaPlanRecord | null> {
    const plan = this.dcaPlans.get(id);
    if (!plan) return null;
    plan.spentUsd += input.spentUsd;
    plan.buysDone += 1;
    if (input.complete && plan.status === "active") plan.status = "completed";
    plan.updatedAt = new Date();
    return { ...plan };
  }

  async setDcaPlanStatus(
    userTelegramId: string, id: string,
    status: "active" | "paused" | "cancelled", nextRunAt?: Date,
  ): Promise<DcaPlanRecord | null> {
    const plan = this.dcaPlans.get(id);
    if (!plan || plan.userTelegramId !== userTelegramId) return null;
    if (plan.status !== "active" && plan.status !== "paused") return null;
    if (status === "active" && plan.status !== "paused") return null;
    if (status === "paused" && plan.status !== "active") return null;
    plan.status = status;
    if (nextRunAt) plan.nextRunAt = nextRunAt;
    plan.updatedAt = new Date();
    return { ...plan };
  }

  async completeDcaPlan(id: string): Promise<boolean> {
    const plan = this.dcaPlans.get(id);
    if (!plan || (plan.status !== "active" && plan.status !== "paused")) {
      return false;
    }
    plan.status = "completed";
    plan.updatedAt = new Date();
    return true;
  }

  async getAdminStats(now = new Date()): Promise<AdminStats> {
    const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
    const weekAgo = now.getTime() - 7 * 24 * 60 * 60 * 1000;
    const users = [...this.users.values()];
    const trades = [...this.trades.values()];
    const confirmed = trades.filter((t) => t.status === "confirmed");
    const byStatus = (status: TradeStatus) =>
      trades.filter((t) => t.status === status).length;
    return {
      totalUsers: users.length,
      usersJoined24h: users.filter((u) => u.createdAt.getTime() >= dayAgo).length,
      usersJoined7d: users.filter((u) => u.createdAt.getTime() >= weekAgo).length,
      walletsCreated: this.wallets.size,
      follows: this.follows.size,
      tradesByStatus: {
        pending: byStatus("pending"),
        submitted: byStatus("submitted"),
        confirmed: byStatus("confirmed"),
        failed: byStatus("failed"),
      },
      confirmedVolumeUsd: confirmed.reduce((sum, t) => sum + (t.usdIn ?? 0), 0),
      confirmedFeesUsd: confirmed.reduce((sum, t) => sum + (t.feeUsd ?? 0), 0),
      openPositions: [...this.positions.values()].filter(
        (pos) => pos.status === "open",
      ).length,
      withdrawals: this.withdrawals.size,
    };
  }

  async listPacerLeaderboard(
    limit = 10,
  ): Promise<PacerLeaderboardEntry[]> {
    const byUser = new Map<string, { pnl: number; trades: number }>();
    for (const t of this.trades.values()) {
      if (t.status !== "confirmed" || t.realizedPnlUsd === null) continue;
      const agg = byUser.get(t.userTelegramId) ?? { pnl: 0, trades: 0 };
      agg.pnl += t.realizedPnlUsd;
      agg.trades += 1;
      byUser.set(t.userTelegramId, agg);
    }
    return [...byUser.entries()]
      .map(([telegramId, agg]) => {
        const user = this.users.get(telegramId);
        const optedIn =
          parseUserSettings(user?.settings).showNameOnLeaderboard;
        return {
          telegramId,
          walletPubkey: this.wallets.get(telegramId)?.pubkey ?? null,
          displayName: optedIn
            ? (user?.firstName ?? user?.username ?? null)
            : null,
          realizedPnlUsd: agg.pnl,
          realizedTrades: agg.trades,
        };
      })
      .sort(
        (a, b) =>
          b.realizedPnlUsd - a.realizedPnlUsd ||
          b.realizedTrades - a.realizedTrades,
      )
      .slice(0, clampLimit(limit, 10));
  }
}

/* ------------------------------- Factory ------------------------------ */

export function createStore(databaseUrl: string | undefined): Store {
  if (databaseUrl) {
    return new PostgresStore(databaseUrl);
  }
  console.warn(
    "\n⚠️  DATABASE_URL is not set — using IN-MEMORY storage (dev only).\n" +
      "⚠️  Users and wallets will NOT persist across restarts.\n" +
      "⚠️  Do NOT accept real deposits in this mode.\n",
  );
  return new InMemoryStore();
}
