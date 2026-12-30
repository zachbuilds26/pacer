/**
 * Pacer entry point.
 *
 * - No WEBHOOK_URL: long polling (local development).
 * - WEBHOOK_URL set: Telegram webhook over HTTP with secret-token
 *   verification (production, e.g. Railway).
 * Either way we serve GET /health and POST /webhooks/helius (leader
 * watcher). The Helius route rejects everything until
 * HELIUS_WEBHOOK_SECRET is set — an open webhook would let anyone forge
 * "leader bought" alerts.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InlineKeyboard, webhookCallback } from "grammy";
import { loadConfig, ConfigError } from "./config.js";
import { createStore } from "./store.js";
import { createBot, BOT_COMMANDS } from "./bot.js";
import { loadSeedLeaders } from "./leaders.js";
import { createDexScreenerEnricher } from "./dexscreener.js";
import { Connection } from "@solana/web3.js";
import { createVibedClient } from "./vibed.js";
import { getBalances } from "./wallet.js";
import { clampMessage, HTML_NO_PREVIEW } from "./format.js";
import { startMonitor } from "./monitor.js";
import { TradeExecutor } from "./execute.js";
import { drainMoneyLocks } from "./lock.js";
import { checkScheduledBuys } from "./scheduled.js";
import {
  checkPositionAutomation,
  FailureLimiter,
  handleAutoCopy,
  handleAutoCopySell,
  type AutomationDeps,
} from "./automation.js";
import { syncHeliusWebhookAddresses } from "./helius.js";
import {
  processHeliusPayload,
  verifyWebhookSecret,
  type CopyAlertMessage,
} from "./watcher.js";

let shuttingDown = false;

const MAX_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_WEBHOOK_BODY_BYTES) {
        settle(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => settle(null));
    req.on("aborted", () => settle(null));
    // Slow-loris guard: a body that never finishes gets cut off.
    const timer = setTimeout(() => {
      settle(null);
      req.destroy();
    }, 30_000);
    timer.unref?.();
    req.on("close", () => clearTimeout(timer));
  });
}

// One bad background promise must never take the bot down. Log the
// error type only — messages can contain secrets.
process.on("unhandledRejection", (err: unknown) => {
  console.error(
    `Unhandled rejection (${err instanceof Error ? err.constructor.name : "unknown"})`,
  );
});
process.on("uncaughtException", (err: unknown) => {
  console.error(
    `Uncaught exception (${err instanceof Error ? err.constructor.name : "unknown"}) — exiting for a clean restart.`,
  );
  process.exit(1);
});

async function main(): Promise<void> {
  const config = loadConfig();
  const store = createStore(config.databaseUrl);
  await store.init();
  console.log(
    config.databaseUrl
      ? "Storage: Postgres (wallets persist)."
      : "Storage: in-memory dev mode (wallets do NOT persist).",
  );

  // Seed leaders: LEADERS_FILE if set, else the shipped
  // leaders.seed.json next to the bot package (cwd in dev/Railway,
  // ../ from dist/ when running the build).
  const seedCandidates = config.leadersFile
    ? [config.leadersFile]
    : [
        join(process.cwd(), "leaders.seed.json"),
        join(dirname(fileURLToPath(import.meta.url)), "..", "leaders.seed.json"),
      ];
  const seedFile = seedCandidates.find((p) => existsSync(p));
  if (seedFile) {
    try {
      const { loaded, ranked } = await loadSeedLeaders(store, seedFile);
      console.log(
        `Seed leaders loaded: ${loaded} (${ranked} passed the gates and ranked).`,
      );
    } catch (err) {
      // Plain message, no file contents. Bot still starts; /leaders
      // will honestly show nobody ranked.
      console.error(
        `Could not load LEADERS_FILE: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
    }
  }

  // Startup reconcile: watch seed + manually followed wallets.
  if (config.heliusApiKey && config.webhookUrl && config.heliusWebhookSecret) {
    const addresses = await store.listAllLeaderWallets().catch(() => []);
    if (addresses.length > 0) {
      const sync = await syncHeliusWebhookAddresses({
        apiKey: config.heliusApiKey,
        webhookUrl: config.webhookUrl,
        authHeader: config.heliusWebhookSecret,
        addresses,
      });
      console.log(
        sync.ok
          ? `Helius webhook synced: watching ${sync.addressCount} wallets.`
          : `Helius webhook sync skipped: ${sync.reason}`,
      );
    }
  }

  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  const vibed = config.vibedTerminalKey
    ? createVibedClient({
        key: config.vibedTerminalKey,
        baseUrl: config.vibedTerminalBaseUrl,
      })
    : null;
  // ONE executor for bot taps + automation: shared idempotency map
  // and per-user money lock, so auto and manual can never double-trade.
  const executor = new TradeExecutor({
    store,
    vibed,
    masterKey: config.walletMasterKey,
    maxCopyUsd: config.maxCopyUsd,
    manualMaxBuyUsd: config.manualMaxBuyUsd,
    connection,
  });
  const bot = createBot(config, store, executor);
  const enrichToken = createDexScreenerEnricher();

  const sendAlert = async (
    userTelegramId: string,
    message: CopyAlertMessage,
  ): Promise<void> => {
    const keyboard = new InlineKeyboard();
    message.buttons.forEach((button, i) => {
      keyboard.text(button.label, button.data);
      if (i === 2) keyboard.row();
    });
    await bot.api.sendMessage(userTelegramId, clampMessage(message.text), {
      ...HTML_NO_PREVIEW,
      reply_markup: keyboard,
    });
  };

  // Phase 2 automation (all opt-in per user; see automation.ts).
  const automationDeps: AutomationDeps = {
    store,
    executor,
    sendAlert,
    maxCopyUsd: config.maxCopyUsd,
    failureLimiter: new FailureLimiter(),
  };

  const handleWebhook = config.webhookUrl
    ? webhookCallback(bot, "http", {
        secretToken: config.webhookSecret,
        // Queued sequential pastes can exceed grammY's 10s default;
        // respond 200 and let the handler finish in background
        // instead of 500ing (Telegram would retry/duplicate).
        onTimeout: "return",
        timeoutMilliseconds: 8_000,
      })
    : null;

  const server: Server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && pathname === "/health") {
      // Liveness for Railway (always 200 while the process serves),
      // with database state reported for humans/dashboards.
      void store
        .ping()
        .then((db) =>
          sendJson(200, {
            ok: true,
            service: "pacer-bot",
            database: db,
            version: process.env.npm_package_version ?? "0.9.0",
            commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? "").slice(0, 12) || null,
            build: "chart-jupiter-fix",
          }),
        )
        .catch(() =>
          sendJson(200, { ok: true, service: "pacer-bot", database: false, build: "chart-jupiter-fix" }),
        );
      return;
    }

    if (req.method === "POST" && pathname === "/webhooks/helius") {
      const receivedAtMs = Date.now();
      void (async () => {
        if (!config.heliusWebhookSecret) {
          sendJson(503, {
            ok: false,
            error: "Helius webhook not configured (HELIUS_WEBHOOK_SECRET unset).",
          });
          return;
        }
        // Helius sends the auth header value you set at webhook creation
        // as the Authorization header. We also accept our own header name.
        const candidates = [
          req.headers.authorization,
          req.headers["x-helius-webhook-secret"],
        ].filter((v): v is string => typeof v === "string");
        if (
          !candidates.some((c) =>
            verifyWebhookSecret(c, config.heliusWebhookSecret),
          )
        ) {
          sendJson(401, { ok: false, error: "Bad webhook secret." });
          return;
        }
        const body = await readBody(req);
        if (body === null) {
          sendJson(413, { ok: false, error: "Payload too large." });
          return;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          sendJson(400, { ok: false, error: "Payload is not valid JSON." });
          return;
        }
        try {
          const summary = await processHeliusPayload(payload, {
            store,
            receivedAtMs,
            minLeaderBuyUsd: config.minLeaderBuyUsd,
            sendAlert,
            enrichToken,
            automation: {
              autoCopy: (input) => handleAutoCopy(input, automationDeps),
              autoCopySell: (input) =>
                handleAutoCopySell(input, automationDeps),
            },
          });
          console.log(
            `Helius webhook: ${summary.received} swaps, ` +
              `${summary.recorded} recorded, ${summary.duplicates} duplicates, ` +
              `${summary.alertsSent} copy alerts, ` +
              `${summary.copySellAlertsSent} copy-sell alerts, ` +
              `${summary.autoHandled} auto-handled, ` +
              `${summary.filtered} filtered.`,
          );
          sendJson(200, { ok: true, ...summary });
        } catch {
          console.error("Helius webhook processing failed.");
          sendJson(500, { ok: false, error: "Processing failed." });
        }
      })();
      return;
    }

    if (handleWebhook && req.method === "POST" && pathname === "/webhook") {
      handleWebhook(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    sendJson(404, { ok: false });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  console.log(`Health endpoint listening on port ${config.port} (/health).`);
  console.log(
    config.heliusWebhookSecret
      ? "Helius watcher endpoint live at POST /webhooks/helius."
      : "Helius watcher endpoint disabled (set HELIUS_WEBHOOK_SECRET to enable).",
  );

  // Background monitor: PnL alerts + deposit detection + TP/SL/trailing.
  const stopMonitor = startMonitor(
    {
      store,
      sendAlert,
      automation: {
        checkPosition: (input) =>
          checkPositionAutomation(input, automationDeps),
      },
      scheduled: {
        check: () =>
          checkScheduledBuys({
            store,
            executor,
            sendAlert,
            tokenInfo: async (mint) => {
              if (vibed) {
                const fromVibed = await vibed.token(mint).catch(() => null);
                if (fromVibed && (fromVibed.priceUsd || fromVibed.mcapUsd)) {
                  return {
                    mint,
                    symbol: fromVibed.symbol,
                    name: fromVibed.name,
                    priceUsd: fromVibed.priceUsd,
                    liquidityUsd: null,
                    marketCapUsd: fromVibed.mcapUsd,
                    priceChange24hPct: null,
                    pairCreatedAtMs: null,
                    volume24hUsd: null,
                  };
                }
              }
              return enrichToken(mint).catch(() => null);
            },
          }),
      },
      priceUsd: async (mint) => {
        if (vibed) {
          const fromVibed = await vibed.token(mint).catch(() => null);
          if (fromVibed?.priceUsd) return fromVibed.priceUsd;
        }
        return (await enrichToken(mint).catch(() => null))?.priceUsd ?? null;
      },
      getBalancesFn: (pubkey) => getBalances(connection, pubkey),
      depositWatch: config.depositWatch,
    },
    config.positionCheckSeconds,
  );
  console.log(
    `Monitor running every ${config.positionCheckSeconds}s ` +
      `(PnL alerts, TP/SL/trailing, limit buys, DCA, deposit watch ${config.depositWatch ? "on" : "off"}).`,
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    shuttingDown = true;
    stopMonitor();
    console.log(`Received ${signal}, shutting down…`);
    try {
      await bot.stop();
    } catch {
      // Bot may not be polling in webhook mode; ignore.
    }
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
    // Let in-flight trades/withdrawals finish persisting briefly.
    await drainMoneyLocks(5_000).catch(() => false);
    await store.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  // Register the command menu (best effort; never blocks startup).
  bot.api.setMyCommands(BOT_COMMANDS).catch(() => {
    console.warn("Could not register bot commands (check BOT_TOKEN).");
  });

  if (config.webhookUrl) {
    await bot.api.setWebhook(config.webhookUrl, {
      secret_token: config.webhookSecret,
    });
    console.log("Pacer is running in webhook mode.");
  } else {
    console.log("Pacer is running in long-polling mode (local dev).");
    await bot.start({
      onStart: (me) => console.log(`Bot @${me.username} is live.`),
    });
  }
}

main().catch((err: unknown) => {
  if (shuttingDown) {
    process.exit(0);
  }
  if (err instanceof ConfigError) {
    console.error(`\n❌ ${err.message}\n`);
  } else {
    // Deliberately vague: error details can contain connection strings.
    console.error(
      "\n❌ Pacer failed to start. Check BOT_TOKEN, DATABASE_URL and " +
        "network access, then try again.\n",
    );
  }
  process.exit(1);
});
