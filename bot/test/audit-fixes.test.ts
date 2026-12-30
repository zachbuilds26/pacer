/**
 * Audit-fix regression tests: blind-signing guard, quote binding,
 * reaper, flow hijack, stale toggles, config, sync, rate limits.
 * No live calls — fetch/RPC/executor are mocked or in-memory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { clampMessage } from "../src/format.js";
import { loadConfig, USDC_MINT } from "../src/config.js";
import { validateStats } from "../src/leaders.js";
import { createDexScreenerEnricher } from "../src/dexscreener.js";
import { plainVibedMessage, createVibedClient } from "../src/vibed.js";
import {
  inspectBuiltTransaction,
  validateQuoteBinding,
} from "../src/execute.js";
import { InMemoryStore } from "../src/store.js";
import { runMonitorOnce } from "../src/monitor.js";
import { syncHeliusWebhookAddresses } from "../src/helius.js";
import { parseHeliusSwaps, processHeliusPayload } from "../src/watcher.js";
import { createBot, RateLimiter } from "../src/bot.js";
import { ensureWallet } from "../src/wallet.js";
import { handleAutoCopySell } from "../src/automation.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const LEADER = "7xKzTG4xJ5QhBqJ8vN2mP3rS6tU9wXyZ1aB2cD3eF4gH";
const PAYER = "DyXg3Xp6BoMq5K6Nmdb7hEzPMpkRWH2aXHHZhUgN1gd6";

function txWith(ix: TransactionInstruction): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: new PublicKey(PAYER),
    recentBlockhash: new PublicKey(new Uint8Array(32).fill(7)).toBase58() as never,
    instructions: [ix],
  });
  return new VersionedTransaction(message.compileToV0Message());
}

test("blind-signing guard rejects System transfer and token approve/close", () => {
  const transfer = txWith(
    SystemProgram.transfer({
      fromPubkey: new PublicKey(PAYER),
      toPubkey: new PublicKey(LEADER),
      lamports: 1n,
    }),
  );
  assert.match(inspectBuiltTransaction(transfer, PAYER)!, /SOL transfer/);
  for (const kind of [4, 6, 9, 13]) {
    const approve = txWith(
      new TransactionInstruction({
        programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
        keys: [{ pubkey: new PublicKey(PAYER), isSigner: true, isWritable: false }],
        data: Buffer.from([kind, 0, 0]),
      }),
    );
    assert.match(inspectBuiltTransaction(approve, PAYER)!, /approval\/close/);
  }
  const memo = txWith(
    new TransactionInstruction({
      programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
      keys: [{ pubkey: new PublicKey(PAYER), isSigner: true, isWritable: false }],
      data: Buffer.from("ok"),
    }),
  );
  assert.equal(inspectBuiltTransaction(memo, PAYER), null);
  assert.match(inspectBuiltTransaction(memo, LEADER)!, /unexpected signer/);
});

test("quote binding: buy cap, slippage floor, build drift, sell sanity", () => {
  const good = {
    amountIn: "25000000", amountOut: "1000000", minAmountOut: "990000",
    feeOut: "175000", partnerFee: null, route: null,
  };
  assert.equal(
    validateQuoteBinding({ side: "buy", authorizedUsd: 25, quote: good, builtQuote: null }),
    null,
  );
  // amountIn way over authorized size
  assert.ok(validateQuoteBinding({
    side: "buy", authorizedUsd: 25,
    quote: { ...good, amountIn: "250000000" }, builtQuote: null,
  }));
  // minAmountOut missing / below 90% floor
  assert.ok(validateQuoteBinding({
    side: "buy", authorizedUsd: 25,
    quote: { ...good, minAmountOut: null }, builtQuote: null,
  }));
  assert.ok(validateQuoteBinding({
    side: "buy", authorizedUsd: 25,
    quote: { ...good, minAmountOut: "500000" }, builtQuote: null,
  }));
  // build quote drifts worse than shown quote
  assert.ok(validateQuoteBinding({
    side: "buy", authorizedUsd: 25, quote: good,
    builtQuote: { ...good, amountOut: "500000", minAmountOut: "490000" },
  }));
  // sell: amountIn over authorized tokens; fee over proceeds
  const sell = {
    amountIn: "1000000", amountOut: "20000000", minAmountOut: "19800000",
    feeOut: "140000", partnerFee: null, route: null,
  };
  assert.equal(validateQuoteBinding({
    side: "sell", authorizedTokens: 1_000_000n, quote: sell, builtQuote: null,
  }), null);
  assert.ok(validateQuoteBinding({
    side: "sell", authorizedTokens: 500_000n, quote: sell, builtQuote: null,
  }));
  assert.ok(validateQuoteBinding({
    side: "sell", authorizedTokens: 1_000_000n,
    quote: { ...sell, feeOut: "99999999" }, builtQuote: null,
  }));
});

test("clampMessage: valid HTML, balanced tags, no entity/surrogate split", () => {
  const long = `<b>${"x".repeat(5000)}</b>`;
  const out = clampMessage(long, 500);
  assert.ok(out.length <= 500);
  assert.ok(out.includes("</b>"));
  const entity = `${"a".repeat(480)}&amp;${"b".repeat(500)}`;
  const out2 = clampMessage(entity, 500);
  assert.ok(!/&[a-z]*$/.test(out2.replace(/<[^>]*>$/, "")) || out2.includes("&amp;"));
  assert.ok(!out2.includes("&am…") && !out2.includes("&a…"));
  const emoji = `${"a".repeat(470)}${"🏃".repeat(200)}`;
  const out3 = clampMessage(emoji, 500);
  assert.ok(out3.length <= 500);
  assert.ok(!/[\uD800-\uDBFF]$/.test(out3.replace(/<[^>]*>$/, "")));
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i} <i>note</i>`).join("\n");
  const out4 = clampMessage(lines, 600);
  assert.ok(out4.length <= 600);
  assert.equal((out4.match(/<i>/g) ?? []).length, (out4.match(/<\/i>/g) ?? []).length);
});

test("config: DATABASE_URL required with webhook, postgres URL, bounds, exact path", () => {
  const base = {
    BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz0123456789",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  };
  assert.throws(
    () => loadConfig({ ...base, WEBHOOK_URL: "https://x.app/webhook", WEBHOOK_SECRET: "0123456789abcdef0123" }),
    /DATABASE_URL/,
  );
  assert.throws(
    () => loadConfig({ ...base, DATABASE_URL: "mysql://u:p@host/db" }),
    /postgres/,
  );
  assert.throws(() => loadConfig({ ...base, MIN_LEADER_BUY_USD: "999999999" }), /MIN_LEADER_BUY_USD/);
  assert.throws(
    () => loadConfig({
      ...base,
      WEBHOOK_URL: "https://x.app/api/webhook",
      WEBHOOK_SECRET: "0123456789abcdef0123",
      DATABASE_URL: "postgres://u:p@host:5432/db",
    }),
    /exactly \/webhook/,
  );
});

test("seed validation: largestWin>=0, integer weeks, copyability range", () => {
  const good = {
    realizedPnlUsd30d: 5000, winRate: 0.6, closedTrades: 40,
    medianHoldMinutes: 30, largestWinUsd: 1000,
    lastTradeAt: new Date().toISOString(), profitableWeeks: 3,
    copyability: 0.8,
  };
  assert.equal(validateStats(good).copyability, 0.8);
  assert.throws(() => validateStats({ ...good, largestWinUsd: -1 }), /invalid stats/);
  assert.throws(() => validateStats({ ...good, profitableWeeks: 2.5 }), /invalid stats/);
  assert.throws(() => validateStats({ ...good, copyability: 1.5 }), /invalid stats/);
});

test("dexscreener: in-flight dedupe, failures not cached for 60s", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 10));
    return new Response("nope", { status: 500 });
  }) as typeof fetch;
  const enrich = createDexScreenerEnricher(fetchImpl);
  const [a, b] = await Promise.all([enrich(MINT), enrich(MINT)]);
  assert.equal(a, null);
  assert.equal(b, null);
  assert.equal(calls, 1); // deduped
  await enrich(MINT);
  assert.equal(calls, 1); // failure cached briefly (5s)
});

test("vibed: submit wording always unknown; timeout named", async () => {
  for (const status of [400, 401, 429, 500]) {
    const msg = plainVibedMessage("whatever", status, "submit");
    assert.ok(!msg.includes("No money moved"), `status ${status}: ${msg}`);
  }
  const client = createVibedClient({
    key: "pk_term_test",
    baseUrl: "https://example.com/api",
    fetchImpl: (async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    }) as typeof fetch,
  });
  await assert.rejects(
    () => client.quote({ wallet: PAYER, mint: MINT, side: "buy", usd: 10 }),
    /took too long/,
  );
});

test("reaper: stale pending trade, executing limit, held claim", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", null);
  const { trade } = await store.createTrade({
    userTelegramId: "1", mint: MINT, side: "buy", usdIn: 25,
    idempotencyKey: "stale-1",
  });
  const internals = store as unknown as {
    trades: Map<string, { createdAt: Date }>;
    limitOrders: Map<string, { claimedAt: Date | null }>;
    positions: Map<string, { id: string; autoSellClaimedAt: Date | null }>;
  };
  internals.trades.get(trade.id)!.createdAt = new Date(Date.now() - 20 * 60_000);
  const order = await store.createLimitOrder({
    userTelegramId: "1", mint: MINT, tokenSymbol: "TEST",
    targetKind: "mcap", targetUsd: 100, amountUsd: 10,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await store.claimLimitOrder(order.id);
  internals.limitOrders.get(order.id)!.claimedAt = new Date(Date.now() - 20 * 60_000);
  const position = await store.applyConfirmedBuy({
    userTelegramId: "1", mint: MINT, tokenSymbol: "TEST", tokenDecimals: 6,
    tokensBaseUnits: "1000000", costUsd: 25,
  });
  await store.claimPositionAutoSell(position.id);
  [...internals.positions.values()].find((x) => x.id === position.id)!.autoSellClaimedAt =
    new Date(Date.now() - 20 * 60_000);
  const sent: string[] = [];
  const summary = await runMonitorOnce({
    store,
    sendAlert: async (_u, m) => { sent.push(m.text); },
    priceUsd: async () => null,
    getBalancesFn: async () => ({ sol: 0, usdc: 0 }),
    depositWatch: false,
  });
  assert.equal(summary.reapedTrades, 1);
  assert.equal(summary.reapedLimitOrders, 1);
  assert.equal(summary.releasedClaims, 1);
  assert.equal((await store.getTradeById(trade.id))?.status, "failed");
  assert.equal((await store.getLimitOrder(order.id))?.status, "failed");
  assert.equal((await store.getPositionById(position.id))?.autoSellClaimedAt, null);
  assert.ok(sent.some((t) => t.includes("Limit buy didn't go through")));
});

test("concurrent first buys merge additively; idempotency ownership", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", null);
  await Promise.all([
    store.applyConfirmedBuy({
      userTelegramId: "1", mint: MINT, tokenSymbol: "T", tokenDecimals: 6,
      tokensBaseUnits: "1000000", costUsd: 10,
    }),
    store.applyConfirmedBuy({
      userTelegramId: "1", mint: MINT, tokenSymbol: "T", tokenDecimals: 6,
      tokensBaseUnits: "2000000", costUsd: 20,
    }),
  ]);
  const pos = await store.getOpenPosition("1", MINT);
  assert.equal(pos?.tokensBaseUnits, "3000000");
  assert.equal(pos?.costUsd, 30);
  // Failed trade reset only for its owner.
  const { trade } = await store.createTrade({
    userTelegramId: "1", mint: MINT, side: "buy", usdIn: 10,
    idempotencyKey: "own-1",
  });
  await store.updateTrade(trade.id, { status: "failed" });
  const other = await store.createTrade({
    userTelegramId: "2", mint: MINT, side: "buy", usdIn: 10,
    idempotencyKey: "own-1",
  });
  assert.equal(other.created, false);
  assert.equal(other.trade.userTelegramId, "1");
  assert.equal(other.trade.status, "failed"); // not reset for stranger
});

test("recordCopyIntent expiry enforced at claim time", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", null);
  const { trade } = await store.recordLeaderTrade({
    leaderWallet: LEADER, mint: MINT, side: "buy", usd: 1000,
    txSignature: "sig-expiry", occurredAt: new Date(),
  });
  const { alert } = await store.createAlert(
    "1", trade.id, new Date(Date.now() - 1000),
  );
  assert.equal(await store.recordCopyIntent(alert.id, "1", 25), "expired");
});

test("helius sync: list, find ours, PUT seed+followed", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body as string });
    if ((init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify([
        { webhookID: "other", webhookURL: "https://elsewhere.app/webhooks/helius" },
        { webhookID: "ours", webhookURL: "https://pacer.app/webhooks/helius" },
      ]), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const result = await syncHeliusWebhookAddresses({
    apiKey: "key",
    webhookUrl: "https://pacer.app/webhook",
    authHeader: "0123456789abcdef0123456789abcdef",
    addresses: [LEADER, PAYER, LEADER],
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.addressCount, 2);
  const put = calls.find((c) => c.method === "PUT")!;
  assert.ok(put.url.includes("/webhooks/ours"));
  assert.deepEqual(JSON.parse(put.body!).accountAddresses, [LEADER, PAYER]);
});

test("split-quote swap sums stable + SOL legs", () => {
  const flow = (mint: string, amount: string, decimals: number) => ({
    userAccount: LEADER, mint, rawTokenAmount: { tokenAmount: amount, decimals },
  });
  const WSOL = "So11111111111111111111111111111111111111112";
  const [trade] = parseHeliusSwaps([{
    signature: "sig-split", type: "SWAP", feePayer: LEADER,
    timestamp: Math.floor(Date.now() / 1000),
    events: { swap: {
      tokenInputs: [flow(USDC_MINT, "500000000", 6), flow(WSOL, "2000000000", 9)],
      tokenOutputs: [flow(MINT, "1000000", 6)],
    } },
  }]);
  assert.equal(trade?.usd, 500); // stable leg
  assert.equal(trade?.quoteAmount, 2); // SOL leg for pricing
  assert.equal(trade?.quoteMint, WSOL);
});

test("rate limiter: 30/min generous cap", () => {
  const limiter = new RateLimiter(30, 60_000);
  for (let i = 0; i < 30; i++) assert.equal(limiter.allow("1", 1000 + i), true);
  assert.equal(limiter.allow("1", 2000), false);
  assert.equal(limiter.allow("2", 2000), true);
  assert.equal(limiter.allow("1", 1000 + 61_000), true);
});

test("stale copy-sell signal never auto-sells", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", null);
  await ensureWallet(store, randomBytes(32), "1");
  await store.follow("1", LEADER);
  await store.updateFollowAutomation("1", LEADER, { autoCopySell: true });
  const position = await store.applyConfirmedBuy({
    userTelegramId: "1", mint: MINT, tokenSymbol: "T", tokenDecimals: 6,
    tokensBaseUnits: "1000000", costUsd: 25,
  });
  const { trade } = await store.recordLeaderTrade({
    leaderWallet: LEADER, mint: MINT, side: "sell", usd: 1000,
    txSignature: "sig-stale-sell",
    occurredAt: new Date(Date.now() - 30 * 60_000),
  });
  let sells = 0;
  const outcome = await handleAutoCopySell(
    {
      userTelegramId: "1", trade, leader: null, tokenSymbol: "T",
      follow: (await store.getFollow("1", LEADER))!, position,
    },
    {
      store,
      executor: {
        executeCopy: async () => { throw new Error("no"); },
        executeSell: async () => { sells++; throw new Error("no"); },
      },
      sendAlert: async () => {},
      maxCopyUsd: 100,
    },
  );
  assert.equal(outcome, "handled");
  assert.equal(sells, 0);
});

test("watcher: unknown liquidity = manual alert, never auto-copy", async () => {
  const store = new InMemoryStore();
  await store.upsertUser("1", null);
  await store.follow("1", LEADER);
  await store.updateFollowAutomation("1", LEADER, { autoCopy: true });
  const sent: string[] = [];
  let autoCalls = 0;
  const summary = await processHeliusPayload(
    [{
      signature: "sig-unknown-liq", type: "SWAP", feePayer: LEADER,
      timestamp: Math.floor(Date.now() / 1000),
      events: { swap: {
        tokenInputs: [{
          userAccount: LEADER, mint: USDC_MINT,
          rawTokenAmount: { tokenAmount: "2400000000", decimals: 6 },
        }],
        tokenOutputs: [{
          userAccount: LEADER, mint: MINT,
          rawTokenAmount: { tokenAmount: "1000000", decimals: 6 },
        }],
      } },
    }],
    {
      store,
      minLeaderBuyUsd: 200,
      sendAlert: async (_u, m) => { sent.push(m.text); },
      automation: {
        autoCopy: async () => { autoCalls++; return "handled"; },
        autoCopySell: async () => "manual",
      },
    },
  );
  assert.equal(autoCalls, 0);
  assert.equal(summary.alertsSent, 1);
});

/* ------------------------- UI: flow hijack + stale toggles -------- */

function makeBot() {
  const store = new InMemoryStore();
  const config = loadConfig({
    BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz0123456789",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  });
  const bot = createBot(config, store);
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return {
      ok: true,
      result: { message_id: calls.length, date: 0, chat: { id: 42, type: "private" } },
    } as never;
  });
  (bot as unknown as { botInfo: unknown }).botInfo = {
    id: 1, is_bot: true, first_name: "Pacer", username: "PacerTradeBot",
    can_join_groups: true, can_read_all_group_messages: false,
    supports_inline_queries: false,
  };
  let updateId = 0;
  const from = { id: 42, is_bot: false, first_name: "Emmanuel" };
  const chat = { id: 42, type: "private" as const };
  async function sendText(text: string) {
    const isCommand = text.startsWith("/");
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: updateId, date: 0, chat, from, text,
        ...(isCommand
          ? { entities: [{ type: "bot_command" as const, offset: 0, length: text.split(" ")[0]!.length }] }
          : {}),
      },
    } as never);
  }
  async function tap(data: string) {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), from, chat_instance: "x", data,
        message: { message_id: 1, date: 0, chat },
      },
    } as never);
  }
  const texts = () =>
    calls
      .filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
      .map((c) => String(c.payload.text ?? ""));
  return { store, calls, sendText, tap, texts };
}

test("UI: starting follow flow disarms withdraw flow (no hijack)", async () => {
  const { tap, sendText, store, texts } = makeBot();
  await sendText("/start");
  await tap("wallet:withdraw");
  await tap("wd:asset:USDC");
  // Now arm the follow flow instead; pasting an address must FOLLOW,
  // not become a withdraw destination.
  await tap("menu:follow");
  await sendText(LEADER);
  assert.equal((await store.listFollows("42")).length, 1);
  assert.match(texts().join("\n"), /Now following/);
});

test("UI: stale toggle tap is toast-only, never flips back", async () => {
  const { tap, store, texts } = makeBot();
  await store.upsertUser("42", "tester");
  await tap("settings:pause:on");
  assert.equal((await store.getUserSettings("42")).paused, true);
  const before = texts().length;
  await tap("settings:pause:on"); // stale button from before
  assert.equal((await store.getUserSettings("42")).paused, true);
  assert.equal(texts().length, before);
  await tap("menu:pause:on");
  assert.equal((await store.getUserSettings("42")).paused, true);
});
