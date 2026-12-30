/**
 * Pacer Telegram bot — chat only, no mini app (PROJECT_PLAN.md §2).
 *
 * v0.1: /start (creates trading wallet), /wallet, /help.
 * v0.2: /leaders, /follow, /following, copy-alert buttons.
 * v0.3: Vibed trade execution — Copy buttons place real trades when
 * VIBED_TERMINAL_KEY is set (honest "not switched on" reply when it
 * isn't), /positions with Sell buttons, /history receipts.
 * v0.4: withdraw (USDC/SOL) + export-key flows, /settings + /pause,
 * PnL/copy-sell/deposit alerts (monitor.ts + watcher.ts).
 * v0.6: paste-CA manual trading — token card with Buy/Sell buttons
 * (tokenCard.ts), proceeds in USDC only.
 * Phase 2: automation UI — per-follow auto-copy/auto copy-sell
 * (Following → 🤖 Automation), per-position TP/SL/trailing
 * (Positions), daily auto-copy cap (Settings). All OFF by default;
 * Pause stops everything. Engine lives in automation.ts.
 */
import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import { Connection, Keypair } from "@solana/web3.js";
import type { Config } from "./config.js";
import type { Store } from "./store.js";
import { balancesBaseUnits, ensureWallet, getBalances } from "./wallet.js";
import { isValidSolanaAddress } from "./leaders.js";
import { buildLeadersPage } from "./leadersDisplay.js";
import {
  leaderDetailKeyboard,
  renderLeaderDetail,
} from "./leaderDetail.js";
import {
  pacerLeaderboardKeyboard,
  renderPacerLeaderboard,
} from "./pacerLeaderboard.js";
import {
  addNavRow,
  closeKeyboard,
  DELETE_EXPORT_CALLBACK,
  exportKeyKeyboard,
  isExportDeleteAllowed,
  type ExportedKeyMessage,
} from "./nav.js";
import {
  clampLabel,
  clampMessage,
  escapeHtml,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  HTML_NO_PREVIEW,
  pnlEmoji,
  shortenAddress,
  tokenLabel,
} from "./format.js";
import { createVibedClient } from "./vibed.js";
import { configureIcons, icon, iconTransformer } from "./icons.js";
import { solscanTxUrl, TradeExecutor } from "./execute.js";
import { describePositionAutomation } from "./automation.js";
import {
  describeDcaCap,
  describeLimitTarget,
  formatWhenUtc,
  parseTargetUsd,
} from "./scheduled.js";
import { createDexScreenerEnricher } from "./dexscreener.js";
import { syncHeliusWebhookAddresses } from "./helius.js";
import {
  formatAdminStats,
  isAdmin,
  STATS_NOT_AVAILABLE_TEXT,
} from "./adminStats.js";
import {
  detectContractAddress,
  detectEvmAddress,
  formatPriceUsd,
  NON_SOLANA_ADDRESS_TEXT,
  parseCustomAmount,
  renderTokenCard,
  tokenCardKeyboard,
  unknownTokenText,
  type TokenCardData,
} from "./tokenCard.js";
import type { PositionRecord, UserSettings, WithdrawAsset } from "./store.js";
import { decryptSecret } from "./crypto.js";
import {
  buyCardSvg,
  isShareOwner,
  nextShareOptions,
  pnlCardSvg,
  renderCardPng,
  type ShareCardOptions,
  type ShareToggle,
} from "./shareCard.js";
import {
  chartCardSvg,
  chartControlsKeyboard,
  fetchFallbackCandles,
  fetchJupiterCandles,
  parseCandles,
  type Candle,
  type ChartPhotoMeta,
  type ChartTimeframe,
} from "./chartCard.js";
import { sendWelcomeAnimation } from "./welcomeAnimation.js";
import {
  assetDecimals,
  base58Encode,
  formatBaseUnits,
  parseAmountToBaseUnits,
  SOL_ALL_BUFFER_LAMPORTS,
  WithdrawExecutor,
} from "./withdraw.js";

const HOT_WALLET_WARNING =
  "⚠️ <b>This is a trading wallet, not a savings wallet.</b> " +
  "Only deposit what you plan to trade with. Never deposit your life savings.";

/**
 * The one main menu: every command is reachable from these buttons
 * (and from Telegram's ☰ command list — see BOT_COMMANDS). The
 * pause button reflects the user's current state, so pass settings
 * whenever they are known.
 */
export function mainMenu(
  settings?: Pick<UserSettings, "paused">,
): InlineKeyboard {
  return new InlineKeyboard()
    .text("👛 Wallet", "menu:wallet")
    .text("🏃 Leaders", "menu:leaders")
    .row()
    .text("🪙 Trade a token", "menu:trade")
    .text("👀 Follow a wallet", "menu:follow")
    .row()
    .text("📊 Positions", "menu:positions")
    .text("👥 Following", "menu:following")
    .row()
    .text("🎯 Limit orders", "menu:limits")
    .text("🔁 DCA", "menu:dca")
    .row()
    .text("🧾 History", "menu:history")
    .text("⚙️ Settings", "menu:settings")
    .row()
    .text("🏆 Top Pacers", "menu:top-pacers")
    .text("❓ Help", "menu:help")
    .row()
    .text(
      settings?.paused ? "▶️ Resume all" : "⏸ Pause all",
      // Target state encoded: a stale tap can never flip it back.
      settings?.paused ? "menu:pause:off" : "menu:pause:on",
    );
}

function walletKeyboard(): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("💸 Withdraw", "wallet:withdraw")
    .text("🔑 Export key", "wallet:export")
    .row()
    .text("🔄 Refresh balance", "wallet:refresh");
  return addNavRow(keyboard);
}

function formatUsdc(n: number): string {
  return n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatSol(n: number): string {
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

/**
 * Short, classic /start welcome (Emmanuel feedback 2026-12-27:
 * the old one was too long). Full explanation lives in /help.
 */
export function welcomeText(
  name: string,
  address: string,
  created: boolean,
): string {
  return (
    `🏃 <b>Welcome to Pacer${name}</b>\n` +
    "<i>Follow the pace-setters.</i>\n\n" +
    "Copy trades from proven Solana traders, in dollars, right in Telegram — " +
    "or paste any contract address to trade it yourself. " +
    "Automation (auto-copy, TP/SL, limit buys, DCA) is off until you switch it on.\n\n" +
    (created
      ? "👛 Your new Pacer wallet (tap to copy):\n"
      : "👛 Your Pacer wallet (tap to copy):\n") +
    `<code>${address}</code>\n\n` +
    "Deposit <b>USDC</b> to trade + a little <b>SOL</b> (0.02+) for fees.\n" +
    "<i>⚠️ Hot wallet: keep only trading money here.</i>\n\n" +
    "Tap 🏃 Leaders to start."
  );
}

/**
 * Feedback for tapping a default copy amount in Settings
 * (Emmanuel feedback 2026-12-27: the change was silent). A real
 * change gets a toast plus a fresh confirmation message; re-tapping
 * the amount already selected only toasts, so no spam piles up.
 */
export interface ChangeFeedback {
  changed: boolean;
  toast: string;
  /** Fresh confirmation message, or null when nothing changed. */
  confirmation: string | null;
}

/**
 * Emmanuel's settings rule (2026-12-27): EVERY settings/automation
 * change gets a toast + the screen edited in place + a fresh short
 * confirmation message (🏠 Main menu + ✖️ Close). Re-tapping the
 * value already set is toast-only ("Already …") — no new message,
 * no spam. Pure; callers send `confirmation` when non-null.
 */
export function changeFeedback(input: {
  changed: boolean;
  toast: string;
  confirmation: string;
  alreadyToast: string;
}): ChangeFeedback {
  return input.changed
    ? { changed: true, toast: input.toast, confirmation: input.confirmation }
    : { changed: false, toast: input.alreadyToast, confirmation: null };
}


/** Parse a custom auto copy-sell percent: whole 1-100, "%" optional. */
export function parseSellPct(text: string): number | null {
  const cleaned = text.trim().replace(/%$/, "").trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const pct = Math.round(Number(cleaned));
  return pct >= 1 && pct <= 100 ? pct : null;
}

/** Settings-rule feedback for auto copy-sell % (null = Match leader). */
export function autoCopySellPctFeedback(
  currentPct: number | null,
  tappedPct: number | null,
  leaderWallet: string,
  autoCopySellOn: boolean,
): ChangeFeedback {
  const label = tappedPct === null ? "Match leader" : `${tappedPct}%`;
  return changeFeedback({
    changed: currentPct !== tappedPct,
    toast: `Auto copy-sell amount: ${label}`,
    confirmation:
      `🔴 <b>Auto copy-sell amount set to ${label}</b> for ` +
      `<code>${shortenAddress(leaderWallet)}</code>` +
      (tappedPct === null
        ? " — Pacer sells a similar share to them (estimated; half if it can't estimate)."
        : ` — when they sell, Pacer sells <b>${tappedPct}%</b> of your position.`) +
      (autoCopySellOn
        ? ""
        : " Auto copy-sell is still OFF — turn it on when ready."),
    alreadyToast: `Already ${label}`,
  });
}

export function defaultCopyAmountFeedback(
  currentUsd: number,
  tappedUsd: number,
): ChangeFeedback {
  return changeFeedback({
    changed: currentUsd !== tappedUsd,
    toast: `Default copy amount: ${formatUsd(tappedUsd)} ⭐`,
    confirmation:
      `⭐ <b>Default copy amount set to ${formatUsd(tappedUsd)}</b> — ` +
      "copy alerts will lead with this size.",
    alreadyToast: `Already ${formatUsd(tappedUsd)}`,
  });
}

const HELP_TEXT =
  "❓ <b>How Pacer works</b>\n\n" +
  "1. Deposit <b>USDC</b> to trade + a little <b>SOL</b> (0.02+) for fees (👛 Wallet).\n" +
  "2. Follow a proven wallet in 🏃 Leaders, or any wallet with /follow.\n" +
  "3. When they buy, tap <b>Copy $10 / $25 / $50</b> — done in dollars, in chat. When they sell a token you hold, you get a copy-sell alert.\n" +
  "4. Pacer alerts you at +50% / +100% / −30% with Sell buttons.\n\n" +
  "<b>Trade yourself:</b> paste any token's contract address (CA) — chart card, 🛡 safety check (flags risk, never guarantees safety), Buy/Sell in USDC.\n\n" +
  "<b>Proof, not hype:</b> 🧾 leader receipts show verified records; 🏆 Top Pacers ranks realized profit (name only if you opt in). 📸 Share cards for trades/PnL.\n\n" +
  "<b>🤖 Automation — OFF by default, you opt in:</b>\n" +
  "• <b>Auto-copy / auto copy-sell %</b> (👥 Following → 🤖 Automation), under a daily cap.\n" +
  "• <b>TP / SL / trailing</b> (📊 Positions): auto-sell all at your % or drop from peak.\n" +
  "• <b>🎯 Limit buy</b>: buys if price/mcap dips to your target. <b>🔁 DCA</b>: daily/weekly buys up to your cap.\n" +
  "⚠️ Auto trades spend <b>real money</b> without asking. Receipt every time. <b>⏸ Pause stops ALL automation + alerts</b>; Sell/Withdraw still work.\n\n" +
  "<b>Your money:</b> withdraw USDC/SOL or export your key anytime (👛 Wallet). ⚙️ Settings: alerts, default size, daily cap, share-card options.\n\n" +
  "<b>Fees:</b> 0.7% per trade (0.5% Pacer + 0.2% Vibed), shown on each confirmation.\n\n" +
  "<b>Risks:</b> copying can lose money, coins can go to zero, past results guarantee nothing. Only trade what you can afford to lose.\n\n" +
  HOT_WALLET_WARNING +
  "\n\nPacer will <b>never</b> ask for your seed phrase or main wallet key. Anyone who does is scamming you.";

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit = 30,
    private readonly windowMs = 60_000,
  ) {}
  allow(userId: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const list = (this.hits.get(userId) ?? []).filter((t) => t > cutoff);
    if (list.length >= this.limit) {
      this.hits.set(userId, list);
      return false;
    }
    list.push(nowMs);
    this.hits.set(userId, list);
    if (this.hits.size > 5000) {
      for (const [id, times] of this.hits) {
        if (times.every((t) => t <= cutoff)) this.hits.delete(id);
      }
    }
    return true;
  }
}

/** Latest-request gate: each claim supersedes the user's previous
 * one. Webhook updates run concurrently, so a slow token-card/chart
 * fetch for an earlier paste must never deliver after a newer paste
 * — the user would see the previous token's chart under the new
 * token. Handlers claim on entry and check isLatest before sending. */
export class LatestGate {
  private readonly seq = new Map<string, number>();
  claim(userId: string): number {
    const next = (this.seq.get(userId) ?? 0) + 1;
    this.seq.set(userId, next);
    if (this.seq.size > 5000) {
      for (const id of this.seq.keys()) {
        if (id !== userId) this.seq.delete(id);
        if (this.seq.size <= 2500) break;
      }
    }
    return next;
  }
  isLatest(userId: string, token: number): boolean {
    return this.seq.get(userId) === token;
  }
}

export function createBot(
  config: Config,
  store: Store,
  sharedExecutor?: TradeExecutor,
): Bot {
  configureIcons(config.customEmoji ?? false);
  const bot = new Bot(config.botToken);
  // Premium icon upgrade for every outgoing keyboard (icons.ts):
  // green/red button styles always, custom-emoji icons when enabled.
  bot.api.config.use(iconTransformer as never);
  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  const vibed = config.vibedTerminalKey
    ? createVibedClient({
        key: config.vibedTerminalKey,
        baseUrl: config.vibedTerminalBaseUrl,
      })
    : null;
  // index.ts passes one shared executor so bot taps and Phase 2
  // automation share the same in-flight idempotency map + money lock.
  const executor =
    sharedExecutor ??
    new TradeExecutor({
      store,
      vibed,
      masterKey: config.walletMasterKey,
      maxCopyUsd: config.maxCopyUsd,
      manualMaxBuyUsd: config.manualMaxBuyUsd,
      connection,
    });
  const withdrawer = new WithdrawExecutor({
    store,
    masterKey: config.walletMasterKey,
    maxPerHour: config.withdrawMaxPerHour,
    connection,
  });
  const enrichToken = createDexScreenerEnricher();

  /* ---- v0.4 chat-flow state (withdraw) ---- */
  interface WithdrawFlow {
    id: string;
    step: "address" | "amount";
    asset: WithdrawAsset;
    destination?: string;
    expiresAt: number;
  }
  const withdrawFlows = new Map<string, WithdrawFlow>();
  interface PendingWithdrawal {
    userTelegramId: string;
    asset: WithdrawAsset;
    amountBaseUnits: bigint;
    destination: string;
    expiresAt: number;
  }
  const pendingWithdrawals = new Map<string, PendingWithdrawal>();
  const FLOW_TTL_MS = 10 * 60 * 1000;
  /* ---- v0.6 paste-CA manual trading state ---- */
  interface CardIntent {
    userTelegramId: string;
    mint: string;
    expiresAt: number;
  }
  /** Buy buttons are bound to a server-side intent: ownership is
   * checked on every tap and the intent id is the idempotency key,
   * so another user's button (or a double-tap) can never trade. */
  const cardIntents = new Map<string, CardIntent>();
  interface ManualBuyFlow {
    id: string;
    mint: string;
    expiresAt: number;
  }
  const manualFlows = new Map<string, ManualBuyFlow>();
  const CARD_TTL_MS = 30 * 60 * 1000;
  /** Export confirmations: one-time nonce + expiry per user. */
  const exportNonces = new Map<string, { nonce: string; expiresAt: number }>();
  const lastExportAt = new Map<string, number>();
  /** Exported-key messages, so 🗑 Delete now only deletes the exact
   * message the key was sent in, for its owner. */
  const exportedKeyMessages = new Map<string, ExportedKeyMessage>();
  /** Simple per-user cooldown for expensive taps (refresh, positions…). */
  const cooldowns = new Map<string, number>();
  /** Supersede stale chart-tap deliveries per user. Token-card
   * pastes are NOT dropped: they queue per user (below), so every
   * sequential CA gets its own chart+card, paired and in order. */
  const cardGate = new LatestGate();
  const cardQueues = new Map<string, Promise<void>>();
  function enqueueCard(userId: string, task: () => Promise<void>): Promise<void> {
    const prev = cardQueues.get(userId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(task);
    cardQueues.set(userId, run);
    void run.finally(() => {
      if (cardQueues.get(userId) === run) cardQueues.delete(userId);
    });
    return run;
  }
  /** Candle cache: sequential pastes / timeframe taps reuse 60s. */
  const candleCache = new Map<string, { at: number; candles: Candle[] }>();
  /** Fire-and-forget Telegram chat action (typing / upload_photo).
   * Actions expire after ~5s, so long fetches re-pulse every 4s.
   * Never blocks or fails the main flow. Returns a stop function. */
  function pulseChatAction(
    ctx: Context,
    action: "typing" | "upload_photo",
  ): () => void {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    if (chatId === undefined) return () => {};
    const send = () => {
      void ctx.api.sendChatAction(chatId, action).catch(() => {});
    };
    send();
    const timer = setInterval(send, 4_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }
  /** Last-known paused state per user, refreshed by middleware on
   * every update and by applySettings, so every menu render shows
   * the right ⏸ Pause / ▶️ Resume label without each call site
   * fetching settings itself. */
  const pausedByUser = new Map<string, boolean>();
  function menu(ctx: Context): InlineKeyboard {
    const id = ctx.from ? String(ctx.from.id) : null;
    return mainMenu({ paused: id !== null && pausedByUser.get(id) === true });
  }
  /* ---- Follow-a-wallet chat flow (menu button) ---- */
  interface FollowFlow {
    expiresAt: number;
  }
  const followFlows = new Map<string, FollowFlow>();
  /* ---- Phase 2 automation custom-input flows ---- */
  interface AutoAmountFlow {
    leaderWallet: string;
    expiresAt: number;
  }
  const autoAmountFlows = new Map<string, AutoAmountFlow>();
  const autoSellPctFlows = new Map<string, AutoAmountFlow>();
  interface PositionRuleFlow {
    positionId: string;
    kind: "tp" | "sl";
    expiresAt: number;
  }
  const positionRuleFlows = new Map<string, PositionRuleFlow>();
  interface DefaultSizeFlow {
    expiresAt: number;
  }
  const defaultSizeFlows = new Map<string, DefaultSizeFlow>();

  function sweepExpiredFlows(): void {
    const now = Date.now();
    for (const [id, flow] of withdrawFlows) {
      if (flow.expiresAt < now) withdrawFlows.delete(id);
    }
    for (const [id, pending] of pendingWithdrawals) {
      if (pending.expiresAt < now) pendingWithdrawals.delete(id);
    }
    for (const [id, entry] of exportNonces) {
      if (entry.expiresAt < now) exportNonces.delete(id);
    }
    for (const [id, intent] of cardIntents) {
      if (intent.expiresAt < now) cardIntents.delete(id);
    }
    for (const [id, flow] of manualFlows) {
      if (flow.expiresAt < now) manualFlows.delete(id);
    }
    for (const [id, flow] of followFlows) {
      if (flow.expiresAt < now) followFlows.delete(id);
    }
    for (const [id, flow] of autoAmountFlows) {
      if (flow.expiresAt < now) autoAmountFlows.delete(id);
    }
    for (const [id, flow] of autoSellPctFlows) {
      if (flow.expiresAt < now) autoSellPctFlows.delete(id);
    }
    for (const [id, flow] of positionRuleFlows) {
      if (flow.expiresAt < now) positionRuleFlows.delete(id);
    }
    for (const [id, flow] of defaultSizeFlows) {
      if (flow.expiresAt < now) defaultSizeFlows.delete(id);
    }
    for (const [id, flow] of limitFlows) {
      if (flow.expiresAt < now) limitFlows.delete(id);
    }
    for (const [id, flow] of dcaFlows) {
      if (flow.expiresAt < now) dcaFlows.delete(id);
    }
  }

  /**
   * One armed text flow per user: starting any flow clears every
   * other (incl. withdraw/limit/DCA), so a pasted address can never
   * be hijacked by a stale flow armed earlier.
   */
  function clearAllTextFlows(telegramId: string): void {
    withdrawFlows.delete(telegramId);
    manualFlows.delete(telegramId);
    followFlows.delete(telegramId);
    autoAmountFlows.delete(telegramId);
    autoSellPctFlows.delete(telegramId);
    positionRuleFlows.delete(telegramId);
    defaultSizeFlows.delete(telegramId);
    limitFlows.delete(telegramId);
    dcaFlows.delete(telegramId);
  }

  const rateLimiter = new RateLimiter(30, 60_000);

  function scheduleHeliusSync(): void {
    if (!config.heliusApiKey || !config.webhookUrl || !config.heliusWebhookSecret) {
      return;
    }
    void (async () => {
      const addresses = await store.listAllLeaderWallets();
      if (addresses.length === 0) return;
      const result = await syncHeliusWebhookAddresses({
        apiKey: config.heliusApiKey!,
        webhookUrl: config.webhookUrl!,
        authHeader: config.heliusWebhookSecret!,
        addresses,
      });
      console.log(
        result.ok
          ? `Helius webhook synced: watching ${result.addressCount} wallets.`
          : `Helius webhook sync skipped: ${result.reason}`,
      );
    })().catch(() => {});
  }

  function onCooldown(userId: string, action: string, ms: number): boolean {
    const key = `${userId}:${action}`;
    const last = cooldowns.get(key) ?? 0;
    if (Date.now() - last < ms) return true;
    cooldowns.set(key, Date.now());
    if (cooldowns.size > 5000) {
      const cutoff = Date.now() - 60_000;
      for (const [k, at] of cooldowns) {
        if (at < cutoff) cooldowns.delete(k);
      }
    }
    return false;
  }

  /** Answer a button tap; never throw if the query already expired. */
  async function safeAnswer(ctx: Context, text?: string): Promise<void> {
    await ctx
      .answerCallbackQuery(text ? { text } : undefined)
      .catch(() => {});
  }

  /** Send the fresh confirmation message for a settings change. */
  async function confirmChange(
    ctx: Context,
    feedback: ChangeFeedback,
  ): Promise<void> {
    if (!feedback.confirmation) return;
    await ctx.reply(feedback.confirmation, {
      ...HTML_NO_PREVIEW,
      reply_markup: addNavRow(new InlineKeyboard()),
    });
  }

  function isNotModified(err: unknown): boolean {
    return (
      err instanceof Error &&
      /message is not modified/i.test(err.message)
    );
  }

  /** Edit the tapped message in place; fall back to a fresh reply.
   * "Not modified" (double-tap on same screen) is silently fine. */
  async function editOrReply(
    ctx: Context,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    const options = {
      ...HTML_NO_PREVIEW,
      ...(keyboard ? { reply_markup: keyboard } : {}),
    };
    try {
      await ctx.editMessageText(clampMessage(text), options);
    } catch (err) {
      if (isNotModified(err)) return;
      await ctx.reply(clampMessage(text), options);
    }
  }

  /** Replace a progress message with the outcome; if the edit fails
   * (deleted message etc.) send the outcome as a fresh message —
   * a money outcome must never be silently swallowed. */
  async function finishProgress(
    ctx: Context,
    progress: { chat: { id: number }; message_id: number },
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<void> {
    const options = {
      ...HTML_NO_PREVIEW,
      ...(keyboard ? { reply_markup: keyboard } : {}),
    };
    try {
      await ctx.api.editMessageText(
        progress.chat.id,
        progress.message_id,
        clampMessage(text),
        options,
      );
    } catch (err) {
      if (isNotModified(err)) return;
      await ctx.reply(clampMessage(text), options).catch(() => {});
    }
  }

  /* Private chats only: balances, withdraw destinations and above all
   * the exported private key must never land in a group chat. Any
   * command also disarms a half-finished withdraw flow. */
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== "private") {
      if (ctx.callbackQuery) {
        await safeAnswer(ctx, "Pacer works in private chat only — DM me.");
      } else if (ctx.message?.text?.startsWith("/")) {
        await ctx
          .reply(
            "🏃 Pacer works in private chat only, so your wallet stays " +
              "private. Message me directly to trade.",
          )
          .catch(() => {});
      }
      return;
    }
    if (ctx.from && !rateLimiter.allow(String(ctx.from.id))) {
      if (ctx.callbackQuery) {
        await safeAnswer(ctx, "Slow down a moment…");
      }
      return;
    }
    const text = ctx.message?.text;
    if (text?.startsWith("/") && ctx.from) {
      clearAllTextFlows(String(ctx.from.id));
    }
    if (ctx.from) {
      const id = String(ctx.from.id);
      const settings = await store.getUserSettings(id).catch(() => null);
      if (settings) pausedByUser.set(id, settings.paused);
    }
    await next();
  });

  async function ensureUserWallet(ctx: Context) {
    const from = ctx.from;
    if (!from) throw new Error("No Telegram user on update.");
    const telegramId = String(from.id);
    await store.upsertUser(
      telegramId,
      from.username ?? null,
      from.first_name ?? null,
    );
    return ensureWallet(store, config.walletMasterKey, telegramId);
  }

  async function ensureUser(ctx: Context): Promise<string> {
    const from = ctx.from;
    if (!from) throw new Error("No Telegram user on update.");
    const telegramId = String(from.id);
    await store.upsertUser(
      telegramId,
      from.username ?? null,
      from.first_name ?? null,
    );
    return telegramId;
  }

  async function sendLeaders(
    ctx: Context,
    page = 0,
    edit = false,
  ): Promise<void> {
    const stopTyping = pulseChatAction(ctx, "typing");
    const telegramId = await ensureUser(ctx);
    const entries = await store.listLeaders(50);
    const following = new Set(
      (await store.listFollows(telegramId)).map((f) => f.leaderWallet),
    );
    stopTyping();
    const built = buildLeadersPage(entries, following, page);
    if (!built) {
      const text =
        "🏃 <b>Leaders</b>\n\n" +
        "No pace-setters ranked yet — Pacer only ranks verified wallets, no fakes.\n\n" +
        "Follow any wallet you trust: <code>/follow &lt;wallet address&gt;</code>";
      const kb = addNavRow(new InlineKeyboard());
      if (edit) await editOrReply(ctx, text, kb);
      else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
      return;
    }
    if (edit) {
      await editOrReply(ctx, built.text, built.keyboard);
    } else {
      await ctx.reply(built.text, {
        ...HTML_NO_PREVIEW,
        reply_markup: built.keyboard,
      });
    }
  }

  async function sendLeaderDetail(
    ctx: Context,
    wallet: string,
    page: number,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const leader = await store.getLeader(wallet);
    if (!leader) {
      await editOrReply(
        ctx,
        "🧾 <b>Leader receipts</b>\n\nThat wallet isn't on Pacer " +
          "anymore. Tap 🏃 Leaders for the current pace-setters.",
        addNavRow(new InlineKeyboard(), { back: "menu:leaders" }),
      );
      return;
    }
    const [followers, following, trades] = await Promise.all([
      store.listFollowers(wallet),
      store.isFollowing(telegramId, wallet),
      store.listLeaderTrades(wallet, 200),
    ]);
    const data = {
      leader,
      followerCount: followers.length,
      following,
      trades,
      page,
    };
    await editOrReply(ctx, renderLeaderDetail(data), leaderDetailKeyboard(data));
  }

  async function sendTopPacers(ctx: Context, edit = false): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const entries = await store.listPacerLeaderboard(10);
    const text = renderPacerLeaderboard(entries, telegramId);
    const kb = pacerLeaderboardKeyboard();
    if (edit) await editOrReply(ctx, text, kb);
    else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
  }

  async function sendFollowing(ctx: Context, edit = false): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const follows = await store.listFollows(telegramId);
    if (follows.length === 0) {
      const text =
        "👀 <b>Following</b>\n\n" +
        "You're not following anyone yet. Tap 🏃 Leaders to pick a " +
        "pace-setter, or send <code>/follow &lt;wallet address&gt;</code>.";
      const kb = addNavRow(new InlineKeyboard());
      if (edit) await editOrReply(ctx, text, kb);
      else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
      return;
    }
    const shown = follows.slice(0, 20);
    const keyboard = new InlineKeyboard();
    const lines = shown.map((f) => {
      const label = f.leader?.label
        ? `<b>${escapeHtml(clampLabel(f.leader.label))}</b> `
        : "";
      const stats = f.leader?.stats
        ? ` · 30d ${formatSignedUsd(f.leader.stats.realizedPnlUsd30d)}`
        : " · unranked";
      const autoBits: string[] = [];
      if (f.autoCopy) {
        autoBits.push(
          f.copySizeUsd !== null
            ? `🤖 auto-copy ${formatUsd(f.copySizeUsd)}`
            : "🤖 auto-copy (default amount)",
        );
      }
      if (f.autoCopySell)
        autoBits.push(
          f.autoCopySellPct !== null
            ? `🤖 auto copy-sell ${f.autoCopySellPct}%`
            : "🤖 auto copy-sell (match leader)",
        );
      keyboard
        .text(
          `🤖 Automation ${shortenAddress(f.leaderWallet)}`,
          `auto:${f.leaderWallet}`,
        )
        .text(
          `➖ Unfollow ${shortenAddress(f.leaderWallet)}`,
          `unfollow:${f.leaderWallet}`,
        )
        .row();
      return (
        `• ${label}<code>${shortenAddress(f.leaderWallet)}</code>${stats}` +
        (autoBits.length > 0 ? `\n   ${autoBits.join(" · ")}` : "")
      );
    });
    keyboard.text("🏃 Leaders", "menu:leaders");
    addNavRow(keyboard);
    const followingText =
      clampMessage(
        "👀 <b>Wallets you follow</b>\n\n" +
          lines.join("\n") +
          (follows.length > shown.length
            ? `\n\n<i>Showing ${shown.length} of ${follows.length} followed wallets.</i>`
            : "") +
          "\n\n<i>🤖 Automation = optional auto-copy (off by default).</i>",
      );
    if (edit) await editOrReply(ctx, followingText, keyboard);
    else
      await ctx.reply(followingText, {
        ...HTML_NO_PREVIEW,
        reply_markup: keyboard,
      });
  }

  /* ----------------- Phase 2: per-follow automation ---------------- */

  async function sendAutomation(
    ctx: Context,
    leaderWallet: string,
    edit = true,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const [follow, settings] = await Promise.all([
      store.getFollow(telegramId, leaderWallet),
      store.getUserSettings(telegramId),
    ]);
    if (!follow) {
      const text =
        "🤖 <b>Automation</b>\n\nYou're not following " +
        `<code>${shortenAddress(leaderWallet)}</code> anymore, so there's ` +
        "nothing to automate. Follow them first in 🏃 Leaders.";
      const kb = addNavRow(new InlineKeyboard(), { back: "menu:following" });
      if (edit) await editOrReply(ctx, text, kb);
      else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
      return;
    }
    const label = follow.leader?.label
      ? `<b>${escapeHtml(clampLabel(follow.leader.label))}</b> `
      : "";
    const amount = follow.copySizeUsd ?? settings.defaultCopyUsd;
    const text =
      `🤖 <b>Automation — ${label}<code>${shortenAddress(leaderWallet)}</code></b>\n\n` +
      `Auto-copy: <b>${follow.autoCopy ? `ON · ${formatUsd(amount)} per buy${follow.copySizeUsd === null ? " (your default)" : ""}` : "OFF"}</b>\n` +
      (follow.autoCopy
        ? "When they buy, Pacer copies automatically — no tap needed. " +
          `Daily cap across all leaders: <b>$${settings.autoDailyCapUsd}/day</b> ` +
          "(change in ⚙️ Settings).\n"
        : "When they buy, you just get a Copy alert (manual).\n") +
      `Auto copy-sell: <b>${follow.autoCopySell ? "ON" : "OFF"} · sell ` +
      `${follow.autoCopySellPct !== null ? `${follow.autoCopySellPct}%` : "Match leader"}</b>\n` +
      (follow.autoCopySellPct !== null
        ? `When they sell a token you hold, Pacer sells <b>${follow.autoCopySellPct}%</b> ` +
          "of your position — your chosen amount below.\n"
        : "When they sell, Pacer matches their share (estimated; half if unsure). Or pick a fixed % below.\n") +
      (follow.autoCopySell
        ? ""
        : "It's OFF right now, so you just get a Sell alert (manual).\n") +
      (settings.paused
        ? "\n⏸ <b>Paused right now</b> — automation won't trade until you resume.\n"
        : "") +
      "\n⚠️ <i>Auto trades spend real money without asking. Receipt every time; ⏸ Pause stops all.</i>";
    const amountBtn = (n: number) =>
      amount === n && follow.copySizeUsd !== null
        ? `🟢 ${formatUsd(n)} ⭐`
        : `🟢 ${formatUsd(n)}`;
    const keyboard = new InlineKeyboard()
      .text(
        follow.autoCopy ? "🤖 Auto-copy: ON — tap to turn off" : "🤖 Auto-copy: OFF — tap to turn on",
        `autocopy:${leaderWallet}:${follow.autoCopy ? "off" : "on"}`,
      )
      .row()
      .text(amountBtn(10), `autoamt:${leaderWallet}:10`)
      .text(amountBtn(25), `autoamt:${leaderWallet}:25`)
      .text(amountBtn(50), `autoamt:${leaderWallet}:50`)
      .text("✏️ Custom $", `autocustom:${leaderWallet}`)
      .row()
      .text(
        follow.copySizeUsd === null
          ? `⭐ Using your default ${formatUsd(settings.defaultCopyUsd)}`
          : `⭐ Use my default ${formatUsd(settings.defaultCopyUsd)}`,
        `autodefault:${leaderWallet}`,
      )
      .row()
      .text(
        follow.autoCopySell
          ? "🔴 Auto copy-sell: ON — tap to turn off"
          : "🔴 Auto copy-sell: OFF — tap to turn on",
        `autosell:${leaderWallet}:${follow.autoCopySell ? "off" : "on"}`,
      )
      .row()
      .text(
        follow.autoCopySellPct === null
          ? "🔴 Match leader ⭐"
          : "🔴 Match leader",
        `autosellpct:${leaderWallet}:match`,
      )
      .text(
        follow.autoCopySellPct === 25 ? "🔴 Sell 25% ⭐" : "🔴 Sell 25%",
        `autosellpct:${leaderWallet}:25`,
      )
      .text(
        follow.autoCopySellPct === 50 ? "🔴 Sell 50% ⭐" : "🔴 Sell 50%",
        `autosellpct:${leaderWallet}:50`,
      )
      .row()
      .text(
        follow.autoCopySellPct === 75 ? "🔴 Sell 75% ⭐" : "🔴 Sell 75%",
        `autosellpct:${leaderWallet}:75`,
      )
      .text(
        follow.autoCopySellPct === 100 ? "🔴 Sell 100% ⭐" : "🔴 Sell 100%",
        `autosellpct:${leaderWallet}:100`,
      )
      .text("✏️ Custom %", `autosellcustom:${leaderWallet}`)
      .row()
      .text("👥 Following", "menu:following")
      .text("⚙️ Settings (daily cap)", "menu:settings");
    addNavRow(keyboard);
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: keyboard,
      });
  }

  /** Custom auto-copy amount text flow. True when consumed. */
  async function handleAutoAmountText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = autoAmountFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      autoAmountFlows.delete(telegramId);
      await ctx.reply(
        "That timed out. Open 👥 Following → 🤖 Automation to set the amount again.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      autoAmountFlows.delete(telegramId);
      await ctx.reply("Cancelled — auto-copy amount unchanged.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const parsed = parseCustomAmount(text, config.maxCopyUsd);
    if (!parsed.ok) {
      await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
      return true;
    }
    autoAmountFlows.delete(telegramId);
    const follow = await store.getFollow(telegramId, flow.leaderWallet);
    if (!follow) {
      await ctx.reply("You're not following that wallet anymore.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const settings = await store.getUserSettings(telegramId);
    const currentAmount = follow.copySizeUsd ?? settings.defaultCopyUsd;
    if (currentAmount === parsed.usd) {
      await ctx.reply(
        `🤖 Already ${formatUsd(parsed.usd)} — that's the auto-copy amount for <code>${shortenAddress(flow.leaderWallet)}</code>.`,
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return true;
    }
    const updated = await store.updateFollowAutomation(
      telegramId,
      flow.leaderWallet,
      { copySizeUsd: parsed.usd },
    );
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: flow.leaderWallet,
        copySizeUsd: parsed.usd,
      })
      .catch(() => {});
    await confirmChange(
      ctx,
      changeFeedback({
        changed: true,
        toast: `Auto-copy amount: ${formatUsd(parsed.usd)}`,
        confirmation:
          `🤖 <b>Auto-copy amount set to ${formatUsd(parsed.usd)}</b> for ` +
          `<code>${shortenAddress(flow.leaderWallet)}</code>` +
          (updated?.autoCopy
            ? " — it's ON, so their next buy copies automatically."
            : ". Auto-copy is still OFF — turn it on below when ready."),
        alreadyToast: `Already ${formatUsd(parsed.usd)}`,
      }),
    );
    await sendAutomation(ctx, flow.leaderWallet, false);
    return true;
  }


  /** Custom auto copy-sell % text flow. True when consumed. */
  async function handleAutoSellPctText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = autoSellPctFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      autoSellPctFlows.delete(telegramId);
      await ctx.reply(
        "That timed out. Open 👥 Following → 🤖 Automation to set the sell % again.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      autoSellPctFlows.delete(telegramId);
      await ctx.reply("Cancelled — auto copy-sell amount unchanged.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const pct = parseSellPct(text);
    if (pct === null) {
      await ctx.reply(
        "Type a percent between 1 and 100, like <code>40</code> or <code>40%</code>, or <code>cancel</code>.",
        HTML_NO_PREVIEW,
      );
      return true;
    }
    autoSellPctFlows.delete(telegramId);
    const follow = await store.getFollow(telegramId, flow.leaderWallet);
    if (!follow) {
      await ctx.reply("You're not following that wallet anymore.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const feedback = autoCopySellPctFeedback(
      follow.autoCopySellPct,
      pct,
      flow.leaderWallet,
      follow.autoCopySell,
    );
    if (!feedback.changed) {
      await ctx.reply(
        `🔴 Already ${pct}% — that's your auto copy-sell amount for <code>${shortenAddress(flow.leaderWallet)}</code>.`,
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return true;
    }
    await store.updateFollowAutomation(telegramId, flow.leaderWallet, {
      autoCopySellPct: pct,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: flow.leaderWallet,
        autoCopySellPct: pct,
      })
      .catch(() => {});
    await confirmChange(ctx, feedback);
    await sendAutomation(ctx, flow.leaderWallet, false);
    return true;
  }

  function sellKeyboard(position: PositionRecord): InlineKeyboard {
    const keyboard = new InlineKeyboard()
      .text(
        "🔴 Sell 25%",
        `sell:${position.id}:25:${position.tokensBaseUnits}`,
      )
      .text(
        "🔴 Sell 50%",
        `sell:${position.id}:50:${position.tokensBaseUnits}`,
      )
      .text(
        "🔴 Sell all",
        `sell:${position.id}:100:${position.tokensBaseUnits}`,
      )
      .row()
      .text("🎯 TP / SL", `tpsl:${position.id}`)
      .text("📉 Trailing sell", `trail:${position.id}`)
      .text("📸 Share PnL", `share:pnl:${position.id}`);
    if (
      position.takeProfitPct !== null ||
      position.stopLossPct !== null ||
      position.trailingPct !== null
    ) {
      keyboard
        .row()
        .text("✖️ Clear automation", `autoclear:${position.id}`);
    }
    return addNavRow(keyboard);
  }

  async function ownedOpenPosition(
    telegramId: string,
    positionId: string,
  ): Promise<PositionRecord | null> {
    const position = await store.getPositionById(positionId);
    return position &&
      position.userTelegramId === telegramId &&
      position.status === "open"
      ? position
      : null;
  }

  async function sendTpSl(ctx: Context, positionId: string): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const position = await ownedOpenPosition(telegramId, positionId);
    if (!position) {
      await editOrReply(
        ctx,
        "📊 That position is closed or isn't yours. Open 📊 Positions for the current picture.",
        addNavRow(new InlineKeyboard(), { back: "menu:positions" }),
      );
      return;
    }
    const name = tokenLabel(position.tokenSymbol, position.mint);
    const text =
      `🎯 <b>Take profit / stop loss — ${name}</b>\n\n` +
      `Take profit: <b>${position.takeProfitPct !== null ? `sell all at +${position.takeProfitPct}%` : "OFF"}</b>\n` +
      `Stop loss: <b>${position.stopLossPct !== null ? `sell all at -${position.stopLossPct}%` : "OFF"}</b>\n\n` +
      "Checked every minute. On a hit, Pacer sells <b>all</b> once + receipt. ⏸ Pause stops it. Fast moves can gap past your level — exit price isn't guaranteed.";
    const tpBtn = (n: number) =>
      position.takeProfitPct === n ? `🎯 +${n}% ⭐` : `🎯 +${n}%`;
    const slBtn = (n: number) =>
      position.stopLossPct === n ? `🛑 -${n}% ⭐` : `🛑 -${n}%`;
    const keyboard = new InlineKeyboard()
      .text(tpBtn(50), `tp:${position.id}:50`)
      .text(tpBtn(100), `tp:${position.id}:100`)
      .text(tpBtn(200), `tp:${position.id}:200`)
      .text("✏️ Custom TP", `tpcustom:${position.id}`)
      .row()
      .text(slBtn(20), `sl:${position.id}:20`)
      .text(slBtn(30), `sl:${position.id}:30`)
      .text(slBtn(50), `sl:${position.id}:50`)
      .text("✏️ Custom SL", `slcustom:${position.id}`)
      .row()
      .text("✖️ Clear TP/SL", `tpslclear:${position.id}`)
      .text("📊 Positions", "menu:positions");
    addNavRow(keyboard);
    await editOrReply(ctx, text, keyboard);
  }

  async function sendTrailing(
    ctx: Context,
    positionId: string,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const position = await ownedOpenPosition(telegramId, positionId);
    if (!position) {
      await editOrReply(
        ctx,
        "📊 That position is closed or isn't yours. Open 📊 Positions for the current picture.",
        addNavRow(new InlineKeyboard(), { back: "menu:positions" }),
      );
      return;
    }
    const name = tokenLabel(position.tokenSymbol, position.mint);
    const text =
      `📉 <b>Trailing sell — ${name}</b>\n\n` +
      `Trailing sell: <b>${position.trailingPct !== null ? `ON · sell all on a -${position.trailingPct}% drop from peak` : "OFF"}</b>` +
      (position.trailingPct !== null && position.peakValueUsd !== null
        ? `\nPeak so far: <b>${formatUsd(position.peakValueUsd)}</b>`
        : "") +
      "\n\nIf value falls your chosen % from its peak, Pacer sells <b>all</b> once + receipt. First rule to trigger wins. ⏸ Pause stops it; crashes can gap past your level.";
    const btn = (n: number) =>
      position.trailingPct === n ? `📉 -${n}% ⭐` : `📉 -${n}%`;
    const keyboard = new InlineKeyboard()
      .text(btn(10), `trailset:${position.id}:10`)
      .text(btn(20), `trailset:${position.id}:20`)
      .text(btn(30), `trailset:${position.id}:30`)
      .row()
      .text("✖️ Clear trailing", `trailclear:${position.id}`)
      .text("📊 Positions", "menu:positions");
    addNavRow(keyboard);
    await editOrReply(ctx, text, keyboard);
  }

  /** Custom TP/SL percent text flow. True when consumed. */
  async function handlePositionRuleText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = positionRuleFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      positionRuleFlows.delete(telegramId);
      await ctx.reply(
        "That timed out. Open 📊 Positions → 🎯 TP / SL to set it again.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      positionRuleFlows.delete(telegramId);
      await ctx.reply("Cancelled — rule unchanged.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const cleaned = text.trim().replace(/^\+/, "").replace(/%$/, "");
    const pct = Number(cleaned);
    const max = flow.kind === "tp" ? 1000 : 95;
    if (!Number.isFinite(pct) || pct < 1 || pct > max) {
      await ctx.reply(
        `Type a percent between 1 and ${max}, like <code>${flow.kind === "tp" ? "75" : "25"}</code>, or <code>cancel</code>.`,
        HTML_NO_PREVIEW,
      );
      return true;
    }
    positionRuleFlows.delete(telegramId);
    const rounded = Math.round(pct);
    const existing = await ownedOpenPosition(telegramId, flow.positionId);
    const currentRule =
      flow.kind === "tp" ? existing?.takeProfitPct : existing?.stopLossPct;
    if (existing && currentRule === rounded) {
      await ctx.reply(
        flow.kind === "tp"
          ? `🎯 Already +${rounded}% — that's your take-profit for this position.`
          : `🛑 Already -${rounded}% — that's your stop-loss for this position.`,
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return true;
    }
    const updated = await store.updatePositionAutomation(
      telegramId,
      flow.positionId,
      flow.kind === "tp"
        ? { takeProfitPct: rounded }
        : { stopLossPct: rounded },
    );
    if (!updated) {
      await ctx.reply("That position is closed or isn't yours.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    await store
      .recordEvent(telegramId, "automation_changed", {
        positionId: flow.positionId,
        [flow.kind === "tp" ? "takeProfitPct" : "stopLossPct"]: rounded,
      })
      .catch(() => {});
    await confirmChange(
      ctx,
      changeFeedback({
        changed: true,
        toast:
          flow.kind === "tp"
            ? `🎯 Take profit +${rounded}% set`
            : `🛑 Stop loss -${rounded}% set`,
        confirmation:
          flow.kind === "tp"
            ? `🎯 <b>Take profit set:</b> Pacer will sell all at <b>+${rounded}%</b> and send a receipt. ⏸ Pause stops it.`
            : `🛑 <b>Stop loss set:</b> Pacer will sell all at <b>-${rounded}%</b> and send a receipt. ⏸ Pause stops it.`,
        alreadyToast: "Already set",
      }),
    );
    return true;
  }

  async function positionValueUsd(
    position: PositionRecord,
  ): Promise<number | null> {
    let price: number | null = null;
    if (vibed) {
      price = (await vibed.token(position.mint).catch(() => null))?.priceUsd ?? null;
    }
    if (price === null) {
      price = (await enrichToken(position.mint).catch(() => null))?.priceUsd ?? null;
    }
    if (price === null) return null;
    const tokens =
      Number(BigInt(position.tokensBaseUnits)) /
      10 ** position.tokenDecimals;
    return tokens * price;
  }

  async function sendPositions(ctx: Context, edit = false): Promise<void> {
    const stopTyping = pulseChatAction(ctx, "typing");
    const telegramId = await ensureUser(ctx);
    const positions = await store.listOpenPositions(telegramId);
    if (positions.length === 0) {
      stopTyping();
      const text =
        "📊 <b>Positions</b>\n\n" +
        "No open positions yet. Copy a pace-setter from /leaders, or paste a contract address to buy.";
      const kb = addNavRow(new InlineKeyboard());
      if (edit) await editOrReply(ctx, text, kb);
      else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
      return;
    }
    if (edit) {
      // Position cards are one message each; turn the tapped screen
      // into the header instead of leaving a stale menu behind.
      await editOrReply(
        ctx,
        "📊 <b>Your positions</b> — Sell buttons below 👇",
        addNavRow(new InlineKeyboard()),
      );
    }
    const shown = positions.slice(0, 10);
    const values = await Promise.all(
      shown.map((position) => positionValueUsd(position).catch(() => null)),
    );
    stopTyping();
    for (const [i, position] of shown.entries()) {
      const name = tokenLabel(position.tokenSymbol, position.mint);
      const value = values[i] ?? null;
      const pnlUsd = value === null ? null : value - position.costUsd;
      const pnlPct =
        value === null || position.costUsd <= 0
          ? null
          : ((value - position.costUsd) / position.costUsd) * 100;
      const lines = [
        `📊 <b>${name}</b>`,
        "",
        `Cost: <b>${formatUsd(position.costUsd)}</b>`,
        value === null
          ? "Now worth: <i>price unavailable right now</i>"
          : `Now worth: <b>${formatUsd(value)}</b>`,
      ];
      if (pnlUsd !== null && pnlPct !== null) {
        lines.push(
          `Profit/loss: ${pnlEmoji(pnlUsd)} <b>${formatSignedUsd(pnlUsd)} (${formatSignedPct(pnlPct)})</b>`,
        );
      }
      if (position.realizedPnlUsd !== 0) {
        lines.push(
          `Already taken out: <b>${formatSignedUsd(position.realizedPnlUsd)}</b> realized`,
        );
      }
      const automationLine = describePositionAutomation(position);
      if (automationLine) lines.push(automationLine);
      lines.push(`Contract: <code>${position.mint}</code>`);
      await ctx.reply(lines.join("\n"), {
        ...HTML_NO_PREVIEW,
        reply_markup: sellKeyboard(position),
      });
    }
    await ctx.reply(
      positions.length > shown.length
        ? `Showing ${shown.length} of ${positions.length} positions. ` +
            "Sell or close some to see the rest, or tap:"
        : "Tap a Sell button above, or:",
      { reply_markup: addNavRow(new InlineKeyboard()) },
    );
  }

  async function sendHistory(ctx: Context, edit = false): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const trades = await store.listTrades(telegramId, 10);
    if (trades.length === 0) {
      const text =
        "🧾 <b>History</b>\n\nNo trades yet. Receipts will show here.";
      const kb = addNavRow(new InlineKeyboard());
      if (edit) await editOrReply(ctx, text, kb);
      else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
      return;
    }
    const lines = trades.map((t) => {
      const when = t.createdAt.toISOString().slice(0, 16).replace("T", " ");
      const amount =
        t.usdIn !== null ? formatUsd(t.usdIn) : "amount pending";
      const fee = t.feeUsd !== null ? ` · fee ${formatUsd(t.feeUsd)}` : "";
      const pnl =
        t.realizedPnlUsd !== null
          ? ` · realized ${formatSignedUsd(t.realizedPnlUsd)}`
          : "";
      const link = t.txSignature
        ? ` · <a href="${solscanTxUrl(t.txSignature)}">tx</a>`
        : "";
      return (
        `${when} · ${t.autoKind === "limit_buy" ? "🎯 " : t.autoKind === "dca" ? "🔁 " : t.autoKind ? "🤖 " : ""}${t.side === "buy" ? `${icon("buy")} ${t.source === "manual" ? "Bought" : "Copied"}` : `${icon("sell")} Sold`} ` +
        `<code>${shortenAddress(t.mint)}</code> · ${amount}${fee}${pnl} · ` +
        `${{ confirmed: "✅ done", submitted: "⏳ processing", pending: "⏳ pending", failed: "⚠️ failed" }[t.status]}${link}`
      );
    });
    const text = clampMessage(
      "🧾 <b>Your recent trades</b>\n\n" + lines.join("\n"),
    );
    const kb = addNavRow(new InlineKeyboard());
    if (edit) await editOrReply(ctx, text, kb);
    else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
  }

  async function sendWallet(ctx: Context, edit = false): Promise<void> {
    const wallet = await ensureUserWallet(ctx);
    let balanceText: string;
    try {
      const balances = await getBalances(connection, wallet.pubkey);
      balanceText =
        `${icon("usdc")} USDC: <b>$${formatUsdc(balances.usdc)}</b>\n` +
        `${icon("sol")} SOL (fees): <b>${formatSol(balances.sol)}</b>`;
      if (balances.usdc === 0 && balances.sol === 0) {
        balanceText +=
          "\n\nSend USDC + a little SOL (0.02+) to your address below.";
      } else if (balances.sol < 0.01) {
        balanceText +=
          "\n\n⚠️ SOL low — top up to 0.02+ for fees.";
      }
    } catch {
      balanceText =
        "Couldn't fetch your balance right now (network hiccup). " +
        "Your address is below — tap Refresh in a moment.";
    }
    const text =
      "👛 <b>Your Pacer trading wallet</b>\n\n" +
      `${balanceText}\n\n` +
      "Deposit address (tap to copy):\n" +
      `<code>${wallet.pubkey}</code>\n\n` +
      HOT_WALLET_WARNING;
    if (edit) {
      await editOrReply(ctx, text, walletKeyboard());
    } else {
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: walletKeyboard(),
      });
    }
  }

  /* ------------------------- Settings / pause ------------------------ */

  function settingsKeyboard(settings: UserSettings): InlineKeyboard {
    const size = (n: number) =>
      settings.defaultCopyUsd === n
        ? `🟢 Copy ${formatUsd(n)} ⭐`
        : `🟢 Copy ${formatUsd(n)}`;
    const customSize = ![10, 25, 50].includes(settings.defaultCopyUsd);
    const cap = (n: number) =>
      settings.autoDailyCapUsd === n ? `🤖 Cap $${n}/day ⭐` : `🤖 Cap $${n}/day`;
    const keyboard = new InlineKeyboard()
      .text(
        settings.alertsEnabled ? "🔔 Alerts: ON" : "🔕 Alerts: OFF",
        `settings:alerts:${settings.alertsEnabled ? "off" : "on"}`,
      )
      .text(
        settings.paused ? "▶️ Paused — tap to resume" : "⏸ Pause all",
        `settings:pause:${settings.paused ? "off" : "on"}`,
      )
      .row()
      .text(size(10), "settings:size:10")
      .text(size(25), "settings:size:25")
      .text(size(50), "settings:size:50")
      .text(
        customSize
          ? `✏️ Custom ${formatUsd(settings.defaultCopyUsd)} ⭐`
          : "✏️ Custom amount",
        "settings:custom-size",
      )
      .row()
      .text(cap(50), "settings:cap:50")
      .text(cap(100), "settings:cap:100")
      .text(cap(250), "settings:cap:250")
      .row()
      .text(
        settings.showNameOnLeaderboard
          ? "🏆 Name on leaderboard: ON"
          : "🏆 Name on leaderboard: OFF",
        `settings:leaderboard-name:${settings.showNameOnLeaderboard ? "off" : "on"}`,
      )
      .row()
      .text("🎯 Limit orders", "menu:limits")
      .text("🔁 DCA plans", "menu:dca")
      .row()
      .text("📸 Share card options", "settings:share");
    return addNavRow(keyboard);
  }

  async function sendSettings(ctx: Context, edit = false): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const settings = await store.getUserSettings(telegramId);
    const text =
      "⚙️ <b>Settings</b>\n\n" +
      `Alerts: <b>${settings.alertsEnabled ? "ON" : "OFF"}</b>\n` +
      `Status: <b>${settings.paused ? "⏸ Paused" : "▶️ Active"}</b>` +
      (settings.paused ? " — no alerts/automation. Sell + Withdraw still work." : "") +
      `\nDefault copy size: <b>${formatUsd(settings.defaultCopyUsd)}</b> ⭐\n` +
      `🤖 Auto-copy cap: <b>$${settings.autoDailyCapUsd}/day</b> (UTC)\n` +
      `🏆 Top Pacers name: <b>${settings.showNameOnLeaderboard ? "ON" : "OFF"}</b>` +
      "\n\nTap to change.";
    if (edit) {
      await editOrReply(ctx, text, settingsKeyboard(settings));
    } else {
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: settingsKeyboard(settings),
      });
    }
  }

  async function applySettings(
    telegramId: string,
    patch: Partial<UserSettings>,
  ): Promise<UserSettings> {
    const next = await store.updateUserSettings(telegramId, patch);
    pausedByUser.set(telegramId, next.paused);
    await store
      .recordEvent(telegramId, "settings_changed", { ...patch })
      .catch(() => {});
    return next;
  }

  function shareOptionsFromSettings(
    settings: UserSettings,
    walletAddress: string | null,
  ): ShareCardOptions {
    return {
      showWallet: settings.shareShowWallet,
      walletAddress: settings.shareShowWallet ? walletAddress : null,
      showProfitUsd: settings.shareShowProfitUsd,
      showPct: settings.shareShowPct,
      showEntryCurrent: settings.shareShowEntryCurrent,
    };
  }

  async function sendShareSettings(
    ctx: Context,
    edit = true,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const settings = await store.getUserSettings(telegramId);
    const onOff = (on: boolean) => (on ? "ON" : "OFF");
    const text =
      "📸 <b>Share card options</b>\n\n" +
      "Choose what shows on your PnL / trade share cards:\n\n" +
      `👛 Wallet address: <b>${onOff(settings.shareShowWallet)}</b> ` +
      "(shortened Pacer wallet on the card)\n" +
      `💵 $ profit: <b>${onOff(settings.shareShowProfitUsd)}</b>\n` +
      `📈 % profit: <b>${onOff(settings.shareShowPct)}</b>\n` +
      `↔️ Entry → current: <b>${onOff(settings.shareShowEntryCurrent)}</b> ` +
      "(the In → Now worth line on PnL cards)\n\n" +
      "<i>At least one of $ or % stays on, so the card always has a headline.</i>";
    const keyboard = new InlineKeyboard()
      .text(
        `👛 Wallet: ${onOff(settings.shareShowWallet)}`,
        `settings:share:wallet:${settings.shareShowWallet ? "off" : "on"}`,
      )
      .text(
        `💵 $ profit: ${onOff(settings.shareShowProfitUsd)}`,
        `settings:share:profit:${settings.shareShowProfitUsd ? "off" : "on"}`,
      )
      .row()
      .text(`📈 %: ${onOff(settings.shareShowPct)}`, `settings:share:pct:${settings.shareShowPct ? "off" : "on"}`)
      .text(
        `↔️ Entry/current: ${onOff(settings.shareShowEntryCurrent)}`,
        `settings:share:entry:${settings.shareShowEntryCurrent ? "off" : "on"}`,
      )
      .row()
      .text("⬅️ Back to Settings", "menu:settings");
    addNavRow(keyboard);
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: keyboard,
      });
  }

  /** Custom default copy amount text flow. True when consumed. */
  async function handleDefaultSizeText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = defaultSizeFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      defaultSizeFlows.delete(telegramId);
      await ctx.reply(
        "That timed out. Open ⚙️ Settings → ✏️ Custom amount to set it again.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      defaultSizeFlows.delete(telegramId);
      await ctx.reply("Cancelled — default copy amount unchanged.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const parsed = parseCustomAmount(text, config.maxCopyUsd);
    if (!parsed.ok) {
      await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
      return true;
    }
    defaultSizeFlows.delete(telegramId);
    const current = await store.getUserSettings(telegramId);
    const feedback = defaultCopyAmountFeedback(
      current.defaultCopyUsd,
      parsed.usd,
    );
    if (!feedback.changed) {
      await ctx.reply(
        `⭐ Already ${formatUsd(parsed.usd)} — that's your default copy amount.`,
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return true;
    }
    await applySettings(telegramId, { defaultCopyUsd: parsed.usd });
    await confirmChange(ctx, feedback);
    await sendSettings(ctx, false);
    return true;
  }

  /* ---------------------------- Withdraw ----------------------------- */

  async function startWithdraw(ctx: Context, edit = false): Promise<void> {
    const telegramId = await ensureUser(ctx);
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    // A fresh withdrawal invalidates any older confirmation buttons.
    for (const [id, pending] of pendingWithdrawals) {
      if (pending.userTelegramId === telegramId) pendingWithdrawals.delete(id);
    }
    await ensureUserWallet(ctx);
    const text =
      "💸 <b>Withdraw</b>\n\nWhat do you want to withdraw to your own wallet?";
    const kb = new InlineKeyboard()
      .text("💵 USDC", "wd:asset:USDC")
      .text("◎ SOL", "wd:asset:SOL")
      .row()
      .text("⬅️ Back", "menu:wallet")
      .text("✖️ Cancel", "wd:cancel");
    if (edit) await editOrReply(ctx, text, kb);
    else await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: kb });
  }

  async function askWithdrawAmount(
    ctx: Context,
    flow: WithdrawFlow,
    destination: string,
  ): Promise<void> {
    const asset = flow.asset;
    const wallet = await ensureUserWallet(ctx);
    let balanceLine = "";
    try {
      const balances = await getBalances(connection, wallet.pubkey);
      balanceLine =
        asset === "USDC"
          ? `\nYou have <b>$${formatUsdc(balances.usdc)} USDC</b>.`
          : `\nYou have <b>${formatSol(balances.sol)} SOL</b>.`;
    } catch {
      // Balance shown again on confirmation via executor prechecks.
    }
    await ctx.reply(
      `How much <b>${asset}</b> to <code>${shortenAddress(destination)}</code>?` +
        `${balanceLine}\n\nType an amount (e.g. <code>${asset === "USDC" ? "25" : "0.05"}</code>), ` +
        "or tap All." +
        (asset === "SOL"
          ? "\n<i>“All” keeps 0.001 SOL back so your wallet can still pay network fees.</i>"
          : ""),
      {
        ...HTML_NO_PREVIEW,
        reply_markup: addNavRow(
          new InlineKeyboard()
            .text(`Withdraw all ${asset}`, `wd:all:${flow.id}`)
            .text("✖️ Cancel", "wd:cancel"),
          { home: false },
        ),
      },
    );
  }

  async function showWithdrawConfirmation(
    ctx: Context,
    telegramId: string,
    asset: WithdrawAsset,
    amountBaseUnits: bigint,
    destination: string,
  ): Promise<void> {
    const intentId = randomUUID();
    pendingWithdrawals.set(intentId, {
      userTelegramId: telegramId,
      asset,
      amountBaseUnits,
      destination,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    const amount = formatBaseUnits(amountBaseUnits, assetDecimals(asset));
    await ctx.reply(
      "⚠️ <b>Check carefully — withdrawals can't be undone.</b>\n\n" +
        `Send: <b>${amount} ${asset}</b>\n` +
        `To: <code>${destination}</code>\n` +
        "Network fee: tiny, paid in SOL from your Pacer wallet" +
        (asset === "USDC"
          ? " (plus ~0.002 SOL rent only if that wallet never held USDC)"
          : "") +
        ".\n\nIs that address exactly right?",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: addNavRow(
          new InlineKeyboard()
            .text("✅ Confirm withdrawal", `wd:confirm:${intentId}`)
            .row()
            .text("✖️ Cancel", "wd:cancel"),
          { home: false },
        ),
      },
    );
  }

  /** Returns true when the text was consumed by the withdraw flow. */
  async function handleWithdrawText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = withdrawFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      withdrawFlows.delete(telegramId);
      await ctx.reply(
        "That withdrawal timed out for safety. Start again from /wallet → Withdraw.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      withdrawFlows.delete(telegramId);
      await ctx.reply("Withdrawal cancelled. Nothing was sent.", {
        reply_markup: menu(ctx),
      });
      return true;
    }

    if (flow.step === "address") {
      const destination = text.trim();
      if (!isValidSolanaAddress(destination)) {
        await ctx.reply(
          "That doesn't look like a valid Solana address. Copy the full " +
            "address from your wallet (Phantom → Receive) and paste it here, " +
            "or type <code>cancel</code>.",
          HTML_NO_PREVIEW,
        );
        return true;
      }
      const wallet = await ensureUserWallet(ctx);
      if (destination === wallet.pubkey) {
        await ctx.reply(
          "⚠️ That's your own <b>Pacer</b> wallet address — withdrawing " +
            "there does nothing. Paste your Phantom (or other) wallet " +
            "address instead, or type <code>cancel</code>.",
          HTML_NO_PREVIEW,
        );
        return true;
      }
      flow.destination = destination;
      flow.step = "amount";
      flow.expiresAt = Date.now() + FLOW_TTL_MS;
      await askWithdrawAmount(ctx, flow, destination);
      return true;
    }

    // step === "amount"
    const destination = flow.destination!;
    if (text.trim().toLowerCase() === "all") {
      await handleWithdrawAll(ctx, telegramId, flow.asset, destination);
      return true;
    }
    const amount = parseAmountToBaseUnits(text, assetDecimals(flow.asset));
    if (amount === null) {
      await ctx.reply(
        `I couldn't read that amount. Type a number like <code>${flow.asset === "USDC" ? "25" : "0.05"}</code>, ` +
          "tap All, or type <code>cancel</code>.",
        HTML_NO_PREVIEW,
      );
      return true;
    }
    withdrawFlows.delete(telegramId);
    await showWithdrawConfirmation(
      ctx,
      telegramId,
      flow.asset,
      amount,
      destination,
    );
    return true;
  }

  async function handleWithdrawAll(
    ctx: Context,
    telegramId: string,
    asset: WithdrawAsset,
    destination: string,
  ): Promise<void> {
    // Claim synchronously: double-tapping All creates one confirmation.
    withdrawFlows.delete(telegramId);
    const wallet = await ensureUserWallet(ctx);
    let amount: bigint;
    try {
      const balances = await getBalances(connection, wallet.pubkey);
      const exact = balancesBaseUnits(balances);
      amount =
        asset === "USDC"
          ? exact.usdcBaseUnits
          : exact.lamports - SOL_ALL_BUFFER_LAMPORTS;
    } catch {
      await ctx.reply(
        "Couldn't fetch your balance right now. Nothing was sent — try again in a moment.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    if (amount <= 0n) {
      await ctx.reply(
        asset === "USDC"
          ? "You have no USDC to withdraw."
          : "Your SOL balance is too small to withdraw after keeping the 0.001 SOL fee buffer.",
        { reply_markup: menu(ctx) },
      );
      withdrawFlows.delete(telegramId);
      return;
    }
    withdrawFlows.delete(telegramId);
    await showWithdrawConfirmation(ctx, telegramId, asset, amount, destination);
  }

  /* --------------------- Paste-CA manual trading --------------------- */

  /** Fetch candles: primary + real-data fallback IN PARALLEL, first
   * source with >=2 valid candles wins. Serial primary-then-fallback
   * took so long (primary error + retry, then two fallback calls)
   * that sequential pastes piled up and charts went missing. */
  async function fetchChartCandles(
    mint: string,
    timeframe: ChartTimeframe,
    poolHint: string | null = null,
  ): Promise<Candle[]> {
    const cacheKey = `${mint}:${timeframe}`;
    const cached = candleCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 60_000) return cached.candles;
    const budget = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
      Promise.race([
        p.catch(() => fallback),
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), 45_000)),
      ]);
    const primary = vibed
      ? budget(vibed.candles(mint, timeframe), []).then((raw) =>
          parseCandles({ candles: raw }),
        )
      : Promise.resolve<Candle[]>([]);
    const jupiter = budget(fetchJupiterCandles(mint, timeframe), []);
    const fallback = budget(fetchFallbackCandles(mint, timeframe, fetch, poolHint), []);
    const candles = await new Promise<Candle[]>((resolve) => {
      let settled = 0;
      let best: Candle[] = [];
      for (const source of [primary, jupiter, fallback]) {
        void source.then((result) => {
          if (result.length > best.length) best = result;
          settled += 1;
          if (result.length >= 2 || settled === 3) resolve(best);
        });
      }
    });
    if (candles.length < 2) {
      console.error(
        `chart candles unavailable mint=${mint} tf=${timeframe} got=${candles.length}`,
      );
    } else {
      candleCache.set(cacheKey, { at: Date.now(), candles });
      if (candleCache.size > 500) candleCache.clear();
    }
    return candles;
  }

  /**
   * Send branded chart photo; false when no real candles (no spam).
   * controls=false (auto chart with a pasted CA): minimal image —
   * branding + candles, token info under it, NO buttons.
   * controls=true (token card 📈 Chart): full image with timeframe
   * + refresh buttons for deeper viewing.
   */
  async function sendChartPhoto(
    ctx: Context,
    mint: string,
    intentId: string,
    timeframe: ChartTimeframe,
    meta: ChartPhotoMeta,
    controls: boolean,
    stillLatest: () => boolean = () => true,
  ): Promise<boolean> {
    const candles = await fetchChartCandles(mint, timeframe, meta.pairAddress ?? null);
    // A newer paste/tap superseded this chart while candles loaded:
    // sending it now would show the previous token. Drop silently.
    if (!stillLatest()) return false;
    if (candles.length < 2) {
      console.error(
        `chart unavailable mint=${mint} tf=${timeframe} candles=${candles.length}`,
      );
      return false;
    }
    const png = renderCardPng(
      chartCardSvg(
        { ...meta, mint, timeframe, candles },
        { variant: controls ? "full" : "minimal" },
      ),
    );
    // No caption: big ticker/price live in the image header; token
    // details arrive in the message below the photo.
    const photoOptions = controls
      ? { reply_markup: chartControlsKeyboard(intentId, timeframe, mint) }
      : {};
    try {
      await ctx.replyWithPhoto(new InputFile(png, "pacer-chart.png"), photoOptions);
    } catch (err) {
      // Sequential photos can hit Telegram flood limits: wait + retry
      // once instead of silently delivering the card chartless.
      console.error(
        `chart photo send failed mint=${mint}: ${err instanceof Error ? err.name : "unknown"}; retrying`,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await ctx.replyWithPhoto(new InputFile(png, "pacer-chart.png"), photoOptions);
    }
    return true;
  }

  async function sendTokenCard(
    ctx: Context,
    mint: string,
    edit = false,
  ): Promise<void> {
    if (!edit && ctx.from) {
      // Queue per user: every sequential paste delivers its own
      // chart+card in paste order — never superseded/dropped, and
      // a slow chart can never land under a newer token.
      return enqueueCard(String(ctx.from.id), () =>
        sendTokenCardInner(ctx, mint, false),
      );
    }
    return sendTokenCardInner(ctx, mint, edit);
  }

  async function sendTokenCardInner(
    ctx: Context,
    mint: string,
    edit = false,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const latest = () => true; // queued: this paste owns its slot
    sweepExpiredFlows();
    const stopTyping = pulseChatAction(ctx, "typing");
    const wallet = await ensureUserWallet(ctx);
    const [vibedToken, dex, balances, positions, settings] =
      await Promise.all([
        vibed ? vibed.token(mint).catch(() => null) : Promise.resolve(null),
        enrichToken(mint).catch(() => null),
        getBalances(connection, wallet.pubkey).catch(() => null),
        store.listOpenPositions(telegramId),
        store.getUserSettings(telegramId),
      ]).finally(stopTyping);
    const known =
      vibedToken?.symbol ||
      vibedToken?.priceUsd ||
      dex?.symbol ||
      dex?.priceUsd ||
      dex?.liquidityUsd;
    if (!known) {
      const text = unknownTokenText(mint);
      if (edit) await editOrReply(ctx, text, menu(ctx));
      else
        await ctx.reply(text, {
          ...HTML_NO_PREVIEW,
          reply_markup: menu(ctx),
        });
      return;
    }
    const position = positions.find((pos) => pos.mint === mint) ?? null;
    const priceUsd = vibedToken?.priceUsd ?? dex?.priceUsd ?? null;
    const positionValueUsd =
      position && priceUsd !== null
        ? (Number(BigInt(position.tokensBaseUnits)) /
            10 ** position.tokenDecimals) *
          priceUsd
        : null;
    const intentId = randomUUID();
    cardIntents.set(intentId, {
      userTelegramId: telegramId,
      mint,
      expiresAt: Date.now() + CARD_TTL_MS,
    });
    const data: TokenCardData = {
      mint,
      symbol: vibedToken?.symbol ?? dex?.symbol ?? position?.tokenSymbol ?? null,
      name: vibedToken?.name ?? dex?.name ?? null,
      priceUsd,
      marketCapUsd: vibedToken?.mcapUsd ?? dex?.marketCapUsd ?? null,
      liquidityUsd: dex?.liquidityUsd ?? null,
      priceChange24hPct: dex?.priceChange24hPct ?? null,
      pairCreatedAtMs: dex?.pairCreatedAtMs ?? null,
      volume24hUsd: dex?.volume24hUsd ?? null,
      usdcBalance: balances?.usdc ?? null,
      position,
      positionValueUsd,
      defaultSizeUsd: settings.defaultCopyUsd,
      intentId,
    };
    const text = renderTokenCard(data);
    const keyboard = tokenCardKeyboard(data);
    if (edit) {
      await editOrReply(ctx, text, keyboard);
      return;
    }
    // Chart together with the card: clean photo first (branding +
    // candles, token info under it, no buttons), then the card
    // with Buy/Sell and its 📈 Chart button for timeframe view.
    // Unavailable chart = card alone, no spammy error message.
    const stopUpload = pulseChatAction(ctx, "upload_photo");
    const chartSent = await sendChartPhoto(
      ctx,
      mint,
      intentId,
      "1h",
      {
        symbol: data.symbol,
        name: data.name,
        priceUsd: data.priceUsd,
        priceChange24hPct: data.priceChange24hPct,
        marketCapUsd: data.marketCapUsd,
        liquidityUsd: data.liquidityUsd,
        pairAddress: dex?.pairAddress ?? null,
      },
      false,
      latest,
    )
      .catch((err) => {
        console.error(
          `chart photo failed mint=${mint}: ${err instanceof Error ? err.name : "unknown"}`,
        );
        return false;
      })
      .finally(stopUpload);
    const cardText = chartSent
      ? text
      : text +
        "\n\n<i>📈 Chart unavailable for this token right now — tap 📈 Chart below to retry.</i>";
    await ctx.reply(clampMessage(cardText), {
      ...HTML_NO_PREVIEW,
      reply_markup: keyboard,
    });
  }

  /** Resolve a card button's intent, enforcing ownership + expiry. */
  function cardIntentFor(
    intentId: string,
    telegramId: string,
  ): CardIntent | null {
    const intent = cardIntents.get(intentId);
    if (
      !intent ||
      intent.userTelegramId !== telegramId ||
      intent.expiresAt < Date.now()
    ) {
      if (intent && intent.expiresAt < Date.now()) {
        cardIntents.delete(intentId);
      }
      return null;
    }
    return intent;
  }

  async function runManualBuy(
    ctx: Context,
    telegramId: string,
    mint: string,
    sizeUsd: number,
    intentId: string,
  ): Promise<void> {
    if (!executor.enabled) {
      await ctx.reply(
        "📝 Honest heads-up: trading isn't switched on yet, so " +
          "<b>no trade was placed</b> and no money moved. Once it's live, " +
          "this same button will place the trade for real.",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    const progress = await ctx.reply(
      `⏳ Buying <b>${formatUsd(sizeUsd)}</b>… getting a quote and placing the trade.`,
      HTML_NO_PREVIEW,
    );
    const stopTyping = pulseChatAction(ctx, "typing");
    const result = await executor
      .executeManualBuy({ userTelegramId: telegramId, mint, sizeUsd, intentId })
      .catch(() => ({
        ok: false as const,
        code: "unknown_outcome" as const,
        reason:
          "Something went wrong mid-trade. Check /positions before " +
          "buying again, so you don't buy twice.",
      }))
      .finally(stopTyping);
    if (result.ok) {
      const name = tokenLabel(result.symbol, result.position.mint);
      const feeLine =
        result.feeUsd !== null
          ? `\nFee: <b>${formatUsd(result.feeUsd)}</b>`
          : "";
      await finishProgress(
        ctx,
        progress,
        `✅ <b>Bought ${name}</b>\n\n` +
          `Spent: <b>${formatUsd(result.usd)}</b> ${icon("usdc")} USDC${feeLine}\n\n` +
          `<a href="${solscanTxUrl(result.signature)}">View transaction on Solscan</a>\n\n` +
          "/positions anytime.",
        new InlineKeyboard()
          .text(
            "🔴 Sell 50%",
            `msell:${result.position.id}:50:${result.position.tokensBaseUnits}`,
          )
          .text(
            "🔴 Sell all",
            `msell:${result.position.id}:100:${result.position.tokensBaseUnits}`,
          )
          .row()
          .text("📸 Share card", `share:buy:${result.trade.id}`)
          .text("📊 Positions", "menu:positions")
          .text("🏠 Main menu", "menu:home"),
      );
    } else {
      await finishProgress(
        ctx,
        progress,
        `⚠️ ${escapeHtml(result.reason)}`,
        menu(ctx),
      );
    }
  }

  /** Returns true when the text was consumed by the custom-amount flow. */
  async function handleManualText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = manualFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      manualFlows.delete(telegramId);
      await ctx.reply(
        "That custom buy timed out. Paste the contract address again " +
          "for a fresh card.",
        { reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      manualFlows.delete(telegramId);
      await ctx.reply("Custom buy cancelled. Nothing was bought.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const parsed = parseCustomAmount(text, config.manualMaxBuyUsd);
    if (!parsed.ok) {
      await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
      return true;
    }
    manualFlows.delete(telegramId);
    await runManualBuy(ctx, telegramId, flow.mint, parsed.usd, flow.id);
    return true;
  }

  /* ------------- Phase 3: limit buys + DCA (UI) -------------
   * Wizards keep state server-side per user (10-min expiry); the
   * confirm tap creates the stored order/plan exactly once (flow
   * is deleted first, so a double-tap can't create two). Creation,
   * cancel, pause and resume follow Emmanuel's settings rule:
   * toast + screen edited + fresh confirmation message; tapping
   * something already in that state is toast-only. */

  interface LimitFlow {
    mint: string;
    symbol: string | null;
    currentMcapUsd: number | null;
    currentPriceUsd: number | null;
    targetKind: "mcap" | "price" | null;
    targetUsd: number | null;
    amountUsd: number;
    expiryDays: 1 | 7 | 30;
    step: "target-custom" | "amount-custom" | null;
    expiresAt: number;
  }
  const limitFlows = new Map<string, LimitFlow>();

  interface DcaFlow {
    mint: string | null;
    symbol: string | null;
    amountUsd: number;
    interval: "daily" | "weekly";
    maxTotalUsd: number | null;
    maxBuys: number | null;
    startNow: boolean;
    step: "ca" | "amount-custom" | "cap-custom" | null;
    expiresAt: number;
  }
  const dcaFlows = new Map<string, DcaFlow>();

  const MAX_PENDING_LIMITS = 20;
  const MAX_LIVE_DCA_PLANS = 10;

  function clearOtherFlows(telegramId: string): void {
    clearAllTextFlows(telegramId);
  }

  function liveLimitFlow(telegramId: string): LimitFlow | null {
    const flow = liveLimitFlow(telegramId);
    if (!flow) return null;
    if (flow.expiresAt < Date.now()) {
      limitFlows.delete(telegramId);
      return null;
    }
    return flow;
  }

  function liveDcaFlow(telegramId: string): DcaFlow | null {
    const flow = liveDcaFlow(telegramId);
    if (!flow) return null;
    if (flow.expiresAt < Date.now()) {
      dcaFlows.delete(telegramId);
      return null;
    }
    return flow;
  }

  async function tokenMarket(mint: string): Promise<{
    symbol: string | null;
    priceUsd: number | null;
    marketCapUsd: number | null;
  }> {
    const [vibedToken, dex] = await Promise.all([
      vibed ? vibed.token(mint).catch(() => null) : Promise.resolve(null),
      enrichToken(mint).catch(() => null),
    ]);
    return {
      symbol: vibedToken?.symbol ?? dex?.symbol ?? null,
      priceUsd: vibedToken?.priceUsd ?? dex?.priceUsd ?? null,
      marketCapUsd: vibedToken?.mcapUsd ?? dex?.marketCapUsd ?? null,
    };
  }

  function limitSetupText(flow: LimitFlow): string {
    const name = tokenLabel(flow.symbol, flow.mint);
    const current: string[] = [];
    if (flow.currentMcapUsd !== null) {
      current.push(`Mcap now: <b>${formatUsd(flow.currentMcapUsd)}</b>`);
    }
    if (flow.currentPriceUsd !== null) {
      current.push(`Price now: <b>${formatPriceUsd(flow.currentPriceUsd)}</b>`);
    }
    const target =
      flow.targetKind !== null && flow.targetUsd !== null
        ? describeLimitTarget({
            targetKind: flow.targetKind,
            targetUsd: flow.targetUsd,
          })
        : "not chosen yet — tap a preset or Custom";
    const currentForTarget =
      flow.targetKind === "mcap"
        ? flow.currentMcapUsd
        : flow.targetKind === "price"
          ? flow.currentPriceUsd
          : null;
    const alreadyHit =
      flow.targetUsd !== null &&
      currentForTarget !== null &&
      currentForTarget <= flow.targetUsd;
    return (
      `🎯 <b>Limit buy — ${name}</b>\n\n` +
      (current.length > 0 ? `${current.join(" · ")}\n` : "") +
      `Buy when: <b>${target}</b>\n` +
      `Spend: <b>${formatUsd(flow.amountUsd)} USDC</b>\n` +
      `Expires: <b>${flow.expiryDays === 1 ? "24 hours" : `${flow.expiryDays} days`}</b> from creation\n\n` +
      (alreadyHit
        ? "⚠️ That target is already hit — Pacer will buy on its next " +
          "check (about a minute) after you create it.\n\n"
        : "") +
      "Checked every minute. On a hit: one buy + receipt. If it fails, no retry at a new price. ⏸ Pause holds it until expiry."
    );
  }

  function limitSetupKeyboard(flow: LimitFlow): InlineKeyboard {
    const keyboard = new InlineKeyboard();
    if (flow.currentMcapUsd !== null) {
      keyboard
        .text("📉 -20% mcap", "limit:preset:20")
        .text("📉 -50% mcap", "limit:preset:50")
        .row();
    }
    keyboard
      .text("🎯 Custom mcap", "limit:custom:mcap")
      .text("🎯 Custom price", "limit:custom:price")
      .row();
    for (const n of [10, 25, 50]) {
      if (n <= config.manualMaxBuyUsd) {
        keyboard.text(
          flow.amountUsd === n ? `🟢 ${formatUsd(n)} ⭐` : `🟢 ${formatUsd(n)}`,
          `limit:amt:${n}`,
        );
      }
    }
    keyboard.text("✏️ Custom $", "limit:amt-custom").row();
    const exp = (days: 1 | 7 | 30, label: string) =>
      flow.expiryDays === days ? `${label} ⭐` : label;
    keyboard
      .text(exp(1, "⏳ 24h"), "limit:exp:1")
      .text(exp(7, "⏳ 7 days"), "limit:exp:7")
      .text(exp(30, "⏳ 30 days"), "limit:exp:30")
      .row()
      .text("✅ Create limit buy", "limit:confirm")
      .text("✖️ Cancel", "limit:cancel-flow");
    return addNavRow(keyboard);
  }

  async function sendLimitSetup(
    ctx: Context,
    flow: LimitFlow,
    edit = true,
  ): Promise<void> {
    const text = limitSetupText(flow);
    const keyboard = limitSetupKeyboard(flow);
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: keyboard,
      });
  }

  async function sendLimitOrders(
    ctx: Context,
    edit = true,
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const orders = await store.listLimitOrders(telegramId, 20);
    const pending = orders.filter((o) => o.status === "pending");
    const executing = orders.filter((o) => o.status === "executing");
    const finished = orders
      .filter((o) => o.status !== "pending" && o.status !== "executing")
      .slice(0, 5);
    const keyboard = new InlineKeyboard();
    const lines: string[] = ["🎯 <b>Limit orders</b>", ""];
    if (pending.length === 0 && executing.length === 0) {
      lines.push(
        "No open limit buys. Paste a token's contract address, tap " +
          "<b>🎯 Limit buy</b> on its card, and Pacer will buy " +
          "automatically if it dips to your target.",
      );
    }
    for (const order of [...executing, ...pending].slice(0, 10)) {
      lines.push(
        `• ${tokenLabel(order.tokenSymbol, order.mint)} — buy ` +
          `<b>${formatUsd(order.amountUsd)}</b> when ` +
          `<b>${describeLimitTarget(order)}</b>` +
          (order.status === "executing"
            ? " · ⏳ buying now…"
            : `\n   expires ${formatWhenUtc(order.expiresAt)}`),
      );
      if (order.status === "pending") {
        keyboard
          .text(
            `✖️ Cancel ${order.tokenSymbol ? `$${clampLabel(order.tokenSymbol, 12)}` : shortenAddress(order.mint)} ${formatUsd(order.amountUsd)}`,
            `limit:cancel:${order.id}`,
          )
          .row();
      }
    }
    if (pending.length > 10) {
      lines.push(`<i>…and ${pending.length - 10} more pending.</i>`);
    }
    if (finished.length > 0) {
      lines.push("", "<b>Recent:</b>");
      const iconFor = {
        filled: "✅ filled",
        failed: "⚠️ failed",
        cancelled: "✖️ cancelled",
        expired: "⏳ expired",
      } as const;
      for (const order of finished) {
        lines.push(
          `• ${tokenLabel(order.tokenSymbol, order.mint)} ` +
            `${formatUsd(order.amountUsd)} @ ${describeLimitTarget(order)} — ` +
            `${iconFor[order.status as keyof typeof iconFor] ?? order.status}`,
        );
      }
    }
    lines.push(
      "",
      "<i>⏸ Pause stops limit buys executing (they stay pending " +
        "until expiry). A failed buy is never retried automatically.</i>",
    );
    keyboard.text("🔁 DCA plans", "menu:dca");
    addNavRow(keyboard);
    const text = clampMessage(lines.join("\n"));
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: keyboard });
  }

  function dcaFirstBuyText(flow: DcaFlow): string {
    if (flow.startNow) return "within about a minute of creating it";
    const when = new Date(
      Date.now() + (flow.interval === "daily" ? 86_400_000 : 604_800_000),
    );
    return formatWhenUtc(when);
  }

  function dcaSetupText(flow: DcaFlow): string {
    const name = flow.mint
      ? tokenLabel(flow.symbol, flow.mint)
      : "pick a token first";
    const cap =
      flow.maxTotalUsd !== null
        ? `stop after ${formatUsd(flow.maxTotalUsd)} total spent`
        : flow.maxBuys !== null
          ? `stop after ${flow.maxBuys} buys`
          : "no cap";
    return (
      `🔁 <b>DCA — ${name}</b>\n\n` +
      `Buy: <b>${formatUsd(flow.amountUsd)} USDC</b> ` +
      `<b>${flow.interval === "daily" ? "every day" : "every week"}</b>\n` +
      `Cap: <b>${cap}</b> (auto-stops, no partial final buy)\n` +
      `First buy: <b>${dcaFirstBuyText(flow)}</b>\n\n` +
      "Receipt every buy. Failed/paused buys are skipped, never doubled or caught up. Pause/cancel anytime in 🔁 DCA plans."
    );
  }

  function dcaSetupKeyboard(flow: DcaFlow): InlineKeyboard {
    const keyboard = new InlineKeyboard();
    for (const n of [5, 10, 25]) {
      if (n <= config.manualMaxBuyUsd) {
        keyboard.text(
          flow.amountUsd === n ? `🟢 ${formatUsd(n)} ⭐` : `🟢 ${formatUsd(n)}`,
          `dca:amt:${n}`,
        );
      }
    }
    keyboard
      .text("✏️ Custom $", "dca:amt-custom")
      .row()
      .text(
        flow.interval === "daily" ? "📅 Daily ⭐" : "📅 Daily",
        "dca:int:daily",
      )
      .text(
        flow.interval === "weekly" ? "📅 Weekly ⭐" : "📅 Weekly",
        "dca:int:weekly",
      )
      .row()
      .text(
        flow.maxTotalUsd === 50 ? "🧢 Total $50 ⭐" : "🧢 Total $50",
        "dca:cap-total:50",
      )
      .text(
        flow.maxTotalUsd === 100 ? "🧢 Total $100 ⭐" : "🧢 Total $100",
        "dca:cap-total:100",
      )
      .text(
        flow.maxBuys === 10 ? "🧢 10 buys ⭐" : "🧢 10 buys",
        "dca:cap-buys:10",
      )
      .row()
      .text("✏️ Custom cap $", "dca:cap-custom")
      .text(
        flow.startNow ? "▶️ Start now ⭐" : "▶️ Start now",
        "dca:start:now",
      )
      .text(
        flow.startNow
          ? `🕐 Start in 1 ${flow.interval === "daily" ? "day" : "week"}`
          : `🕐 Start in 1 ${flow.interval === "daily" ? "day" : "week"} ⭐`,
        "dca:start:next",
      )
      .row()
      .text("✅ Create DCA plan", "dca:confirm")
      .text("✖️ Cancel", "dca:cancel-flow");
    return addNavRow(keyboard);
  }

  async function sendDcaSetup(
    ctx: Context,
    flow: DcaFlow,
    edit = true,
  ): Promise<void> {
    const text = dcaSetupText(flow);
    const keyboard = dcaSetupKeyboard(flow);
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(clampMessage(text), {
        ...HTML_NO_PREVIEW,
        reply_markup: keyboard,
      });
  }

  async function sendDcaPlans(ctx: Context, edit = true): Promise<void> {
    const telegramId = await ensureUser(ctx);
    const plans = await store.listDcaPlans(telegramId, 20);
    const live = plans.filter(
      (p) => p.status === "active" || p.status === "paused",
    );
    const finished = plans
      .filter((p) => p.status === "completed" || p.status === "cancelled")
      .slice(0, 5);
    const keyboard = new InlineKeyboard();
    const lines: string[] = ["🔁 <b>DCA plans</b>", ""];
    if (live.length === 0) {
      lines.push(
        "No DCA plans yet. Tap <b>➕ New DCA</b> (or 🔁 DCA on a " +
          "token card) to buy a token automatically every day or week, " +
          "up to a cap you set.",
      );
    }
    for (const plan of live.slice(0, 10)) {
      const label = plan.tokenSymbol
        ? `$${clampLabel(plan.tokenSymbol, 12)}`
        : shortenAddress(plan.mint);
      lines.push(
        `• ${tokenLabel(plan.tokenSymbol, plan.mint)} — ` +
          `<b>${formatUsd(plan.amountUsd)}</b> ` +
          `${plan.interval === "daily" ? "daily" : "weekly"} · ` +
          `${describeDcaCap(plan)} · ` +
          (plan.status === "paused"
            ? "⏸ paused"
            : `next ${formatWhenUtc(plan.nextRunAt)}`),
      );
      if (plan.status === "active") {
        keyboard.text(`⏸ Pause ${label}`, `dca:pause:${plan.id}`);
      } else {
        keyboard.text(`▶️ Resume ${label}`, `dca:resume:${plan.id}`);
      }
      keyboard.text(`✖️ Cancel ${label}`, `dca:cancel:${plan.id}`).row();
    }
    if (live.length > 10) {
      lines.push(`<i>…and ${live.length - 10} more plans.</i>`);
    }
    if (finished.length > 0) {
      lines.push("", "<b>Recent:</b>");
      for (const plan of finished) {
        lines.push(
          `• ${tokenLabel(plan.tokenSymbol, plan.mint)} ` +
            `${formatUsd(plan.amountUsd)} ${plan.interval} — ` +
            `${plan.status === "completed" ? "🏁 finished" : "✖️ cancelled"} ` +
            `(${describeDcaCap(plan)})`,
        );
      }
    }
    lines.push(
      "",
      "<i>⏸ Pause-all skips due DCA buys — they're never caught up " +
        "in a burst. Receipts arrive for every buy.</i>",
    );
    keyboard
      .text("➕ New DCA", "dca:new-menu")
      .text("🎯 Limit orders", "menu:limits");
    addNavRow(keyboard);
    const text = clampMessage(lines.join("\n"));
    if (edit) await editOrReply(ctx, text, keyboard);
    else
      await ctx.reply(text, { ...HTML_NO_PREVIEW, reply_markup: keyboard });
  }

  /** Text steps for limit/DCA wizards. True when consumed. */
  async function handleScheduledText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const limitFlow = limitFlows.get(telegramId);
    const dcaFlow = dcaFlows.get(telegramId);
    const flow = limitFlow?.step ? limitFlow : dcaFlow?.step ? dcaFlow : null;
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      limitFlows.delete(telegramId);
      dcaFlows.delete(telegramId);
      await ctx.reply("That timed out — nothing was created.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      limitFlows.delete(telegramId);
      dcaFlows.delete(telegramId);
      await ctx.reply("Cancelled — nothing was created.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    flow.expiresAt = Date.now() + FLOW_TTL_MS;

    if (limitFlow?.step === "target-custom") {
      const parsed = parseTargetUsd(text);
      if (!parsed.ok) {
        await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
        return true;
      }
      limitFlow.targetUsd = parsed.usd;
      limitFlow.step = null;
      await sendLimitSetup(ctx, limitFlow, false);
      return true;
    }
    if (limitFlow?.step === "amount-custom") {
      const parsed = parseCustomAmount(text, config.manualMaxBuyUsd);
      if (!parsed.ok) {
        await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
        return true;
      }
      limitFlow.amountUsd = parsed.usd;
      limitFlow.step = null;
      await sendLimitSetup(ctx, limitFlow, false);
      return true;
    }
    if (dcaFlow?.step === "ca") {
      const ca = detectContractAddress(text);
      if (!ca) {
        await ctx.reply(
          detectEvmAddress(text)
            ? NON_SOLANA_ADDRESS_TEXT
            : "That doesn't look like a Solana contract address. " +
              "Paste the full address, or type <code>cancel</code>.",
          HTML_NO_PREVIEW,
        );
        return true;
      }
      const market = await tokenMarket(ca);
      if (!market.symbol && market.priceUsd === null && market.marketCapUsd === null) {
        await ctx.reply(unknownTokenText(ca), {
          ...HTML_NO_PREVIEW,
          reply_markup: menu(ctx),
        });
        return true;
      }
      dcaFlow.mint = ca;
      dcaFlow.symbol = market.symbol;
      dcaFlow.step = null;
      await sendDcaSetup(ctx, dcaFlow, false);
      return true;
    }
    if (dcaFlow?.step === "amount-custom") {
      const parsed = parseCustomAmount(text, config.manualMaxBuyUsd);
      if (!parsed.ok) {
        await ctx.reply(parsed.reason, HTML_NO_PREVIEW);
        return true;
      }
      dcaFlow.amountUsd = parsed.usd;
      dcaFlow.step = null;
      await sendDcaSetup(ctx, dcaFlow, false);
      return true;
    }
    if (dcaFlow?.step === "cap-custom") {
      const parsed = parseTargetUsd(text);
      if (!parsed.ok || parsed.usd < dcaFlow.amountUsd) {
        await ctx.reply(
          `Type a total cap of at least ${formatUsd(dcaFlow.amountUsd)} ` +
            "(one buy), like <code>250</code>, or <code>cancel</code>.",
          HTML_NO_PREVIEW,
        );
        return true;
      }
      dcaFlow.maxTotalUsd = Math.round(parsed.usd * 100) / 100;
      dcaFlow.maxBuys = null;
      dcaFlow.step = null;
      await sendDcaSetup(ctx, dcaFlow, false);
      return true;
    }
    return false;
  }

  /* ------------------- Follow a wallet (shared) -------------------- */

  /** Follow logic shared by /follow and the menu follow flow. */
  async function followWallet(
    ctx: Context,
    telegramId: string,
    address: string,
  ): Promise<void> {
    if (!isValidSolanaAddress(address)) {
      await ctx.reply(
        "That doesn't look like a valid Solana wallet address. " +
          "Copy the full address and try again: " +
          "<code>/follow &lt;wallet address&gt;</code>",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    const alreadyFollowing = await store.isFollowing(telegramId, address);
    if (!alreadyFollowing && (await store.listFollows(telegramId)).length >= 100) {
      await ctx.reply(
        "You're following 100 wallets already — that's the limit, so " +
          "alerts stay useful. Unfollow some in /following first.",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    const { created } = await store.follow(telegramId, address);
    if (created) scheduleHeliusSync();
    const leader = await store.getLeader(address);
    const rankedNote =
      leader?.score !== null && leader?.score !== undefined
        ? ` They're ranked on the leaderboard (score ${leader.score.toFixed(1)}).`
        : " They're not ranked yet, so double-check you trust this wallet.";
    await ctx.reply(
      (created
        ? `✅ Now following <code>${shortenAddress(address)}</code>.`
        : `You're already following <code>${shortenAddress(address)}</code>.`) +
        rankedNote +
        "\n\nWhen they buy, Pacer will message you here with Copy buttons." +
        (config.heliusApiKey && config.webhookUrl
          ? ""
          : "\n\n⚠️ Heads-up: live watching for manually followed wallets needs webhook sync configured by the operator — alerts for this wallet may not arrive until then."),
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard()
          .text("👥 Following", "menu:following")
          .text("🏠 Main menu", "menu:home"),
      },
    );
  }

  /** Returns true when the text was consumed by the follow flow. */
  async function handleFollowText(
    ctx: Context,
    telegramId: string,
    text: string,
  ): Promise<boolean> {
    const flow = followFlows.get(telegramId);
    if (!flow) return false;
    if (flow.expiresAt < Date.now()) {
      followFlows.delete(telegramId);
      await ctx.reply(
        "That follow timed out. Tap 👀 Follow a wallet in /menu to " +
          "try again, or send <code>/follow &lt;wallet address&gt;</code>.",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return true;
    }
    if (text.trim().toLowerCase() === "cancel") {
      followFlows.delete(telegramId);
      await ctx.reply("Follow cancelled. Nobody new followed.", {
        reply_markup: menu(ctx),
      });
      return true;
    }
    const address = text.trim();
    if (!isValidSolanaAddress(address)) {
      await ctx.reply(
        "That doesn't look like a valid Solana wallet address. Paste " +
          "the full address (it looks like " +
          "<code>7xKz…F4gH</code>, but complete), or type " +
          "<code>cancel</code>.",
        HTML_NO_PREVIEW,
      );
      return true;
    }
    followFlows.delete(telegramId);
    await followWallet(ctx, telegramId, address);
    return true;
  }

  bot.command("start", async (ctx) => {
    const wallet = await ensureUserWallet(ctx);
    const name = ctx.from?.first_name
      ? `, ${escapeHtml(clampLabel(ctx.from.first_name, 24))}`
      : "";
    // Brand-new users get the branded welcome animation above the
    // welcome message; returning users go straight to it. A failed
    // animation send never blocks the welcome.
    await sendWelcomeAnimation(wallet.created, (gif) =>
      ctx.replyWithAnimation(new InputFile(gif, "pacer-welcome.gif")),
    );
    await ctx.reply(welcomeText(name, wallet.pubkey, wallet.created), {
      ...HTML_NO_PREVIEW,
      reply_markup: menu(ctx),
    });
  });

  bot.command("wallet", async (ctx) => {
    await sendWallet(ctx);
  });

  bot.command("help", async (ctx) => {
    await ctx.reply(HELP_TEXT, {
      ...HTML_NO_PREVIEW,
      reply_markup: addNavRow(new InlineKeyboard()),
    });
  });

  // Private admin commands — deliberately NOT in BOT_COMMANDS/menu.
  bot.command("whoami", async (ctx) => {
    const telegramId = ctx.from ? String(ctx.from.id) : "unknown";
    await ctx.reply(
      "🪪 <b>Your Telegram ID</b>\n\n" +
        `<code>${telegramId}</code>\n\n` +
        "<i>Tap to copy. This is how Pacer recognises you.</i>",
      { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
    );
  });

  bot.command("stats", async (ctx) => {
    const telegramId = ctx.from ? String(ctx.from.id) : "";
    if (!isAdmin(config.adminTelegramIds, telegramId)) {
      await ctx.reply(STATS_NOT_AVAILABLE_TEXT, {
        ...HTML_NO_PREVIEW,
        reply_markup: menu(ctx),
      });
      return;
    }
    const stats = await store.getAdminStats();
    await ctx.reply(formatAdminStats(stats), {
      ...HTML_NO_PREVIEW,
      reply_markup: menu(ctx),
    });
  });

  bot.command("menu", async (ctx) => {
    await ensureUser(ctx);
    await ctx.reply("🏃 <b>Pacer</b> — follow the pace-setters. Tap one:", {
      ...HTML_NO_PREVIEW,
      reply_markup: menu(ctx),
    });
  });

  bot.command("leaders", async (ctx) => {
    await sendLeaders(ctx);
  });

  bot.command("top", async (ctx) => {
    await sendTopPacers(ctx);
  });

  bot.command("following", async (ctx) => {
    await sendFollowing(ctx);
  });

  bot.command("follow", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const address = (ctx.match ?? "").trim();
    if (!address) {
      clearAllTextFlows(telegramId);
      followFlows.set(telegramId, { expiresAt: Date.now() + FLOW_TTL_MS });
      await ctx.reply(
        "👀 <b>Follow a wallet</b>\n\n" +
          "Paste the Solana wallet address you want to copy. When " +
          "they buy, Pacer messages you here with Copy buttons.\n\n" +
          "Type <code>cancel</code> anytime to stop.",
        {
          ...HTML_NO_PREVIEW,
          reply_markup: addNavRow(
            new InlineKeyboard()
              .text("🏃 Leaders instead", "menu:leaders")
              .text("✖️ Cancel", "menu:follow-cancel"),
            { home: false },
          ),
        },
      );
      return;
    }
    await followWallet(ctx, telegramId, address);
  });

  bot.command("buy", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const address = detectContractAddress(ctx.match ?? "");
    if (!address && detectEvmAddress(ctx.match ?? "")) {
      await ctx.reply(NON_SOLANA_ADDRESS_TEXT, {
        ...HTML_NO_PREVIEW,
        reply_markup: menu(ctx),
      });
      return;
    }
    if (!address) {
      await ctx.reply(
        "Paste a token's contract address here, or send:\n" +
        "<code>/buy &lt;contract address&gt;</code>",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    if (onCooldown(telegramId, `card:${address}`, 2_000)) {
      await ctx.reply("One moment — fetching that token…");
      return;
    }
    await sendTokenCard(ctx, address);
  });

  bot.command("positions", async (ctx) => {
    await sendPositions(ctx);
  });

  bot.command("limits", async (ctx) => {
    await sendLimitOrders(ctx, false);
  });

  bot.command("dca", async (ctx) => {
    await sendDcaPlans(ctx, false);
  });

  bot.command("history", async (ctx) => {
    await sendHistory(ctx);
  });

  bot.command("settings", async (ctx) => {
    await sendSettings(ctx);
  });

  bot.command("pause", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const current = await store.getUserSettings(telegramId);
    if (current.paused) {
      await ctx.reply(
        "⏸ Already paused — alerts and automation are off. Send /resume to turn them back on.",
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return;
    }
    await applySettings(telegramId, { paused: true });
    await ctx.reply(
      "⏸ <b>Paused.</b> No alerts, <b>all automation stopped</b>. Sell + Withdraw still work. /resume to restart.",
      { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
    );
  });

  bot.command("resume", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const current = await store.getUserSettings(telegramId);
    if (!current.paused) {
      await ctx.reply(
        "▶️ Already resumed — alerts (and any automation you switched on) are live.",
        { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
      );
      return;
    }
    await applySettings(telegramId, { paused: false });
    await ctx.reply(
      "▶️ <b>Resumed.</b> Alerts + your automation are live again.",
      { ...HTML_NO_PREVIEW, reply_markup: addNavRow(new InlineKeyboard()) },
    );
  });

  bot.callbackQuery("menu:home", async (ctx) => {
    await safeAnswer(ctx);
    await ctx
      .editMessageText("🏃 <b>Pacer</b> — follow the pace-setters.", {
        ...HTML_NO_PREVIEW,
        reply_markup: menu(ctx),
      })
      .catch(async () => {
        await ctx.reply("🏃 <b>Pacer</b> — follow the pace-setters.", {
          ...HTML_NO_PREVIEW,
          reply_markup: menu(ctx),
        });
      });
  });

  bot.callbackQuery("menu:trade", async (ctx) => {
    await safeAnswer(ctx);
    await editOrReply(
      ctx,
      "🪙 <b>Trade a token</b>\n\n" +
        "Paste a <b>contract address</b> (CA) — chart + Buy/Sell card in USDC.\n\n" +
        "Example:\n" +
        "<code>DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263</code>",
      addNavRow(new InlineKeyboard()),
    );
  });

  bot.callbackQuery("menu:follow", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    followFlows.set(telegramId, { expiresAt: Date.now() + FLOW_TTL_MS });
    await safeAnswer(ctx);
    await editOrReply(
      ctx,
      "👀 <b>Follow a wallet</b>\n\n" +
        "Paste the Solana wallet address you want to copy. When they " +
        "buy, Pacer messages you here with <b>Copy $10 / $25 / $50</b> " +
        "buttons.\n\n" +
        "No wallet in mind? Tap 🏃 Leaders for proven pace-setters. " +
        "Type <code>cancel</code> anytime to stop.",
      addNavRow(
        new InlineKeyboard()
          .text("🏃 Leaders", "menu:leaders")
          .text("✖️ Cancel", "menu:follow-cancel"),
        { home: false },
      ),
    );
  });

  bot.callbackQuery("menu:follow-cancel", async (ctx) => {
    if (ctx.from) followFlows.delete(String(ctx.from.id));
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(
      ctx,
      "🏃 <b>Pacer</b> — follow the pace-setters. Tap one:",
      menu(ctx),
    );
  });

  bot.callbackQuery(/^menu:pause:(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const target = ctx.match[1] === "on";
    const current = await store.getUserSettings(telegramId);
    if (current.paused === target) {
      await safeAnswer(ctx, target ? "Already paused" : "Already resumed");
      return;
    }
    const next = await applySettings(telegramId, { paused: target });
    const feedback = changeFeedback({
      changed: true,
      toast: next.paused
        ? "⏸ paused — alerts + automation off"
        : "▶️ Resumed",
      confirmation: next.paused
        ? "⏸ <b>Paused</b> — no alerts and all automation stopped until you resume. Selling and withdrawing still work."
        : "▶️ <b>Resumed</b> — alerts and any automation you switched on are live again.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await editOrReply(
      ctx,
      "🏃 <b>Pacer</b> — follow the pace-setters. Tap one:",
      menu(ctx),
    );
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery("menu:wallet", async (ctx) => {
    await safeAnswer(ctx);
    await sendWallet(ctx, true);
  });

  bot.callbackQuery("wallet:refresh", async (ctx) => {
    if (ctx.from && onCooldown(String(ctx.from.id), "refresh", 3_000)) {
      await safeAnswer(ctx, "One moment…");
      return;
    }
    await safeAnswer(ctx, "Refreshing…");
    await sendWallet(ctx, true);
  });

  bot.callbackQuery("menu:help", async (ctx) => {
    await safeAnswer(ctx);
    await editOrReply(ctx, HELP_TEXT, addNavRow(new InlineKeyboard()));
  });

  bot.callbackQuery("menu:leaders", async (ctx) => {
    await safeAnswer(ctx);
    await sendLeaders(ctx, 0, true);
  });

  bot.callbackQuery(/^leaders:page:(\d+)$/, async (ctx) => {
    await safeAnswer(ctx);
    await sendLeaders(ctx, Number(ctx.match[1]), true);
  });

  bot.callbackQuery(/^leader:(.+):(\d+)$/, async (ctx) => {
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    await safeAnswer(ctx);
    await sendLeaderDetail(ctx, wallet, Number(ctx.match[2]));
  });

  bot.callbackQuery("menu:top-pacers", async (ctx) => {
    await safeAnswer(ctx);
    await sendTopPacers(ctx, true);
  });

  bot.callbackQuery("menu:following", async (ctx) => {
    await safeAnswer(ctx);
    await sendFollowing(ctx, true);
  });

  bot.callbackQuery("menu:positions", async (ctx) => {
    if (ctx.from && onCooldown(String(ctx.from.id), "positions", 3_000)) {
      await safeAnswer(ctx, "One moment…");
      return;
    }
    await safeAnswer(ctx);
    await sendPositions(ctx, true);
  });

  bot.callbackQuery("menu:history", async (ctx) => {
    await safeAnswer(ctx);
    await sendHistory(ctx, true);
  });

  bot.callbackQuery(/^follow:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    const already = await store.isFollowing(telegramId, wallet);
    if (!already && (await store.listFollows(telegramId)).length >= 100) {
      await safeAnswer(ctx, "Following 100 wallets — the limit");
      await ctx.reply(
        "You're following 100 wallets already — that's the limit. Unfollow some in /following first.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    const { created } = await store.follow(telegramId, wallet);
    if (created) scheduleHeliusSync();
    await safeAnswer(
      ctx,
      created ? `Following ${shortenAddress(wallet)}` : "Already following",
    );
    await sendFollowing(ctx, true);
  });

  bot.callbackQuery(/^unfollow:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    const removed = await store.unfollow(telegramId, wallet);
    if (removed) scheduleHeliusSync();
    await safeAnswer(
      ctx,
      removed
        ? `Unfollowed ${shortenAddress(wallet)}`
        : "You weren't following that wallet",
    );
    await sendFollowing(ctx, true);
  });

  /* ---------------- Phase 2 automation callbacks ---------------- */

  bot.callbackQuery(/^auto:(.+)$/, async (ctx) => {
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    await safeAnswer(ctx);
    await sendAutomation(ctx, wallet, true);
  });

  bot.callbackQuery(/^autocopy:(.+):(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    const follow = await store.getFollow(telegramId, wallet);
    if (!follow) {
      await safeAnswer(ctx, "Not following that wallet");
      await sendAutomation(ctx, wallet, true);
      return;
    }
    const settings = await store.getUserSettings(telegramId);
    const turningOn = ctx.match[2] === "on";
    if (follow.autoCopy === turningOn) {
      await safeAnswer(ctx, turningOn ? "Already ON" : "Already OFF");
      return;
    }
    const amount = follow.copySizeUsd ?? settings.defaultCopyUsd;
    await store.updateFollowAutomation(telegramId, wallet, {
      autoCopy: turningOn,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: wallet,
        autoCopy: turningOn,
        copySizeUsd: follow.copySizeUsd,
      })
      .catch(() => {});
    const feedback = changeFeedback({
      changed: true,
      toast: turningOn
        ? `🤖 Auto-copy ON · ${formatUsd(amount)}`
        : "Auto-copy OFF",
      confirmation: turningOn
        ? `🤖 <b>Auto-copy is ON</b> for <code>${shortenAddress(wallet)}</code>: ` +
          `when they buy, Pacer will spend <b>${formatUsd(amount)}</b> of your USDC ` +
          `automatically (daily cap $${settings.autoDailyCapUsd}, UTC). ` +
          "You'll get a receipt for every auto trade. ⏸ Pause stops it instantly."
        : `🤖 <b>Auto-copy is OFF</b> for <code>${shortenAddress(wallet)}</code> — ` +
          "you'll just get manual Copy alerts when they buy.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendAutomation(ctx, wallet, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^autosell:(.+):(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    const follow = await store.getFollow(telegramId, wallet);
    if (!follow) {
      await safeAnswer(ctx, "Not following that wallet");
      await sendAutomation(ctx, wallet, true);
      return;
    }
    const turningOn = ctx.match[2] === "on";
    if (follow.autoCopySell === turningOn) {
      await safeAnswer(ctx, turningOn ? "Already ON" : "Already OFF");
      return;
    }
    await store.updateFollowAutomation(telegramId, wallet, {
      autoCopySell: turningOn,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: wallet,
        autoCopySell: turningOn,
      })
      .catch(() => {});
    const feedback = changeFeedback({
      changed: true,
      toast: turningOn ? "🤖 Auto copy-sell ON" : "Auto copy-sell OFF",
      confirmation: turningOn
        ? `🤖 <b>Auto copy-sell is ON</b> for <code>${shortenAddress(wallet)}</code>: ` +
          "when they sell a token you hold, Pacer sells " +
          (follow.autoCopySellPct !== null
            ? `<b>${follow.autoCopySellPct}%</b> of your position (your chosen amount). `
            : "a similar share of yours (Match leader, estimated; half if it can't estimate). ") +
          "Receipt every time; ⏸ Pause stops it."
        : `🤖 <b>Auto copy-sell is OFF</b> for <code>${shortenAddress(wallet)}</code> — ` +
          "you'll just get manual Sell alerts when they sell.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendAutomation(ctx, wallet, true);
    await confirmChange(ctx, feedback);
  });


  bot.callbackQuery(
    /^autosellpct:(.+):(match|25|50|75|100)$/,
    async (ctx) => {
      const telegramId = await ensureUser(ctx);
      const wallet = ctx.match[1]!;
      const pct = ctx.match[2] === "match" ? null : Number(ctx.match[2]);
      if (!isValidSolanaAddress(wallet)) {
        await safeAnswer(ctx, "Invalid wallet.");
        return;
      }
      const follow = await store.getFollow(telegramId, wallet);
      if (!follow) {
        await safeAnswer(ctx, "Not following that wallet");
        await sendAutomation(ctx, wallet, true);
        return;
      }
      const feedback = autoCopySellPctFeedback(
        follow.autoCopySellPct,
        pct,
        wallet,
        follow.autoCopySell,
      );
      await safeAnswer(ctx, feedback.toast);
      if (!feedback.changed) return;
      await store.updateFollowAutomation(telegramId, wallet, {
        autoCopySellPct: pct,
      });
      await store
        .recordEvent(telegramId, "automation_changed", {
          leaderWallet: wallet,
          autoCopySellPct: pct,
        })
        .catch(() => {});
      await sendAutomation(ctx, wallet, true);
      await confirmChange(ctx, feedback);
    },
  );

  bot.callbackQuery(/^autosellcustom:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    autoSellPctFlows.set(telegramId, {
      leaderWallet: wallet,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await ctx.reply(
      `What percent of your position should auto copy-sell sell when ` +
        `<code>${shortenAddress(wallet)}</code> sells?\n\nType a percent ` +
        `between 1 and 100 (e.g. <code>40</code>). Type <code>cancel</code> to stop.`,
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text("✖️ Cancel", "automation:cancel"),
      },
    );
  });

  bot.callbackQuery(/^autoamt:(.+):(10|25|50)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    const amount = Number(ctx.match[2]);
    if (!isValidSolanaAddress(wallet) || amount > config.maxCopyUsd) {
      await safeAnswer(ctx, "Amount not allowed");
      return;
    }
    const follow = await store.getFollow(telegramId, wallet);
    if (!follow) {
      await safeAnswer(ctx, "Not following that wallet");
      return;
    }
    const settings = await store.getUserSettings(telegramId);
    const currentAmount = follow.copySizeUsd ?? settings.defaultCopyUsd;
    const feedback = changeFeedback({
      changed: currentAmount !== amount,
      toast: `Auto-copy amount: ${formatUsd(amount)}`,
      confirmation:
        `🤖 <b>Auto-copy amount set to ${formatUsd(amount)}</b> for ` +
        `<code>${shortenAddress(wallet)}</code>` +
        (follow.autoCopy
          ? " — auto-copy is ON, so their next buy copies at this size."
          : ". Auto-copy is still OFF — turn it on when ready."),
      alreadyToast: `Already ${formatUsd(amount)}`,
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) {
      // Pin the explicit amount silently; effective size unchanged.
      if (follow.copySizeUsd === null) {
        await store.updateFollowAutomation(telegramId, wallet, {
          copySizeUsd: amount,
        });
      }
      return;
    }
    await store.updateFollowAutomation(telegramId, wallet, {
      copySizeUsd: amount,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: wallet,
        copySizeUsd: amount,
      })
      .catch(() => {});
    await sendAutomation(ctx, wallet, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^autodefault:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    const follow = await store.getFollow(telegramId, wallet);
    if (!follow) {
      await safeAnswer(ctx, "Not following that wallet");
      return;
    }
    const settings = await store.getUserSettings(telegramId);
    const feedback = changeFeedback({
      changed: follow.copySizeUsd !== null,
      toast: `Auto-copy uses your default ${formatUsd(settings.defaultCopyUsd)} ⭐`,
      confirmation:
        `⭐ <b>Auto-copy will use your default amount ` +
        `${formatUsd(settings.defaultCopyUsd)}</b> for ` +
        `<code>${shortenAddress(wallet)}</code> — if you change your ` +
        "default in ⚙️ Settings, this follows it.",
      alreadyToast: `Already using your default ${formatUsd(settings.defaultCopyUsd)}`,
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.updateFollowAutomation(telegramId, wallet, {
      copySizeUsd: null,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        leaderWallet: wallet,
        copySizeUsd: null,
      })
      .catch(() => {});
    await sendAutomation(ctx, wallet, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^autocustom:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const wallet = ctx.match[1]!;
    if (!isValidSolanaAddress(wallet)) {
      await safeAnswer(ctx, "Invalid wallet.");
      return;
    }
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    autoAmountFlows.set(telegramId, {
      leaderWallet: wallet,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await ctx.reply(
      `How many dollars should auto-copy spend per buy from ` +
        `<code>${shortenAddress(wallet)}</code>?\n\nType an amount ` +
        `(e.g. <code>15</code> or <code>12.50</code>), between $1 and ` +
        `$${config.maxCopyUsd}. Type <code>cancel</code> to stop.`,
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text("✖️ Cancel", "automation:cancel"),
      },
    );
  });

  bot.callbackQuery("automation:cancel", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    autoAmountFlows.delete(telegramId);
    autoSellPctFlows.delete(telegramId);
    positionRuleFlows.delete(telegramId);
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(ctx, "Cancelled — nothing changed.", menu(ctx));
  });

  bot.callbackQuery(/^tpsl:(\d+)$/, async (ctx) => {
    await safeAnswer(ctx);
    await sendTpSl(ctx, ctx.match[1]!);
  });

  bot.callbackQuery(/^trail:(\d+)$/, async (ctx) => {
    await safeAnswer(ctx);
    await sendTrailing(ctx, ctx.match[1]!);
  });

  bot.callbackQuery(/^tp:(\d+):(50|100|200)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const pct = Number(ctx.match[2]);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed: position.takeProfitPct !== pct,
      toast: `🎯 Take profit +${pct}% set`,
      confirmation:
        `🎯 <b>Take profit set:</b> Pacer will sell all of ` +
        `${tokenLabel(position.tokenSymbol, position.mint)} at <b>+${pct}%</b> ` +
        "and send a receipt. ⏸ Pause stops it.",
      alreadyToast: `Already +${pct}%`,
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.updatePositionAutomation(telegramId, position.id, {
      takeProfitPct: pct,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        positionId: position.id,
        takeProfitPct: pct,
      })
      .catch(() => {});
    await sendTpSl(ctx, position.id);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^sl:(\d+):(20|30|50)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const pct = Number(ctx.match[2]);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed: position.stopLossPct !== pct,
      toast: `🛑 Stop loss -${pct}% set`,
      confirmation:
        `🛑 <b>Stop loss set:</b> Pacer will sell all of ` +
        `${tokenLabel(position.tokenSymbol, position.mint)} at <b>-${pct}%</b> ` +
        "and send a receipt. ⏸ Pause stops it.",
      alreadyToast: `Already -${pct}%`,
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.updatePositionAutomation(telegramId, position.id, {
      stopLossPct: pct,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        positionId: position.id,
        stopLossPct: pct,
      })
      .catch(() => {});
    await sendTpSl(ctx, position.id);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^(tp|sl)custom:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const kind = ctx.match[1] as "tp" | "sl";
    const position = await ownedOpenPosition(telegramId, ctx.match[2]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    positionRuleFlows.set(telegramId, {
      positionId: position.id,
      kind,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await ctx.reply(
      kind === "tp"
        ? "🎯 Sell all at what profit %? Type a number like <code>75</code> (1–1000), or <code>cancel</code>."
        : "🛑 Sell all at what loss %? Type a number like <code>25</code> (1–95), or <code>cancel</code>.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text("✖️ Cancel", "automation:cancel"),
      },
    );
  });

  bot.callbackQuery(/^tpslclear:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed:
        position.takeProfitPct !== null || position.stopLossPct !== null,
      toast: "TP/SL cleared",
      confirmation:
        `✖️ <b>Take profit / stop loss cleared</b> for ` +
        `${tokenLabel(position.tokenSymbol, position.mint)} — Pacer won't ` +
        "auto-sell it on profit/loss anymore.",
      alreadyToast: "Already cleared",
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.updatePositionAutomation(telegramId, position.id, {
      takeProfitPct: null,
      stopLossPct: null,
    });
    await sendTpSl(ctx, position.id);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^trailset:(\d+):(10|20|30)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const pct = Number(ctx.match[2]);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed: position.trailingPct !== pct,
      toast: `📉 Trailing sell -${pct}% armed`,
      confirmation:
        `📉 <b>Trailing sell armed:</b> Pacer will sell all of ` +
        `${tokenLabel(position.tokenSymbol, position.mint)} on a ` +
        `<b>-${pct}% drop from its peak</b> and send a receipt. ⏸ Pause stops it.`,
      alreadyToast: `Already -${pct}%`,
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return; // re-tap must not reset the peak
    // Arm the peak at the current value so the drop is measured
    // from here (monitor raises it as the position grows).
    const value = await positionValueUsd(position).catch(() => null);
    await store.updatePositionAutomation(telegramId, position.id, {
      trailingPct: pct,
      peakValueUsd: value,
    });
    await store
      .recordEvent(telegramId, "automation_changed", {
        positionId: position.id,
        trailingPct: pct,
      })
      .catch(() => {});
    await sendTrailing(ctx, position.id);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^trailclear:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed: position.trailingPct !== null,
      toast: "Trailing sell cleared",
      confirmation:
        `✖️ <b>Trailing sell cleared</b> for ` +
        `${tokenLabel(position.tokenSymbol, position.mint)}.`,
      alreadyToast: "Already cleared",
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.updatePositionAutomation(telegramId, position.id, {
      trailingPct: null,
      peakValueUsd: null,
    });
    await sendTrailing(ctx, position.id);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^autoclear:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const position = await ownedOpenPosition(telegramId, ctx.match[1]!);
    if (!position) {
      await safeAnswer(ctx, "Position not found");
      return;
    }
    const feedback = changeFeedback({
      changed:
        position.takeProfitPct !== null ||
        position.stopLossPct !== null ||
        position.trailingPct !== null,
      toast: "Automation cleared for this position",
      confirmation:
        `✖️ <b>Automation cleared</b> for ` +
        `${tokenLabel(position.tokenSymbol, position.mint)} — no TP/SL/trailing rules armed.`,
      alreadyToast: "Already cleared",
    });
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return;
    await store.clearPositionAutomation(position.id);
    await store
      .recordEvent(telegramId, "automation_changed", {
        positionId: position.id,
        cleared: true,
      })
      .catch(() => {});
    await sendPositions(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery("menu:settings", async (ctx) => {
    await safeAnswer(ctx);
    await sendSettings(ctx, true);
  });

  bot.callbackQuery(/^settings:alerts:(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const target = ctx.match[1] === "on";
    const current = await store.getUserSettings(telegramId);
    if (current.alertsEnabled === target) {
      await safeAnswer(ctx, target ? "Already ON" : "Already OFF");
      return;
    }
    const next = await applySettings(telegramId, { alertsEnabled: target });
    const feedback = changeFeedback({
      changed: true,
      toast: next.alertsEnabled ? "🔔 Alerts ON" : "🔕 Alerts OFF",
      confirmation: next.alertsEnabled
        ? "✅ <b>Alerts on</b> — you'll get copy, profit/loss and deposit alerts."
        : "🔕 <b>Alerts off</b> — copy alerts muted. Manual trading still works, and armed TP/SL/trailing rules still execute with receipts.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendSettings(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^settings:pause:(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const target = ctx.match[1] === "on";
    const current = await store.getUserSettings(telegramId);
    if (current.paused === target) {
      await safeAnswer(ctx, target ? "Already paused" : "Already resumed");
      return;
    }
    const next = await applySettings(telegramId, { paused: target });
    const feedback = changeFeedback({
      changed: true,
      toast: next.paused ? "⏸ paused" : "▶️ Resumed",
      confirmation: next.paused
        ? "⏸ <b>Paused</b> — no alerts and all automation stopped until you resume. Selling and withdrawing still work."
        : "▶️ <b>Resumed</b> — alerts and any automation you switched on are live again.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendSettings(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^settings:leaderboard-name:(on|off)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const target = ctx.match[1] === "on";
    const current = await store.getUserSettings(telegramId);
    if (current.showNameOnLeaderboard === target) {
      await safeAnswer(ctx, target ? "Already ON" : "Already OFF");
      return;
    }
    const next = await applySettings(telegramId, {
      showNameOnLeaderboard: target,
    });
    const feedback = changeFeedback({
      changed: true,
      toast: next.showNameOnLeaderboard
        ? "🏆 Your name will show on Top Pacers"
        : "🏆 Name hidden — shortened wallet only",
      confirmation: next.showNameOnLeaderboard
        ? "🏆 <b>Name on leaderboard: ON</b> — your Telegram name shows next to your realized profit on Top Pacers."
        : "🏆 <b>Name on leaderboard: OFF</b> — you appear as a shortened wallet, private by default.",
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendSettings(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^settings:size:(10|25|50)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const size = Number(ctx.match[1]);
    const current = await store.getUserSettings(telegramId);
    const feedback = defaultCopyAmountFeedback(current.defaultCopyUsd, size);
    if (feedback.changed) {
      await applySettings(telegramId, { defaultCopyUsd: size });
    }
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return; // re-tap: toast only, no spam
    await sendSettings(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery("settings:custom-size", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    defaultSizeFlows.set(telegramId, {
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await ctx.reply(
      "✏️ <b>Custom default copy amount</b>\n\n" +
        "Type how many dollars copy alerts should lead with " +
        `(e.g. <code>37</code> or <code>12.50</code>), between $1 and ` +
        `$${config.maxCopyUsd}. Type <code>cancel</code> to stop.`,
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard()
          .text("⬅️ Back to Settings", "menu:settings")
          .text("✖️ Cancel", "settings:custom-cancel"),
      },
    );
  });

  bot.callbackQuery("settings:custom-cancel", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    defaultSizeFlows.delete(telegramId);
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(
      ctx,
      "Cancelled — default copy amount unchanged.",
      menu(ctx),
    );
  });

  bot.callbackQuery(/^settings:cap:(50|100|250)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const cap = Number(ctx.match[1]);
    const current = await store.getUserSettings(telegramId);
    const feedback = changeFeedback({
      changed: current.autoDailyCapUsd !== cap,
      toast: `🤖 Auto-copy daily cap: $${cap}/day`,
      confirmation:
        `🤖 <b>Auto-copy daily cap set to $${cap}/day</b> (UTC) — ` +
        "auto-copy won't spend more than that in a day across all leaders.",
      alreadyToast: `Already $${cap}/day`,
    });
    if (feedback.changed) {
      await applySettings(telegramId, { autoDailyCapUsd: cap });
    }
    await safeAnswer(ctx, feedback.toast);
    if (!feedback.changed) return; // re-tap: toast only
    await sendSettings(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery("settings:share", async (ctx) => {
    await safeAnswer(ctx);
    await sendShareSettings(ctx, true);
  });

  bot.callbackQuery(
    /^settings:share:(wallet|profit|pct|entry):(on|off)$/,
    async (ctx) => {
      const telegramId = await ensureUser(ctx);
      const toggle = ctx.match[1] as ShareToggle;
      const target = ctx.match[2] === "on";
      const current = await store.getUserSettings(telegramId);
      const currentValue =
        toggle === "wallet"
          ? current.shareShowWallet
          : toggle === "profit"
            ? current.shareShowProfitUsd
            : toggle === "pct"
              ? current.shareShowPct
              : current.shareShowEntryCurrent;
      if (currentValue === target) {
        await safeAnswer(ctx, target ? "Already ON" : "Already OFF");
        return;
      }
      const { options, blocked } = nextShareOptions(
        shareOptionsFromSettings(current, null),
        toggle,
      );
      if (blocked) {
        await safeAnswer(ctx, "Keep at least $ or % on");
        return;
      }
      const patch: Partial<UserSettings> =
        toggle === "wallet"
          ? { shareShowWallet: options.showWallet }
          : toggle === "profit"
            ? { shareShowProfitUsd: options.showProfitUsd }
            : toggle === "pct"
              ? { shareShowPct: options.showPct }
              : { shareShowEntryCurrent: options.showEntryCurrent };
      await applySettings(telegramId, patch);
      const labels: Record<ShareToggle, [string, string]> = {
        wallet: [
          "👛 <b>Wallet on share cards: ON</b> — your shortened Pacer wallet will show on cards.",
          "👛 <b>Wallet on share cards: OFF</b> — cards won't show your wallet.",
        ],
        profit: [
          "💵 <b>$ profit on share cards: ON</b>.",
          "💵 <b>$ profit on share cards: OFF</b> — the % is the headline.",
        ],
        pct: [
          "📈 <b>% on share cards: ON</b>.",
          "📈 <b>% on share cards: OFF</b> — the $ profit becomes the headline.",
        ],
        entry: [
          "↔️ <b>Entry → current on share cards: ON</b>.",
          "↔️ <b>Entry → current on share cards: OFF</b>.",
        ],
      };
      const nowOn =
        toggle === "wallet"
          ? options.showWallet
          : toggle === "profit"
            ? options.showProfitUsd
            : toggle === "pct"
              ? options.showPct
              : options.showEntryCurrent;
      const feedback = changeFeedback({
        changed: true,
        toast: nowOn ? "📸 Share option ON" : "📸 Share option OFF",
        confirmation: labels[toggle][nowOn ? 0 : 1],
        alreadyToast: "Already set",
      });
      await safeAnswer(ctx, feedback.toast);
      await sendShareSettings(ctx, true);
      await confirmChange(ctx, feedback);
    },
  );

  bot.callbackQuery("alert:hold", async (ctx) => {
    await safeAnswer(ctx, "Holding. Pacer keeps watching.");
    // Action taken: retire the alert buttons, leave only Close.
    await ctx
      .editMessageReplyMarkup({ reply_markup: closeKeyboard() })
      .catch(() => {});
  });

  // ✖️ Close on any sub-screen: delete that message (private chat
  // only — enforced by middleware — so it's always the tapper's own).
  bot.callbackQuery("nav:close", async (ctx) => {
    await safeAnswer(ctx, "Closed");
    await ctx.deleteMessage().catch(() => {});
  });

  /* ------------------------- Withdraw callbacks ----------------------- */

  bot.callbackQuery("wallet:withdraw", async (ctx) => {
    await safeAnswer(ctx);
    await startWithdraw(ctx, true);
  });

  bot.callbackQuery("wd:back", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    withdrawFlows.delete(telegramId);
    await safeAnswer(ctx);
    await startWithdraw(ctx, true);
  });

  bot.callbackQuery(/^wd:asset:(USDC|SOL)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const asset = ctx.match[1] as WithdrawAsset;
    sweepExpiredFlows();
    clearAllTextFlows(telegramId);
    withdrawFlows.set(telegramId, {
      id: randomUUID(),
      step: "address",
      asset,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await editOrReply(
      ctx,
      `Paste the Solana address to send <b>${asset}</b> to ` +
        "(your Phantom or other wallet — Receive → copy address).\n\n" +
        "Double-check it: withdrawals can't be undone. " +
        "Type <code>cancel</code> anytime to stop.",
      new InlineKeyboard()
        .text("⬅️ Back", "wd:back")
        .text("✖️ Cancel", "wd:cancel"),
    );
  });

  bot.callbackQuery(/^wd:all:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = withdrawFlows.get(telegramId);
    await safeAnswer(ctx);
    if (
      !flow ||
      flow.id !== ctx.match[1] ||
      flow.step !== "amount" ||
      !flow.destination ||
      flow.expiresAt < Date.now()
    ) {
      await ctx.reply(
        "That withdrawal expired. Start again from /wallet → Withdraw.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await handleWithdrawAll(ctx, telegramId, flow.asset, flow.destination);
  });

  bot.callbackQuery("wd:cancel", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    withdrawFlows.delete(telegramId);
    for (const [id, pending] of pendingWithdrawals) {
      if (pending.userTelegramId === telegramId) pendingWithdrawals.delete(id);
    }
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(
      ctx,
      "Withdrawal cancelled. Nothing was sent.",
      menu(ctx),
    );
  });

  bot.callbackQuery(/^wd:confirm:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const intentId = ctx.match[1]!;
    const pending = pendingWithdrawals.get(intentId);
    if (
      !pending ||
      pending.userTelegramId !== telegramId ||
      pending.expiresAt < Date.now()
    ) {
      pendingWithdrawals.delete(intentId);
      await safeAnswer(ctx, "Expired");
      await ctx.reply(
        "That confirmation expired for safety. Start again from /wallet → Withdraw.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await safeAnswer(ctx, "Sending…");
    const progress = await ctx.reply("⏳ Sending your withdrawal…", {
      ...HTML_NO_PREVIEW,
    });
    const result = await withdrawer
      .execute({
        userTelegramId: telegramId,
        asset: pending.asset,
        amountBaseUnits: pending.amountBaseUnits,
        destination: pending.destination,
        intentId,
      })
      .catch(() => ({
        ok: false as const,
        code: "unknown_outcome" as const,
        reason:
          "Something went wrong while sending. Check /wallet balance " +
          "before trying again, so you don't withdraw twice.",
      }));
    if (result.ok) {
      pendingWithdrawals.delete(intentId);
      const amount = formatBaseUnits(
        pending.amountBaseUnits,
        assetDecimals(pending.asset),
      );
      await finishProgress(
        ctx,
        progress,
        `✅ <b>Withdrawal sent</b>\n\n` +
          `Amount: <b>${amount} ${pending.asset}</b>\n` +
          `To: <code>${pending.destination}</code>\n\n` +
          `<a href="${solscanTxUrl(result.signature)}">View transaction on Solscan</a>`,
        menu(ctx),
      );
    } else {
      // Keep the confirmation alive for a definite failure so the user
      // can fix the cause (e.g. top up SOL) and tap Confirm again;
      // unknown outcomes must start a fresh withdrawal instead.
      if (result.code === "unknown_outcome") {
        pendingWithdrawals.delete(intentId);
      }
      await finishProgress(
        ctx,
        progress,
        `⚠️ ${escapeHtml(result.reason)}`,
        menu(ctx),
      );
    }
  });

  /* -------------------------- Export key ------------------------------ */

  bot.callbackQuery("wallet:export", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    sweepExpiredFlows();
    const nonce = randomUUID();
    exportNonces.set(telegramId, {
      nonce,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    await safeAnswer(ctx);
    await editOrReply(
      ctx,
      "🔑 <b>Export private key — read this first</b>\n\n" +
        "Anyone with this key can take <b>everything</b> in the wallet.\n\n" +
        "• Pacer will <b>never</b> ask for it — anyone asking is a scammer.\n" +
        "• Only export to import into your own wallet app.\n" +
        "• The key message auto-deletes in ~60 seconds.\n\n" +
        "Still want it?",
      new InlineKeyboard()
        .text("⚠️ I understand, show key", `export:confirm:${nonce}`)
        .row()
        .text("⬅️ Back", "menu:wallet")
        .text("✖️ Cancel", "export:cancel"),
    );
  });

  bot.callbackQuery("export:cancel", async (ctx) => {
    if (ctx.from) exportNonces.delete(String(ctx.from.id));
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(
      ctx,
      "Export cancelled. Your key stays locked in Pacer.",
      menu(ctx),
    );
  });

  // 🗑 Delete now on the exported-key message.
  bot.callbackQuery(DELETE_EXPORT_CALLBACK, async (ctx) => {
    const telegramId = ctx.from ? String(ctx.from.id) : "";
    const entry = exportedKeyMessages.get(telegramId);
    const allowed = isExportDeleteAllowed(
      entry,
      telegramId,
      ctx.chat?.id,
      ctx.callbackQuery?.message?.message_id,
    );
    if (!allowed) {
      await safeAnswer(ctx, "That button isn't yours to use.");
      return;
    }
    exportedKeyMessages.delete(telegramId);
    await safeAnswer(ctx, "Deleted 🗑");
    await ctx.deleteMessage().catch(() => {});
  });

  bot.callbackQuery(/^export:confirm:(.+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const entry = exportNonces.get(telegramId);
    exportNonces.delete(telegramId); // one-time, whatever happens next
    if (!entry || entry.nonce !== ctx.match[1] || entry.expiresAt < Date.now()) {
      await safeAnswer(ctx, "Expired");
      await ctx.reply(
        "That export confirmation expired for safety. Start again from " +
          "/wallet → Export key.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    if (Date.now() - (lastExportAt.get(telegramId) ?? 0) < 60_000) {
      await safeAnswer(ctx, "Slow down");
      await ctx.reply(
        "You exported your key less than a minute ago. Wait a moment " +
          "before exporting again — this protects your wallet.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    const wallet = await store.getWalletByUser(telegramId);
    if (!wallet) {
      await safeAnswer(ctx, "No wallet yet");
      await ctx.reply("You don't have a Pacer wallet yet — send /start first.", {
        reply_markup: menu(ctx),
      });
      return;
    }
    await safeAnswer(ctx);
    const secret = decryptSecret(
      wallet.encryptedSecret,
      config.walletMasterKey,
      wallet.pubkey,
    );
    let keyText: string;
    try {
      const keypair = await Keypair.fromSecretKey(secret);
      if (keypair.publicKey.toBase58() !== wallet.pubkey) {
        await ctx.reply(
          "⚠️ Export stopped: the stored key doesn't match your wallet address. Nothing was shown — contact the operator.",
          { reply_markup: menu(ctx) },
        );
        return;
      }
      keyText = base58Encode(new Uint8Array(secret));
    } finally {
      secret.fill(0);
    }
    const sent = await ctx.reply(
      "🔑 Your Pacer wallet private key (tap to copy):\n" +
        `<code>${keyText}</code>\n\n` +
        "Copy it now — this message <b>auto-deletes in 60 seconds</b>. " +
        "Import it into Phantom (Add wallet → Import private key), then " +
        "tap 🗑 Delete now. Never share it with anyone — including " +
        "anyone claiming to be Pacer.",
      { ...HTML_NO_PREVIEW, reply_markup: exportKeyKeyboard() },
    );
    exportedKeyMessages.set(telegramId, {
      userTelegramId: telegramId,
      chatId: sent.chat.id,
      messageId: sent.message_id,
    });
    lastExportAt.set(telegramId, Date.now());
    await store
      .recordEvent(telegramId, "key_exported", { pubkey: wallet.pubkey })
      .catch(() => {});
    // Best-effort auto-delete; never fail the flow if Telegram refuses.
    const timer = setTimeout(() => {
      exportedKeyMessages.delete(telegramId);
      ctx.api.deleteMessage(sent.chat.id, sent.message_id).catch(() => {});
    }, 60_000);
    timer.unref?.();
  });

  // Copy-alert buttons: real execution through the Vibed terminal.
  // Expiry + idempotency guards live in the executor/store, so a
  // double-tap can never double-buy.
  bot.callbackQuery(
    /^alert:copy:(\d+):(\d+(?:\.\d{1,2})?)$/,
    async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const alertId = ctx.match[1]!;
    const sizeUsd = Number(ctx.match[2]);
    // Never trust the callback amount alone: it must be a standard
    // size or exactly the user's saved default, within the cap.
    const userSettings = await store.getUserSettings(telegramId);
    const allowed =
      [10, 25, 50].includes(sizeUsd) ||
      Math.abs(sizeUsd - userSettings.defaultCopyUsd) < 0.005;
    if (!allowed || sizeUsd < 1 || sizeUsd > config.maxCopyUsd) {
      await safeAnswer(ctx, "That copy amount isn't available");
      await ctx.reply(
        "⚠️ That copy amount isn't one of your sizes anymore. " +
          "Use the buttons on a fresh alert, or set your default in ⚙️ Settings.",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    if (!executor.enabled) {
      await safeAnswer(ctx, "Trading not switched on yet");
      await ctx.reply(
        "📝 Honest heads-up: trading isn't switched on yet, so " +
          "<b>no trade was placed</b> and no money moved. Once it's live, " +
          "this same button will place the trade for real.",
        { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
      );
      return;
    }
    await safeAnswer(ctx, `Copying $${sizeUsd}…`);
    const progress = await ctx.reply(
      `⏳ Copying <b>$${sizeUsd}</b>… getting a quote and placing the trade.`,
      HTML_NO_PREVIEW,
    );
    const stopTyping = pulseChatAction(ctx, "typing");
    const result = await executor
      .executeCopy({ userTelegramId: telegramId, alertId, sizeUsd })
      .catch(() => ({
        ok: false as const,
        code: "unknown_outcome" as const,
        reason:
          "Something went wrong mid-trade. Check /positions before " +
          "tapping Copy again, so you don't buy twice.",
      }))
      .finally(stopTyping);
    if (result.ok) {
      const name = tokenLabel(result.symbol, result.position.mint);
      const feeLine =
        result.feeUsd !== null
          ? `\nFee: <b>${formatUsd(result.feeUsd)}</b>`
          : "";
      await finishProgress(
        ctx,
        progress,
        `✅ <b>Copied ${name}</b>\n\n` +
          `Spent: <b>${formatUsd(result.usd)}</b> ${icon("usdc")} USDC${feeLine}\n\n` +
          `<a href="${solscanTxUrl(result.signature)}">View transaction on Solscan</a>\n\n` +
          "/positions anytime.",
        new InlineKeyboard()
          .text(
            "🔴 Sell 50%",
            `sell:${result.position.id}:50:${result.position.tokensBaseUnits}`,
          )
          .text(
            "🔴 Sell all",
            `sell:${result.position.id}:100:${result.position.tokensBaseUnits}`,
          )
          .row()
          .text("📸 Share card", `share:buy:${result.trade.id}`)
          .text("📊 Positions", "menu:positions")
          .text("🏠 Main menu", "menu:home"),
      );
    } else {
      await finishProgress(
        ctx,
        progress,
        `⚠️ ${escapeHtml(result.reason)}`,
        menu(ctx),
      );
    }
  });

  // Sell buttons from /positions, copy confirmations (sell:) and
  // paste-CA token cards (msell:, recorded as manual). The snapshot
  // amount in the callback data makes double-taps collapse to one sell,
  // and the executor verifies the position belongs to the tapper.
  async function handleSellTap(
    ctx: Context,
    source: "copy" | "manual",
  ): Promise<void> {
    const telegramId = await ensureUser(ctx);
    // Both sell patterns capture (positionId, percent, snapshot).
    const match = ctx.match as RegExpMatchArray;
    const positionId = match[1]!;
    const percent = Number(match[2]);
    const snapshotBaseUnits = match[3]!;
    if (!executor.enabled) {
      await safeAnswer(ctx, "Trading not switched on yet");
      await ctx.reply(
        "Trading isn't switched on yet, so nothing was sold.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await safeAnswer(ctx, "Selling…");
    const progress = await ctx.reply("⏳ Selling… placing the trade.", {
      ...HTML_NO_PREVIEW,
    });
    const stopTyping = pulseChatAction(ctx, "typing");
    const result = await executor
      .executeSell({
        userTelegramId: telegramId,
        positionId,
        percent,
        snapshotBaseUnits,
        source,
      })
      .catch(() => ({
        ok: false as const,
        code: "unknown_outcome" as const,
        reason:
          "Something went wrong mid-sell. Check /positions before " +
          "selling again, so you don't sell twice.",
      }))
      .finally(stopTyping);
    if (result.ok) {
      const name = tokenLabel(result.symbol, result.position.mint);
      const pnlLine =
        result.realizedPnlUsd !== null
          ? `\nRealized: ${pnlEmoji(result.realizedPnlUsd)} <b>${formatSignedUsd(result.realizedPnlUsd)}</b>`
          : "";
      const leftLine =
        result.position.status === "open"
          ? "\n\nPosition still open — /positions for the rest."
          : "\n\nPosition closed. 🏁";
      await finishProgress(
        ctx,
        progress,
        `✅ <b>Sold ${percent === 100 ? "all" : percent + "%"} of ${name}</b>\n\n` +
          `Received: <b>${formatUsd(result.usd)}</b> ${icon("usdc")} USDC${pnlLine}${leftLine}\n\n` +
          `<a href="${solscanTxUrl(result.signature)}">View transaction on Solscan</a>`,
        result.realizedPnlUsd !== null
          ? addNavRow(
              new InlineKeyboard().text(
                "📸 Share PnL",
                `share:sell:${result.trade.id}`,
              ),
            )
          : menu(ctx),
      );
    } else {
      await finishProgress(
        ctx,
        progress,
        `⚠️ ${escapeHtml(result.reason)}`,
        menu(ctx),
      );
    }
  }

  bot.callbackQuery(/^sell:(\d+):(25|50|100):(\d+)$/, (ctx) =>
    handleSellTap(ctx, "copy"),
  );
  bot.callbackQuery(/^msell:(\d+):(25|50|100):(\d+)$/, (ctx) =>
    handleSellTap(ctx, "manual"),
  );

  /* ---------------- Share cards (PnL + buy receipt) ----------------
   * Leading-bots-style PNG cards from real position/trade data only.
   * Ownership checked on every tap; price unavailable = plain
   * message, never a card with invented numbers. */
  async function sendShareCard(
    ctx: Context,
    svg: string,
    caption: string,
  ): Promise<void> {
    const stopUpload = pulseChatAction(ctx, "upload_photo");
    try {
      const png = renderCardPng(svg);
      await ctx.replyWithPhoto(new InputFile(png, "pacer-card.png"), {
        caption,
        parse_mode: "HTML",
        reply_markup: addNavRow(new InlineKeyboard()),
      });
    } finally {
      stopUpload();
    }
  }

  bot.callbackQuery(/^share:pnl:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    if (onCooldown(telegramId, "share", 3_000)) {
      await safeAnswer(ctx, "One moment…");
      return;
    }
    const position = await store.getPositionById(ctx.match[1]!);
    if (!isShareOwner(position, telegramId) || !position) {
      await safeAnswer(ctx, "Not your position");
      return;
    }
    if (position.status !== "open") {
      await safeAnswer(ctx, "Position closed — use the sell receipt card");
      return;
    }
    const value = await positionValueUsd(position).catch(() => null);
    if (value === null) {
      await safeAnswer(ctx, "Price unavailable");
      await ctx.reply(
        "📸 Price unavailable right now, so no card yet — try again " +
          "in a moment. Pacer never puts invented numbers on a card.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await safeAnswer(ctx, "Making your card…");
    const shareSettings = await store.getUserSettings(telegramId);
    const shareWallet = shareSettings.shareShowWallet
      ? (await store.getWalletByUser(telegramId))?.pubkey ?? null
      : null;
    await sendShareCard(
      ctx,
      pnlCardSvg(
        {
          symbol: position.tokenSymbol,
          mint: position.mint,
          costUsd: position.costUsd,
          valueUsd: value,
          realized: false,
        },
        shareOptionsFromSettings(shareSettings, shareWallet),
      ),
      "📸 Your PnL card. " +
        "Follow the pace-setters: @PacerTradeBot",
    );
  });

  bot.callbackQuery(/^share:(buy|sell):(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    if (onCooldown(telegramId, "share", 3_000)) {
      await safeAnswer(ctx, "One moment…");
      return;
    }
    const kind = ctx.match[1]!;
    const trade = await store.getTradeById(ctx.match[2]!);
    if (!isShareOwner(trade, telegramId) || !trade) {
      await safeAnswer(ctx, "Not your trade");
      return;
    }
    const position = (await store.listOpenPositions(telegramId)).find(
      (pos) => pos.mint === trade.mint,
    );
    const symbol =
      position?.tokenSymbol ??
      (await enrichToken(trade.mint).catch(() => null))?.symbol ??
      null;
    if (kind === "buy") {
      if (trade.side !== "buy" || trade.status !== "confirmed" || trade.usdIn === null) {
        await safeAnswer(ctx, "Card unavailable");
        return;
      }
      let leaderWallet: string | null = null;
      if (trade.source === "copy" && trade.sourceAlertId) {
        const alert = await store.getAlert(trade.sourceAlertId).catch(() => null);
        const leaderTrade = alert
          ? await store.getLeaderTrade(alert.leaderTradeId).catch(() => null)
          : null;
        leaderWallet = leaderTrade?.leaderWallet ?? null;
      }
      await safeAnswer(ctx, "Making your card…");
      const shareSettings = await store.getUserSettings(telegramId);
      const shareWallet = shareSettings.shareShowWallet
        ? (await store.getWalletByUser(telegramId))?.pubkey ?? null
        : null;
      await sendShareCard(
        ctx,
        buyCardSvg(
          {
            symbol,
            mint: trade.mint,
            usd: trade.usdIn,
            source: trade.source,
            leaderWallet,
          },
          shareOptionsFromSettings(shareSettings, shareWallet),
        ),
        "📸 Your trade card. " +
          "Follow the pace-setters: @PacerTradeBot",
      );
      return;
    }
    // Realized PnL card from a sell receipt: cost = proceeds - realized.
    if (
      trade.side !== "sell" ||
      trade.status !== "confirmed" ||
      trade.usdIn === null ||
      trade.realizedPnlUsd === null
    ) {
      await safeAnswer(ctx, "Card unavailable");
      return;
    }
    await safeAnswer(ctx, "Making your card…");
    const shareSettings = await store.getUserSettings(telegramId);
    const shareWallet = shareSettings.shareShowWallet
      ? (await store.getWalletByUser(telegramId))?.pubkey ?? null
      : null;
    await sendShareCard(
      ctx,
      pnlCardSvg(
        {
          symbol,
          mint: trade.mint,
          costUsd: trade.usdIn - trade.realizedPnlUsd,
          valueUsd: trade.usdIn,
          realized: true,
        },
        shareOptionsFromSettings(shareSettings, shareWallet),
      ),
      "📸 Your PnL card. " +
        "Follow the pace-setters: @PacerTradeBot",
    );
  });

  /* ---------------- Branded chart card (token card 📈) ----------------
   * Real candles from the Vibed terminal API only. Bound to the
   * token-card intent (ownership + expiry), rate-limited; fewer
   * than two valid candles = plain unavailable message. */
  bot.callbackQuery(
    /^chart:([0-9a-f-]{36}):(1h|4h|1D)$/,
    async (ctx) => {
      const telegramId = await ensureUser(ctx);
      const intent = cardIntentFor(ctx.match[1]!, telegramId);
      if (!intent) {
        await safeAnswer(ctx, "Card expired — paste the address again");
        return;
      }
      const timeframe = ctx.match[2] as ChartTimeframe;
      if (onCooldown(telegramId, `chart:${ctx.match[1]}:${timeframe}`, 3_000)) {
        await safeAnswer(ctx, "One moment…");
        return;
      }
      const gate = cardGate.claim(telegramId);
      const latest = () => cardGate.isLatest(telegramId, gate);
      const stopUpload = pulseChatAction(ctx, "upload_photo");
      const mint = intent.mint;
      const [vibedToken, dex] = await Promise.all([
        vibed ? vibed.token(mint).catch(() => null) : Promise.resolve(null),
        enrichToken(mint).catch(() => null),
      ]);
      await safeAnswer(ctx, "Drawing chart…");
      const sent = await sendChartPhoto(
        ctx,
        mint,
        ctx.match[1]!,
        timeframe,
        {
          symbol: vibedToken?.symbol ?? dex?.symbol ?? null,
          name: vibedToken?.name ?? dex?.name ?? null,
          priceUsd: vibedToken?.priceUsd ?? dex?.priceUsd ?? null,
          priceChange24hPct: dex?.priceChange24hPct ?? null,
          marketCapUsd: vibedToken?.mcapUsd ?? dex?.marketCapUsd ?? null,
          liquidityUsd: dex?.liquidityUsd ?? null,
          pairAddress: dex?.pairAddress ?? null,
        },
        true,
        latest,
      )
        .catch(() => false)
        .finally(stopUpload);
      if (!sent && latest()) {
        await ctx.reply(
          "📈 Chart unavailable for this token right now — it may be " +
            "too new or have no trades in this window yet. Try another " +
            "timeframe, or 🌐 Full chart on the token card.",
          { ...HTML_NO_PREVIEW, reply_markup: menu(ctx) },
        );
      }
    },
  );

  /* ----------------- Paste-CA token card callbacks ------------------ */

  bot.callbackQuery(
    /^mkt:buy:([0-9a-f-]{36}):(\d+(?:\.\d{1,2})?)$/,
    async (ctx) => {
      const telegramId = await ensureUser(ctx);
      const intent = cardIntentFor(ctx.match[1]!, telegramId);
      if (!intent) {
        await safeAnswer(ctx, "Card expired");
        await ctx.reply(
          "That token card expired (or isn't yours). Paste the contract " +
            "address again for a fresh card.",
          { reply_markup: menu(ctx) },
        );
        return;
      }
      const sizeUsd = Number(ctx.match[2]);
      // Standard size or exactly the saved default, within caps —
      // never trust the callback amount alone.
      const userSettings = await store.getUserSettings(telegramId);
      const allowed =
        [10, 25, 50].includes(sizeUsd) ||
        Math.abs(sizeUsd - userSettings.defaultCopyUsd) < 0.005;
      if (!allowed || sizeUsd < 1 || sizeUsd > config.manualMaxBuyUsd) {
        await safeAnswer(ctx, "That buy amount isn't available");
        return;
      }
      await safeAnswer(ctx, `Buying ${formatUsd(sizeUsd)}…`);
      await runManualBuy(
        ctx,
        telegramId,
        intent.mint,
        sizeUsd,
        `${ctx.match[1]}:${sizeUsd}`,
      );
    },
  );

  bot.callbackQuery(/^mkt:custom:([0-9a-f-]{36})$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const intent = cardIntentFor(ctx.match[1]!, telegramId);
    if (!intent) {
      await safeAnswer(ctx, "Card expired");
      await ctx.reply(
        "That token card expired (or isn't yours). Paste the contract " +
          "address again for a fresh card.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    clearAllTextFlows(telegramId);
    manualFlows.set(telegramId, {
      id: randomUUID(),
      mint: intent.mint,
      expiresAt: Date.now() + FLOW_TTL_MS,
    });
    await safeAnswer(ctx);
    await ctx.reply(
      `How many dollars of <code>${intent.mint}</code> do you want to buy?\n\n` +
        `Type an amount (e.g. <code>75</code> or <code>12.50</code>), ` +
        `between $1 and $${config.manualMaxBuyUsd}. ` +
        "Type <code>cancel</code> anytime to stop.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text(
          "✖️ Cancel",
          "manual:cancel",
        ),
      },
    );
  });

  bot.callbackQuery(/^mkt:refresh:([0-9a-f-]{36})$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const intent = cardIntentFor(ctx.match[1]!, telegramId);
    if (!intent) {
      await safeAnswer(ctx, "Card expired");
      await ctx.reply(
        "That token card expired (or isn't yours). Paste the contract " +
          "address again for a fresh card.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    if (onCooldown(telegramId, "card-refresh", 3_000)) {
      await safeAnswer(ctx, "One moment…");
      return;
    }
    await safeAnswer(ctx, "Refreshing…");
    await sendTokenCard(ctx, intent.mint, true);
  });

  bot.callbackQuery("manual:cancel", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    manualFlows.delete(telegramId);
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(
      ctx,
      "Custom buy cancelled. Nothing was bought.",
      menu(ctx),
    );
  });

  /* ------------- Phase 3: limit buys + DCA callbacks ------------- */

  bot.callbackQuery("menu:limits", async (ctx) => {
    await safeAnswer(ctx);
    await sendLimitOrders(ctx, true);
  });

  bot.callbackQuery("menu:dca", async (ctx) => {
    await safeAnswer(ctx);
    await sendDcaPlans(ctx, true);
  });

  bot.callbackQuery(/^limit:new:([0-9a-f-]{36})$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const intent = cardIntentFor(ctx.match[1]!, telegramId);
    if (!intent) {
      await safeAnswer(ctx, "Card expired");
      await ctx.reply(
        "That token card expired (or isn't yours). Paste the contract " +
          "address again for a fresh card.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    const [market, settings] = await Promise.all([
      tokenMarket(intent.mint),
      store.getUserSettings(telegramId),
    ]);
    if (market.marketCapUsd === null && market.priceUsd === null) {
      await safeAnswer(ctx, "No market data");
      await ctx.reply(
        "🎯 I can't set a limit buy without a current price/mcap for " +
          "that token. Try again in a moment.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    clearOtherFlows(telegramId);
    dcaFlows.delete(telegramId);
    const flow: LimitFlow = {
      mint: intent.mint,
      symbol: market.symbol,
      currentMcapUsd: market.marketCapUsd,
      currentPriceUsd: market.priceUsd,
      targetKind: null,
      targetUsd: null,
      amountUsd: Math.min(settings.defaultCopyUsd, config.manualMaxBuyUsd),
      expiryDays: 7,
      step: null,
      expiresAt: Date.now() + FLOW_TTL_MS,
    };
    limitFlows.set(telegramId, flow);
    await safeAnswer(ctx);
    await sendLimitSetup(ctx, flow, true);
  });

  bot.callbackQuery(/^limit:preset:(20|50)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from the token card");
      return;
    }
    // Refetch: a preset off a stale mcap is a target the user never saw.
    const market = await tokenMarket(flow.mint).catch(() => null);
    if (!market || market.marketCapUsd === null) {
      await safeAnswer(ctx, "Market data unavailable — try again");
      return;
    }
    if (liveLimitFlow(telegramId) !== flow) {
      await safeAnswer(ctx, "Start again from the token card");
      return;
    }
    flow.currentMcapUsd = market.marketCapUsd;
    flow.currentPriceUsd = market.priceUsd;
    flow.symbol = market.symbol ?? flow.symbol;
    const pct = Number(ctx.match[1]);
    flow.targetKind = "mcap";
    flow.targetUsd =
      Math.round(flow.currentMcapUsd * (1 - pct / 100) * 100) / 100;
    flow.step = null;
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, `Target: mcap ≤ ${formatUsd(flow.targetUsd)}`);
    await sendLimitSetup(ctx, flow, true);
  });

  bot.callbackQuery(/^limit:custom:(mcap|price)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from the token card");
      return;
    }
    flow.targetKind = ctx.match[1] as "mcap" | "price";
    flow.step = "target-custom";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx);
    await ctx.reply(
      flow.targetKind === "mcap"
        ? `🎯 Buy ${tokenLabel(flow.symbol, flow.mint)} when its market ` +
          `cap falls to…? Type a target like <code>850k</code> or ` +
          `<code>1.2m</code>` +
          (flow.currentMcapUsd !== null
            ? ` (now ${formatUsd(flow.currentMcapUsd)})`
            : "") +
          ", or <code>cancel</code>."
        : `🎯 Buy ${tokenLabel(flow.symbol, flow.mint)} when its price ` +
          `falls to…? Type a target like <code>0.00042</code>` +
          (flow.currentPriceUsd !== null
            ? ` (now ${formatPriceUsd(flow.currentPriceUsd)})`
            : "") +
          ", or <code>cancel</code>.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text(
          "✖️ Cancel",
          "limit:cancel-flow",
        ),
      },
    );
  });

  bot.callbackQuery(/^limit:amt:(10|25|50)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    const amount = Number(ctx.match[1]);
    if (!flow || amount > config.manualMaxBuyUsd) {
      await safeAnswer(ctx, "Amount not available");
      return;
    }
    flow.amountUsd = amount;
    flow.step = null;
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, `Spend ${formatUsd(amount)}`);
    await sendLimitSetup(ctx, flow, true);
  });

  bot.callbackQuery("limit:amt-custom", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from the token card");
      return;
    }
    flow.step = "amount-custom";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx);
    await ctx.reply(
      `How many dollars should this limit buy spend? Type an amount ` +
        `(e.g. <code>40</code>), between $1 and $${config.manualMaxBuyUsd}, ` +
        "or <code>cancel</code>.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text(
          "✖️ Cancel",
          "limit:cancel-flow",
        ),
      },
    );
  });

  bot.callbackQuery(/^limit:exp:(1|7|30)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from the token card");
      return;
    }
    flow.expiryDays = Number(ctx.match[1]) as 1 | 7 | 30;
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(
      ctx,
      flow.expiryDays === 1 ? "Expires in 24h" : `Expires in ${flow.expiryDays} days`,
    );
    await sendLimitSetup(ctx, flow, true);
  });

  bot.callbackQuery("limit:cancel-flow", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    limitFlows.delete(telegramId);
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(ctx, "🎯 Limit buy cancelled — nothing was created.", menu(ctx));
  });

  bot.callbackQuery("limit:confirm", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveLimitFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Timed out — start again");
      await sendLimitOrders(ctx, true);
      return;
    }
    if (flow.targetKind === null || flow.targetUsd === null) {
      await safeAnswer(ctx, "Pick a target first 🎯");
      return;
    }
    if (flow.amountUsd < 1 || flow.amountUsd > config.manualMaxBuyUsd) {
      await safeAnswer(ctx, "Amount not allowed");
      return;
    }
    // Claim the flow synchronously BEFORE any await: a double-tap
    // second handler then finds no flow and creates nothing.
    limitFlows.delete(telegramId);
    const pending = (await store.listLimitOrders(telegramId, 50)).filter(
      (o) => o.status === "pending" || o.status === "executing",
    );
    if (pending.length >= MAX_PENDING_LIMITS) {
      if (!limitFlows.has(telegramId)) limitFlows.set(telegramId, flow);
      await safeAnswer(ctx, "Too many open limit orders");
      await ctx.reply(
        `🎯 You already have ${MAX_PENDING_LIMITS} open limit orders — ` +
          "cancel some in 🎯 Limit orders before adding more.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await ensureUserWallet(ctx);
    const order = await store.createLimitOrder({
      userTelegramId: telegramId,
      mint: flow.mint,
      tokenSymbol: flow.symbol,
      targetKind: flow.targetKind,
      targetUsd: flow.targetUsd,
      amountUsd: flow.amountUsd,
      expiresAt: new Date(Date.now() + flow.expiryDays * 86_400_000),
    });
    await store
      .recordEvent(telegramId, "limit_created", {
        orderId: order.id,
        mint: order.mint,
        targetKind: order.targetKind,
        targetUsd: order.targetUsd,
        amountUsd: order.amountUsd,
      })
      .catch(() => {});
    const settings = await store.getUserSettings(telegramId);
    const feedback = changeFeedback({
      changed: true,
      toast: "🎯 Limit buy created",
      confirmation:
        `🎯 <b>Limit buy set:</b> Pacer will buy ` +
        `<b>${formatUsd(order.amountUsd)}</b> of ` +
        `${tokenLabel(order.tokenSymbol, order.mint)} when ` +
        `<b>${describeLimitTarget(order)}</b>, until ` +
        `${formatWhenUtc(order.expiresAt)}. Receipt when it fills; ` +
        "⏸ Pause stops it executing." +
        (settings.paused
          ? "\n⏸ You're paused right now, so it won't execute until you resume."
          : ""),
      alreadyToast: "Already created",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendLimitOrders(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^limit:cancel:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const order = await store.getLimitOrder(ctx.match[1]!);
    const cancelled =
      order !== null &&
      (await store.cancelLimitOrder(telegramId, order.id));
    if (!cancelled) {
      await safeAnswer(ctx, "Already handled — nothing to cancel");
      return;
    }
    await store
      .recordEvent(telegramId, "limit_cancelled", { orderId: order.id })
      .catch(() => {});
    const feedback = changeFeedback({
      changed: true,
      toast: "🎯 Limit buy cancelled",
      confirmation:
        `✖️ <b>Limit buy cancelled</b> — ${tokenLabel(order.tokenSymbol, order.mint)} ` +
        `${formatUsd(order.amountUsd)} @ ${describeLimitTarget(order)} ` +
        "will not be bought.",
      alreadyToast: "Already cancelled",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendLimitOrders(ctx, true);
    await confirmChange(ctx, feedback);
  });

  async function startDcaFlow(
    ctx: Context,
    telegramId: string,
    mint: string | null,
    symbol: string | null,
  ): Promise<void> {
    clearOtherFlows(telegramId);
    limitFlows.delete(telegramId);
    const flow: DcaFlow = {
      mint,
      symbol,
      amountUsd: 10,
      interval: "daily",
      maxTotalUsd: 100,
      maxBuys: null,
      startNow: false,
      step: mint ? null : "ca",
      expiresAt: Date.now() + FLOW_TTL_MS,
    };
    dcaFlows.set(telegramId, flow);
    if (!mint) {
      await editOrReply(
        ctx,
        "🔁 <b>New DCA plan</b>\n\nPaste the token's <b>contract " +
          "address</b> (CA) and Pacer will set up automatic buys — " +
          "daily or weekly, up to a cap you choose.\n\n" +
          "Type <code>cancel</code> anytime to stop.",
        addNavRow(
          new InlineKeyboard().text("✖️ Cancel", "dca:cancel-flow"),
          { home: false },
        ),
      );
      return;
    }
    await sendDcaSetup(ctx, flow, true);
  }

  bot.callbackQuery("dca:new-menu", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    await safeAnswer(ctx);
    await startDcaFlow(ctx, telegramId, null, null);
  });

  bot.callbackQuery(/^dca:new:([0-9a-f-]{36})$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const intent = cardIntentFor(ctx.match[1]!, telegramId);
    if (!intent) {
      await safeAnswer(ctx, "Card expired");
      await ctx.reply(
        "That token card expired (or isn't yours). Paste the contract " +
          "address again for a fresh card.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    const market = await tokenMarket(intent.mint);
    await safeAnswer(ctx);
    await startDcaFlow(ctx, telegramId, intent.mint, market.symbol);
  });

  bot.callbackQuery(/^dca:amt:(5|10|25)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    const amount = Number(ctx.match[1]);
    if (!flow || amount > config.manualMaxBuyUsd) {
      await safeAnswer(ctx, "Amount not available");
      return;
    }
    flow.amountUsd = amount;
    flow.step = flow.mint ? null : "ca";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, `${formatUsd(amount)} per buy`);
    await sendDcaSetup(ctx, flow, true);
  });

  bot.callbackQuery("dca:amt-custom", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.step = "amount-custom";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx);
    await ctx.reply(
      `How many dollars per DCA buy? Type an amount (e.g. ` +
        `<code>15</code>), between $1 and $${config.manualMaxBuyUsd}, ` +
        "or <code>cancel</code>.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text(
          "✖️ Cancel",
          "dca:cancel-flow",
        ),
      },
    );
  });

  bot.callbackQuery(/^dca:int:(daily|weekly)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.interval = ctx.match[1] as "daily" | "weekly";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, flow.interval === "daily" ? "Daily" : "Weekly");
    await sendDcaSetup(ctx, flow, true);
  });

  bot.callbackQuery(/^dca:cap-total:(50|100)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.maxTotalUsd = Number(ctx.match[1]);
    flow.maxBuys = null;
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, `Cap: ${formatUsd(flow.maxTotalUsd)} total`);
    await sendDcaSetup(ctx, flow, true);
  });

  bot.callbackQuery(/^dca:cap-buys:(10)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.maxBuys = Number(ctx.match[1]);
    flow.maxTotalUsd = null;
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx, `Cap: ${flow.maxBuys} buys`);
    await sendDcaSetup(ctx, flow, true);
  });

  bot.callbackQuery("dca:cap-custom", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.step = "cap-custom";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(ctx);
    await ctx.reply(
      `Stop after how much total spent? Type a dollar cap like ` +
        `<code>250</code> (at least one ${formatUsd(flow.amountUsd)} buy), ` +
        "or <code>cancel</code>.",
      {
        ...HTML_NO_PREVIEW,
        reply_markup: new InlineKeyboard().text(
          "✖️ Cancel",
          "dca:cancel-flow",
        ),
      },
    );
  });

  bot.callbackQuery(/^dca:start:(now|next)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Start again from 🔁 DCA plans");
      return;
    }
    flow.startNow = ctx.match[1] === "now";
    flow.expiresAt = Date.now() + FLOW_TTL_MS;
    await safeAnswer(
      ctx,
      flow.startNow ? "First buy within ~1 minute" : "First buy next interval",
    );
    await sendDcaSetup(ctx, flow, true);
  });

  bot.callbackQuery("dca:cancel-flow", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    dcaFlows.delete(telegramId);
    await safeAnswer(ctx, "Cancelled");
    await editOrReply(ctx, "🔁 DCA setup cancelled — nothing was created.", menu(ctx));
  });

  bot.callbackQuery("dca:confirm", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const flow = liveDcaFlow(telegramId);
    if (!flow) {
      await safeAnswer(ctx, "Timed out — start again");
      await sendDcaPlans(ctx, true);
      return;
    }
    if (!flow.mint) {
      await safeAnswer(ctx, "Paste a contract address first");
      return;
    }
    if (flow.amountUsd < 1 || flow.amountUsd > config.manualMaxBuyUsd) {
      await safeAnswer(ctx, "Amount not allowed");
      return;
    }
    if (
      flow.maxTotalUsd !== null &&
      flow.maxTotalUsd < flow.amountUsd
    ) {
      await safeAnswer(ctx, "Cap is below one buy — raise it");
      return;
    }
    dcaFlows.delete(telegramId); // claim before awaits (double-tap safe)
    const live = (await store.listDcaPlans(telegramId, 50)).filter(
      (p) => p.status === "active" || p.status === "paused",
    );
    if (live.length >= MAX_LIVE_DCA_PLANS) {
      if (!dcaFlows.has(telegramId)) dcaFlows.set(telegramId, flow);
      await safeAnswer(ctx, "Too many DCA plans");
      await ctx.reply(
        `🔁 You already have ${MAX_LIVE_DCA_PLANS} live DCA plans — ` +
          "cancel some in 🔁 DCA plans before adding more.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await ensureUserWallet(ctx);
    const nextRunAt = flow.startNow
      ? new Date()
      : new Date(
          Date.now() +
            (flow.interval === "daily" ? 86_400_000 : 604_800_000),
        );
    const plan = await store.createDcaPlan({
      userTelegramId: telegramId,
      mint: flow.mint,
      tokenSymbol: flow.symbol,
      amountUsd: flow.amountUsd,
      interval: flow.interval,
      maxTotalUsd: flow.maxTotalUsd,
      maxBuys: flow.maxBuys,
      nextRunAt,
    });
    await store
      .recordEvent(telegramId, "dca_created", {
        planId: plan.id,
        mint: plan.mint,
        amountUsd: plan.amountUsd,
        interval: plan.interval,
      })
      .catch(() => {});
    const settings = await store.getUserSettings(telegramId);
    const feedback = changeFeedback({
      changed: true,
      toast: "🔁 DCA plan created",
      confirmation:
        `🔁 <b>DCA plan set:</b> buy <b>${formatUsd(plan.amountUsd)}</b> of ` +
        `${tokenLabel(plan.tokenSymbol, plan.mint)} ` +
        `<b>${plan.interval === "daily" ? "every day" : "every week"}</b>, ` +
        `cap: <b>${describeDcaCap(plan)}</b>. First buy: ` +
        `<b>${flow.startNow ? "within about a minute" : formatWhenUtc(nextRunAt)}</b>. ` +
        "Receipt every buy; ⏸ Pause-all skips due buys (never caught up)." +
        (settings.paused
          ? "\n⏸ You're paused right now, so due buys will be skipped until you resume."
          : ""),
      alreadyToast: "Already created",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendDcaPlans(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^dca:(pause|resume|cancel):(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const action = ctx.match[1] as "pause" | "resume" | "cancel";
    const plan = await store.getDcaPlan(ctx.match[2]!);
    if (!plan || plan.userTelegramId !== telegramId) {
      await safeAnswer(ctx, "Plan not found");
      return;
    }
    const nextRunAt =
      action === "resume"
        ? new Date(
            Date.now() +
              (plan.interval === "daily" ? 86_400_000 : 604_800_000),
          )
        : undefined;
    const updated = await store.setDcaPlanStatus(
      telegramId,
      plan.id,
      action === "pause"
        ? "paused"
        : action === "resume"
          ? "active"
          : "cancelled",
      nextRunAt,
    );
    if (!updated) {
      await safeAnswer(
        ctx,
        action === "pause"
          ? "Already paused"
          : action === "resume"
            ? "Already active"
            : "Already handled",
      );
      return;
    }
    await store
      .recordEvent(telegramId, action === "cancel" ? "dca_cancelled" : `dca_${action}d`, { planId: plan.id })
      .catch(() => {});
    const name = tokenLabel(plan.tokenSymbol, plan.mint);
    const feedback = changeFeedback({
      changed: true,
      toast:
        action === "pause"
          ? "🔁 DCA paused"
          : action === "resume"
            ? "🔁 DCA resumed"
            : "🔁 DCA cancelled",
      confirmation:
        action === "pause"
          ? `⏸ <b>DCA paused</b> — ${name} buys are on hold. Resume anytime in 🔁 DCA plans; missed buys won't be caught up.`
          : action === "resume"
            ? `▶️ <b>DCA resumed</b> — next ${name} buy: <b>${formatWhenUtc(nextRunAt!)}</b>. Missed buys aren't caught up.`
            : `✖️ <b>DCA cancelled</b> — no more automatic ${name} buys. Your position stays as it is.`,
      alreadyToast: "Already set",
    });
    await safeAnswer(ctx, feedback.toast);
    await sendDcaPlans(ctx, true);
    await confirmChange(ctx, feedback);
  });

  bot.callbackQuery(/^alert:skip:(\d+)$/, async (ctx) => {
    const telegramId = await ensureUser(ctx);
    const outcome = await store.skipAlert(ctx.match[1]!, telegramId);
    await safeAnswer(
      ctx,
      outcome === "skipped" ? "Skipped" : "Already handled",
    );
    if (outcome === "skipped") {
      await ctx
        .editMessageReplyMarkup({ reply_markup: closeKeyboard() })
        .catch(() => {});
    }
  });

  bot.command("cancel", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    withdrawFlows.delete(telegramId);
    manualFlows.delete(telegramId);
    followFlows.delete(telegramId);
    autoAmountFlows.delete(telegramId);
    autoSellPctFlows.delete(telegramId);
    positionRuleFlows.delete(telegramId);
    defaultSizeFlows.delete(telegramId);
    limitFlows.delete(telegramId);
    dcaFlows.delete(telegramId);
    exportNonces.delete(telegramId);
    for (const [id, pending] of pendingWithdrawals) {
      if (pending.userTelegramId === telegramId) pendingWithdrawals.delete(id);
    }
    await ctx.reply("Cancelled. Nothing was sent.", {
      reply_markup: menu(ctx),
    });
  });

  bot.on("message:text", async (ctx) => {
    const telegramId = await ensureUser(ctx);
    if (!ctx.message.text.startsWith("/")) {
      // Flow state wins: a CA pasted mid-withdraw is a destination
      // address, and a number typed mid-custom-buy is an amount —
      // neither may be hijacked by paste-CA detection.
      if (await handleScheduledText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleFollowText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleWithdrawText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleManualText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleAutoAmountText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleAutoSellPctText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handlePositionRuleText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      if (await handleDefaultSizeText(ctx, telegramId, ctx.message.text)) {
        return;
      }
      const ca = detectContractAddress(ctx.message.text);
      if (ca) {
        if (onCooldown(telegramId, `card:${ca}`, 2_000)) {
          await ctx.reply("One moment — fetching that token…");
          return;
        }
        await sendTokenCard(ctx, ca);
        return;
      }
      if (detectEvmAddress(ctx.message.text)) {
        await ctx.reply(NON_SOLANA_ADDRESS_TEXT, {
          ...HTML_NO_PREVIEW,
          reply_markup: menu(ctx),
        });
        return;
      }
    }
    if (ctx.message.text.startsWith("/")) {
      await ctx.reply(
        "I don't know that command yet. Try /menu, /leaders, /wallet, " +
          "/buy or /help — or just paste a contract address to trade it.",
        { reply_markup: menu(ctx) },
      );
      return;
    }
    await ctx.reply(
      "🏃 Pacer works with buttons and commands — or paste any token's " +
        "contract address to trade it. Tap below, or send /help.",
      { reply_markup: menu(ctx) },
    );
  });

  bot.on("message", async (ctx) => {
    await ctx.reply(
      "🏃 Pacer works with buttons and commands. Tap one below, or send /help.",
      { reply_markup: menu(ctx) },
    );
  });

  // Any button we don't recognise (e.g. from an older bot version):
  // answer the tap instead of leaving it spinning forever.
  bot.on("callback_query:data", async (ctx) => {
    await safeAnswer(ctx, "That button is from an older version — send /start.");
  });

  // Global error handler: plain words to the user, no internals leaked.
  // Log the error type + update kind only — never messages, which can
  // contain secrets or connection strings.
  bot.catch(async (err) => {
    const kind = err.ctx.callbackQuery
      ? "callback"
      : err.ctx.message
        ? "message"
        : "update";
    console.error(
      `Bot error (${err.error?.constructor?.name ?? "unknown"}) on ${kind}`,
    );
    if (err.ctx.callbackQuery) {
      await safeAnswer(err.ctx, "Something went wrong — see message below.");
    }
    try {
      await err.ctx.reply(
        "⚠️ Something went wrong on our side. If you just tapped Copy, " +
          "Sell or Withdraw, check /positions or /wallet before retrying, " +
          "so you don't act twice. Otherwise send /start.",
        { reply_markup: menu(err.ctx) },
      );
    } catch {
      // If even the apology fails, there is nothing safe left to do.
    }
  });

  return bot;
}

export const BOT_COMMANDS = [
  { command: "menu", description: "🏠 Main menu — every Pacer button" },
  { command: "start", description: "🏃 Start Pacer and get your trading wallet" },
  { command: "wallet", description: "👛 Your wallet, balance and deposit address" },
  { command: "leaders", description: "🏃 Proven traders + 🧾 receipts" },
  { command: "top", description: "🏆 Top Pacers — realized profit board" },
  { command: "follow", description: "👀 Follow a wallet: /follow <address>" },
  { command: "buy", description: "🪙 Trade a token: /buy <contract address>" },
  { command: "following", description: "👥 Wallets you follow" },
  { command: "positions", description: "📊 Your open positions with Sell buttons" },
  { command: "limits", description: "🎯 Limit buy orders" },
  { command: "dca", description: "🔁 DCA plans (daily/weekly auto-buys)" },
  { command: "history", description: "🧾 Past trades and receipts" },
  { command: "settings", description: "⚙️ Copy size, auto cap, alerts, pause" },
  { command: "pause", description: "⏸ Pause alerts + all automation" },
  { command: "resume", description: "▶️ Resume alerts" },
  { command: "cancel", description: "✖️ Cancel what you're doing" },
  { command: "help", description: "❓ How Pacer works, fees and risks" },
];
