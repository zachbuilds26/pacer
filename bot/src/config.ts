/**
 * Environment configuration.
 *
 * Secrets (BOT_TOKEN, WALLET_MASTER_KEY, DATABASE_URL, WEBHOOK_SECRET) are
 * only ever read from the environment. They are never logged, never put in
 * error messages, and never committed to the repo.
 */

/** USDC mint on Solana mainnet (6 decimals). */
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const DEFAULT_SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";

export interface Config {
  botToken: string;
  /** 32-byte AES-256 master key, decoded from base64. */
  walletMasterKey: Buffer;
  /** Absent = in-memory dev store (wallets do NOT persist). */
  databaseUrl: string | undefined;
  solanaRpcUrl: string;
  port: number;
  /** Full public webhook URL, e.g. https://pacer.up.railway.app/webhook */
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
  /** Shared secret Helius sends back on webhook calls. Unset = webhook route rejects everything. */
  heliusWebhookSecret: string | undefined;
  /** For registering/managing the Helius webhook later. Not used to receive events. */
  heliusApiKey: string | undefined;
  solanaTrackerApiKey: string | undefined;
  birdeyeApiKey: string | undefined;
  /** Leader buys below this USD size don't trigger copy alerts. */
  minLeaderBuyUsd: number;
  /** Optional JSON file of seed leaders (see leaders.example.json). */
  leadersFile: string | undefined;
  /** Vibed terminal publishable key (pk_term_…). Absent = trading disabled. */
  vibedTerminalKey: string | undefined;
  vibedTerminalBaseUrl: string;
  /** Safety cap on a single copy trade, USD. Default 100. */
  maxCopyUsd: number;
  /** Safety cap on a single manual (paste-CA) buy, USD. Default 1000. */
  manualMaxBuyUsd: number;
  /** How often the position/deposit monitor runs. Default 60. */
  positionCheckSeconds: number;
  /** Deposit-received notifications on/off. Default on. */
  depositWatch: boolean;
  /** Max withdrawals per user per hour. Default 5. */
  withdrawMaxPerHour: number;
  /** Premium custom-emoji icons (CUSTOM_EMOJI=on). Default off.
   * Requires the bot owner's Telegram Premium to render; see icons.ts. */
  customEmoji?: boolean;
  /** Telegram IDs allowed to use private /stats. Empty = nobody. */
  adminTelegramIds: string[];
}

export const DEFAULT_VIBED_TERMINAL_BASE_URL =
  "https://vibed.cards/api/v1/terminal";

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function parseMasterKey(raw: string): Buffer {
  const key = Buffer.from(raw.trim(), "base64");
  // Buffer.from is lenient about invalid base64, so also check the length
  // and that re-encoding round-trips (ignoring padding differences).
  const roundTrips =
    key.toString("base64").replace(/=+$/, "") ===
    raw.trim().replace(/=+$/, "");
  if (key.length !== 32 || !roundTrips) {
    throw new ConfigError(
      "WALLET_MASTER_KEY is not valid. It must be a base64-encoded 32-byte key. " +
        "Generate one with: openssl rand -base64 32",
    );
  }
  return key;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
  const missing: string[] = [];
  if (!env.BOT_TOKEN?.trim()) missing.push("BOT_TOKEN");
  if (!env.WALLET_MASTER_KEY?.trim()) missing.push("WALLET_MASTER_KEY");
  if (env.WEBHOOK_URL?.trim() && !env.WEBHOOK_SECRET?.trim()) {
    missing.push("WEBHOOK_SECRET (required when WEBHOOK_URL is set)");
  }
  if (env.WEBHOOK_URL?.trim() && !env.DATABASE_URL?.trim()) {
    missing.push("DATABASE_URL (required when WEBHOOK_URL is set)");
  }
  if (missing.length > 0) {
    throw new ConfigError(
      `Pacer cannot start. Missing environment variable(s): ${missing.join(", ")}. ` +
        "Set them in your shell or in Railway > Variables. See .env.example.",
    );
  }

  const portRaw = env.PORT?.trim();
  const port = portRaw ? Number(portRaw) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("PORT must be a whole number between 1 and 65535.");
  }

  const minBuyRaw = env.MIN_LEADER_BUY_USD?.trim();
  const minLeaderBuyUsd = minBuyRaw ? Number(minBuyRaw) : 200;
  if (
    !Number.isFinite(minLeaderBuyUsd) ||
    minLeaderBuyUsd < 0 ||
    minLeaderBuyUsd > 100_000
  ) {
    throw new ConfigError(
      "MIN_LEADER_BUY_USD must be a number between 0 and 100000.",
    );
  }

  const maxCopyRaw = env.MAX_COPY_USD?.trim();
  const maxCopyUsd = maxCopyRaw ? Number(maxCopyRaw) : 100;
  if (!Number.isFinite(maxCopyUsd) || maxCopyUsd < 1 || maxCopyUsd > 10_000) {
    throw new ConfigError("MAX_COPY_USD must be a number between 1 and 10000.");
  }

  const manualMaxRaw = env.MANUAL_MAX_BUY_USD?.trim();
  const manualMaxBuyUsd = manualMaxRaw ? Number(manualMaxRaw) : 1000;
  if (
    !Number.isFinite(manualMaxBuyUsd) ||
    manualMaxBuyUsd < 1 ||
    manualMaxBuyUsd > 10_000
  ) {
    throw new ConfigError(
      "MANUAL_MAX_BUY_USD must be a number between 1 and 10000.",
    );
  }

  const checkRaw = env.POSITION_CHECK_SECONDS?.trim();
  const positionCheckSeconds = checkRaw ? Number(checkRaw) : 60;
  if (
    !Number.isInteger(positionCheckSeconds) ||
    positionCheckSeconds < 10 ||
    positionCheckSeconds > 3600
  ) {
    throw new ConfigError(
      "POSITION_CHECK_SECONDS must be a whole number between 10 and 3600.",
    );
  }

  const depositWatchRaw = env.DEPOSIT_WATCH?.trim().toLowerCase();
  if (
    depositWatchRaw &&
    !["on", "off", "true", "false", "1", "0"].includes(depositWatchRaw)
  ) {
    throw new ConfigError("DEPOSIT_WATCH must be on or off.");
  }
  const depositWatch = !["off", "false", "0"].includes(depositWatchRaw ?? "on");

  const customEmojiRaw = env.CUSTOM_EMOJI?.trim().toLowerCase();
  if (
    customEmojiRaw &&
    !["on", "off", "true", "false", "1", "0"].includes(customEmojiRaw)
  ) {
    throw new ConfigError("CUSTOM_EMOJI must be on or off.");
  }
  const customEmoji = ["on", "true", "1"].includes(customEmojiRaw ?? "off");

  const adminRaw = env.ADMIN_TELEGRAM_IDS?.trim();
  const adminTelegramIds = adminRaw
    ? [...new Set(adminRaw.split(",").map((v) => v.trim()).filter(Boolean))]
    : [];
  if (adminTelegramIds.some((id) => !/^\d+$/.test(id))) {
    throw new ConfigError(
      "ADMIN_TELEGRAM_IDS must be comma-separated numeric Telegram IDs " +
        "(send /whoami to the bot to get yours).",
    );
  }

  const withdrawRaw = env.WITHDRAW_MAX_PER_HOUR?.trim();
  const withdrawMaxPerHour = withdrawRaw ? Number(withdrawRaw) : 5;
  if (
    !Number.isInteger(withdrawMaxPerHour) ||
    withdrawMaxPerHour < 1 ||
    withdrawMaxPerHour > 100
  ) {
    throw new ConfigError(
      "WITHDRAW_MAX_PER_HOUR must be a whole number between 1 and 100.",
    );
  }

  // Fail fast on malformed values instead of failing mysteriously later.
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(env.BOT_TOKEN!.trim())) {
    throw new ConfigError(
      "BOT_TOKEN doesn't look like a Telegram bot token (digits, a colon, " +
        "then letters). Copy it again from @BotFather.",
    );
  }
  const webhookUrl = env.WEBHOOK_URL?.trim() || undefined;
  if (webhookUrl && !isHttpsUrl(webhookUrl)) {
    throw new ConfigError("WEBHOOK_URL must be a full https:// URL.");
  }
  if (webhookUrl && new URL(webhookUrl).pathname !== "/webhook") {
    throw new ConfigError(
      "WEBHOOK_URL path must be exactly /webhook (e.g. " +
        "https://your-app.up.railway.app/webhook) — that is the only " +
        "route the bot serves for Telegram updates.",
    );
  }
  const databaseUrl = env.DATABASE_URL?.trim() || undefined;
  if (databaseUrl) {
    let parsedDb: URL | null = null;
    try { parsedDb = new URL(databaseUrl); } catch { parsedDb = null; }
    if (
      !parsedDb ||
      (parsedDb.protocol !== "postgres:" &&
        parsedDb.protocol !== "postgresql:") ||
      !parsedDb.hostname
    ) {
      throw new ConfigError(
        "DATABASE_URL must be a postgres:// or postgresql:// connection URL.",
      );
    }
  }
  const heliusSecret = env.HELIUS_WEBHOOK_SECRET?.trim() || undefined;
  if (heliusSecret && heliusSecret.length < 16) {
    throw new ConfigError(
      "HELIUS_WEBHOOK_SECRET is too short — use at least 16 characters " +
        "(generate one with: openssl rand -hex 32).",
    );
  }
  if (env.NODE_ENV === "production" && !env.DATABASE_URL?.trim()) {
    throw new ConfigError(
      "DATABASE_URL is required in production — without it wallets " +
        "would vanish on restart. Add Postgres and reference its " +
        "DATABASE_URL.",
    );
  }
  const webhookSecret = env.WEBHOOK_SECRET?.trim() || undefined;
  if (webhookSecret && !/^[A-Za-z0-9_-]{16,256}$/.test(webhookSecret)) {
    throw new ConfigError(
      "WEBHOOK_SECRET must be 16-256 characters of letters, numbers, " +
        "- or _. Generate one with: openssl rand -hex 32",
    );
  }
  const solanaRpcUrl = env.SOLANA_RPC_URL?.trim() || DEFAULT_SOLANA_RPC_URL;
  if (!isHttpUrl(solanaRpcUrl)) {
    throw new ConfigError("SOLANA_RPC_URL must be a full http(s):// URL.");
  }
  const vibedTerminalKey = env.VIBED_TERMINAL_KEY?.trim() || undefined;
  if (vibedTerminalKey && !vibedTerminalKey.startsWith("pk_term_")) {
    throw new ConfigError(
      "VIBED_TERMINAL_KEY must be the publishable terminal key starting " +
        "with pk_term_ (Vibed partner panel → Terminal tab). A Cards API " +
        "key (vbd_…) will not work here.",
    );
  }
  const vibedTerminalBaseUrl =
    env.VIBED_TERMINAL_BASE_URL?.trim().replace(/\/$/, "") ||
    DEFAULT_VIBED_TERMINAL_BASE_URL;
  if (!isHttpsUrl(vibedTerminalBaseUrl)) {
    throw new ConfigError(
      "VIBED_TERMINAL_BASE_URL must be an https:// URL — the terminal " +
        "key must never travel over plain http.",
    );
  }

  return {
    botToken: env.BOT_TOKEN!.trim(),
    walletMasterKey: parseMasterKey(env.WALLET_MASTER_KEY!),
    databaseUrl,
    solanaRpcUrl,
    port,
    webhookUrl,
    webhookSecret,
    heliusWebhookSecret: heliusSecret,
    heliusApiKey: env.HELIUS_API_KEY?.trim() || undefined,
    solanaTrackerApiKey: env.SOLANA_TRACKER_API_KEY?.trim() || undefined,
    birdeyeApiKey: env.BIRDEYE_API_KEY?.trim() || undefined,
    minLeaderBuyUsd,
    leadersFile: env.LEADERS_FILE?.trim() || undefined,
    vibedTerminalKey,
    vibedTerminalBaseUrl,
    maxCopyUsd,
    manualMaxBuyUsd,
    positionCheckSeconds,
    depositWatch,
    withdrawMaxPerHour,
    customEmoji,
    adminTelegramIds,
  };
}
