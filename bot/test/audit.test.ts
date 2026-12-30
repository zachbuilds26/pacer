import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  clampLabel,
  clampMessage,
  escapeHtml,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  tokenLabel,
} from "../src/format.js";
import { loadConfig } from "../src/config.js";
import { parseSeedLeaders, validateStats } from "../src/leaders.js";
import { formatCopyAlert, parseHeliusSwaps } from "../src/watcher.js";
import { InMemoryStore, mergeBuy, mergeSell } from "../src/store.js";
import { parseAmountToBaseUnits } from "../src/withdraw.js";
import { plainVibedMessage } from "../src/vibed.js";
import { runMonitorOnce } from "../src/monitor.js";
import { ensureWallet } from "../src/wallet.js";
import { TradeExecutor } from "../src/execute.js";
import type { VibedClient } from "../src/vibed.js";
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

test("format: escaping, clamping, number styles", () => {
  assert.equal(escapeHtml(`<b>"x"</b> & y`), "&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; y");
  // Attacker-controlled token symbol cannot inject markup.
  const label = tokenLabel(`</b><a href="https://evil">FREE</a>`, "Mint1111111111111111111111111111111111111");
  assert.ok(!label.includes("<a href"));
  assert.ok(label.includes("&lt;a"));
  assert.equal(clampLabel("x".repeat(100)).length, 32);
  assert.equal(formatUsd(1234.56), "$1,234.56");
  assert.equal(formatUsd(25), "$25");
  assert.equal(formatUsd(1_240_000), "$1.24M");
  assert.equal(formatUsd(850_000), "$850k");
  assert.equal(formatUsd(Number.NaN), "$0");
  assert.equal(formatSignedUsd(-0.001), "$0");
  assert.equal(formatSignedUsd(12.5), "+$12.50");
  assert.equal(formatSignedPct(42), "+42.0%");
  assert.equal(formatSignedPct(-30), "-30.0%");
  const long = clampMessage("line\n".repeat(2000));
  assert.ok(long.length <= 4000);
});

test("copy alert escapes malicious symbol and shows contract", () => {
  const msg = formatCopyAlert({
    alert: {
      id: "1", userTelegramId: "1", leaderTradeId: "1", status: "pending",
      copySizeUsd: null, expiresAt: new Date(), createdAt: new Date(),
    },
    trade: {
      id: "1", leaderWallet: "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH",
      mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", side: "buy",
      usd: 2400, mcapUsd: null, txSignature: "sig", occurredAt: new Date(),
    },
    leader: null,
    token: {
      mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      symbol: "<script>alert(1)</script>", name: null, priceUsd: 1,
      liquidityUsd: 50_000, marketCapUsd: 1_200_000, priceChange24hPct: null,
      pairCreatedAtMs: null, volume24hUsd: null,
    },
  });
  assert.ok(!msg.text.includes("<script>"));
  assert.match(msg.text, /Contract: <code>DezX/);
  assert.match(msg.text, /\$1\.2M/);
  assert.equal(msg.buttons[0]!.label, "🟢 Copy $10");
  assert.equal(msg.buttons[3]!.label, "⏭ Skip");
});

test("config rejects malformed token, http vibed url, wrong key type", () => {
  const base = {
    BOT_TOKEN: "123456789:AAfake-token-for-tests-only-1234",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  };
  assert.throws(() => loadConfig({ ...base, BOT_TOKEN: "x" }), /BOT_TOKEN/);
  assert.throws(
    () => loadConfig({ ...base, VIBED_TERMINAL_KEY: "vbd_cardskey" }),
    /pk_term_/,
  );
  assert.throws(
    () => loadConfig({ ...base, VIBED_TERMINAL_BASE_URL: "http://vibed.cards/api" }),
    /https/,
  );
  assert.throws(
    () => loadConfig({ ...base, WEBHOOK_URL: "http://example.com/webhook", WEBHOOK_SECRET: "0123456789abcdef0123", DATABASE_URL: "postgres://u:p@host:5432/db" }),
    /https/,
  );
  assert.throws(
    () => loadConfig({ ...base, WEBHOOK_URL: "https://example.com/webhook", WEBHOOK_SECRET: "short", DATABASE_URL: "postgres://u:p@host:5432/db" }),
    /WEBHOOK_SECRET/,
  );
});

test("seed stats validation rejects garbage", () => {
  const good = {
    realizedPnlUsd30d: 5000, winRate: 0.6, closedTrades: 40,
    profitFactor: 1.8, maxDrawdownUsd: 500, medianHoldMinutes: 30,
    largestWinUsd: 1000, lastTradeAt: new Date().toISOString(),
    profitableWeeks: 3,
  };
  assert.equal(validateStats(good).winRate, 0.6);
  assert.throws(() => validateStats({ ...good, winRate: 60 }), /invalid stats/);
  assert.throws(() => validateStats({ ...good, closedTrades: 2.5 }), /invalid stats/);
  assert.throws(
    () => parseSeedLeaders(JSON.stringify([{ wallet: "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH", stats: { winRate: 9 } }])),
    /invalid stats/,
  );
});

test("watcher aggregates multi-hop flows of the same mint", () => {
  const leader = "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH";
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const mint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const flow = (m: string, amount: string, decimals: number) => ({
    userAccount: leader, mint: m, rawTokenAmount: { tokenAmount: amount, decimals },
  });
  const [trade] = parseHeliusSwaps([{
    signature: "sig-agg", type: "SWAP", feePayer: leader,
    timestamp: Math.floor(Date.now() / 1000),
    events: { swap: {
      tokenInputs: [flow(usdc, "1000000000", 6), flow(usdc, "500000000", 6)],
      tokenOutputs: [flow(mint, "1000000", 6), flow(mint, "2000000", 6)],
    } },
  }]);
  assert.equal(trade?.side, "buy");
  assert.equal(trade?.usd, 1500);
});

test("position math: rebuy re-arms thresholds, tiny partial sell cost", () => {
  const open = mergeBuy(null, {
    userTelegramId: "1", mint: "M", tokenSymbol: "T", tokenDecimals: 6,
    tokensBaseUnits: "3000000", costUsd: 30,
  });
  open.alertedThresholds = [50, 100];
  const rebought = mergeBuy(open, {
    userTelegramId: "1", mint: "M", tokenSymbol: "T", tokenDecimals: 6,
    tokensBaseUnits: "1000000", costUsd: 20,
  });
  assert.deepEqual(rebought.alertedThresholds, []);
  assert.equal(rebought.costUsd, 50);
  // Selling 1 base unit of 3,000,000 still removes proportional cost.
  const { position, realizedPnlUsd } = mergeSell(open, "1", 0.00002);
  assert.ok(position.costUsd < 30);
  assert.ok(Math.abs(realizedPnlUsd - (0.00002 - 30 / 3_000_000)) < 1e-9);
});

test("amount parsing: comma grouping enforced", () => {
  assert.equal(parseAmountToBaseUnits("1,000.50", 6), 1_000_500_000n);
  assert.equal(parseAmountToBaseUnits("1,0,0", 6), null);
  assert.equal(parseAmountToBaseUnits("9".repeat(40), 6), null);
});

test("vibed plain message never surfaces raw API text", () => {
  const msg = plainVibedMessage("internal db error at shard 7 pk_term_secret", 400);
  assert.ok(!msg.includes("pk_term"));
  assert.ok(!msg.includes("shard"));
});

test("deposit monitor does not mislabel sell proceeds as deposit", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("1", null);
  const masterKey = randomBytes(32);
  await ensureWallet(store, masterKey, "1");
  const { trade } = await store.createTrade({
    userTelegramId: "1", mint: "M", side: "sell", usdIn: 20,
    idempotencyKey: "sell-test-1",
  });
  await store.updateTrade(trade.id, { status: "confirmed", txSignature: "sig" });
  const sent: unknown[] = [];
  let balances = { sol: 0.05, usdc: 50 };
  const deps = {
    store,
    sendAlert: async (_u: string, m: unknown) => { sent.push(m); },
    priceUsd: async () => null,
    getBalancesFn: async () => balances,
    depositWatch: true,
  };
  await runMonitorOnce(deps); // seed
  balances = { sol: 0.05, usdc: 70 }; // +$20 sell proceeds
  const summary = await runMonitorOnce(deps);
  assert.equal(summary.depositAlertsSent, 0);
  assert.equal(sent.length, 0);
});

test("unknown-outcome sell stays submitted and on-chain guard blocks re-sell", async () => {
  const store = new InMemoryStore();
  await store.init();
  await store.upsertUser("42", null);
  const masterKey = randomBytes(32);
  const wallet = await ensureWallet(store, masterKey, "42");
  const position = await store.applyConfirmedBuy({
    userTelegramId: "42",
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    tokenSymbol: "TEST", tokenDecimals: 6,
    tokensBaseUnits: "1000000", costUsd: 25,
  });
  const vibed: VibedClient = {
    async quote(req) {
      return {
        amountIn: req.side === "sell" ? req.amount : "0",
        amountOut: "20000000", minAmountOut: "19800000",
        feeOut: "140000", partnerFee: null, route: null,
      };
    },
    async build(req) {
      const message = new TransactionMessage({
        payerKey: new PublicKey(req.wallet),
        recentBlockhash: new PublicKey(new Uint8Array(32).fill(7)).toBase58() as never,
        instructions: [new TransactionInstruction({
          programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
          keys: [{ pubkey: new PublicKey(req.wallet), isSigner: true, isWritable: false }],
          data: Buffer.from("pacer-test"),
        })],
      });
      return {
        transaction: Buffer.from(
          new VersionedTransaction(message.compileToV0Message()).serialize(),
        ).toString("base64"),
        fingerprint: "fp", quote: null,
      };
    },
    async submit() {
      throw new Error("network dropped after send");
    },
    async token(mint) {
      return { mint, symbol: "TEST", name: "Test Token", decimals: 6, priceUsd: 30, mcapUsd: null };
    },
    async candles() { return []; },
  };
  let onChain = 1_000_000n;
  const executor = new TradeExecutor({
    store, vibed, masterKey, maxCopyUsd: 100,
    getBalancesFn: async () => ({ sol: 0.05, usdc: 100 }),
    getTokenBalanceFn: async () => onChain,
  });
  const first = await executor.executeSell({
    userTelegramId: "42", positionId: position.id, percent: 50,
    snapshotBaseUnits: "1000000",
  });
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.code, "unknown_outcome");
  const stored = (await store.listTrades("42", 5)).find(
    (t) => t.idempotencyKey.startsWith(`sell:42:${position.id}:50:1000000:`),
  );
  // Not "failed": a retry must not reuse the key and sell again.
  assert.equal(stored?.status, "submitted");
  void wallet;
  // The sell actually landed on-chain: balance halved. Same button
  // must now be refused by the on-chain guard / submitted status.
  onChain = 500_000n;
  const second = await executor.executeSell({
    userTelegramId: "42", positionId: position.id, percent: 50,
    snapshotBaseUnits: "1000000",
  });
  assert.equal(second.ok, false);
});
