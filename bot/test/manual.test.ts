import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { InMemoryStore, type PositionRecord } from "../src/store.js";
import { ensureWallet, type Balances } from "../src/wallet.js";
import { signedTxSignature, TradeExecutor } from "../src/execute.js";
import type { TradeRequest, VibedClient } from "../src/vibed.js";
import { loadConfig } from "../src/config.js";
import {
  detectContractAddress,
  detectEvmAddress,
  NON_SOLANA_ADDRESS_TEXT,
  parseCustomAmount,
  renderTokenCard,
  tokenCardKeyboard,
  unknownTokenText,
  type TokenCardData,
} from "../src/tokenCard.js";
import { USDC_MINT } from "../src/config.js";

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

/* ------------------------- CA detection --------------------------- */

test("detectContractAddress accepts exactly one pasted address", () => {
  assert.equal(detectContractAddress(MINT), MINT);
  assert.equal(detectContractAddress(`  ${MINT}\n`), MINT);
  // Commands, sentences, two addresses, junk: not a CA paste.
  assert.equal(detectContractAddress(`/buy ${MINT}`), null);
  assert.equal(detectContractAddress(`buy this ${MINT}`), null);
  assert.equal(detectContractAddress(`${MINT} ${MINT}`), null);
  assert.equal(detectContractAddress("hello"), null);
  assert.equal(detectContractAddress(""), null);
  // Base58-shaped but not a canonical address (0/O/I/l are not base58).
  assert.equal(detectContractAddress("0".repeat(44)), null);
  assert.equal(detectContractAddress(MINT.slice(0, 31)), null);
});

test("detectEvmAddress catches 0x pastes, nothing else", () => {
  const evm = "0x" + "aB".repeat(20);
  assert.equal(detectEvmAddress(evm), evm);
  assert.equal(detectEvmAddress(`  ${evm}\n`), evm);
  assert.equal(detectEvmAddress("0x" + "0".repeat(40))?.length, 42);
  // Wrong length / bad hex / missing prefix: not an EVM paste.
  assert.equal(detectEvmAddress("0x" + "a".repeat(39)), null);
  assert.equal(detectEvmAddress("0x" + "a".repeat(41)), null);
  assert.equal(detectEvmAddress("0x" + "g".repeat(40)), null);
  assert.equal(detectEvmAddress("a".repeat(40)), null);
  // A sentence containing a 0x address must not trigger.
  assert.equal(detectEvmAddress(`buy this ${evm}`), null);
  assert.equal(detectEvmAddress(`${evm} ${evm}`), null);
  // Solana CAs still route to the Solana detector, never EVM.
  assert.equal(detectEvmAddress(MINT), null);
  assert.equal(detectContractAddress(evm), null);
  assert.equal(detectContractAddress(MINT), MINT);
  // Reply text is clear and Solana-only.
  assert.match(NON_SOLANA_ADDRESS_TEXT, /not a Solana token/);
  assert.match(NON_SOLANA_ADDRESS_TEXT, /Solana tokens only/);
});

test("unknownTokenText is plain words, USDC gets its own note", () => {
  assert.match(unknownTokenText(MINT), /No tradable token there/);
  assert.match(unknownTokenText(MINT), /\/follow/);
  assert.match(unknownTokenText(USDC_MINT), /USDC.*itself/);
});

/* ------------------------ Custom amounts -------------------------- */

test("parseCustomAmount accepts dollars, rejects junk and over-cap", () => {
  assert.deepEqual(parseCustomAmount("25", 1000), { ok: true, usd: 25 });
  assert.deepEqual(parseCustomAmount("$25.50", 1000), { ok: true, usd: 25.5 });
  assert.deepEqual(parseCustomAmount("1,000", 1000), { ok: true, usd: 1000 });
  assert.equal(parseCustomAmount("0.50", 1000).ok, false); // under $1
  assert.equal(parseCustomAmount("1001", 1000).ok, false); // over cap
  assert.equal(parseCustomAmount("-5", 1000).ok, false);
  assert.equal(parseCustomAmount("25.555", 1000).ok, false);
  assert.equal(parseCustomAmount("abc", 1000).ok, false);
  assert.equal(parseCustomAmount("", 1000).ok, false);
  const over = parseCustomAmount("5000", 1000);
  assert.equal(over.ok, false);
  if (!over.ok) assert.match(over.reason, /capped at \$1000/);
});

test("config: MANUAL_MAX_BUY_USD defaults to 1000 and validates", () => {
  const base = {
    BOT_TOKEN: "123456:AAEabcdefghijklmnopqrstuvwxyz0123456789",
    WALLET_MASTER_KEY: randomBytes(32).toString("base64"),
  };
  assert.equal(loadConfig(base).manualMaxBuyUsd, 1000);
  assert.equal(
    loadConfig({ ...base, MANUAL_MAX_BUY_USD: "250" }).manualMaxBuyUsd,
    250,
  );
  assert.throws(() => loadConfig({ ...base, MANUAL_MAX_BUY_USD: "0" }));
  assert.throws(() => loadConfig({ ...base, MANUAL_MAX_BUY_USD: "99999" }));
  assert.throws(() => loadConfig({ ...base, MANUAL_MAX_BUY_USD: "lots" }));
});

/* --------------------------- Token card --------------------------- */

function cardData(overrides: Partial<TokenCardData> = {}): TokenCardData {
  return {
    mint: MINT,
    symbol: "BONK",
    name: "Bonk",
    priceUsd: 0.000042,
    marketCapUsd: 1_240_000,
    liquidityUsd: 850_000,
    priceChange24hPct: 12.34,
    pairCreatedAtMs: Date.now() - 30 * 24 * 60 * 60 * 1000,
    volume24hUsd: 500_000,
    usdcBalance: 120,
    position: null,
    positionValueUsd: null,
    defaultSizeUsd: 25,
    intentId: "11111111-2222-3333-4444-555555555555",
    ...overrides,
  };
}

function fakePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    id: "7",
    userTelegramId: "1",
    mint: MINT,
    tokenSymbol: "BONK",
    tokenDecimals: 6,
    tokensBaseUnits: "990000",
    costUsd: 25,
    realizedPnlUsd: 0,
    status: "open",
    alertedThresholds: [],
    takeProfitPct: null,
    stopLossPct: null,
    trailingPct: null,
    peakValueUsd: null,
    autoSellClaimedAt: null,
    openedAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

test("token card renders market, balance, contract; default size leads", () => {
  const text = renderTokenCard(cardData());
  assert.match(text, /\$BONK/);
  assert.match(text, /Price: <b>\$0\.0000420?<\/b>/);
  assert.match(text, /24h: 🟢 <b>\+12\.3%<\/b>/);
  assert.match(text, /Mcap: <b>\$1\.24M<\/b>/);
  assert.match(text, /Liquidity: <b>\$850k<\/b>/);
  assert.match(text, new RegExp(`<code>${MINT}</code>`));
  assert.match(text, /Your balance: <b>\$120<\/b> 💵 USDC/);
  assert.doesNotMatch(text, /Thin liquidity/);
  assert.doesNotMatch(text, /You hold/);

  const keyboard = tokenCardKeyboard(cardData());
  const buttons = keyboard.inline_keyboard.flat();
  const labels = buttons.map((b) => b.text);
  assert.equal(labels[0], "🟢 Buy $25 ⭐"); // default size first
  assert.ok(labels.includes("🟢 Buy $10"));
  assert.ok(labels.includes("🟢 Buy $50"));
  assert.ok(labels.some((l) => l.includes("Custom")));
  assert.ok(labels.some((l) => l.includes("Refresh")));
  assert.ok(!labels.some((l) => l.includes("Sell"))); // not holding
  const chart = buttons.find((b) => b.text === "📈 Chart") as {
    callback_data?: string;
  };
  assert.match(chart.callback_data ?? "", /^chart:[0-9a-f-]{36}:1h$/);
  const fullChart = buttons.find((b) => b.text.includes("Full chart")) as {
    url?: string;
  };
  assert.equal(fullChart.url, `https://dexscreener.com/solana/${MINT}`);
});

test("token card escapes malicious symbol/name and warns on thin liquidity", () => {
  const text = renderTokenCard(
    cardData({
      symbol: '<script>alert(1)</script>',
      name: 'Evil <a href="https://scam.example">claim</a>',
      liquidityUsd: 5_000,
    }),
  );
  assert.doesNotMatch(text, /<script>/);
  assert.doesNotMatch(text, /<a href="https:\/\/scam/);
  assert.match(text, /&lt;script&gt;/);
  assert.match(text, /Thin liquidity/);

  const unknown = renderTokenCard(cardData({ liquidityUsd: null }));
  assert.match(unknown, /Liquidity unknown/);
});

test("token card shows position with PnL and Sell buttons when holding", () => {
  const data = cardData({
    position: fakePosition(),
    positionValueUsd: 40,
  });
  const text = renderTokenCard(data);
  assert.match(text, /You hold this token/);
  assert.match(text, /Cost: <b>\$25<\/b>/);
  assert.match(text, /Now worth: <b>\$40<\/b>/);
  assert.match(text, /Profit\/loss: 🟢 <b>\+\$15 \(\+60\.0%\)<\/b>/);

  const buttons = tokenCardKeyboard(data).inline_keyboard.flat();
  const sellAll = buttons.find((b) => b.text.includes("Sell all")) as {
    callback_data?: string;
  };
  // Snapshot amount rides in the callback: stale taps can't oversell.
  assert.equal(sellAll.callback_data, "msell:7:100:990000");
});

/* --------------------- Manual execution (mocked) ------------------- */

async function fabricatedTxBase64(payer: string): Promise<string> {
  const blockhash = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
  const message = new TransactionMessage({
    payerKey: new PublicKey(payer),
    recentBlockhash: blockhash as never,
    instructions: [
      // Benign memo instruction (a System transfer would now be
      // refused by the blind-signing guard, as it should be).
      new TransactionInstruction({
        programId: new PublicKey(
          "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
        ),
        keys: [{ pubkey: new PublicKey(payer), isSigner: true, isWritable: false }],
        data: Buffer.from("pacer-test"),
      }),
    ],
  });
  return Buffer.from(
    new VersionedTransaction(message.compileToV0Message()).serialize(),
  ).toString("base64");
}

function mockVibed() {
  const mock = {
    calls: [] as string[],
    async quote(req: TradeRequest) {
      mock.calls.push(`quote:${req.side}`);
      return req.side === "buy"
        ? {
            amountIn: String(req.usd * 1_000_000),
            amountOut: "1000000",
            minAmountOut: "990000",
            feeOut: "175000",
            partnerFee: "125000",
            route: null,
          }
        : {
            amountIn: req.amount,
            amountOut: "20000000",
            minAmountOut: "19800000",
            feeOut: "140000",
            partnerFee: "100000",
            route: null,
          };
    },
    async build(req: TradeRequest) {
      mock.calls.push(`build:${req.side}`);
      return {
        transaction: await fabricatedTxBase64(req.wallet),
        fingerprint: "fp-test",
        quote: null,
      };
    },
    async submit(input: { signedTransaction: string }) {
      mock.calls.push("submit");
      return { signature: signedTxSignature(input.signedTransaction) };
    },
    async token(mint: string) {
      return {
        mint,
        symbol: "TEST",
        name: "Test Token",
        decimals: 6,
        priceUsd: 30,
        mcapUsd: 1_000_000,
      };
    },
    async candles() { return []; },
  };
  return mock satisfies VibedClient & { calls: string[] };
}

async function setupExecutor(manualMaxBuyUsd = 1000) {
  const store = new InMemoryStore();
  const masterKey = randomBytes(32);
  await store.upsertUser("1", "emmanuel");
  await store.upsertUser("2", "someone-else");
  await ensureWallet(store, masterKey, "1");
  await ensureWallet(store, masterKey, "2");
  const vibed = mockVibed();
  const balances: Balances = {
    sol: 0.05,
    usdc: 500,
    lamports: 50_000_000n,
    usdcBaseUnits: 500_000_000n,
  };
  const executor = new TradeExecutor({
    store,
    vibed,
    masterKey,
    maxCopyUsd: 100,
    manualMaxBuyUsd,
    getBalancesFn: async () => balances,
    getTokenBalanceFn: async () => 990_000n,
  });
  return { store, executor, vibed };
}

test("manual buy executes once per intent and records source=manual", async () => {
  const { store, executor, vibed } = await setupExecutor();
  const input = {
    userTelegramId: "1",
    mint: MINT,
    sizeUsd: 25,
    intentId: "intent-1:25",
  };
  const [a, b] = await Promise.all([
    executor.executeManualBuy(input),
    executor.executeManualBuy(input), // double-tap
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(vibed.calls.filter((c) => c === "submit").length, 1);

  // Same button tapped again later: already done, no second buy.
  const again = await executor.executeManualBuy(input);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.alreadyDone, true);
  assert.equal(vibed.calls.filter((c) => c === "submit").length, 1);

  const trades = await store.listTrades("1");
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.source, "manual");
  assert.equal(trades[0]!.sourceAlertId, null);
  assert.equal(trades[0]!.side, "buy");

  // A fresh card intent can buy more.
  const more = await executor.executeManualBuy({
    ...input,
    intentId: "intent-2:25",
  });
  assert.equal(more.ok, true);
  assert.equal(vibed.calls.filter((c) => c === "submit").length, 2);
});

test("manual buy enforces its own cap, not the copy cap", async () => {
  const { executor } = await setupExecutor(1000);
  // $250 > MAX_COPY_USD (100) but fine for a manual buy.
  const ok = await executor.executeManualBuy({
    userTelegramId: "1",
    mint: MINT,
    sizeUsd: 250,
    intentId: "intent-big",
  });
  assert.equal(ok.ok, true);

  const over = await executor.executeManualBuy({
    userTelegramId: "1",
    mint: MINT,
    sizeUsd: 1500,
    intentId: "intent-huge",
  });
  assert.equal(over.ok, false);
  if (!over.ok) assert.match(over.reason, /capped at \$1000/);

  const badMint = await executor.executeManualBuy({
    userTelegramId: "1",
    mint: "not-an-address",
    sizeUsd: 25,
    intentId: "intent-bad",
  });
  assert.equal(badMint.ok, false);
});

test("manual sell from card records source=manual; other user cannot sell", async () => {
  const { store, executor } = await setupExecutor();
  const buy = await executor.executeManualBuy({
    userTelegramId: "1",
    mint: MINT,
    sizeUsd: 25,
    intentId: "intent-sell",
  });
  assert.equal(buy.ok, true);
  if (!buy.ok) return;
  const position = buy.position;

  // Another user tapping this Sell button gets nothing.
  const stolen = await executor.executeSell({
    userTelegramId: "2",
    positionId: position.id,
    percent: 100,
    snapshotBaseUnits: position.tokensBaseUnits,
    source: "manual",
  });
  assert.equal(stolen.ok, false);
  if (!stolen.ok) assert.equal(stolen.code, "not_found");

  const sell = await executor.executeSell({
    userTelegramId: "1",
    positionId: position.id,
    percent: 50,
    snapshotBaseUnits: position.tokensBaseUnits,
    source: "manual",
  });
  assert.equal(sell.ok, true);
  const trades = await store.listTrades("1");
  const sellTrade = trades.find((t) => t.side === "sell");
  assert.equal(sellTrade?.source, "manual");
  assert.equal(sellTrade?.status, "confirmed");
});
